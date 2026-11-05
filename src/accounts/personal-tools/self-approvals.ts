/**
 * Owner approval of a capability-widening change an Agent proposed to itself (agent_self.update_config, host_skills.install /
 * enable). Same shape as the DWS write approval: a per-task record with a 10 minute TTL, decided by the owner over
 * POST /api/auth/v1/personal-tasks/:id/approvals/:aid with the record's CAS revision.
 *
 * The record freezes what the owner sees AND what is written: the exact patch, the Agent revision it was classified at and the
 * confirm-tier keys. The item list is rendered here from the classifier's items; no model text reaches it. In memory only,
 * like a held DWS approval: a restart drops it and nothing is written.
 */
import { randomUUID } from "node:crypto";
import type { AgentChangeItem } from "../../admin/agent-change.ts";
import { newMcpConfirmationCode, normalizeMcpConfirmationCode } from "./mcp-approvals.ts";

export const SELF_APPROVAL_TTL_MS = 600_000;
const PER_TASK_MAX = 20;
const TOTAL_MAX = 500;

export type SelfApprovalKind = "agent_config" | "agent_skills" | "control_tool";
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
}
/** A control-plane tool call the owner is asked to confirm; re-run with `ownerConfirmed` on approval. Host-rendered text only. */
export interface FrozenControlCall {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  items: Array<{ key: string; label: string; before: string; after: string }>;
}
export interface FrozenSelfChange {
  kind: SelfApprovalKind;
  /** Present exactly for kind `control_tool`; such a change needs no classifier items. */
  control?: FrozenControlCall;
  expectedRevision: number;
  patch: Record<string, unknown>;
  items: AgentChangeItem[];
  /** True when this change also installed a skill package in the same call (wording of the DingTalk confirmation only). */
  installed?: boolean;
}
/** What a channel shows the requester for a pending approval. Owner-private: carries the reply code, never part of a view. */
export interface SelfApprovalConfirmation { approvalId: string; kind: SelfApprovalKind; summary: string; code: string; revision: number; expiresAt: number }
interface Record_ extends SelfApprovalView {
  code: string;
  summary: string;
  userId: string;
  ownerAccountId: string;
  agentId: string;
  patch: Record<string, unknown>;
  confirmKeys: string[];
  control?: FrozenControlCall;
}
/** What the apply step needs; never exposed through a view. */
export interface SelfApprovalApply {
  approvalId: string; ownerAccountId: string; agentId: string; expectedRevision: number;
  patch: Record<string, unknown>; confirmKeys: string[];
  control?: FrozenControlCall;
}
export type SelfApprovalErrorCode = "not_found" | "conflict";
export class SelfApprovalError extends Error {
  constructor(readonly code: SelfApprovalErrorCode) { super(code); this.name = "SelfApprovalError"; }
}

const LABELS: Record<string, string> = {
  displayName: "显示名称", serviceProfile: "服务简介", instructions: "指令", modelId: "模型", memoryModelId: "记忆模型", backupModelId: "备用模型",
  thinkingEffort: "思考强度", knowloomKbs: "知识库", skills: "技能", mcpServers: "MCP 服务", limits: "额度", pzoneAccess: "P-Zone 访问",
};
const OUTCOMES: Record<Exclude<SelfApprovalState, "pending" | "approved">, string> = {
  applied: "你已批准，操作已执行；配置类变更对之后的运行生效。",
  rejected: "你已拒绝，未做任何修改。",
  expired: "确认已过期，未做任何修改。",
  stale: "Agent 在此期间已被修改，未执行；请让 Agent 重新提出。",
  failed: "批准后执行失败，未做任何修改。",
};
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const VALUE_MAX = 300;

/** Host rendering of one classifier value. Bounded, control characters removed, never JSON of a secret-shaped object. */
export function renderChangeValue(field: string, value: unknown): string {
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
  return chars.length > VALUE_MAX ? `${chars.slice(0, VALUE_MAX).join("")}…` : text;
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

function renderControlItems(control: FrozenControlCall): SelfApprovalItemView[] {
  const clip = (text: string, max: number): string => Array.from(text.replace(CONTROL, " ").trim()).slice(0, max).join("");
  return control.items.slice(0, 64).map((item): SelfApprovalItemView => ({
    key: clip(item.key, 200), field: clip(item.key, 64), label: clip(item.label, 80), action: "change", tier: "confirm",
    before: clip(item.before, VALUE_MAX) || "（无）", after: clip(item.after, VALUE_MAX) || "（无）",
  }));
}

/** Host wording of what the owner is asked to allow; skill names come from the classifier keys, never from model text. */
function summarize(change: FrozenSelfChange, items: readonly SelfApprovalItemView[]): string {
  if (change.kind === "control_tool" && change.control !== undefined) return change.control.summary.replace(CONTROL, " ").slice(0, 300);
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
  constructor(now: () => number = Date.now) { this.#now = now; }

  /** Creates (or returns the identical still-pending) approval. Only confirm-tier items make an approval; others ride along for context. */
  create(input: { userId: string; requestId: string; ownerAccountId: string; agentId: string; change: FrozenSelfChange }): SelfApprovalView {
    const control = input.change.control;
    if ((input.change.kind === "control_tool") !== (control !== undefined) || (control !== undefined && control.items.length === 0)) throw new SelfApprovalError("conflict");
    const confirmKeys = control !== undefined ? control.items.map(item => item.key) : input.change.items.filter(item => item.tier === "confirm").map(item => item.key);
    if (confirmKeys.length === 0) throw new SelfApprovalError("conflict");
    const time = this.#now();
    const patchJson = JSON.stringify(input.change.patch);
    for (const record of this.#records.values()) {
      if (record.userId === input.userId && record.requestId === input.requestId && record.state === "pending" && time < record.expiresAt
        && record.agentId === input.agentId && record.agentRevision === input.change.expectedRevision && JSON.stringify(record.patch) === patchJson
        && JSON.stringify(record.control ?? null) === JSON.stringify(control ?? null)) return this.#view(record);
    }
    const mine = [...this.#records.values()].filter(record => record.requestId === input.requestId);
    if (mine.length >= PER_TASK_MAX) this.#drop(mine[0]!.approvalId);
    if (this.#records.size >= TOTAL_MAX) this.#drop(this.#records.keys().next().value!);
    let code = newMcpConfirmationCode();
    while ([...this.#records.values()].some(record => record.requestId === input.requestId && record.state === "pending" && record.code === code)) code = newMcpConfirmationCode();
    const items = control !== undefined ? renderControlItems(control) : renderChangeItems(input.change.items);
    const record: Record_ = {
      code, summary: summarize(input.change, items),
      approvalId: randomUUID(), requestId: input.requestId, kind: input.change.kind, state: "pending", revision: 1,
      agentRevision: input.change.expectedRevision, items, createdAt: time, expiresAt: time + SELF_APPROVAL_TTL_MS, outcome: null,
      userId: input.userId, ownerAccountId: input.ownerAccountId, agentId: input.agentId, patch: structuredClone(input.change.patch), confirmKeys,
      ...(control === undefined ? {} : { control: structuredClone(control) }),
    };
    this.#records.set(record.approvalId, record);
    return this.#view(record);
  }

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
    return [...this.#records.values()].filter(record => record.userId === userId && record.requestId === requestId)
      .map(record => { this.#expire(record, time); return this.#view(record); });
  }

  /** The oldest still-pending approval of this task, with the code the requester quotes in the conversation. */
  firstPending(userId: string, requestId: string): SelfApprovalConfirmation | null {
    const time = this.#now();
    for (const record of this.#records.values()) {
      if (record.userId !== userId || record.requestId !== requestId) continue;
      this.#expire(record, time);
      if (record.state === "pending") return { approvalId: record.approvalId, kind: record.kind, summary: record.summary, code: record.code, revision: record.revision, expiresAt: record.expiresAt };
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
      if (record.state === "pending") return { approvalId: record.approvalId, kind: record.kind, summary: record.summary, code: record.code, revision: record.revision, expiresAt: record.expiresAt };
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
  decide(userId: string, requestId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject"): SelfApprovalApply | null {
    const record = this.#records.get(approvalId);
    if (record === undefined || record.userId !== userId || record.requestId !== requestId) throw new SelfApprovalError("not_found");
    this.#expire(record, this.#now());
    if (record.state !== "pending" || record.revision !== expectedRevision) throw new SelfApprovalError("conflict");
    record.revision += 1;
    if (decision === "reject") { this.#end(record, "rejected"); return null; }
    record.state = "approved";
    return { approvalId, ownerAccountId: record.ownerAccountId, agentId: record.agentId, expectedRevision: record.agentRevision,
      patch: structuredClone(record.patch), confirmKeys: [...record.confirmKeys], ...(record.control === undefined ? {} : { control: structuredClone(record.control) }) };
  }

  finish(approvalId: string, state: "applied" | "stale" | "failed"): void {
    const record = this.#records.get(approvalId);
    if (record !== undefined && record.state === "approved") this.#end(record, state);
  }

  /** Ends every open approval of a task (cancelled / revoked): nothing is written. */
  expireTask(requestId: string): void {
    for (const record of this.#records.values()) if (record.requestId === requestId && record.state === "pending") this.#end(record, "expired");
  }

  #expire(record: Record_, time: number): void { if (record.state === "pending" && time >= record.expiresAt) this.#end(record, "expired"); }
  #end(record: Record_, state: Exclude<SelfApprovalState, "pending" | "approved">): void { record.state = state; record.outcome = OUTCOMES[state]; }
  #drop(approvalId: string): void { this.#records.delete(approvalId); }
  #view(record: Record_): SelfApprovalView {
    return { approvalId: record.approvalId, requestId: record.requestId, kind: record.kind, state: record.state, revision: record.revision,
      agentRevision: record.agentRevision, items: record.items.map(item => ({ ...item })), createdAt: record.createdAt, expiresAt: record.expiresAt, outcome: record.outcome };
  }
}
