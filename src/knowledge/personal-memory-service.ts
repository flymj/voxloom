import { personalMemoryMarker } from "./personal-memory.ts";
import { MemoryLifecycleError, type MemoryActor, type MemoryEntry, type MemoryStatus, type MemoryVia } from "./memory-lifecycle.ts";
import { classifyRemember, decideActivation, type MemoryUse } from "./memory-policy.ts";
import { KnowledgeRetriever } from "./retriever.ts";
import { computeMemoryMetrics, type MemoryMetrics } from "./memory-metrics.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";

/**
 * One owner-facing service over a person x agent memory store, shared by the control-plane tools (MCP and in-chat) and the
 * Console page. The owner is the steward of their own store (design 15.3): every call acts as `{ actorId: accountId }`.
 * Transports map {@link PersonalMemoryError} codes; nothing here knows HTTP or MCP.
 */

export interface PersonalMemoryScope { accountId: string; agentId: string }

export type PersonalMemoryErrorCode =
  | "not_found" | "revision_conflict" | "forbidden" | "invalid_arguments" | "tombstoned" | "permission_statement" | "invalid_state" | "unavailable";

export class PersonalMemoryError extends Error {
  constructor(readonly code: PersonalMemoryErrorCode, message: string) {
    super(message);
    this.name = "PersonalMemoryError";
  }
}

export interface PersonalMemoryEntryView {
  candidateId: string;
  shortCode: string;
  title: string;
  /** At most 200 characters of the content; the full text is only in {@link PersonalMemoryDetail}. */
  excerpt: string;
  kind: string;
  tier: string | null;
  use: MemoryUse;
  status: MemoryStatus;
  origin: string;
  createdAt: number;
  expiresAt: number | null;
  revision: number;
}
export interface PersonalMemoryDetail extends PersonalMemoryEntryView { content: string }

export interface PersonalMemoryReceipt { candidateId: string; shortCode: string; revision: number; status: MemoryStatus; use: MemoryUse; forgetEpoch: number }
export type PersonalMemoryRemembered =
  | ({ kind: "entry"; title: string } & PersonalMemoryReceipt)
  | { kind: "setting"; key: "reply_language"; value: "zh" | "en" };

export interface PersonalMemoryStores { open(scope: PersonalMemoryScope): WorkspaceStore }
export interface PersonalMemoryServiceOptions {
  manager: PersonalMemoryStores;
  now?: () => number;
  /** Surface recorded as the confirming channel; defaults to the Console. */
  via?: Exclude<MemoryVia, "group" | "host" | "cli">;
}

export const MEMORY_EXCERPT_CHARS = 200;
const LIST_DEFAULT = 100;
const LIST_MAX = 500;
const RECALL_MAX = 20;
const REMEMBER_MAX = 4_000;

function view(entry: MemoryEntry): PersonalMemoryEntryView {
  return {
    candidateId: entry.candidateId, shortCode: entry.shortCode, title: entry.title,
    excerpt: Array.from(entry.content).slice(0, MEMORY_EXCERPT_CHARS).join(""),
    kind: entry.kind, tier: entry.tier, use: entry.use, status: entry.status, origin: entry.origin,
    createdAt: entry.createdAt, expiresAt: entry.expiresAt, revision: entry.revision,
  };
}

function mapLifecycle(error: unknown): never {
  if (error instanceof PersonalMemoryError) throw error;
  if (error instanceof MemoryLifecycleError) {
    switch (error.code) {
      case "not_found": case "expired": throw new PersonalMemoryError("not_found", "没有找到这条记忆。");
      case "revision_conflict": throw new PersonalMemoryError("revision_conflict", "这条记忆已经变化，请刷新后重试。");
      case "forbidden": case "needs_steward": case "needs_operator": case "profile_requires_steward":
        throw new PersonalMemoryError("forbidden", "这条记忆不能由你执行这个操作。");
      case "invalid_input": throw new PersonalMemoryError("invalid_arguments", "记忆内容不符合要求。");
      case "tombstoned": throw new PersonalMemoryError("tombstoned", "这段内容之前被撤下或拒绝过；需要时请先恢复那条记忆。");
      case "forgotten_cannot_restore": throw new PersonalMemoryError("invalid_state", "这条记忆已被遗忘，内容已删除，不能恢复；需要时请重新记一次。");
      default: throw new PersonalMemoryError("invalid_state", "这条记忆当前的状态不能执行这个操作。");
    }
  }
  throw new PersonalMemoryError("unavailable", "个人记忆暂时不可用。");
}

export function createPersonalMemoryService(options: PersonalMemoryServiceOptions) {
  const now = options.now ?? Date.now;
  const via = options.via ?? "console";

  /** Opens the store and proves it is this person's personal store (marker names both ids). */
  const open = (scope: PersonalMemoryScope): WorkspaceStore => {
    if (typeof scope.accountId !== "string" || scope.accountId === "" || typeof scope.agentId !== "string" || scope.agentId === "") {
      throw new PersonalMemoryError("invalid_arguments", "accountId and agentId are required.");
    }
    let store: WorkspaceStore;
    try { store = options.manager.open(scope); }
    catch (error) {
      if (error instanceof Error && /safe directory name/u.test(error.message)) throw new PersonalMemoryError("invalid_arguments", "agentId is not valid.");
      throw new PersonalMemoryError("unavailable", "个人记忆暂时不可用。");
    }
    const marker = personalMemoryMarker(store);
    if (store.memoryScopeKind() !== "personal" || marker === null || marker.accountId !== scope.accountId || marker.agentId !== scope.agentId) {
      throw new PersonalMemoryError("not_found", "没有找到这个 Agent 的个人记忆。");
    }
    return store;
  };
  const owner = (scope: PersonalMemoryScope): MemoryActor => ({ actorId: scope.accountId, role: "steward", via });
  const receipt = (store: WorkspaceStore, entry: MemoryEntry): PersonalMemoryReceipt => ({
    candidateId: entry.candidateId, shortCode: entry.shortCode, revision: entry.revision, status: entry.status, use: entry.use,
    forgetEpoch: store.memory().forgetEpoch(),
  });
  const fetch = (store: WorkspaceStore, candidateId: string): MemoryEntry => {
    if (typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) throw new PersonalMemoryError("invalid_arguments", "candidateId is invalid.");
    const entry = store.memory().get(candidateId);
    if (entry === null || entry.status === "forgotten") throw new PersonalMemoryError("not_found", "没有找到这条记忆。");
    return entry;
  };
  const checkRevision = (entry: MemoryEntry, expected: number | undefined): void => {
    if (expected !== undefined && entry.revision !== expected) throw new PersonalMemoryError("revision_conflict", "这条记忆已经变化，请刷新后重试。");
  };
  const guard = <T>(work: () => T): T => { try { return work(); } catch (error) { return mapLifecycle(error); } };

  return {
    list(scope: PersonalMemoryScope, input: { status?: "active" | "pending" | "all"; limit?: number } = {}): { entries: PersonalMemoryEntryView[]; forgetEpoch: number } {
      const status = input.status ?? "active";
      if (!["active", "pending", "all"].includes(status)) throw new PersonalMemoryError("invalid_arguments", "status must be active, pending or all.");
      const limit = input.limit ?? LIST_DEFAULT;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_MAX) throw new PersonalMemoryError("invalid_arguments", `limit must be 1-${LIST_MAX}.`);
      const store = open(scope);
      return guard(() => {
        const memory = store.memory();
        const at = now();
        const statuses: MemoryStatus[] = status === "all" ? ["active", "pending", "retired"] : [status];
        const entries = memory.list().filter(entry => statuses.includes(entry.status) && (entry.expiresAt === null || entry.expiresAt > at))
          .sort((a, b) => b.updatedAt - a.updatedAt || a.candidateId.localeCompare(b.candidateId)).slice(0, limit);
        return { entries: entries.map(view), forgetEpoch: memory.forgetEpoch() };
      });
    },

    /** P1-4: counts and injection usage of this person x agent store (no entry text beyond titles). */
    metrics(scope: PersonalMemoryScope): MemoryMetrics {
      const store = open(scope);
      return guard(() => computeMemoryMetrics(store, now()));
    },

    get(scope: PersonalMemoryScope, candidateId: string): PersonalMemoryDetail {
      const store = open(scope);
      return guard(() => { const entry = fetch(store, candidateId); return { ...view(entry), content: entry.content.slice(0, 64_000) }; });
    },

    /** Same classification as the DM `记住：`: reply language is a setting, permission statements are refused, the rest is confirmed for the owner. */
    remember(scope: PersonalMemoryScope, input: { text: string; idempotencyKey?: string | undefined }): PersonalMemoryRemembered {
      const body = typeof input.text === "string" ? input.text.normalize("NFKC").trim() : "";
      if (body === "" || body.length > REMEMBER_MAX) throw new PersonalMemoryError("invalid_arguments", `text must be 1-${REMEMBER_MAX} characters.`);
      if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== "string" || input.idempotencyKey === "" || input.idempotencyKey.length > 200)) {
        throw new PersonalMemoryError("invalid_arguments", "idempotencyKey must be 1-200 characters.");
      }
      const store = open(scope);
      return guard(() => {
        const memory = store.memory();
        const actor = owner(scope);
        const verdict = classifyRemember(body, "direct", "personal");
        if (verdict.kind === "member_setting") {
          memory.setMemberSetting(scope.accountId, verdict.key, verdict.value, { ...actor, role: "member" });
          return { kind: "setting", key: verdict.key, value: verdict.value } as const;
        }
        const decision = decideActivation({
          source: "explicit_remember", scope: "group", proposerRole: "steward", governance: "personal", isOwner: true, body,
        });
        if (decision.outcome === "reject") {
          throw new PersonalMemoryError("permission_statement", "授权、权限或凭证类的内容不会被记住，授权需要在当下明确给出。");
        }
        const title = Array.from(body.replace(/\s+/gu, " ")).slice(0, 60).join("");
        const result = memory.create({
          origin: "explicit_remember",
          sourceRuntimeRunId: `remember:${input.idempotencyKey ?? crypto.randomUUID()}`,
          kind: "convention", installationKind: "direct", title, content: body,
          proposerActorId: scope.accountId,
          learning: { sourceForgetEpoch: memory.forgetEpoch(), requiredSourceMessageIds: [] },
          ...(decision.outcome === "active" ? { activate: { tier: decision.tier, actor, use: decision.use } } : {}),
          createdAt: now(),
        });
        if (result.outcome === "needs_restore") throw new PersonalMemoryError("tombstoned", "这段内容之前被拒绝或撤下过；如果确实要恢复，请恢复那条记忆。");
        if (result.outcome === "suppressed") {
          throw new PersonalMemoryError(result.reason === "tombstone" ? "tombstoned" : "invalid_arguments", "这条内容现在不能记下。");
        }
        return { kind: "entry", title: result.entry.title, ...receipt(store, result.entry) } as const;
      });
    },

    /** Search over the store's dynamic memory (confirmed, observations and outcome rows); never shows retired or forgotten entries. */
    recall(scope: PersonalMemoryScope, input: { query: string; limit?: number }): { hits: Array<PersonalMemoryEntryView & { score: number }> } {
      const query = typeof input.query === "string" ? input.query.normalize("NFKC").trim() : "";
      if (query === "" || query.length > 2_000) throw new PersonalMemoryError("invalid_arguments", "query must be 1-2000 characters.");
      const limit = input.limit ?? 6;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > RECALL_MAX) throw new PersonalMemoryError("invalid_arguments", `limit must be 1-${RECALL_MAX}.`);
      const store = open(scope);
      return guard(() => {
        const result = new KnowledgeRetriever(store, { sources: "dynamic", unconfirmed: "include", maxResults: limit, now }).search(query, { trace: false });
        const hits: Array<PersonalMemoryEntryView & { score: number }> = [];
        for (const hit of result.hits) {
          const entry = store.memory().get(hit.docId);
          if (entry !== null && entry.status === "active") hits.push({ ...view(entry), score: hit.score });
        }
        return { hits };
      });
    },

    retire(scope: PersonalMemoryScope, candidateId: string, expectedRevision?: number): PersonalMemoryReceipt {
      const store = open(scope);
      return guard(() => {
        const entry = fetch(store, candidateId);
        checkRevision(entry, expectedRevision);
        // The host's outcome rows are retired by the host; the owner may still retire them (owner is steward).
        return receipt(store, store.memory().retire(candidateId, owner(scope), now()));
      });
    },

    restore(scope: PersonalMemoryScope, candidateId: string): PersonalMemoryReceipt {
      const store = open(scope);
      return guard(() => { fetch(store, candidateId); return receipt(store, store.memory().restore(candidateId, owner(scope), now())); });
    },

    /** Pending -> active by the owner (the `确认沉淀` path); an active observation is promoted to confirmed instead. */
    confirm(scope: PersonalMemoryScope, candidateId: string, input: { use?: MemoryUse; expectedRevision?: number } = {}): PersonalMemoryReceipt {
      if (input.use !== undefined && input.use !== "profile" && input.use !== "retrieval") throw new PersonalMemoryError("invalid_arguments", "use must be profile or retrieval.");
      const store = open(scope);
      return guard(() => {
        const entry = fetch(store, candidateId);
        checkRevision(entry, input.expectedRevision);
        const memory = store.memory();
        if (entry.status === "pending") return receipt(store, memory.confirm(candidateId, entry.revision, owner(scope), now(), input.use));
        if (entry.status === "active" && (entry.tier === "observation" || entry.tier === "legacy_auto")) {
          return receipt(store, memory.promote(candidateId, owner(scope), input.use, now()));
        }
        throw new PersonalMemoryError("invalid_state", "这条记忆当前不需要确认。");
      });
    },

    /**
     * Irreversible erase of one entry's text (epoch + 1). Owner-forget rule: the lifecycle matrix lets only role `operator` forget,
     * so the owner acts as an operator-role actor (actorId = the owner, via the Console) and ONLY after `open` proved that the
     * store is personal and its marker names exactly `scope.accountId` / `scope.agentId`.
     */
    forget(scope: PersonalMemoryScope, candidateId: string, expectedRevision?: number): { candidateId: string; forgetEpoch: number; forgotten: number } {
      const store = open(scope);
      return guard(() => {
        const entry = fetch(store, candidateId);
        checkRevision(entry, expectedRevision);
        const result = store.memory().forget(candidateId, owner(scope), { rebuildJournal: () => store.rebuildDreamJournal() });
        return { candidateId, forgetEpoch: result.forgetEpoch, forgotten: result.forgotten.length };
      });
    },
  };
}

export type PersonalMemoryService = ReturnType<typeof createPersonalMemoryService>;
