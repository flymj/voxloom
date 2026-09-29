import type { Database } from "bun:sqlite";

/**
 * Cross-database protocol mode A (plan 2.10.2 "跨库一致性协议"): a workspace
 * transaction writes the business change and a memory_outbox row; the worker
 * applies the effect in one registry transaction together with
 * applied_memory_commands, then marks the outbox row applied. A crash between
 * the two replays into the applied marker and only finishes the local mark.
 *
 * M2 introduces the protocol and its tables. M5 adds `memory_digest` (the
 * daily digest announcement) and `announcement_redact` (C6). A kind may
 * register a settler: it runs in the workspace transaction that marks the
 * command applied, with the registry result, so a crash between the two
 * sides replays into the applied marker and settles exactly once.
 */

export interface OutboxRegistryPort {
  applyMemoryCommand(commandId: string, effect: () => unknown, now: number): { replayed: boolean; resultJson: string };
}

export type OutboxHandler = (payload: Record<string, unknown>, now: number) => unknown;
/** Workspace-side step 4 for one kind; `db` is inside the marking transaction. */
export type OutboxSettler = (db: Database, payload: Record<string, unknown>, resultJson: string, now: number) => void;

export const OUTBOX_MAX_ATTEMPTS = 8;

/** Registry effects available to mode A commands. */
export interface MemoryCommandRegistry extends OutboxRegistryPort {
  redactPromptCopies(inboxIds: readonly string[]): { outbound: number; cards: number };
  checkpointTruncate(): void;
  /** M5: one confirmed memory_digest announcement per command ID. */
  createMemoryDigestAnnouncement(input: {
    commandId: string; installationId: string; bindingEpoch: number; digestDay: string; body: string; now: number;
  }): { status: "created"; announcementId: string } | { status: "skipped_inactive" | "cancelled"; reason: string };
  /** M5, C6: redact the announcements created by these digest command IDs. */
  redactDigestAnnouncements(input: { commandIds: readonly string[]; forgetId: string; now: number }): { announcements: string[]; events: number };
}

/** What a workspace offers the handlers: rendering reads entries, never registry state. */
export interface OutboxWorkspace {
  memoryOutbox(registry: OutboxRegistryPort, handlers: ReadonlyMap<string, OutboxHandler>,
    settlers?: ReadonlyMap<string, OutboxSettler>): MemoryOutboxWorker;
  /** M5: the digest body for a command payload, from the entries' current text (null: nothing left to list). */
  renderMemoryDigest?(payload: Record<string, unknown>): string | null;
  memoryOutboxSettlers?(): ReadonlyMap<string, OutboxSettler>;
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export function memoryCommandHandlers(registry: MemoryCommandRegistry, workspace?: Pick<OutboxWorkspace, "renderMemoryDigest">): Map<string, OutboxHandler> {
  return new Map<string, OutboxHandler>([
    ["prompt_redact", (payload) => registry.redactPromptCopies(strings(payload["inboxIds"]))],
    ["memory_digest", (payload, now) => {
      const body = workspace?.renderMemoryDigest?.(payload) ?? null;
      // Every listed entry lost its text (forgotten) before the command ran.
      if (body === null) return { status: "skipped_empty", reason: "no_listable_entries" };
      return registry.createMemoryDigestAnnouncement({
        commandId: String(payload["commandId"]), installationId: String(payload["installationId"]),
        bindingEpoch: Number(payload["bindingEpoch"]), digestDay: String(payload["digestDay"]), body, now,
      });
    }],
    ["announcement_redact", (payload, now) => registry.redactDigestAnnouncements({
      commandIds: strings(payload["commandIds"]), forgetId: String(payload["forgetId"]), now,
    })],
  ]);
}

/** Runs one workspace's pending commands against the registry, then truncates the registry WAL (C9). */
export function drainMemoryOutbox(
  workspace: OutboxWorkspace,
  registry: MemoryCommandRegistry,
  now: number,
  hooks: { afterRegistryApply?: (commandId: string) => void; only?: string } = {},
): OutboxRunResult {
  const result = workspace.memoryOutbox(registry, memoryCommandHandlers(registry, workspace), workspace.memoryOutboxSettlers?.())
    .run(now, hooks);
  if (result.applied.length > 0) registry.checkpointTruncate();
  return result;
}

/** Enqueue inside the caller's workspace transaction; payloads hold IDs and digests only. */
export function enqueueMemoryCommand(db: Database, input: { commandId: string; kind: string; payload: Record<string, unknown>; now: number }): void {
  db.query(`INSERT INTO memory_outbox(command_id,kind,payload_json,status,attempts,next_attempt_at,created_at)
    VALUES(?,?,?,'pending',0,?,?) ON CONFLICT(command_id) DO NOTHING`)
    .run(input.commandId, input.kind, JSON.stringify(input.payload), input.now, input.now);
}

export interface OutboxRunResult {
  applied: string[];
  replayed: string[];
  failed: string[];
  dead: string[];
}

export class MemoryOutboxWorker {
  constructor(
    private readonly db: Database,
    private readonly registry: OutboxRegistryPort,
    private readonly handlers: ReadonlyMap<string, OutboxHandler>,
    private readonly settlers: ReadonlyMap<string, OutboxSettler> = new Map(),
  ) {}

  pending(now: number, only?: string): Array<{ command_id: string; kind: string; payload_json: string; attempts: number }> {
    // `only` reconciles one command now, whatever its backoff (a sender that
    // found its registry effect applied but not yet settled, Codex B2).
    return (only === undefined
      ? this.db.query(`SELECT command_id,kind,payload_json,attempts FROM memory_outbox
        WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at,command_id`).all(now)
      : this.db.query(`SELECT command_id,kind,payload_json,attempts FROM memory_outbox
        WHERE status='pending' AND command_id=?`).all(only)) as Array<{
      command_id: string; kind: string; payload_json: string; attempts: number;
    }>;
  }

  run(now: number, hooks: { afterRegistryApply?: (commandId: string) => void; only?: string } = {}): OutboxRunResult {
    const result: OutboxRunResult = { applied: [], replayed: [], failed: [], dead: [] };
    for (const command of this.pending(now, hooks.only)) {
      try {
        const handler = this.handlers.get(command.kind);
        if (handler === undefined) throw new Error(`no handler for memory command ${command.kind}`);
        const payload = JSON.parse(command.payload_json) as Record<string, unknown>;
        const applied = this.registry.applyMemoryCommand(command.command_id, () => handler(payload, now), now);
        hooks.afterRegistryApply?.(command.command_id);
        const settle = this.settlers.get(command.kind);
        this.db.transaction(() => {
          const marked = this.db.query("UPDATE memory_outbox SET status='applied',applied_at=?,last_error='' WHERE command_id=? AND status='pending'")
            .run(now, command.command_id);
          if (Number(marked.changes) === 1) settle?.(this.db, payload, applied.resultJson, now);
        }).immediate();
        (applied.replayed ? result.replayed : result.applied).push(command.command_id);
      } catch (error) {
        const attempts = command.attempts + 1;
        const dead = attempts >= OUTBOX_MAX_ATTEMPTS;
        this.db.query(`UPDATE memory_outbox SET attempts=?,status=?,next_attempt_at=?,last_error=? WHERE command_id=?`)
          .run(attempts, dead ? "dead" : "pending", now + Math.min(3_600_000, 1_000 * 2 ** attempts),
            (error instanceof Error ? error.message : String(error)).slice(0, 500), command.command_id);
        (dead ? result.dead : result.failed).push(command.command_id);
      }
    }
    return result;
  }

  deadCount(): number {
    return Number((this.db.query("SELECT COUNT(*) AS n FROM memory_outbox WHERE status='dead'").get() as { n: number }).n);
  }
}
