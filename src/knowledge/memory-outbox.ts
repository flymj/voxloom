import type { Database } from "bun:sqlite";

/**
 * Cross-database protocol mode A (plan 2.10.2 "跨库一致性协议"): a workspace
 * transaction writes the business change and a memory_outbox row; the worker
 * applies the effect in one registry transaction together with
 * applied_memory_commands, then marks the outbox row applied. A crash between
 * the two replays into the applied marker and only finishes the local mark.
 *
 * M2 introduces the protocol and its tables. The first registry-side command
 * (announcement_redact, C6) arrives with M5; handlers are registered by kind.
 */

export interface OutboxRegistryPort {
  applyMemoryCommand(commandId: string, effect: () => unknown, now: number): { replayed: boolean; resultJson: string };
}

export type OutboxHandler = (payload: Record<string, unknown>) => unknown;

export const OUTBOX_MAX_ATTEMPTS = 8;

/** Registry effects available to mode A commands in M2. */
export interface MemoryCommandRegistry extends OutboxRegistryPort {
  redactPromptCopies(inboxIds: readonly string[]): { outbound: number; cards: number };
  checkpointTruncate(): void;
}

export function memoryCommandHandlers(registry: MemoryCommandRegistry): Map<string, OutboxHandler> {
  return new Map<string, OutboxHandler>([
    ["prompt_redact", (payload) => {
      const inboxIds = Array.isArray(payload["inboxIds"]) ? payload["inboxIds"].filter((id): id is string => typeof id === "string") : [];
      return registry.redactPromptCopies(inboxIds);
    }],
  ]);
}

/** Runs one workspace's pending commands against the registry, then truncates the registry WAL (C9). */
export function drainMemoryOutbox(
  workspace: { memoryOutbox(registry: OutboxRegistryPort, handlers: ReadonlyMap<string, OutboxHandler>): MemoryOutboxWorker },
  registry: MemoryCommandRegistry,
  now: number,
): OutboxRunResult {
  const result = workspace.memoryOutbox(registry, memoryCommandHandlers(registry)).run(now);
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
  ) {}

  pending(now: number): Array<{ command_id: string; kind: string; payload_json: string; attempts: number }> {
    return this.db.query(`SELECT command_id,kind,payload_json,attempts FROM memory_outbox
      WHERE status='pending' AND next_attempt_at<=? ORDER BY created_at,command_id`).all(now) as Array<{
      command_id: string; kind: string; payload_json: string; attempts: number;
    }>;
  }

  run(now: number, hooks: { afterRegistryApply?: (commandId: string) => void } = {}): OutboxRunResult {
    const result: OutboxRunResult = { applied: [], replayed: [], failed: [], dead: [] };
    for (const command of this.pending(now)) {
      try {
        const handler = this.handlers.get(command.kind);
        if (handler === undefined) throw new Error(`no handler for memory command ${command.kind}`);
        const payload = JSON.parse(command.payload_json) as Record<string, unknown>;
        const applied = this.registry.applyMemoryCommand(command.command_id, () => handler(payload), now);
        hooks.afterRegistryApply?.(command.command_id);
        this.db.query("UPDATE memory_outbox SET status='applied',applied_at=?,last_error='' WHERE command_id=? AND status='pending'")
          .run(now, command.command_id);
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
