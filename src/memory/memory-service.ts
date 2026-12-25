import { PERSON_STORE_DIR, personalMemoryMarker, type PersonalMemoryKey } from "../knowledge/personal-memory.ts";
import {
  MemoryLifecycleError, emptyUsageCounts, secretRules, type MemoryActor, type UsageCounts, type MemoryEntry, type MemoryStatus, type MemoryVia,
} from "../knowledge/memory-lifecycle.ts";
import { classifyRemember, decideActivation, type MemoryUse } from "../knowledge/memory-policy.ts";
import { computeMemoryMetrics, type MemoryMetrics } from "../knowledge/memory-metrics.ts";
import { ForegroundMemoryInjection, planForegroundMemory, type ForegroundMemoryPlan } from "../knowledge/memory-profile.ts";
import { OutcomeMemory } from "../knowledge/outcome-memory.ts";
import { KnowledgeRetriever } from "../knowledge/retriever.ts";
import type { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { isPastValidity } from "../knowledge/atomic-fact.ts";
import { classifyPersonText } from "./person-admission.ts";
import {
  diffSkillBodies, reviseSkillMarkdown, skillMarkdown, skillTextHasSecret, splitSkillMarkdown, SKILL_BODY_MAX, SKILL_CANDIDATES_PENDING_MAX, SKILL_REVISION_REASON_MAX,
  type SkillLineDiff,
} from "./skill-candidates.ts";
import { SkillLibrary, SkillLibraryError } from "../skills/skill-library.ts";
import { builtinSkillIndex } from "../skills/host-skills.ts";
import { detectSkillAccess, skillLevelRank } from "../skills/skill-access.ts";
import type { SkillCandidate } from "../knowledge/memory-lifecycle.ts";
import { buildDreamReport, type DreamReport } from "../dream/dream-report.ts";
import { GroupMemoryAdmin, GroupMemoryError, type DreamDecideInput, type DreamDecideResult, type GroupDirectoryPort } from "./group-admin.ts";
import { forgetGroup, type ForgetGroupResult } from "./group-way-down.ts";
import type { Shareable } from "./group-meta.ts";
import type { OnLeave } from "./group-candidates.ts";
import type { PromoteSetting } from "./group-gates.ts";
import type { ManualDreamOutcome } from "../dream/dream-service.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * P2-1 one memory service over three scopes (design 2026-11-04 section 7):
 *
 *   - `installation`: a group or DM installation's own store. Strategy only: the group activation matrix, observers and the group
 *     commands keep their current code in the lifecycle and `memory-commands`; this scope offers `open`, `plan`, `list`, `get`,
 *     `recall` and `metrics` over a store the caller already holds, and refuses every write (`forbidden`).
 *   - `personal`: one (account, Agent) store, the owner being its own steward.
 *   - `person`: the account's cross-Agent store (P2-3), admitting only non-sensitive preferences / identity facts about the owner.
 *
 * `plan` builds the foreground injection for a personal run: the Agent layer first, the person layer appended under its own budget,
 * outcomes from the Agent layer. Transports (MCP tools, REST, the Console page) reach it through `PersonalMemoryService`, a thin adapter.
 * Nothing here knows HTTP or MCP: failures are {@link PersonalMemoryError} with stable codes.
 */

export interface PersonalMemoryScope { accountId: string; agentId: string }

export type PersonalMemoryErrorCode =
  | "not_found" | "revision_conflict" | "forbidden" | "invalid_arguments" | "tombstoned" | "permission_statement" | "invalid_state" | "unavailable"
  | "secret_detected" | "person_scope_refused";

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
  /** B1 (D5): when the fact stops being current (epoch ms), if it says so. */
  validUntil: number | null;
  /** B2: what happened when this entry was injected (counts of usage signals; zeros when never judged). */
  usage: UsageCounts;
  /** `validUntil` has passed: the entry is kept here for the owner but is never injected into a prompt. */
  expired: boolean;
}
export interface PersonalMemoryDetail extends PersonalMemoryEntryView { content: string }

export interface PersonalMemoryReceipt { candidateId: string; shortCode: string; revision: number; status: MemoryStatus; use: MemoryUse; forgetEpoch: number }
export type PersonalMemoryRemembered =
  | ({ kind: "entry"; title: string } & PersonalMemoryReceipt)
  | { kind: "setting"; key: "reply_language"; value: "zh" | "en" };

export type MemoryScope =
  | { kind: "installation"; store: WorkspaceStore }
  | { kind: "personal"; accountId: string; agentId: string }
  | { kind: "person"; accountId: string };

export interface MemoryStores {
  open(scope: PersonalMemoryScope): WorkspaceStore;
  /** The account's person store (created on first use). Absent: the person layer does not exist (tests, legacy callers). */
  openPerson?(accountId: string): WorkspaceStore;
  hasPerson?(accountId: string): boolean;
  /** Group chat G3: the L1 notebook of (account, Agent, group), created on first use, and whether the Agent's own store exists. */
  openGroup?(key: { accountId: string; agentId: string; groupId: string }): WorkspaceStore;
  /** Layered A2A L1: the continuous growing memory store of (owner account, Agent, remote callerScope). */
  openA2a?(key: { accountId: string; agentId: string; callerScope: string }): WorkspaceStore;
  a2aCallersOf?(accountId: string, agentId: string): Array<{ callerKey: string; callerScope: string }>;
  purgeA2a?(key: { accountId: string; agentId: string; callerScope: string }): boolean;
  hasAgent?(key: { accountId: string; agentId: string }): boolean;
  purgeGroup?(key: { accountId: string; agentId: string; groupId: string }): boolean;
  hasGroup?(key: { accountId: string; agentId: string; groupId: string }): boolean;
  /** Personal Agent stores, used to rotate their forget epoch when the person layer forgets. */
  stores?(): Array<PersonalMemoryKey & { installationIds: string[] }>;
}

export interface MemoryServiceOptions {
  manager: MemoryStores;
  now?: () => number;
  /** Surface recorded as the confirming channel; defaults to the Console. */
  via?: Exclude<MemoryVia, "group" | "host" | "cli">;
  /** P2-4: the account's skill library, where an adopted skill candidate is installed. Absent: adopting is `unavailable`. */
  skillLibrary?: (accountId: string) => SkillLibrary | null;
  /**
   * B4: starts a Dream of one personal store now. Present only in a process that can run model calls (the Console host); absent:
   * `dreamNow` is `unavailable`. The port resolves the Agent itself and refuses stores it may not dream.
   */
  dream?: { start(scope: PersonalMemoryScope, store: WorkspaceStore): ManualDreamOutcome };
  /** Group chat G3: what the owner's group-memory decisions need to know about a group (its `memory` setting, whether it is gone). Absent: nothing can be approved. */
  groups?: GroupDirectoryPort;
}

/** A Dream-made SKILL.md draft of one (account, Agent) store, as the owner sees it. */
export interface SkillCandidateView {
  candidateId: string; name: string; description: string; body: string;
  /** Short codes of the memory entries it was built from (entries that no longer exist are omitted). */
  sources: string[];
  state: "pending" | "promoted"; createdAt: number; promotedAt: number | null;
  /** C3: a 'revision' proposes a new body for the installed skill `targetSkill` (`name` equals it); `reason` is what the user corrected. */
  kind: "new" | "revision"; targetSkill: string | null; reason: string | null;
  /** Revisions: changed lines against the installed skill (pending) or against the version it replaced (adopted); null when unknown. */
  diff: SkillLineDiff | null;
  /** An adopted revision whose target still holds exactly this revision, so `revert_skill_revision` would succeed. */
  revertible: boolean;
}

export const MEMORY_EXCERPT_CHARS = 200;
const LIST_DEFAULT = 100;
const LIST_MAX = 500;
const RECALL_MAX = 20;
/** 20 entries of the longest text an entry can have. */
const MODEL_RECALL_CHARACTERS = 20 * 64_000;
const REMEMBER_MAX = 4_000;

export function entryView(entry: MemoryEntry, now: number = Date.now(), usage: UsageCounts = emptyUsageCounts()): PersonalMemoryEntryView {
  return {
    candidateId: entry.candidateId, shortCode: entry.shortCode, title: entry.title,
    excerpt: Array.from(entry.content).slice(0, MEMORY_EXCERPT_CHARS).join(""),
    kind: entry.kind, tier: entry.tier, use: entry.use, status: entry.status, origin: entry.origin,
    createdAt: entry.createdAt, expiresAt: entry.expiresAt, revision: entry.revision,
    validUntil: entry.validUntil, usage: { ...usage }, expired: isPastValidity(entry, now),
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
      case "secret_detected": throw new PersonalMemoryError("secret_detected", "内容像是密钥或令牌，未保存。");
      case "tombstoned": throw new PersonalMemoryError("tombstoned", "这段内容之前被撤下或拒绝过；需要时请先恢复那条记忆。");
      case "forgotten_cannot_restore": throw new PersonalMemoryError("invalid_state", "这条记忆已被遗忘，内容已删除，不能恢复；需要时请重新记一次。");
      default: throw new PersonalMemoryError("invalid_state", "这条记忆当前的状态不能执行这个操作。");
    }
  }
  throw new PersonalMemoryError("unavailable", "个人记忆暂时不可用。");
}

export interface MemoryPlanInput {
  /** The personal (or installation) scope first; the person scope, when present, is the cross-Agent layer. */
  scopes: ReadonlyArray<MemoryScope>;
  query: string;
  mode: "small" | "large";
  /** Sensitive Agent-layer entries are injected only in the owner's own private run. The person layer never carries them. */
  allowSensitive: boolean;
  senderId: string;
  now?: number;
  /** Retrieval hits the caller already has (the dispatcher searched for its knowledge section); absent: searched here. */
  retrieval?: readonly MemoryEntry[];
  /** Search scope id (the inbox / request id) for the retriever's trace-free search. */
  inboxId?: string;
  /** Host outcome memory (feature `outcome-memory`) for the first scope; off by default. */
  outcomes?: boolean;
}

export interface MemoryPlan {
  plan: ForegroundMemoryPlan;
  /** The store the plan is frozen in (the first scope's). */
  store: WorkspaceStore;
  personStore: WorkspaceStore | null;
  /** The injection port for the first scope's store; carries the person layer when there is one. */
  port(): ForegroundMemoryInjection;
}

export class MemoryService {
  readonly #manager: MemoryStores;
  readonly #now: () => number;
  readonly #via: Exclude<MemoryVia, "group" | "host" | "cli">;
  readonly #skillLibrary: ((accountId: string) => SkillLibrary | null) | undefined;
  readonly #dream: MemoryServiceOptions["dream"];
  readonly #groupAdmin: GroupMemoryAdmin;

  constructor(options: MemoryServiceOptions) {
    this.#groupAdmin = new GroupMemoryAdmin({ now: options.now ?? Date.now, directory: options.groups });
    this.#dream = options.dream;
    this.#skillLibrary = options.skillLibrary;
    this.#manager = options.manager;
    this.#now = options.now ?? Date.now;
    this.#via = options.via ?? "console";
  }

  /** Opens the scope's store and proves it is the right one (marker names the account, the Agent, or the person scope). */
  open(scope: MemoryScope): WorkspaceStore {
    if (scope.kind === "installation") return scope.store;
    if (typeof scope.accountId !== "string" || scope.accountId === "") throw new PersonalMemoryError("invalid_arguments", "accountId is required.");
    if (scope.kind === "person") {
      if (this.#manager.openPerson === undefined) throw new PersonalMemoryError("unavailable", "个人记忆暂时不可用。");
      let store: WorkspaceStore;
      try { store = this.#manager.openPerson(scope.accountId); }
      catch (error) {
        if (error instanceof Error && /safe directory name/u.test(error.message)) throw new PersonalMemoryError("invalid_arguments", "accountId is not valid.");
        throw new PersonalMemoryError("unavailable", "个人记忆暂时不可用。");
      }
      const marker = personalMemoryMarker(store);
      if (store.memoryScopeKind() !== "personal" || marker === null || marker.scope !== "person" || marker.accountId !== scope.accountId || marker.agentId !== PERSON_STORE_DIR) {
        throw new PersonalMemoryError("not_found", "没有找到跨 Agent 的个人记忆。");
      }
      return store;
    }
    if (typeof scope.agentId !== "string" || scope.agentId === "") throw new PersonalMemoryError("invalid_arguments", "accountId and agentId are required.");
    let store: WorkspaceStore;
    try { store = this.#manager.open({ accountId: scope.accountId, agentId: scope.agentId }); }
    catch (error) {
      if (error instanceof Error && /safe directory name/u.test(error.message)) throw new PersonalMemoryError("invalid_arguments", "agentId is not valid.");
      throw new PersonalMemoryError("unavailable", "个人记忆暂时不可用。");
    }
    const marker = personalMemoryMarker(store);
    if (store.memoryScopeKind() !== "personal" || marker === null || marker.scope === "person" || marker.accountId !== scope.accountId || marker.agentId !== scope.agentId) {
      throw new PersonalMemoryError("not_found", "没有找到这个 Agent 的个人记忆。");
    }
    return store;
  }

  /** A read of a person scope that has no store yet must not create one. */
  #personAbsent(scope: MemoryScope): boolean {
    return scope.kind === "person" && this.#manager.hasPerson !== undefined && !this.#manager.hasPerson(scope.accountId);
  }

  /**
   * Resolves the layer by entry id: an explicit person scope stays; a personal scope whose Agent store does not hold the entry falls
   * back to the account's person store when that holds it. Anything else stays as given (and reports `not_found` itself).
   */
  locate(scope: MemoryScope, candidateId: string): MemoryScope {
    if (scope.kind !== "personal" || typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) return scope;
    const own = this.open(scope).memory().get(candidateId);
    if (own !== null && own.status !== "forgotten") return scope;
    if (this.#manager.hasPerson === undefined || !this.#manager.hasPerson(scope.accountId)) return scope;
    const person: MemoryScope = { kind: "person", accountId: scope.accountId };
    const found = this.open(person).memory().get(candidateId);
    return found !== null && found.status !== "forgotten" ? person : scope;
  }

  #owned(scope: MemoryScope, create = false): { store: WorkspaceStore; accountId: string } {
    if (scope.kind === "installation") throw new PersonalMemoryError("forbidden", "群或会话记忆不通过这个入口修改。");
    // Only a remember may create the person store; any other call on a missing one is a plain not_found.
    if (!create && this.#personAbsent(scope)) throw new PersonalMemoryError("not_found", "没有找到这条记忆。");
    return { store: this.open(scope), accountId: scope.accountId };
  }
  #actor(accountId: string): MemoryActor { return { actorId: accountId, role: "steward", via: this.#via }; }
  #receipt(store: WorkspaceStore, entry: MemoryEntry): PersonalMemoryReceipt {
    return {
      candidateId: entry.candidateId, shortCode: entry.shortCode, revision: entry.revision, status: entry.status, use: entry.use,
      forgetEpoch: store.memory().forgetEpoch(),
    };
  }
  #fetch(store: WorkspaceStore, candidateId: string): MemoryEntry {
    if (typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) throw new PersonalMemoryError("invalid_arguments", "candidateId is invalid.");
    const entry = store.memory().get(candidateId);
    if (entry === null || entry.status === "forgotten") throw new PersonalMemoryError("not_found", "没有找到这条记忆。");
    return entry;
  }
  #checkRevision(entry: MemoryEntry, expected: number | undefined): void {
    if (expected !== undefined && entry.revision !== expected) throw new PersonalMemoryError("revision_conflict", "这条记忆已经变化，请刷新后重试。");
  }
  #guard<T>(work: () => T): T { try { return work(); } catch (error) { return mapLifecycle(error); } }

  /**
   * The foreground plan of one run. `scopes[0]` is the Agent layer (personal or installation); a `person` scope after it adds the
   * cross-Agent layer. A person layer that cannot be opened is skipped, never fatal.
   */
  plan(input: MemoryPlanInput): MemoryPlan {
    const first = input.scopes[0];
    if (first === undefined || first.kind === "person") throw new PersonalMemoryError("invalid_arguments", "a plan starts with a personal or installation scope.");
    const store = first.kind === "installation" ? first.store : this.open(first);
    const now = input.now ?? this.#now();
    let retrieval: readonly MemoryEntry[] = input.retrieval ?? [];
    if (input.retrieval === undefined) {
      try {
        const memory = store.memory();
        // TODO(vector): a second KnowLoom-vector recall path would merge here (design 2026-11-04 section 4); not wired this round.
        retrieval = new KnowledgeRetriever(store, { sources: "dynamic", now: () => now }).search(input.query, { ...(input.inboxId === undefined ? {} : { inboxId: input.inboxId }), trace: false, mode: input.mode }).hits
          .map(hit => memory.get(hit.segmentId)).filter((entry): entry is MemoryEntry => entry !== null);
      } catch { retrieval = []; }
    }
    let personStore: WorkspaceStore | null = null;
    const personScope = first.kind === "personal" ? input.scopes.find((scope): scope is Extract<MemoryScope, { kind: "person" }> => scope.kind === "person") : undefined;
    // Same account only: a person layer of another account is never merged.
    if (personScope !== undefined && first.kind === "personal" && personScope.accountId === first.accountId && !this.#personAbsent(personScope)) {
      try { personStore = this.open(personScope); } catch { personStore = null; }
    }
    const plan = planForegroundMemory({
      entries: store.memory().listVisible(now, ["active"]), retrieval,
      outcomes: input.outcomes === true ? new OutcomeMemory(store).activeFailures(now) : [],
      senderId: input.senderId, now, allowSensitive: input.allowSensitive, retrievalMode: input.mode,
      dedupRetrieval: first.kind === "personal",
      ...(personStore === null ? {} : { personEntries: personStore.memory().listVisible(now, ["active"]) }),
    });
    return { plan, store, personStore, port: () => new ForegroundMemoryInjection(store.memoryInjections(), plan, personStore, () => this.#now()) };
  }

  list(scope: MemoryScope, input: { status?: "active" | "pending" | "all"; limit?: number } = {}): { entries: PersonalMemoryEntryView[]; forgetEpoch: number } {
    const status = input.status ?? "active";
    if (!["active", "pending", "all"].includes(status)) throw new PersonalMemoryError("invalid_arguments", "status must be active, pending or all.");
    const limit = input.limit ?? LIST_DEFAULT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_MAX) throw new PersonalMemoryError("invalid_arguments", `limit must be 1-${LIST_MAX}.`);
    if (this.#personAbsent(scope)) return { entries: [], forgetEpoch: 0 };
    const store = this.open(scope);
    return this.#guard(() => {
      const memory = store.memory();
      const at = this.#now();
      const statuses: MemoryStatus[] = status === "all" ? ["active", "pending", "retired"] : [status];
      const entries = memory.list().filter(entry => statuses.includes(entry.status) && (entry.expiresAt === null || entry.expiresAt > at))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.candidateId.localeCompare(b.candidateId)).slice(0, limit);
      const usage = memory.usageCounts(entries.map(entry => entry.candidateId));
      return { entries: entries.map(entry => entryView(entry, at, usage.get(entry.candidateId))), forgetEpoch: memory.forgetEpoch() };
    });
  }

  /** Same ordering and filtering as {@link list}, with full (bounded) content for owner-facing inspection and inline editing. */
  listDetails(scope: MemoryScope, input: { status?: "active" | "pending" | "all"; limit?: number } = {}): { entries: PersonalMemoryDetail[]; forgetEpoch: number } {
    const status = input.status ?? "active";
    if (!["active", "pending", "all"].includes(status)) throw new PersonalMemoryError("invalid_arguments", "status must be active, pending or all.");
    const limit = input.limit ?? LIST_DEFAULT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_MAX) throw new PersonalMemoryError("invalid_arguments", `limit must be 1-${LIST_MAX}.`);
    if (this.#personAbsent(scope)) return { entries: [], forgetEpoch: 0 };
    const store = this.open(scope);
    return this.#guard(() => {
      const memory = store.memory();
      const at = this.#now();
      const statuses: MemoryStatus[] = status === "all" ? ["active", "pending", "retired"] : [status];
      const entries = memory.list().filter(entry => statuses.includes(entry.status) && (entry.expiresAt === null || entry.expiresAt > at))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.candidateId.localeCompare(b.candidateId)).slice(0, limit);
      const usage = memory.usageCounts(entries.map(entry => entry.candidateId));
      return {
        entries: entries.map(entry => ({ ...entryView(entry, at, usage.get(entry.candidateId)), content: entry.content.slice(0, 8_000) })),
        forgetEpoch: memory.forgetEpoch(),
      };
    });
  }

  /**
   * Every active entry of exactly this scope's store that is not expired and still within its validity, uncapped, with its
   * text; empty (and nothing created) for a person layer that does not exist. The portable bundle export reads through this.
   */
  activeEntries(scope: MemoryScope): MemoryEntry[] {
    if (this.#personAbsent(scope)) return [];
    const at = this.#now();
    return this.#guard(() => this.open(scope).memory().list({ status: "active" })
      .filter(entry => (entry.expiresAt === null || entry.expiresAt > at) && !isPastValidity(entry, at)));
  }

  /** P1-4: counts and injection usage of one store (no entry text beyond titles). */
  metrics(scope: MemoryScope): MemoryMetrics {
    const store = this.open(scope);
    return this.#guard(() => computeMemoryMetrics(store, this.#now()));
  }

  /** B4: last night's Dream of one personal (account, Agent) store, as the owner reads it. Read-only; never creates a store. */
  dreamReport(scope: PersonalMemoryScope): DreamReport {
    const store = this.open({ kind: "personal", ...scope });
    return this.#guard(() => buildDreamReport(store, this.#now()));
  }

  /**
   * Group chat G3: the owner decides on the group part of a Dream report (approve = the entry enters their memory, confirmed; reject =
   * it stays in the notebook, or a probation entry is withdrawn). `groupPolicy: "never"` also stops this Agent from proposing from the
   * group(s) concerned again. Owner door only.
   */
  dreamDecide(scope: PersonalMemoryScope, input: DreamDecideInput): DreamDecideResult {
    const store = this.open({ kind: "personal", ...scope });
    return this.#group(() => this.#groupAdmin.decide(store, scope, input));
  }
  /** The L2 entry's `shareable`: which groups' runs may read it. Settable by the owner only; no run (a group run least of all) reaches this. */
  setShareable(scope: PersonalMemoryScope, candidateId: string, shareable: Shareable): { candidateId: string; shareable: Shareable } {
    if (typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) throw new PersonalMemoryError("invalid_arguments", "candidateId is invalid.");
    const store = this.open({ kind: "personal", ...scope });
    return this.#group(() => this.#groupAdmin.setShareable(store, candidateId, shareable));
  }
  /** The owner's per-(Agent, group) setting: `promote` (ask | auto | never) and `onLeave` (purge | archive_30d). */
  groupMemorySettings(scope: PersonalMemoryScope, groupId: string, patch?: { promote?: PromoteSetting; onLeave?: OnLeave }) {
    if (typeof groupId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(groupId)) throw new PersonalMemoryError("invalid_arguments", "groupId is invalid.");
    const store = this.open({ kind: "personal", ...scope });
    return this.#group(() => patch === undefined || (patch.promote === undefined && patch.onLeave === undefined) ? this.#groupAdmin.settings(store, groupId) : this.#groupAdmin.setSettings(store, groupId, patch));
  }
  /** What the Agent wrote down in one group, newest first; empty (and nothing created) without a notebook. */
  groupNotes(scope: PersonalMemoryScope, groupId: string, limit = 100): Array<{ text: string; at: number }> {
    if (typeof groupId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(groupId)) throw new PersonalMemoryError("invalid_arguments", "groupId is invalid.");
    const key = { accountId: scope.accountId, agentId: scope.agentId, groupId };
    if (this.#manager.openGroup === undefined || this.#manager.hasGroup?.(key) !== true) return [];
    return this.#guard(() => this.#manager.openGroup!(key).memory().list().filter(entry => entry.status !== "forgotten" && (entry.expiresAt === null || entry.expiresAt > this.#now()))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit).map(entry => ({ text: entry.content.slice(0, 2_000), at: entry.updatedAt })));
  }
  /**
   * "Forget what you learnt in this group": the Agent's notebook for it goes (and any archive), the proposals that quote it go, and with
   * `alsoPromoted` every L2 entry whose origin is exactly this group is erased. Irreversible.
   */
  forgetGroup(scope: PersonalMemoryScope, groupId: string, alsoPromoted: boolean): ForgetGroupResult {
    if (typeof groupId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(groupId)) throw new PersonalMemoryError("invalid_arguments", "groupId is invalid.");
    if (typeof alsoPromoted !== "boolean") throw new PersonalMemoryError("invalid_arguments", "alsoPromoted must be true or false.");
    if (this.#manager.purgeGroup === undefined) throw new PersonalMemoryError("unavailable", "群聊记忆暂时不可用。");
    const exists = this.#manager.hasAgent?.(scope) ?? true;
    const store = exists ? this.open({ kind: "personal", ...scope }) : null;
    return this.#group(() => forgetGroup({ purgeGroup: key => this.#manager.purgeGroup!(key) }, store, { ...scope, groupId }, { alsoPromoted, forget: id => { this.forget({ kind: "personal", ...scope }, id); } }));
  }
  #group<T>(work: () => T): T {
    return this.#guard(() => {
      try { return work(); }
      catch (error) {
        if (error instanceof GroupMemoryError) throw new PersonalMemoryError(error.code, error.message);
        throw error;
      }
    });
  }

  /** B4: the owner asks for a Dream of this store now (limited per day; the answer says whether it started, is already running or hit the limit). */
  dreamNow(scope: PersonalMemoryScope): ManualDreamOutcome {
    if (this.#dream === undefined) throw new PersonalMemoryError("unavailable", "这个部署暂时不能手动整理记忆。");
    const store = this.open({ kind: "personal", ...scope });
    return this.#guard(() => this.#dream!.start(scope, store));
  }

  /** The raw entry of exactly this scope's store (no layer fallback, never creates the person store); null when absent. For read-only adapters. */
  peek(scope: MemoryScope, candidateId: string): MemoryEntry | null {
    if (typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) return null;
    if (this.#personAbsent(scope)) return null;
    const entry = this.open(scope).memory().get(candidateId);
    return entry === null || entry.status === "forgotten" ? null : entry;
  }

  get(scope: MemoryScope, candidateId: string): PersonalMemoryDetail {
    const resolved = this.locate(scope, candidateId);
    if (this.#personAbsent(resolved)) throw new PersonalMemoryError("not_found", "没有找到这条记忆。");
    const store = this.open(resolved);
    return this.#guard(() => { const entry = this.#fetch(store, candidateId); return { ...entryView(entry, this.#now(), store.memory().usageCounts([candidateId]).get(candidateId)), content: entry.content.slice(0, 64_000) }; });
  }

  /**
   * Same classification as the DM `记住：`: reply language is a setting (agent layer), permission statements and credentials are
   * refused (`permission_statement`, `secret_detected`), the rest is confirmed for the owner. A `person` scope admits only what
   * {@link classifyPersonText} accepts and otherwise refuses with `person_scope_refused`.
   */
  remember(scope: MemoryScope, input: { text: string; idempotencyKey?: string | undefined }): PersonalMemoryRemembered {
    const body = typeof input.text === "string" ? input.text.normalize("NFKC").trim() : "";
    if (body === "" || body.length > REMEMBER_MAX) throw new PersonalMemoryError("invalid_arguments", `text must be 1-${REMEMBER_MAX} characters.`);
    if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== "string" || input.idempotencyKey === "" || input.idempotencyKey.length > 200)) {
      throw new PersonalMemoryError("invalid_arguments", "idempotencyKey must be 1-200 characters.");
    }
    if (scope.kind === "installation") throw new PersonalMemoryError("forbidden", "群或会话记忆不通过这个入口修改。");
    if (secretRules(body, body).length > 0) throw new PersonalMemoryError("secret_detected", "内容像是密钥或令牌，未保存。");
    const person = scope.kind === "person";
    const personType = person ? classifyPersonText(body) : null;
    // Refused before any store is opened: a refusal never creates the person store.
    if (person && personType === null) {
      throw new PersonalMemoryError("person_scope_refused", "只有关于你本人的称呼、语言、时区、角色、团队等非敏感偏好或身份信息能跨 Agent 保存；请改为只对这个 Agent 记住。");
    }
    const { store, accountId } = this.#owned(scope, true);
    return this.#guard(() => {
      const memory = store.memory();
      const actor = this.#actor(accountId);
      const verdict = person ? null : classifyRemember(body, "direct", "personal");
      if (verdict !== null && verdict.kind === "member_setting") {
        memory.setMemberSetting(accountId, verdict.key, verdict.value, { ...actor, role: "member" });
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
        ...(personType === null ? {} : { factType: personType, subject: "owner" }),
        proposerActorId: accountId,
        learning: { sourceForgetEpoch: memory.forgetEpoch(), requiredSourceMessageIds: [] },
        ...(decision.outcome === "active" ? { activate: { tier: decision.tier, actor, use: decision.use } } : {}),
        createdAt: this.#now(),
      });
      if (result.outcome === "needs_restore") throw new PersonalMemoryError("tombstoned", "这段内容之前被拒绝或撤下过；如果确实要恢复，请恢复那条记忆。");
      if (result.outcome === "suppressed") {
        if (result.reason === "secret_detected") throw new PersonalMemoryError("secret_detected", "内容像是密钥或令牌，未保存。");
        throw new PersonalMemoryError(result.reason === "tombstone" ? "tombstoned" : "invalid_arguments", "这条内容现在不能记下。");
      }
      return { kind: "entry", title: result.entry.title, ...this.#receipt(store, result.entry) } as const;
    });
  }

  /** Search over the store's dynamic memory (confirmed, observations and outcome rows); never shows retired or forgotten entries. */
  recall(scope: MemoryScope, input: { query: string; limit?: number; also?: readonly string[]; modelVisibleOnly?: boolean }): { hits: Array<PersonalMemoryEntryView & { score: number }> } {
    const query = typeof input.query === "string" ? input.query.normalize("NFKC").trim() : "";
    if (query === "" || query.length > 2_000) throw new PersonalMemoryError("invalid_arguments", "query must be 1-2000 characters.");
    const limit = input.limit ?? 6;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RECALL_MAX) throw new PersonalMemoryError("invalid_arguments", `limit must be 1-${RECALL_MAX}.`);
    if (this.#personAbsent(scope)) return { hits: [] };
    const store = this.open(scope);
    return this.#guard(() => {
      const result = new KnowledgeRetriever(store, { sources: "dynamic", unconfirmed: "include", expired: "include", maxResults: limit, now: this.#now,
        // A model gets short excerpts, so long entries must not use up the text budget of the ones ranked after them.
        ...(input.modelVisibleOnly === true ? { modelVisibleOnly: true, evidenceCharacters: MODEL_RECALL_CHARACTERS } : {}) })
        .search(query, { trace: false, ...(input.also === undefined ? {} : { also: input.also }) });
      const hits: Array<PersonalMemoryEntryView & { score: number }> = [];
      for (const hit of result.hits) {
        const entry = store.memory().get(hit.docId);
        if (entry !== null && entry.status === "active") hits.push({ ...entryView(entry, this.#now(), store.memory().usageCounts([entry.candidateId]).get(entry.candidateId)), score: hit.score });
      }
      return { hits };
    });
  }

  /** Edits an active or pending personal memory entry's text with secret, permission, person-scope and CAS revision checks. */
  edit(scope: MemoryScope, candidateId: string, input: { content: string; expectedRevision?: number }): PersonalMemoryReceipt {
    const body = typeof input.content === "string" ? input.content.normalize("NFKC").trim() : "";
    if (body === "" || body.length > REMEMBER_MAX) throw new PersonalMemoryError("invalid_arguments", `content must be 1-${REMEMBER_MAX} characters.`);
    if (secretRules(body, body).length > 0) throw new PersonalMemoryError("secret_detected", "内容像是密钥或令牌，未保存。");
    const decision = decideActivation({
      source: "explicit_remember", scope: "group", proposerRole: "steward", governance: "personal", isOwner: true, body,
    });
    if (decision.outcome === "reject") {
      throw new PersonalMemoryError("permission_statement", "授权、权限或凭证类的内容不会被记住，授权需要在当下明确给出。");
    }
    const resolved = this.locate(scope, candidateId);
    if (resolved.kind === "person" && classifyPersonText(body) === null) {
      throw new PersonalMemoryError("person_scope_refused", "跨 Agent 个人资料只保留关于你本人的非敏感偏好或身份信息；如需修改为仅当前 Agent 的记忆，请删除后在本 Agent 记忆中重新添加。");
    }
    const { store, accountId } = this.#owned(resolved);
    return this.#guard(() => {
      const entry = this.#fetch(store, candidateId);
      this.#checkRevision(entry, input.expectedRevision);
      const title = Array.from(body.replace(/\s+/gu, " ")).slice(0, 60).join("");
      const actor = this.#actor(accountId);
      const now = this.#now();
      if (entry.status === "pending") return this.#receipt(store, store.memory().editPending(candidateId, entry.revision, title, body, actor, now));
      if (entry.status === "active") return this.#receipt(store, store.memory().editActive(candidateId, entry.revision, title, body, actor, now));
      throw new PersonalMemoryError("invalid_state", "这条记忆当前的状态不能编辑。");
    });
  }

  retire(scope: MemoryScope, candidateId: string, expectedRevision?: number): PersonalMemoryReceipt {
    const { store, accountId } = this.#owned(this.locate(scope, candidateId));
    return this.#guard(() => {
      const entry = this.#fetch(store, candidateId);
      this.#checkRevision(entry, expectedRevision);
      // The host's outcome rows are retired by the host; the owner may still retire them (owner is steward).
      return this.#receipt(store, store.memory().retire(candidateId, this.#actor(accountId), this.#now()));
    });
  }

  restore(scope: MemoryScope, candidateId: string): PersonalMemoryReceipt {
    const { store, accountId } = this.#owned(this.locate(scope, candidateId));
    return this.#guard(() => { this.#fetch(store, candidateId); return this.#receipt(store, store.memory().restore(candidateId, this.#actor(accountId), this.#now())); });
  }

  /** Pending -> active by the owner (the `确认沉淀` path); an active observation is promoted to confirmed instead. */
  confirm(scope: MemoryScope, candidateId: string, input: { use?: MemoryUse; expectedRevision?: number } = {}): PersonalMemoryReceipt {
    if (input.use !== undefined && input.use !== "profile" && input.use !== "retrieval") throw new PersonalMemoryError("invalid_arguments", "use must be profile or retrieval.");
    const { store, accountId } = this.#owned(this.locate(scope, candidateId));
    return this.#guard(() => {
      const entry = this.#fetch(store, candidateId);
      this.#checkRevision(entry, input.expectedRevision);
      const memory = store.memory();
      const actor = this.#actor(accountId);
      // Group chat G3: what colleagues said at work lives in the "people I work with" partition and is never a resident instruction.
      if (input.use === "profile" && store.groupMeta().get(candidateId)?.partition === "people") throw new PersonalMemoryError("invalid_state", "关于同事的记忆不能作为常驻指令。");
      // B2: the owner's explicit confirm is a `confirmed` usage signal (no run; one row per memory however often it is confirmed).
      const confirmed = <T>(receipt: T): T => {
        try { memory.recordUsageSignals([{ candidateId, signal: "confirmed" }], "", this.#now()); } catch { /* signals are best effort */ }
        return receipt;
      };
      if (entry.status === "pending") return confirmed(this.#receipt(store, memory.confirm(candidateId, entry.revision, actor, this.#now(), input.use)));
      if (entry.status === "active" && (entry.tier === "observation" || entry.tier === "legacy_auto")) {
        return confirmed(this.#receipt(store, memory.promote(candidateId, actor, input.use, this.#now())));
      }
      throw new PersonalMemoryError("invalid_state", "这条记忆当前不需要确认。");
    });
  }

  /**
   * Irreversible erase of one entry's text (epoch + 1). Owner-forget rule: the lifecycle matrix lets only role `operator` forget,
   * so the owner acts through the store the open proved is theirs (marker names exactly this account, and the Agent or the person
   * scope). A person-layer forget also advances the forget epoch of the account's Agent stores, because their runs were injected
   * with that text and the Runtime host must not reuse a session that carries it.
   */
  forget(scope: MemoryScope, candidateId: string, expectedRevision?: number): { candidateId: string; forgetEpoch: number; forgotten: number } {
    const resolved = this.locate(scope, candidateId);
    const { store, accountId } = this.#owned(resolved);
    return this.#guard(() => {
      const entry = this.#fetch(store, candidateId);
      this.#checkRevision(entry, expectedRevision);
      const result = store.memory().forget(candidateId, this.#actor(accountId), { rebuildJournal: () => store.rebuildDreamJournal() });
      // P2-4: a pending skill draft quotes its source facts; erasing a fact erases the drafts built from it.
      store.memory().dropSkillCandidatesFrom([candidateId, ...result.forgotten]);
      if (resolved.kind === "person") this.#rotateAgentEpochs(accountId);
      return { candidateId, forgetEpoch: result.forgetEpoch, forgotten: result.forgotten.length };
    });
  }

  /** P2-4: pending and adopted skill drafts of one personal (account, Agent) store, newest first. Dismissed and reverted ones are gone. */
  skillCandidates(scope: { accountId: string; agentId: string }): { candidates: SkillCandidateView[] } {
    const store = this.open({ kind: "personal", ...scope });
    const library = this.#skillLibrary?.(scope.accountId) ?? null;
    return this.#guard(() => {
      const memory = store.memory();
      const candidates = memory.skillCandidates().filter((c): c is SkillCandidate & { state: "pending" | "promoted" } => c.state === "pending" || c.state === "promoted")
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((c): SkillCandidateView => ({
          candidateId: c.candidateId, name: c.name, description: c.description, body: c.body,
          sources: c.sourceIds.map(id => memory.get(id)).filter((e): e is MemoryEntry => e !== null && e.status !== "forgotten").map(e => e.shortCode),
          state: c.state, createdAt: c.createdAt, promotedAt: c.promotedAt,
          kind: c.kind, targetSkill: c.targetSkill, reason: c.reason, ...this.#revisionView(library, c),
        }));
      return { candidates };
    });
  }

  #revisionView(library: SkillLibrary | null, c: SkillCandidate): { diff: SkillLineDiff | null; revertible: boolean } {
    if (c.kind !== "revision" || c.targetSkill === null || library === null) return { diff: null, revertible: false };
    try {
      if (c.state === "promoted") {
        const before = c.previousMarkdown === null ? null : splitSkillMarkdown(c.previousMarkdown);
        const current = library.readMarkdown(c.targetSkill);
        const expected = c.previousMarkdown === null ? null : reviseSkillMarkdown(c.previousMarkdown, c.body);
        return { diff: before === null ? null : diffSkillBodies(before.body, c.body), revertible: current !== null && expected !== null && current === expected };
      }
      const current = library.readMarkdown(c.targetSkill);
      const split = current === null ? null : splitSkillMarkdown(current);
      return { diff: split === null ? null : diffSkillBodies(split.body, c.body), revertible: false };
    } catch { return { diff: null, revertible: false }; }
  }

  /**
   * Installs a pending draft into the account's skill library as an uploaded package. It is NOT enabled on any Agent. The text is
   * secret-scanned again here (a draft is plain data in the store). A name that already exists in the library is `invalid_state`.
   */
  promoteSkillCandidate(scope: { accountId: string; agentId: string }, candidateId: string): { name: string; digest: string; level: string; kind: "new" | "revision" } {
    const store = this.open({ kind: "personal", ...scope });
    const library = this.#skillLibrary?.(scope.accountId) ?? null;
    if (library === null) throw new PersonalMemoryError("unavailable", "技能库暂时不可用。");
    return this.#guard(() => {
      const memory = store.memory();
      const draft = this.#pendingDraft(store, candidateId);
      if (draft.kind === "revision") return this.#promoteRevision(store, library, scope.accountId, draft);
      const markdown = skillMarkdown(draft);
      if (skillTextHasSecret(markdown)) throw new PersonalMemoryError("secret_detected", "内容像是密钥或令牌，未保存。");
      const staging = join(library.root, ".staging", `memory-skill-${crypto.randomUUID()}`);
      let entry;
      try {
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        const file = join(staging, "SKILL.md");
        writeFileSync(file, markdown, { mode: 0o600 });
        entry = library.install({ kind: "skill_md", file }, { actor: scope.accountId, origin: "upload:memory-skill-candidate" });
      } catch (error) {
        if (error instanceof SkillLibraryError) {
          throw new PersonalMemoryError(error.code === "skill_exists" ? "invalid_state" : "invalid_arguments",
            error.code === "skill_exists" ? "技能库里已经有同名技能。" : "这份技能草稿不能作为技能安装。");
        }
        throw error;
      } finally { rmSync(staging, { recursive: true, force: true }); }
      memory.setSkillCandidateState(candidateId, "promoted", this.#now());
      return { name: entry.name, digest: entry.digest, level: entry.level, kind: "new" as const };
    });
  }

  dismissSkillCandidate(scope: { accountId: string; agentId: string }, candidateId: string): { candidateId: string; state: "dismissed" } {
    const store = this.open({ kind: "personal", ...scope });
    return this.#guard(() => {
      this.#pendingDraft(store, candidateId);
      store.memory().setSkillCandidateState(candidateId, "dismissed", this.#now());
      return { candidateId, state: "dismissed" as const };
    });
  }

  #pendingDraft(store: WorkspaceStore, candidateId: string): SkillCandidate {
    if (typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) throw new PersonalMemoryError("invalid_arguments", "candidateId is invalid.");
    const draft = store.memory().skillCandidate(candidateId);
    if (draft === null) throw new PersonalMemoryError("not_found", "没有找到这份技能候选。");
    if (draft.state !== "pending") throw new PersonalMemoryError("invalid_state", "这份技能候选已经处理过。");
    return draft;
  }

  // ---- C3 skill revisions ------------------------------------------------------------------------------------------------------

  /**
   * REVISABLE means: the skill is installed in the caller's OWN account library (`SkillLibrary` of `prepareAccountTenant(accountId)`; every
   * writer of that directory acts for the account, so whatever sits there the owner can already replace in the Console) and its name is not
   * a built-in skill's. Platform, plugin and group-shared skills live in other roots and another account's skills in another account's
   * root, so none of them is found here. Returns the installed SKILL.md.
   */
  #revisableMarkdown(library: SkillLibrary, skill: string): string {
    if (builtinSkillIndex().some(item => item.name === skill)) throw new PersonalMemoryError("forbidden", "内置技能不能由对话修订。");
    let markdown: string | null;
    try { markdown = library.readMarkdown(skill); } catch { throw new PersonalMemoryError("unavailable", "技能库暂时不可用。"); }
    if (markdown === null) throw new PersonalMemoryError("not_found", "你的技能库里没有这个技能，只能修订自己技能库里的技能。");
    return markdown;
  }

  /** Builds and checks the revised SKILL.md: frontmatter of the current skill, size, secrets, a real change, and no higher access level. */
  #revisedMarkdown(library: SkillLibrary, skill: string, current: string, body: string, reason: string): string {
    if (Array.from(body).length > SKILL_BODY_MAX) throw new PersonalMemoryError("invalid_arguments", `修订内容太长（最多 ${SKILL_BODY_MAX} 字）。`);
    const split = splitSkillMarkdown(current);
    const revised = reviseSkillMarkdown(current, body);
    if (split === null || revised === null) throw new PersonalMemoryError("invalid_arguments", "body 必须是不含 frontmatter 的 SKILL.md 正文。");
    if (skillTextHasSecret(revised) || skillTextHasSecret(reason)) throw new PersonalMemoryError("secret_detected", "内容像是密钥或令牌，未保存。");
    if (body.trim() === split.body.trim()) throw new PersonalMemoryError("invalid_state", "修订内容与技能现有内容相同。");
    const detect = (text: string) => detectSkillAccess({ frontmatter: {}, body: text, referenceTexts: [], hasScriptsDir: false, execFiles: [] }).level;
    const installed = library.list().find(item => item.name === skill);
    const ceiling = Math.min(skillLevelRank(detect(split.body)), installed === undefined ? 0 : skillLevelRank(installed.access.detected.level));
    if (skillLevelRank(detect(body)) > ceiling) throw new PersonalMemoryError("forbidden", "修订不能提高技能的访问级别（正文新增了写类或发送类工具的引用）。");
    return revised;
  }

  /**
   * C3: stores a pending revision draft of an installed skill; installs nothing. A new proposal replaces the pending one of the same skill.
   * The host builds the frontmatter from the CURRENT skill, so a revision can neither rename the skill nor raise its access level.
   */
  proposeSkillRevision(scope: { accountId: string; agentId: string }, input: { skill: string; reason: string; body: string }):
    { candidateId: string; skill: string; added: number; removed: number; replacedPending: boolean } {
    const store = this.open({ kind: "personal", ...scope });
    const library = this.#skillLibrary?.(scope.accountId) ?? null;
    if (library === null) throw new PersonalMemoryError("unavailable", "技能库暂时不可用。");
    const skill = typeof input.skill === "string" ? input.skill.trim() : "";
    const reason = typeof input.reason === "string" ? Array.from(input.reason.replace(/\s+/gu, " ").trim()) : [];
    if (skill === "" || skill.length > 128 || reason.length === 0 || reason.length > SKILL_REVISION_REASON_MAX || typeof input.body !== "string" || input.body.trim() === "") {
      throw new PersonalMemoryError("invalid_arguments", `需要 skill、reason（最多 ${SKILL_REVISION_REASON_MAX} 字）和非空的 body。`);
    }
    return this.#guard(() => {
      const memory = store.memory();
      const current = this.#revisableMarkdown(library, skill);
      const reasonText = reason.join("");
      this.#revisedMarkdown(library, skill, current, input.body, reasonText);
      const pending = memory.skillCandidates("pending");
      const replaced = pending.filter(c => c.kind === "revision" && c.targetSkill === skill);
      if (pending.length - replaced.length >= SKILL_CANDIDATES_PENDING_MAX) throw new PersonalMemoryError("invalid_state", "待处理的技能草稿已经太多，请先处理一部分。");
      const description = library.list().find(item => item.name === skill)?.description ?? "";
      const row = memory.addSkillRevision({ targetSkill: skill, description, body: input.body.trimEnd(), reason: reasonText, createdAt: this.#now() });
      // The proposing run tells the user itself, so the draft counts as offered and the next run's offer block does not repeat it.
      memory.markSkillCandidatesOffered([row.candidateId]);
      const diff = diffSkillBodies(splitSkillMarkdown(current)!.body, row.body);
      return { candidateId: row.candidateId, skill, added: diff.added, removed: diff.removed, replacedPending: replaced.length > 0 };
    });
  }

  /** Adopts a pending revision: re-validates it, keeps the installed SKILL.md in `previous_markdown`, replaces the skill in the library. */
  #promoteRevision(store: WorkspaceStore, library: SkillLibrary, accountId: string, draft: SkillCandidate): { name: string; digest: string; level: string; kind: "revision" } {
    const skill = draft.targetSkill ?? "";
    const current = this.#revisableMarkdown(library, skill);
    const revised = this.#revisedMarkdown(library, skill, current, draft.body, draft.reason ?? "");
    let entry;
    try { entry = library.replaceMarkdown(skill, revised, { actor: accountId }); }
    catch (error) {
      if (error instanceof SkillLibraryError) throw new PersonalMemoryError("invalid_arguments", "这份修订不能作为技能安装。");
      throw error;
    }
    store.memory().setSkillCandidateState(draft.candidateId, "promoted", this.#now(), current);
    return { name: entry.name, digest: entry.digest, level: entry.level, kind: "revision" };
  }

  /**
   * Puts the replaced SKILL.md back. Only for an adopted revision whose skill still holds exactly the revised text (nobody changed it
   * since); otherwise `invalid_state` with the reason.
   */
  revertSkillRevision(scope: { accountId: string; agentId: string }, candidateId: string): { name: string; digest: string; level: string; state: "reverted" } {
    const store = this.open({ kind: "personal", ...scope });
    const library = this.#skillLibrary?.(scope.accountId) ?? null;
    if (library === null) throw new PersonalMemoryError("unavailable", "技能库暂时不可用。");
    return this.#guard(() => {
      if (typeof candidateId !== "string" || candidateId === "" || candidateId.length > 128) throw new PersonalMemoryError("invalid_arguments", "candidateId is invalid.");
      const memory = store.memory();
      const draft = memory.skillCandidate(candidateId);
      if (draft === null) throw new PersonalMemoryError("not_found", "没有找到这份技能候选。");
      if (draft.kind !== "revision" || draft.state !== "promoted" || draft.targetSkill === null || draft.previousMarkdown === null) {
        throw new PersonalMemoryError("invalid_state", "只有已采纳的技能修订可以回退。");
      }
      let current: string | null;
      try { current = library.readMarkdown(draft.targetSkill); } catch { throw new PersonalMemoryError("unavailable", "技能库暂时不可用。"); }
      if (current === null) throw new PersonalMemoryError("invalid_state", "这个技能已经不在技能库里，无法回退。");
      if (current !== reviseSkillMarkdown(draft.previousMarkdown, draft.body)) {
        throw new PersonalMemoryError("invalid_state", "这个技能在采纳修订之后又被改动过，为避免覆盖后来的改动，不能自动回退。");
      }
      let entry;
      try { entry = library.replaceMarkdown(draft.targetSkill, draft.previousMarkdown, { actor: scope.accountId }); }
      catch (error) {
        if (error instanceof SkillLibraryError) throw new PersonalMemoryError("invalid_arguments", "上一版不能重新安装。");
        throw error;
      }
      memory.setSkillCandidateState(candidateId, "reverted", this.#now());
      return { name: entry.name, digest: entry.digest, level: entry.level, state: "reverted" as const };
    });
  }

  #rotateAgentEpochs(accountId: string): void {
    let stores: Array<PersonalMemoryKey & { installationIds: string[] }> = [];
    try { stores = this.#manager.stores?.() ?? []; } catch { return; }
    for (const key of stores) {
      if (key.accountId !== accountId) continue;
      try { this.#manager.open({ accountId: key.accountId, agentId: key.agentId }).memory().rotateForgetEpoch(this.#now()); } catch { /* best effort per store */ }
    }
  }
}
