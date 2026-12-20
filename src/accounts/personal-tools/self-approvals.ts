/**
 * Owner approval of a capability-widening change an Agent proposed to itself (agent_self.update_config, host_skills.install /
 * enable). A per-task record that lives as long as a parked question (`PARK_TTL_MS`), decided by the owner over
 * POST /api/auth/v1/personal-tasks/:id/approvals/:aid or the Agent API `/changes/:id` with the record's CAS revision.
 *
 * The record freezes what the owner sees AND what is written: the exact patch, the Agent revision it was classified at and the
 * confirm-tier keys. The item list is rendered here from the classifier's items; no model text reaches it.
 *
 * Durable when given a {@link ChangeStore}: every change of a record is written through, the store is loaded when the object is
 * built, and a restart therefore keeps pending Changes decidable and ended ones undoable for their retention. Nothing the owner types
 * into a `fields` input is ever on a record (only the declarations are), so none of it can reach the store. A record that was
 * `approved` when the process went away (apply in flight) is ended `failed` / `interrupted_by_restart` on load: it is never applied
 * again and never left decidable.
 */
import type { UndoGuard } from "../../control/prior-state.ts";
import { createHash, randomUUID } from "node:crypto";
import type { AgentChangeItem } from "../../admin/agent-change.ts";
import { AGENT_REVISION_TOOLS } from "../../control/catalog.ts";
import { ownerFieldsProblem, OWNER_FIELDS_MAX } from "../../control/owner-fields.ts";
import type { ChangeStore } from "./change-store.ts";
import { newMcpConfirmationCode, normalizeMcpConfirmationCode } from "./mcp-approvals.ts";
import { PARK_TTL_MS } from "./park-store.ts";
import { SET_SHARED_INSTRUCTIONS, SHARED_INSTRUCTIONS_FIELD } from "./shared-instructions.ts";
import { StandingApprovals, standingLabel, standingToolKey } from "./standing-approvals.ts";

/** A pending Change waits as long as a parked question does (one number, owned by the park store). */
export const SELF_APPROVAL_TTL_MS = PARK_TTL_MS;
const PER_TASK_MAX = 20;
const TOTAL_MAX = 500;
/** App-origin Changes belong to no run. Their records carry this request id, never a real task id. */
export const APP_CHANGE_REQUEST = "";
/** An app-origin Change that has ended (applied, decided, expired) stays listable and undoable this long. */
export const CHANGE_RETENTION_MS = 24 * 60 * 60_000;
/** A model-origin Change that has ended keeps its receipt (and Undo) this long: as long as the conversation it came from may still be resumed. */
export const MODEL_CHANGE_RETENTION_MS = PARK_TTL_MS;
const retentionOf = (origin: "model" | "app"): number => (origin === "app" ? CHANGE_RETENTION_MS : MODEL_CHANGE_RETENTION_MS);
const APP_PER_USER_MAX = 100;
const TEXT_MAX = 64_000;

export type SelfApprovalKind = "agent_config" | "agent_skills" | "control_tool" | "agent_create" | "agent_delete";
export type SelfApprovalState = "pending" | "approved" | "applied" | "rejected" | "expired" | "stale" | "failed";
export interface SelfApprovalItemView {
  key: string;
  field: string;
  label: string;
  /** What the owner is looking at: add / change a value, remove, or replace a scalar. */
  action: "set" | "add" | "change" | "remove";
  tier: "direct" | "confirm";
  before: string;
  after: string;
}
export interface SelfApprovalView {
  /** Opaque machine name the proposer named for a new Agent; the engine never interprets it. Approving here without `placement: "here"` is refused (`placement_elsewhere`). */
  placement?: string;
  approvalId: string;
  requestId: string;
  kind: SelfApprovalKind;
  state: SelfApprovalState;
  /** CAS revision of this approval, like the DWS approval's. */
  revision: number;
  /** The Agent revision the change was classified against and will be written at. */
  agentRevision: number;
  items: SelfApprovalItemView[];
  createdAt: number;
  expiresAt: number;
  /** Fixed host text once decided or ended; null while pending. */
  outcome: string | null;
  /** Whether the owner may choose "approve & always allow this kind" (design D5). Host-decided. */
  standingEligible: boolean;
  /** The scope a standing approval would cover, when eligible; null otherwise. */
  standingScope: { ownerAccountId: string; agentId: string; tool: string; toolClass: string; label: string } | null;
}
/** A control-plane tool call the owner is asked to confirm; re-run with `ownerConfirmed` on approval. Host-rendered text only. */
export interface FrozenControlCall {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  items: Array<{ key: string; label: string; before: string; after: string }>;
  /** What the owner must supply to approve (design D4): names and host-written labels, never values. */
  fields?: ChangeField[];
  /** Host-only sha256 of the target Agent's instructions and service profile when the proposal was built. */
  definitionFingerprint?: string;
}
/** One input the owner supplies when approving a Change. The value is never part of any record or view. */
export interface ChangeField { name: string; label: string; secret: true; kind?: "file" }
export interface FrozenSelfChange {
  kind: SelfApprovalKind;
  /** Present exactly for kind `control_tool`; such a change needs no classifier items. */
  control?: FrozenControlCall;
  expectedRevision: number;
  patch: Record<string, unknown>;
  items: AgentChangeItem[];
  /** True when this change also installed a skill package in the same call (wording of the DingTalk confirmation only). */
  installed?: boolean;
  /** `agent_create` only: opaque machine name from the proposer. */
  placement?: string;
}
/** What a channel shows the requester for a pending approval. Owner-private: carries the reply code, never part of a view. */
export interface SelfApprovalConfirmation { approvalId: string; kind: SelfApprovalKind; summary: string; code: string; revision: number; expiresAt: number;
  /** True when approving needs values only the app or Console can collect: no door that quotes a reply code may decide it. */
  needsFields: boolean }
interface Record_ extends Omit<SelfApprovalView, "standingEligible" | "standingScope"> {
  code: string;
  summary: string;
  userId: string;
  ownerAccountId: string;
  agentId: string;
  patch: Record<string, unknown>;
  confirmKeys: string[];
  control?: FrozenControlCall;
  fields: ChangeField[];
  origin: ChangeOrigin;
  tool: string;
  tier: "direct" | "confirm";
  digest: string;
  /** Full untruncated `after` per item, only where the item clip hides part of it. */
  texts: Array<string | undefined>;
  failureCode?: string;
  undo?: ChangeUndo;
  undoStale: boolean;
  undoneAt: number | null;
  endedAt: number | null;
}
export type ChangeOrigin = "model" | "app";
/** The Agent revisions an applied Agent definition change produced; what an undo restores. */
export interface AgentRevisionUndo { ownerAccountId: string; agentId: string; before: number; after: number }
/** An existing catalog tool, called with the arguments that put the change back; no other state. Run as the owner when they ask for the undo. */
export interface ToolUndo { tool: string; args: Record<string, unknown>; /** Host-checked before the call: the setting must still hold the value the Change wrote (a setting with no revision of its own). */ guard?: UndoGuard }
export type ChangeUndo = AgentRevisionUndo | ToolUndo;
export const isToolUndo = (undo: ChangeUndo): undo is ToolUndo => "tool" in undo;
/** One Change as the Agent API reports it. Host-written; no secret, URL, token or path. */
export interface ChangeView {
  changeId: string;
  origin: ChangeOrigin;
  runId?: string;
  tool: string;
  summary: string;
  /** `key` and `field` are stable machine names (never a value the owner typed); `label` is host wording for display only. */
  items: Array<{ key: string; field: string; label: string; action: SelfApprovalItemView["action"]; before: string; after: string; text?: string }>;
  /** The Agent this change targets, when there is one; absent for platform tools. */
  agent?: { ownerAccountId: string; agentId: string };
  fields: ChangeField[];
  /** Present when the proposal names a machine: a client that owns other machines acts on it; this engine refuses to create the Agent unless decided with `placement: "here"`. */
  placement?: string;
  tier: "direct" | "confirm";
  state: SelfApprovalState;
  digest: string;
  createdAt: number;
  expiresAt: number;
  undoable: boolean;
  undoneAt: number | null;
  outcome: string | null;
  failure?: { code: string };
  /** Whether the owner may choose "approve & always allow this kind" for this change (design D5). Host-decided, never model text. */
  standingEligible: boolean;
  /** The scope a standing approval would cover, when eligible; null otherwise. */
  standingScope: { ownerAccountId: string; agentId: string; tool: string; toolClass: string; label: string } | null;
}
/** What the apply step needs; never exposed through a view. */
export interface SelfApprovalApply {
  approvalId: string; ownerAccountId: string; agentId: string; expectedRevision: number;
  kind: SelfApprovalKind;
  patch: Record<string, unknown>; confirmKeys: string[];
  control?: FrozenControlCall;
}
/** `fields_required`: a Change with fields is decided only where the owner can supply them. `invalid_fields`: the supplied values do not fit what it asks for. `standing_not_eligible`: `approve_always` on a change whose class may never be standing-approvable. */
export type SelfApprovalErrorCode = "not_found" | "conflict" | "fields_required" | "invalid_fields" | "standing_not_eligible" | "placement_elsewhere";
export class SelfApprovalError extends Error {
  constructor(readonly code: SelfApprovalErrorCode) { super(code); this.name = "SelfApprovalError"; }
}

const LABELS: Record<string, string> = {
  displayName: "显示名称", serviceProfile: "服务简介", instructions: "指令", modelId: "模型", memoryModelId: "记忆模型", backupModelId: "备用模型",
  placement: "放置位置", thinkingEffort: "思考强度", knowloomKbs: "知识库", skills: "技能", mcpServers: "MCP 服务", limits: "额度", pzoneAccess: "P-Zone 访问",
  workspaceDirectories: "工作目录", continuousTask: "持续任务", a2aPublished: "A2A 发布",
};
/** The outcome of an applied model-origin Change decided after its run ended: the write is done, the run was not told. */
const APPLIED_RUN_ENDED = "你已批准，操作已执行；提议它的运行已结束，没有收到通知。";
const INTERRUPTED_OUTCOME = "VoxLoom 重启时这项操作正在执行，结果不确定；请检查配置后再决定是否让 Agent 重新提出。";
const OUTCOMES: Record<Exclude<SelfApprovalState, "pending" | "approved">, string> = {
  applied: "你已批准，操作已执行；配置类变更对之后的运行生效。",
  rejected: "你已拒绝，未做任何修改。",
  expired: "确认已过期，未做任何修改。",
  stale: "Agent 在此期间已被修改，未执行；请让 Agent 重新提出。",
  failed: "批准后执行失败，未做任何修改。",
};
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const VALUE_MAX = 300;
/** A refusing tool's reason as shown in an outcome: control characters removed, bounded. */
const clipReason = (text: string): string => Array.from(text.replace(CONTROL, " ").replace(/\s+/gu, " ").trim()).slice(0, 200).join("");

/** Host rendering of one classifier value. Bounded, control characters removed, never JSON of a secret-shaped object. */
export function renderChangeValue(field: string, value: unknown, max: number = VALUE_MAX): string {
  if (value === null || value === undefined) return "（无）";
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean") text = String(value);
  else if (field === "skills" && typeof value === "object" && typeof (value as { name?: unknown }).name === "string") {
    const ref = value as { name: string; digest?: unknown };
    text = typeof ref.digest === "string" ? `${ref.name} @ ${ref.digest.slice(0, 12)}` : ref.name;
  } else text = JSON.stringify(value) ?? "";
  text = text.replace(CONTROL, " ").trim();
  if (text === "") return "（空）";
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}
export function renderChangeItems(items: readonly AgentChangeItem[]): SelfApprovalItemView[] {
  return items.slice(0, 64).map((item): SelfApprovalItemView => {
    const action = item.key.includes("+:") ? "add" : item.key.includes("~:") ? "change" : item.key.includes("-:") ? "remove" : "set";
    const name = /^[^:]*[+~-]:(.*)$/u.exec(item.key)?.[1];
    return {
      key: item.key.slice(0, 200), field: item.field, label: `${LABELS[item.field] ?? item.field}${name === undefined ? "" : `：${name.replace(CONTROL, " ").slice(0, 80)}`}`,
      action, tier: item.tier, before: renderChangeValue(item.field, item.before), after: renderChangeValue(item.field, item.after),
    };
  });
}

/** The stable field name of a proposal item key: `skills+:pdf` is field `skills`, `audience` is `audience`. */
export const fieldOfKey = (key: string): string => (key.split(":", 1)[0] ?? key).replace(/[+~-]+$/u, "").replace(CONTROL, " ").slice(0, 64);

function renderControlItems(control: FrozenControlCall): SelfApprovalItemView[] {
  const clip = (text: string, max: number): string => Array.from(text.replace(CONTROL, " ").trim()).slice(0, max).join("");
  return control.items.slice(0, 64).map((item): SelfApprovalItemView => ({
    key: clip(item.key, 200), field: fieldOfKey(item.key), label: clip(item.label, 80), action: "change", tier: "confirm",
    before: clip(item.before, VALUE_MAX) || "（无）", after: clip(item.after, VALUE_MAX) || "（无）",
  }));
}

/** The full `after` of an item whose displayed value was clipped (instructions, long lists); undefined when the clip hid nothing. */
function fullChangeTexts(raw: readonly AgentChangeItem[], shown: readonly SelfApprovalItemView[]): Array<string | undefined> {
  return shown.map((item, index) => {
    const source = raw[index];
    if (source === undefined) return undefined;
    const full = renderChangeValue(source.field, source.after, TEXT_MAX);
    // The owner reads standing instructions in full (D3), however short; other values only when the item clip hid part of them.
    return full !== item.after || (source.field === "instructions" && typeof source.after === "string") ? full : undefined;
  });
}
function fullControlTexts(control: FrozenControlCall, shown: readonly SelfApprovalItemView[]): Array<string | undefined> {
  return shown.map((item, index) => {
    const source = control.items[index];
    if (source === undefined) return undefined;
    const full = Array.from(source.after.replace(CONTROL, " ").trim()).slice(0, TEXT_MAX).join("");
    return full !== "" && (full !== item.after || control.tool === SET_SHARED_INSTRUCTIONS && item.key === SHARED_INSTRUCTIONS_FIELD) ? full : undefined;
  });
}

function confirmationOf(record: Record_): SelfApprovalConfirmation {
  let summary = record.summary;
  if (record.control?.tool === SET_SHARED_INSTRUCTIONS) {
    const index = record.items.findIndex(item => item.key === SHARED_INSTRUCTIONS_FIELD);
    if (index >= 0) summary += `\n\n${record.texts[index] ?? record.items[index]!.after}\n\n`;
  }
  return { approvalId: record.approvalId, kind: record.kind, summary, code: record.code, revision: record.revision, expiresAt: record.expiresAt, needsFields: record.fields.length > 0 || record.placement !== undefined };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
/** Stable sha256 of the frozen proposal: what is shown plus what will be written. A decision names it, so it binds to exactly this. */
export function changeDigest(frozen: Record<string, unknown>): string { return createHash("sha256").update(canonical(frozen)).digest("hex"); }

/** Host wording of what the owner is asked to allow; skill names come from the classifier keys, never from model text. */
function summarize(change: FrozenSelfChange, items: readonly SelfApprovalItemView[]): string {
  if (change.kind === "control_tool" && change.control !== undefined) return change.control.summary.replace(CONTROL, " ").slice(0, 300);
  if (change.kind === "agent_create") return `创建 Agent：${typeof change.patch.displayName === "string" ? change.patch.displayName : typeof change.patch.name === "string" ? change.patch.name : ""}`.slice(0, 300);
  if (change.kind === "agent_delete") return `销毁 Agent：${typeof change.patch.ref === "string" ? change.patch.ref : ""}（${typeof change.patch.reason === "string" ? change.patch.reason.slice(0, 120) : ""}）`.slice(0, 300);
  if (change.kind === "agent_skills") {
    const names = items.filter(item => item.field === "skills" && (item.action === "add" || item.action === "change"))
      .map(item => item.label.replace(/^[^：]*：/u, "")).slice(0, 5);
    const list = names.length === 0 ? "技能" : names.join("、");
    return `${change.installed === true ? "安装并启用" : "启用"} skill ${list}`;
  }
  return "修改配置";
}

export class SelfApprovals {
  readonly #records = new Map<string, Record_>();
  readonly #now: () => number;
  readonly #store: ChangeStore | null;
  readonly #standing: StandingApprovals | null;
  #observer: ((userId: string, changeId: string, state: SelfApprovalState) => void) | null = null;
  constructor(now: () => number = Date.now, store: ChangeStore | null = null, standing: StandingApprovals | null = null) {
    this.#now = now; this.#store = store; this.#standing = standing;
    if (store !== null) this.#load(store);
  }

  /**
   * The one observer of a Change entering `pending` or leaving it (account event stream). Called after the record is saved, never
   * throws into the caller, and sees no content: only the owner, the id and the new state.
   */
  observe(observer: ((userId: string, changeId: string, state: SelfApprovalState) => void) | null): void { this.#observer = observer; }
  #announce(record: Record_): void {
    try { this.#observer?.(record.userId, record.approvalId, record.state); } catch { /* an event is a hint, never a failure of the decision */ }
  }

  /** Reads the durable records back, then settles what time and the restart decided: overdue pending end `expired`, in-flight `approved` end `failed`, old ended ones go. */
  #load(store: ChangeStore): void {
    const time = this.#now();
    for (const row of store.load()) {
      let record: Record_;
      try {
        const parsed = JSON.parse(row.recordJson) as Record_ & { texts: Array<string | null | undefined> };
        if (typeof parsed.approvalId !== "string" || parsed.approvalId !== row.approvalId || typeof parsed.userId !== "string") continue;
        record = { ...parsed, texts: (parsed.texts ?? []).map(text => text ?? undefined) };
      } catch { continue; }
      this.#records.set(record.approvalId, record);
      if (record.state === "approved") { this.#end(record, "failed"); record.failureCode = "interrupted_by_restart"; record.outcome = INTERRUPTED_OUTCOME; this.#save(record); }
    }
    this.sweep(time);
  }
  /** Writes a record through. A failed write never throws here (the memory copy stays authoritative for this process); callers that must not lose the write use {@link #saveStrict}. */
  #save(record: Record_): void {
    try { this.#saveStrict(record); } catch { /* the next change of the record writes it again */ }
  }
  #saveStrict(record: Record_): void {
    this.#store?.put({ approvalId: record.approvalId, userId: record.userId, requestId: record.requestId, origin: record.origin, state: record.state,
      createdAt: record.createdAt, expiresAt: record.expiresAt, endedAt: record.endedAt, recordJson: JSON.stringify(record) });
  }

  /** Creates (or returns the identical still-pending) approval. Only confirm-tier items make an approval; others ride along for context. */
  create(input: { userId: string; requestId: string; ownerAccountId: string; agentId: string; change: FrozenSelfChange; origin?: ChangeOrigin; tool?: string }): SelfApprovalView {
    const control = input.change.control;
    if ((input.change.kind === "control_tool") !== (control !== undefined) || (control !== undefined && control.items.length === 0)) throw new SelfApprovalError("conflict");
    const confirmKeys = control !== undefined ? control.items.map(item => item.key) : input.change.items.filter(item => item.tier === "confirm").map(item => item.key);
    if (confirmKeys.length === 0) throw new SelfApprovalError("conflict");
    const origin = input.origin ?? "model";
    const time = this.#now();
    this.#sweep(time);
    const fields: ChangeField[] = (control?.fields ?? []).slice(0, OWNER_FIELDS_MAX).map(field => ({ name: field.name, label: field.label.replace(CONTROL, " ").slice(0, 80), secret: true as const, ...(field.kind === "file" ? { kind: "file" as const } : {}) }));
    // Persisted create proposals may order object fields differently across releases. Compare the frozen
    // JSON content, keeping array order and the stored approval (including its digest) intact.
    const encodePatch = input.change.kind === "agent_create" ? canonical : JSON.stringify;
    const patchJson = encodePatch(input.change.patch);
    for (const record of this.#records.values()) {
      if (record.userId === input.userId && record.requestId === input.requestId && record.state === "pending" && time < record.expiresAt
        && record.agentId === input.agentId && record.agentRevision === input.change.expectedRevision && encodePatch(record.patch) === patchJson
        && JSON.stringify(record.control ?? null) === JSON.stringify(control ?? null) && (record.placement ?? null) === (input.change.placement ?? null)) return this.#view(record);
    }
    // At a cap the oldest ENDED record goes first: a Change still waiting for the owner is only dropped when nothing else can be.
    if (origin === "app") {
      const mine = [...this.#records.values()].filter(record => record.origin === "app" && record.userId === input.userId);
      if (mine.length >= APP_PER_USER_MAX) this.#drop((mine.find(record => record.state !== "pending") ?? mine[0]!).approvalId);
    } else {
      const mine = [...this.#records.values()].filter(record => record.requestId === input.requestId);
      if (mine.length >= PER_TASK_MAX) this.#drop((mine.find(record => record.state !== "pending") ?? mine[0]!).approvalId);
    }
    if (this.#records.size >= TOTAL_MAX) {
      const all = [...this.#records.values()];
      this.#drop((all.find(record => record.state !== "pending") ?? all[0]!).approvalId);
    }
    let code = newMcpConfirmationCode();
    while ([...this.#records.values()].some(record => record.requestId === input.requestId && record.state === "pending" && record.code === code)) code = newMcpConfirmationCode();
    const placement = input.change.kind === "agent_create" && typeof input.change.placement === "string" && input.change.placement !== "" ? input.change.placement.replace(CONTROL, " ").trim().slice(0, 80) : undefined;
    const classified = placement === undefined ? input.change.items : [...input.change.items, { key: "placement", field: "placement", tier: "confirm" as const, before: null, after: placement }];
    const items = control !== undefined ? renderControlItems(control) : renderChangeItems(classified);
    const texts = control !== undefined ? fullControlTexts(control, items) : fullChangeTexts(classified, items);
    const summary = summarize(input.change, items);
    const tool = input.tool ?? (input.change.kind === "control_tool" ? control!.tool : "update_agent");
    const record: Record_ = {
      code, summary,
      approvalId: randomUUID(), requestId: input.requestId, kind: input.change.kind, state: "pending", revision: 1,
      agentRevision: input.change.expectedRevision, items, createdAt: time, expiresAt: time + SELF_APPROVAL_TTL_MS, outcome: null,
      userId: input.userId, ownerAccountId: input.ownerAccountId, agentId: input.agentId, patch: structuredClone(input.change.patch), confirmKeys,
      ...(control === undefined ? {} : { control: structuredClone(control) }),
      ...(placement === undefined ? {} : { placement }),
      fields, origin, tool, tier: "confirm", texts, undoStale: false, undoneAt: null, endedAt: null,
      // The digest covers the frozen arguments and the field declarations; the values are not known yet and never will be stored.
      digest: changeDigest({ kind: input.change.kind, tool, summary, agentId: input.agentId, expectedRevision: input.change.expectedRevision, items, texts, patch: input.change.patch, args: control?.args ?? null, ...(fields.length === 0 ? {} : { fields }), ...(placement === undefined ? {} : { placement }), ...(control?.definitionFingerprint === undefined ? {} : { definitionFingerprint: control.definitionFingerprint }) }),
    };
    this.#records.set(record.approvalId, record);
    // A pending Change that cannot be stored would vanish at the next restart: refuse it now instead.
    try { this.#saveStrict(record); } catch (error) { this.#records.delete(record.approvalId); throw error; }
    this.#announce(record);
    return this.#view(record);
  }

  /**
   * Records a write that was applied at once (direct tier) so it can be listed and, where it has an inverse, undone. App origin: the
   * owner's own click through `/changes`. Model origin: a direct write a model made in an eligible run (`requestId` is that run).
   */
  recordApplied(input: { userId: string; kind: SelfApprovalKind; tool: string; summary: string; ownerAccountId: string; agentId: string; items?: readonly AgentChangeItem[]; undo?: ChangeUndo;
    origin?: ChangeOrigin; requestId?: string; display?: ReadonlyArray<{ key?: string; label: string; before: string; after: string }> }): ChangeView {
    const time = this.#now();
    this.#sweep(time);
    const origin = input.origin ?? "app";
    const requestId = origin === "app" ? APP_CHANGE_REQUEST : input.requestId ?? "";
    if (origin === "model" && requestId === APP_CHANGE_REQUEST) throw new SelfApprovalError("conflict");
    if (origin === "app") {
      const mine = [...this.#records.values()].filter(record => record.origin === "app" && record.userId === input.userId);
      if (mine.length >= APP_PER_USER_MAX) this.#drop((mine.find(record => record.state !== "pending") ?? mine[0]!).approvalId);
    } else {
      const mine = [...this.#records.values()].filter(record => record.requestId === requestId);
      if (mine.length >= PER_TASK_MAX) this.#drop((mine.find(record => record.state !== "pending") ?? mine[0]!).approvalId);
    }
    const classified = input.items ?? [];
    const items = [...renderChangeItems(classified), ...(input.display ?? []).slice(0, 16).map((item): SelfApprovalItemView => ({
      key: (item.key ?? item.label).slice(0, 200), field: item.key === undefined ? "display" : fieldOfKey(item.key), label: item.label.replace(CONTROL, " ").slice(0, 80), action: "change", tier: "direct",
      before: item.before.replace(CONTROL, " ").slice(0, VALUE_MAX), after: item.after.replace(CONTROL, " ").slice(0, VALUE_MAX),
    }))];
    const texts = [...fullChangeTexts(classified, items.slice(0, classified.length)), ...items.slice(classified.length).map(() => undefined)];
    const summary = input.summary.replace(CONTROL, " ").slice(0, 300);
    const revisionBefore = input.undo !== undefined && !isToolUndo(input.undo) ? input.undo.before : 0;
    const record: Record_ = {
      code: "", summary, approvalId: randomUUID(), requestId, kind: input.kind, state: "applied", revision: 1,
      agentRevision: revisionBefore, items, createdAt: time, expiresAt: time + retentionOf(origin), outcome: OUTCOMES.applied,
      userId: input.userId, ownerAccountId: input.ownerAccountId, agentId: input.agentId, patch: {}, confirmKeys: [],
      fields: [], origin, tool: input.tool, tier: "direct", texts, undoStale: false, undoneAt: null, endedAt: time,
      ...(input.undo === undefined ? {} : { undo: structuredClone(input.undo) }),
      digest: changeDigest({ kind: input.kind, tool: input.tool, summary, agentId: input.agentId, expectedRevision: revisionBefore, items, texts, patch: {}, args: null }),
    };
    this.#records.set(record.approvalId, record);
    this.#save(record);
    return this.#changeView(record);
  }

  /** One of this owner's Changes by id (either origin); another owner's reads as absent. */
  change(userId: string, changeId: string): ChangeView | null {
    const record = this.#records.get(changeId);
    if (record === undefined || record.userId !== userId) return null;
    this.#sweep(this.#now());
    if (!this.#records.has(changeId)) return null;
    this.#expire(record, this.#now());
    return this.#changeView(record);
  }

  /** The owner's Changes, newest first, optionally of one state. */
  changes(userId: string, filter: { state?: SelfApprovalState; limit?: number } = {}): ChangeView[] {
    const time = this.#now();
    this.#sweep(time);
    const out: ChangeView[] = [];
    for (const record of [...this.#records.values()].reverse()) {
      if (record.userId !== userId) continue;
      this.#expire(record, time);
      if (filter.state !== undefined && record.state !== filter.state) continue;
      out.push(this.#changeView(record));
      if (filter.limit !== undefined && out.length >= filter.limit) break;
    }
    return out;
  }

  /** The Changes a run's model proposed, oldest first. */
  changesOfRun(userId: string, requestId: string): ChangeView[] {
    const time = this.#now();
    return [...this.#records.values()].filter(record => record.userId === userId && record.requestId === requestId && requestId !== APP_CHANGE_REQUEST)
      .map(record => { this.#expire(record, time); return this.#changeView(record); });
  }

  /** Whether approving this approval needs owner-supplied values (decidable only through `/changes/:id`). */
  needsFields(userId: string, requestId: string, approvalId: string): boolean {
    const record = this.#records.get(approvalId);
    return record !== undefined && record.userId === userId && record.requestId === requestId && record.fields.length > 0;
  }

  /** What an owner decision needs about a Change: the id of the record's run (or the app sentinel) and its current CAS revision. */
  decisionTarget(userId: string, changeId: string): { requestId: string; revision: number; origin: ChangeOrigin; ownerAccountId: string } | null {
    const record = this.#records.get(changeId);
    if (record === undefined || record.userId !== userId) return null;
    return { requestId: record.requestId, revision: record.revision, origin: record.origin, ownerAccountId: record.ownerAccountId };
  }

  undoOf(userId: string, changeId: string): { undo: ChangeUndo; usable: boolean } | null {
    const record = this.#records.get(changeId);
    if (record === undefined || record.userId !== userId || record.undo === undefined) return null;
    return { undo: structuredClone(record.undo), usable: record.state === "applied" && !record.undoStale && record.undoneAt === null };
  }
  /** The target moved: this Change can never be undone. */
  markUndoStale(changeId: string): void { const record = this.#records.get(changeId); if (record !== undefined && !record.undoStale) { record.undoStale = true; this.#save(record); } }
  markUndone(changeId: string): void { const record = this.#records.get(changeId); if (record !== undefined && record.undoneAt === null) { record.undoneAt = this.#now(); this.#save(record); } }

  /** Whether `approvalId` is a self-change approval of this owner and task (a different task or owner reads as absent). */
  has(userId: string, requestId: string, approvalId: string): boolean {
    const record = this.#records.get(approvalId);
    return record !== undefined && record.userId === userId && record.requestId === requestId;
  }

  /** The account whose Agent an approval would write (the run's Agent owner, or the chat principal for voxloom_admin). */
  ownerOf(userId: string, requestId: string, approvalId: string): string | null {
    const record = this.#records.get(approvalId);
    return record !== undefined && record.userId === userId && record.requestId === requestId ? record.ownerAccountId : null;
  }

  list(userId: string, requestId: string): SelfApprovalView[] {
    const time = this.#now();
    // A run's direct-write receipts are Changes (changesOfRun), not approvals: older clients that read `selfApprovals` never see them.
    return [...this.#records.values()].filter(record => record.userId === userId && record.requestId === requestId && record.tier === "confirm")
      .map(record => { this.#expire(record, time); return this.#view(record); });
  }

  /** The oldest still-pending approval of this task, with the code the requester quotes in the conversation. */
  firstPending(userId: string, requestId: string): SelfApprovalConfirmation | null {
    const time = this.#now();
    for (const record of this.#records.values()) {
      if (record.userId !== userId || record.requestId !== requestId) continue;
      this.#expire(record, time);
      if (record.state === "pending") return confirmationOf(record);
    }
    return null;
  }

  /** Matches a conversation reply to a pending approval of this user's task by code; null when none has it. */
  findPendingByCode(userId: string, requestId: string, code: string): SelfApprovalConfirmation | null {
    const normalized = normalizeMcpConfirmationCode(code);
    if (normalized === null) return null;
    const time = this.#now();
    for (const record of this.#records.values()) {
      if (record.userId !== userId || record.requestId !== requestId || record.code !== normalized) continue;
      this.#expire(record, time);
      if (record.state === "pending") return confirmationOf(record);
    }
    return null;
  }

  stateOf(approvalId: string): SelfApprovalState | null { return this.#records.get(approvalId)?.state ?? null; }

  hasPending(requestId: string): boolean {
    const time = this.#now();
    for (const record of this.#records.values()) {
      if (record.requestId !== requestId) continue;
      this.#expire(record, time);
      if (record.state === "pending") return true;
    }
    return false;
  }

  /**
   * The owner's decision. Throws `conflict` unless the record is pending, unexpired and `expectedRevision` is its current CAS
   * revision. Approve returns what to write (the record is then `approved` until {@link finish}); reject ends it.
   */
  decide(userId: string, requestId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject" | "approve_always", supplied?: Record<string, string>, placement?: "here"): SelfApprovalApply | null {
    const record = this.#records.get(approvalId);
    if (record === undefined || record.userId !== userId || record.requestId !== requestId) throw new SelfApprovalError("not_found");
    this.#expire(record, this.#now());
    if (record.state !== "pending" || record.revision !== expectedRevision) throw new SelfApprovalError("conflict");
    // A proposal placed on another machine is never created here by a plain approval: the client that owns the other machines rejects it
    // here and creates it there, or decides again with the explicit override.
    if (record.placement !== undefined && decision !== "reject" && placement !== "here") throw new SelfApprovalError("placement_elsewhere");
    // "approve_always" is only offered for low-risk, Agent-scoped classes; anything else keeps its one-off card.
    if (decision === "approve_always" && !this.#standingEligible(record)) throw new SelfApprovalError("standing_not_eligible");
    // The values are checked here and dropped: the record keeps only what the owner was asked for. A Change with fields cannot be approved
    // by any door that does not carry them (run approvals, chat reply codes, the Workbench card, the Console task page).
    if (supplied !== undefined && (decision === "reject" || record.fields.length === 0)) throw new SelfApprovalError("invalid_fields");
    if (decision !== "reject" && record.fields.length > 0) {
      if (supplied === undefined) throw new SelfApprovalError("fields_required");
      if (ownerFieldsProblem(record.fields, supplied) !== null) throw new SelfApprovalError("invalid_fields");
    }
    // The approval is written BEFORE anything is applied: a restart mid-apply finds `approved` (ended failed on load), never a decidable record.
    const before = { state: record.state, revision: record.revision, outcome: record.outcome, endedAt: record.endedAt, expiresAt: record.expiresAt };
    record.revision += 1;
    if (decision === "reject") this.#end(record, "rejected"); else record.state = "approved";
    try { this.#saveStrict(record); } catch { Object.assign(record, before); throw new SelfApprovalError("conflict"); }
    this.#announce(record);
    if (decision === "reject") return null;
    // The standing grant is created from the frozen record (host scope), never from model text, and references this decision for audit.
    if (decision === "approve_always" && this.#standing !== null) {
      this.#standing.create({ userId, ownerAccountId: record.ownerAccountId, agentId: record.agentId, tool: standingToolKey(record.tool), sourceApprovalId: approvalId });
    }
    return { approvalId, ownerAccountId: record.ownerAccountId, agentId: record.agentId, expectedRevision: record.agentRevision, kind: record.kind,
      patch: structuredClone(record.patch), confirmKeys: [...record.confirmKeys], ...(record.control === undefined ? {} : { control: structuredClone(record.control) }) };
  }

  /** Whether this record's class may be standing-approvable: an eligible tool AND a concrete Agent (platform-wide tools never are). */
  #standingEligible(record: Record_): boolean {
    return record.agentId !== "" && StandingApprovals.eligible(standingToolKey(record.tool));
  }

  /**
   * `runEnded`: the run that proposed this Change was gone when it was decided, so the outcome says it was not told.
   * `failureMessage`: the refusing tool's own reason (host text), shown with the failed outcome instead of a bare code.
   */
  finish(approvalId: string, state: "applied" | "stale" | "failed", detail: { revision?: number; failureCode?: string; failureMessage?: string; runEnded?: boolean } = {}): void {
    const record = this.#records.get(approvalId);
    if (record === undefined || record.state !== "approved") return;
    this.#end(record, state);
    if (state === "stale" && record.control?.tool === SET_SHARED_INSTRUCTIONS) record.outcome = "账户共享指令已更新，请读取当前版本后重新提出变更。";
    if (state === "applied" && detail.runEnded === true) record.outcome = APPLIED_RUN_ENDED;
    if (state === "failed" && detail.failureCode !== undefined && /^[a-z0-9_]{1,64}$/u.test(detail.failureCode)) record.failureCode = detail.failureCode;
    if (state === "failed" && detail.failureMessage !== undefined && clipReason(detail.failureMessage) !== "") record.outcome = `${OUTCOMES.failed}原因：${clipReason(detail.failureMessage)}`;
    // Only an Agent definition write has an inverse: the revision before is the one the approval was frozen at.
    // An approved control call that edits the Agent definition (attaching skills) is undone the same way.
    const revisionTool = record.kind === "control_tool" && record.control !== undefined && AGENT_REVISION_TOOLS.has(record.control.tool);
    if (state === "applied" && (record.kind === "agent_config" || revisionTool) && detail.revision !== undefined && record.agentId !== "") {
      record.undo = { ownerAccountId: record.ownerAccountId, agentId: record.agentId, before: record.agentRevision, after: detail.revision };
    }
    this.#save(record);
    this.#announce(record);
  }

  /** Ends every open approval of a task (cancelled / revoked): nothing is written. */
  expireTask(requestId: string): void {
    for (const record of this.#records.values()) if (record.requestId === requestId && record.state === "pending") { this.#end(record, "expired"); this.#save(record); this.#announce(record); }
  }
  /** Pending model-origin Changes and the runs they belong to (for the service's check that the run's request still exists). */
  pendingRuns(): Array<{ userId: string; requestId: string }> {
    const seen = new Map<string, { userId: string; requestId: string }>();
    for (const record of this.#records.values()) if (record.origin === "model" && record.state === "pending") seen.set(`${record.userId}\u0000${record.requestId}`, { userId: record.userId, requestId: record.requestId });
    return [...seen.values()];
  }
  /**
   * The periodic pass: pending Changes past their expiry end `expired` (nothing is applied), ended ones past their retention are forgotten.
   * Returns how many Changes expired.
   */
  sweep(time: number = this.#now()): number {
    let expired = 0;
    for (const record of [...this.#records.values()]) {
      if (record.state === "pending" && time >= record.expiresAt) { this.#end(record, "expired"); this.#save(record); this.#announce(record); expired += 1; }
      else if (record.endedAt !== null && time >= record.endedAt + retentionOf(record.origin)) this.#drop(record.approvalId);
    }
    return expired;
  }

  #expire(record: Record_, time: number): void { if (record.state === "pending" && time >= record.expiresAt) { this.#end(record, "expired"); this.#save(record); this.#announce(record); } }
  #end(record: Record_, state: Exclude<SelfApprovalState, "pending" | "approved">): void {
    record.state = state; record.outcome = OUTCOMES[state]; record.endedAt = this.#now();
    // An app-origin Change that ended is listed for the retention window, counted from its end.
    if (record.origin === "app") record.expiresAt = Math.max(record.expiresAt, record.endedAt + CHANGE_RETENTION_MS);
  }
  /** Forgets ended Changes past their retention (24 h app origin, `MODEL_CHANGE_RETENTION_MS` model origin). Pending ones are left to {@link sweep} and the lazy expiry. */
  #sweep(time: number): void {
    for (const record of [...this.#records.values()]) if (record.endedAt !== null && time >= record.endedAt + retentionOf(record.origin)) this.#drop(record.approvalId);
  }
  #changeView(record: Record_): ChangeView {
    return {
      changeId: record.approvalId, origin: record.origin, ...(record.origin === "model" ? { runId: record.requestId } : {}), tool: record.tool, summary: record.summary,
      ...(record.agentId === "" ? {} : { agent: { ownerAccountId: record.ownerAccountId, agentId: record.agentId } }),
      items: record.items.map((item, index) => ({ key: item.key, field: item.field, label: item.label, action: item.action, before: item.before, after: item.after, ...(record.texts[index] === undefined ? {} : { text: record.texts[index]! }) })),
      fields: record.fields.map(field => ({ ...field })), ...(record.placement === undefined ? {} : { placement: record.placement }), tier: record.tier, state: record.state, digest: record.digest, createdAt: record.createdAt, expiresAt: record.expiresAt,
      undoable: record.undo !== undefined && record.state === "applied" && !record.undoStale && record.undoneAt === null,
      undoneAt: record.undoneAt, outcome: record.outcome, ...(record.failureCode === undefined ? {} : { failure: { code: record.failureCode } }),
      standingEligible: this.#standingEligible(record),
      standingScope: this.#standingEligible(record)
        ? { ownerAccountId: record.ownerAccountId, agentId: record.agentId, tool: standingToolKey(record.tool), toolClass: standingToolKey(record.tool), label: standingLabel(standingToolKey(record.tool)) }
        : null,
    };
  }
  #drop(approvalId: string): void {
    this.#records.delete(approvalId);
    try { this.#store?.remove(approvalId); } catch { /* a stale row is dropped by the next sweep after load */ }
  }
  #view(record: Record_): SelfApprovalView {
    return { approvalId: record.approvalId, requestId: record.requestId, kind: record.kind, state: record.state, revision: record.revision,
      ...(record.placement === undefined ? {} : { placement: record.placement }),
      agentRevision: record.agentRevision, items: record.items.map((item, index) => ({ ...item,
        ...(record.control?.tool === SET_SHARED_INSTRUCTIONS && item.key === SHARED_INSTRUCTIONS_FIELD && record.texts[index] !== undefined ? { after: record.texts[index]! } : {}),
      })), createdAt: record.createdAt, expiresAt: record.expiresAt, outcome: record.outcome,
      standingEligible: this.#standingEligible(record),
      standingScope: this.#standingEligible(record)
        ? { ownerAccountId: record.ownerAccountId, agentId: record.agentId, tool: standingToolKey(record.tool), toolClass: standingToolKey(record.tool), label: standingLabel(standingToolKey(record.tool)) }
        : null };
  }
}
