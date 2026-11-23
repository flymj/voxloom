/**
 * Standing approvals: the owner's "approve & always allow this kind" decision (design D5). A standing approval lets future calls of one
 * tool, by one Agent of one owner account, apply without a fresh confirmation card. It is consulted by the confirm tier BEFORE a change is
 * parked, and it is created only by an explicit owner decision on a concrete card (`approve_always`), never by a model.
 *
 * Scoping is the security boundary: per owner account AND per Agent AND per tool, never account-wide by default. Only low-risk, reversible
 * classes are eligible ({@link STANDING_ELIGIBLE_TOOLS}); irreversible or authority-widening tools (delete_agent, forget_memory,
 * remove_library_skill, revoke_a2a_invite, connect_account, publish/audience widening, MCP credential changes) are never eligible and keep
 * their one-off card. A standing approval carries no arguments and no secret: each auto-applied call is still frozen, digested and receipted
 * exactly like a manually approved one, so it stays reviewable and undoable where the operation has an inverse.
 */
import { randomUUID } from "node:crypto";
import type { StandingRow, StandingStore } from "./standing-store.ts";
import type { FrozenSelfChange } from "./self-approvals.ts";

/** Tools whose changes are low-risk and reversible enough to be standing-approvable. Everything else keeps a one-off card. */
export const STANDING_ELIGIBLE_TOOLS: ReadonlySet<string> = new Set([
  "remember", "memory_note", "retire_memory", "restore_memory",
  "create_schedule", "update_config", "update_agent",
]);

/** The standing scope key of a tool name: the chat admin namespace names the same control tool (`voxloom_admin.update_agent`). */
export function standingToolKey(tool: string): string {
  return tool.startsWith("voxloom_admin.") ? tool.slice("voxloom_admin.".length) : tool;
}

/**
 * Agent-definition fields whose confirm-tier change is low-risk enough to auto-apply under a standing approval: model switches and the
 * reasoning budget, plus the direct-tier identity fields. Instructions, capability grants (skills, mcpServers, knowloomKbs, pzoneAccess),
 * limits and autonomy settings always keep their one-off card — a standing approval never widens the Agent's authority.
 */
export const STANDING_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "displayName", "serviceProfile", "modelId", "memoryModelId", "backupModelId", "thinkingEffort",
]);

/** Whether an Agent-definition patch's classified items are all low-risk enough to auto-apply (see {@link STANDING_CONFIG_FIELDS}). */
export function standingConfigAutoAppliable(items: ReadonlyArray<{ field: string; tier: string }>): boolean {
  return items.every(item => item.tier !== "confirm" || STANDING_CONFIG_FIELDS.has(item.field));
}

/**
 * Whether a frozen change may be auto-applied under a matching standing approval: an eligible tool, a concrete Agent, never a change
 * that collects owner-supplied fields (a secret can never ride a standing grant), and for an Agent-definition patch only the low-risk
 * fields above. The caller still checks the scope match and the owner's identity; this is the shape guard, fail closed.
 */
export function standingAutoAppliable(tool: string, agentId: string, change: FrozenSelfChange): boolean {
  if (agentId === "" || !StandingApprovals.eligible(standingToolKey(tool))) return false;
  if (change.kind !== "agent_config" && change.kind !== "control_tool") return false;
  if ((change.control?.fields ?? []).length > 0) return false;
  if (change.kind === "agent_config") return standingConfigAutoAppliable(change.items);
  return true;
}

/** Host wording of a standing scope; never model text. */
const TOOL_LABELS: Readonly<Record<string, string>> = {
  remember: "记住一条记忆", memory_note: "记住一条记忆", retire_memory: "停用一条记忆", restore_memory: "恢复一条记忆",
  create_schedule: "创建定时任务", update_config: "修改自身配置", update_agent: "修改 Agent 配置",
};
/** The host-written label of a tool's standing scope (for cards and Settings). */
export const standingLabel = (tool: string): string => TOOL_LABELS[tool] ?? tool;

export interface StandingApprovalView {
  standingId: string;
  ownerAccountId: string;
  agentId: string;
  tool: string;
  /** Host-written scope label for the card / Settings list. */
  label: string;
  createdAt: number;
  /** null = no expiry; otherwise the epoch ms after which it no longer auto-approves. */
  expiresAt: number | null;
  revokedAt: number | null;
  /** The concrete Change whose `approve_always` decision created this standing approval (audit trail). */
  sourceApprovalId: string | null;
}

interface Record_ extends StandingApprovalView { userId: string }

export class StandingApprovals {
  readonly #records = new Map<string, Record_>();
  readonly #now: () => number;
  readonly #store: StandingStore | null;
  constructor(now: () => number = Date.now, store: StandingStore | null = null) {
    this.#now = now; this.#store = store;
    if (store !== null) this.#load(store);
  }

  #load(store: StandingStore): void {
    for (const row of store.load()) {
      try {
        const parsed = JSON.parse(row.recordJson) as Record_;
        if (typeof parsed.standingId !== "string" || parsed.standingId !== row.standingId || typeof parsed.userId !== "string") continue;
        this.#records.set(parsed.standingId, parsed);
      } catch { /* a row of another shape is skipped */ }
    }
  }
  #save(record: Record_): void {
    try {
      this.#store?.put({ standingId: record.standingId, userId: record.userId, ownerAccountId: record.ownerAccountId, agentId: record.agentId,
        tool: record.tool, createdAt: record.createdAt, expiresAt: record.expiresAt, revokedAt: record.revokedAt, recordJson: JSON.stringify(record) });
    } catch { /* the memory copy stays authoritative for this process */ }
  }

  /** Whether a tool may ever be standing-approved. The card uses this to offer (or hide) the third action. */
  static eligible(tool: string): boolean { return STANDING_ELIGIBLE_TOOLS.has(tool); }

  /** Creates the standing approval for a scope, or returns the identical still-active one (idempotent per scope). */
  create(input: { userId: string; ownerAccountId: string; agentId: string; tool: string; sourceApprovalId?: string | null; ttlMs?: number | null }): StandingApprovalView {
    if (!StandingApprovals.eligible(input.tool)) throw new Error("standing_not_eligible");
    const time = this.#now();
    const existing = this.#match(input.userId, input.ownerAccountId, input.agentId, input.tool, time);
    if (existing !== null) return this.#view(existing);
    const record: Record_ = {
      standingId: randomUUID(), userId: input.userId, ownerAccountId: input.ownerAccountId, agentId: input.agentId, tool: input.tool,
      label: TOOL_LABELS[input.tool] ?? input.tool, createdAt: time,
      expiresAt: input.ttlMs === undefined || input.ttlMs === null ? null : time + input.ttlMs,
      revokedAt: null, sourceApprovalId: input.sourceApprovalId ?? null,
    };
    this.#records.set(record.standingId, record);
    this.#save(record);
    return this.#view(record);
  }

  /** The owner's standing approvals, newest first, active and revoked (Settings lists both). */
  list(userId: string): StandingApprovalView[] {
    return [...this.#records.values()].filter(record => record.userId === userId).reverse().map(record => this.#view(record));
  }

  /** The active standing approval for a scope, or null. Revoked / expired never match. */
  matches(userId: string, ownerAccountId: string, agentId: string, tool: string): StandingApprovalView | null {
    const record = this.#match(userId, ownerAccountId, agentId, tool, this.#now());
    return record === null ? null : this.#view(record);
  }

  /** Revocation takes effect immediately for future calls; already-applied changes keep their receipts. */
  revoke(userId: string, standingId: string): boolean {
    const record = this.#records.get(standingId);
    if (record === undefined || record.userId !== userId || record.revokedAt !== null) return false;
    record.revokedAt = this.#now();
    this.#save(record);
    return true;
  }

  /** Sets or clears the expiry (null = no expiry). Only the owner, only an active approval. */
  setExpiry(userId: string, standingId: string, expiresAt: number | null): boolean {
    const record = this.#records.get(standingId);
    if (record === undefined || record.userId !== userId || record.revokedAt !== null) return false;
    record.expiresAt = expiresAt;
    this.#save(record);
    return true;
  }

  #match(userId: string, ownerAccountId: string, agentId: string, tool: string, time: number): Record_ | null {
    for (const record of this.#records.values()) {
      if (record.userId !== userId || record.ownerAccountId !== ownerAccountId || record.agentId !== agentId || record.tool !== tool) continue;
      if (record.revokedAt !== null) continue;
      if (record.expiresAt !== null && time >= record.expiresAt) continue;
      return record;
    }
    return null;
  }
  #view(record: Record_): StandingApprovalView {
    return { standingId: record.standingId, ownerAccountId: record.ownerAccountId, agentId: record.agentId, tool: record.tool, label: record.label,
      createdAt: record.createdAt, expiresAt: record.expiresAt, revokedAt: record.revokedAt, sourceApprovalId: record.sourceApprovalId };
  }
}

// ---------------------------------------------------------------- canonical boundary (the Flybots contract, design D5)

/** The eligible classes in stable order: the enum `set_standing_approval` offers as `toolClass` at the boundary. */
export const STANDING_TOOL_CLASSES: readonly string[] = [...STANDING_ELIGIBLE_TOOLS];

/** The three standing control tools the owner's app reaches through the generic catalog-invoke door (`POST /changes`). */
export const STANDING_CONTROL_TOOLS: ReadonlySet<string> = new Set(["list_standing_approvals", "set_standing_approval", "revoke_standing_approval"]);

/**
 * The canonical standing-approval view both owner doors emit (the Flybots Settings contract): `approvalId` is the internal
 * standingId and `toolClass` the internal tool key. The internal record keeps its own names; only the boundary maps.
 */
export interface CanonicalStandingApprovalView {
  approvalId: string;
  ownerAccountId: string;
  agentId: string;
  /** Display name of the grant's Agent when the host can read it; null otherwise. Never authority. */
  agentName: string | null;
  toolClass: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  sourceApprovalId: string | null;
}
export function canonicalStandingView(view: StandingApprovalView, agentName: string | null = null): CanonicalStandingApprovalView {
  return { approvalId: view.standingId, ownerAccountId: view.ownerAccountId, agentId: view.agentId, agentName,
    toolClass: view.tool, label: view.label, createdAt: view.createdAt, expiresAt: view.expiresAt,
    revokedAt: view.revokedAt, sourceApprovalId: view.sourceApprovalId };
}

/** The parsed canonical `set_standing_approval` arguments, mapped to the internal grant input. */
export type StandingSetParse =
  | { ok: true; agentId: string; tool: string; ttlMs?: number | null }
  | { ok: false; code: "invalid_arguments" | "forbidden"; message: string };

/**
 * Parses the canonical `set_standing_approval` arguments ({ownerAccountId?, agentId, toolClass, ttlSeconds?}) into the internal
 * {agentId, tool, ttlMs} input: toolClass is the internal tool key, ttlSeconds x1000 is ttlMs (null clears the expiry, omitted keeps it).
 * Fail closed: ownerAccountId, when present, must be the principal's own account; only eligible classes pass; nothing else is accepted.
 */
export function parseStandingSetArgs(args: Record<string, unknown>, userId: string): StandingSetParse {
  const unknown = Object.keys(args).find(key => key !== "ownerAccountId" && key !== "agentId" && key !== "toolClass" && key !== "ttlSeconds");
  if (unknown !== undefined) return { ok: false, code: "invalid_arguments", message: `${unknown.slice(0, 40)} is not a set_standing_approval argument.` };
  if (args.ownerAccountId !== undefined) {
    if (typeof args.ownerAccountId !== "string" || args.ownerAccountId.length < 1 || args.ownerAccountId.length > 128) {
      return { ok: false, code: "invalid_arguments", message: "ownerAccountId must be a string of 1-128 characters." };
    }
    if (args.ownerAccountId !== userId) return { ok: false, code: "forbidden", message: "A standing approval can only be created for your own account." };
  }
  const agentId = args.agentId;
  if (typeof agentId !== "string" || agentId.length < 1 || agentId.length > 200) return { ok: false, code: "invalid_arguments", message: "agentId must be a string of 1-200 characters." };
  const toolClass = args.toolClass;
  if (typeof toolClass !== "string" || toolClass.length < 1 || toolClass.length > 128) return { ok: false, code: "invalid_arguments", message: "toolClass must be a string of 1-128 characters." };
  const tool = standingToolKey(toolClass);
  if (!StandingApprovals.eligible(tool)) return { ok: false, code: "invalid_arguments", message: "toolClass is not standing-eligible; only low-risk reversible classes are." };
  let ttlMs: number | null | undefined;
  if (args.ttlSeconds !== undefined) {
    if (args.ttlSeconds === null) ttlMs = null;
    else if (typeof args.ttlSeconds !== "number" || !Number.isSafeInteger(args.ttlSeconds) || args.ttlSeconds < 1 || !Number.isSafeInteger(args.ttlSeconds * 1000)) {
      return { ok: false, code: "invalid_arguments", message: "ttlSeconds must be a positive integer (of seconds) or null." };
    } else ttlMs = args.ttlSeconds * 1000;
  }
  return { ok: true, agentId, tool, ...(ttlMs === undefined ? {} : { ttlMs }) };
}