import { identity, integer, nullableInteger, oneOf, providers, record, text, uuid, type Identity, type Provider } from "../personal-account/metadata.ts";
import { taskStates } from "./badge.ts";
export { taskStates };
const actionIds = ["a1.workitem.get", "a1.ci.run.get", "acode.project.get", "dws.doc.search", "dws.doc.fetch", "dws.todo.self.create"] as const;
/** An Agent's proposal to widen its own capabilities, with the host-rendered field diff the owner decides on. */
export interface SelfApproval {
  approvalId: string; revision: number; kind: "agent_config" | "agent_skills"; agentRevision: number; expiresAt: number; outcome: string | null;
  state: "pending" | "approved" | "applied" | "rejected" | "expired" | "stale" | "failed";
  items: { key: string; label: string; action: "set" | "add" | "change" | "remove"; tier: "direct" | "confirm"; before: string; after: string }[];
}
export interface TaskOperation { operationId: string; actionId: typeof actionIds[number]; outcome: "completed" | "failed" | "unknown" | "cancelled"; result: unknown; truncated: boolean; completedAt: number; /** Answered by the rehearsal driver: synthetic result, nothing real executed. */ rehearsal: boolean }
export const OPERATIONS_MAX = 20;
const RESULT_JSON_MAX = 70_000;
export interface TaskView {
  id: string; owner: string; input: string; source: "web" | "dingtalk" | "workbench" | "routine" | "agent" | "a2a";
  agent: { ownerAccountId: string; agentId: string; revision: number };
  state: typeof taskStates[number]; createdAt: number; revision: number; revokedAt: number | null;
  pins: { provider: Provider; generation: number | null; identity: Identity | null }[];
  /** Only while the task waits for the owner's reply. */
  question: string | null;
  /** Final text of a completed run (held by the server in memory only), otherwise null. */
  result: { text: string; completedAt: number } | null;
  /** What the owner must do next, from the server; mirrors the status. */
  attention: "reply" | "confirm" | "account" | null;
  /** Set when `attention` was aggregated from an unfinished member sub-task instead of this task itself. */
  attentionSource: { taskId: string; agentName: string } | null;
  /** Short display title derived from the request. */
  title: string;
  /** A rehearsal task (演练): durable on the server, so still true after the mode is turned off. Absent reads as false. */
  rehearsal: boolean;
  /** Owner-only summaries of the personal operations this task ran (detail reads only; absent in lists and older servers). */
  operations: TaskOperation[];
  /** Calls of this task (agent_call). Null when the server does not run collaboration; `collaborating` is true while a child call is still unfinished. */
  collaboration: { hasParent: boolean; children: number } | null; collaborating: boolean;
  approvals: { approvalId: string; revision: number; actionId: string; provider: Provider; target: string; effect: string; state: "pending" | "approved" | "consumed" | "rejected"; expiresAt: number }[];
  /** Detail reads only; empty in lists and older servers. Decided over the same approvals route as `approvals`. */
  selfApprovals: SelfApproval[];
  /** Set when the task ran on this account for a member of a group that shares it (or a delegated installation); the owner sees who asked. */
  delegatedRequester: { displayName: string; subjectSuffix: string } | null;
}
function delegated(value: unknown): TaskView["delegatedRequester"] {
  if (value === undefined || value === null) return null;
  const row = record(value);
  return { displayName: text(row.displayName, 512), subjectSuffix: typeof row.subjectSuffix === "string" ? row.subjectSuffix.slice(0, 4) : "" };
}
function list(value: unknown, maximum: number): unknown[] { if (!Array.isArray(value) || value.length > maximum) throw new Error("Invalid task"); return value; }
/** The Runtime's multi-line question: bounded, well-formed, no control characters besides line breaks and tabs. */
function prose(value: unknown, maximum = 6000): string { if (typeof value !== "string" || !value.trim() || value.length > maximum || !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) throw new Error("Invalid task"); return value; }
function digest(value: unknown): void { if (!/^[0-9a-f]{64}$/.test(text(value, 64))) throw new Error("Invalid task"); }
function unique(values: string[]): void { if (new Set(values).size !== values.length) throw new Error("Invalid task"); }
/** Absent reads as false; anything but the literal `true` is a malformed answer. */
function rehearsalFlag(value: unknown): boolean { if (value === undefined) return false; if (value === true) return true; throw new Error("Invalid task"); }
/** Validate the parent DTO, retaining only owner-visible request metadata. */
export function taskView(value: unknown, owner: string, expectedId?: string): TaskView {
  const dto = record(value), request = record(dto.request), id = uuid(request.requestId), userId = uuid(request.userId);
  if (userId !== owner || (expectedId !== undefined && id !== expectedId)) throw new Error("Task unavailable");
  const source = record(request.source), sourceProvider = oneOf(source.provider, ["web", "dingtalk", "workbench", "routine", "agent", "a2a"] as const);
  text(source.connectionScope, 512); text(source.conversationId); text(source.messageId);
  const agent = record(request.agent), agentRef = { ownerAccountId: uuid(agent.ownerAccountId), agentId: text(agent.agentId), revision: integer(agent.revision) };
  const policy = record(request.policy); integer(policy.revision); integer(policy.catalogRevision, 1);
  const actions = list(policy.actionIds, 6).map(item => oneOf(item, actionIds)); if (!actions.length) throw new Error("Invalid task"); unique(actions);
  digest(request.inputDigest); oneOf(request.audience, ["private"]);
  const pins = list(request.accountPins, 2).map(item => { const pin = record(item); return { provider: oneOf(pin.provider, providers), generation: nullableInteger(pin.generation, 1), identity: identity(pin.identity) }; }); unique(pins.map(pin => pin.provider));
  const approvals = list(dto.approvals, 100).map(item => {
    const row = record(item); uuid(row.operationId); if (uuid(row.requestId) !== id) throw new Error("Invalid task"); digest(row.digest);
    nullableInteger(row.bindingGeneration, 1); oneOf(row.approvalClass, ["admission", "caller_exact"]); integer(row.operationRevision, 1); integer(row.createdAt);
    return { approvalId: uuid(row.approvalId), revision: integer(row.revision, 1), actionId: oneOf(row.actionId, actionIds), provider: oneOf(row.provider, providers), target: text(row.targetSummary, 1024), effect: text(row.effectSummary, 1024), state: oneOf(row.state, ["pending", "approved", "consumed", "rejected"] as const), expiresAt: integer(row.expiresAt) };
  }); unique(approvals.map(row => row.approvalId));
  const selfApprovals = dto.selfApprovals === undefined || dto.selfApprovals === null ? [] : list(dto.selfApprovals, 20).map((item): SelfApproval => {
    const row = record(item); if (uuid(row.requestId) !== id) throw new Error("Invalid task");
    const items = list(row.items, 64).map(entry => {
      const value = record(entry);
      return { key: text(value.key, 200), label: text(value.label, 200), action: oneOf(value.action, ["set", "add", "change", "remove"] as const), tier: oneOf(value.tier, ["direct", "confirm"] as const), before: text(value.before, 1200), after: text(value.after, 1200) };
    });
    if (!items.length) throw new Error("Invalid task");
    return { approvalId: uuid(row.approvalId), revision: integer(row.revision, 1), kind: oneOf(row.kind, ["agent_config", "agent_skills"] as const), agentRevision: integer(row.agentRevision, 1),
      expiresAt: integer(row.expiresAt), outcome: row.outcome === null || row.outcome === undefined ? null : text(row.outcome, 200),
      state: oneOf(row.state, ["pending", "approved", "applied", "rejected", "expired", "stale", "failed"] as const), items };
  }); unique(selfApprovals.map(row => row.approvalId));
  const operations = dto.operations === undefined || dto.operations === null ? [] : list(dto.operations, OPERATIONS_MAX).map(item => {
    const row = record(item), outcome = oneOf(row.outcome, ["completed", "failed", "unknown", "cancelled"] as const);
    const result = row.result === undefined ? null : row.result;
    if (result !== null && (outcome !== "completed" || JSON.stringify(result).length > RESULT_JSON_MAX)) throw new Error("Invalid task");
    if (typeof row.truncated !== "boolean") throw new Error("Invalid task");
    return { operationId: uuid(row.operationId), actionId: oneOf(row.actionId, actionIds), outcome, result, truncated: row.truncated, completedAt: integer(row.completedAt), rehearsal: rehearsalFlag(row.rehearsal) };
  }); unique(operations.map(row => row.operationId));
  const input = dto.input;
  if (typeof input !== "string" || !input.trim() || input.length > 65536 || !input.isWellFormed() || new TextEncoder().encode(input).length > 65536 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(input)) throw new Error("Invalid task");
  const state = oneOf(dto.status, taskStates);
  const question = dto.question === null || dto.question === undefined ? null : prose(dto.question);
  if (question !== null && state !== "waiting_for_input") throw new Error("Invalid task");
  // Absent fields (an older server) read as null / the first input line.
  const attention = dto.attention === null || dto.attention === undefined ? null : oneOf(dto.attention, ["reply", "confirm", "account"] as const);
  const rawSource = dto.attentionSource === null || dto.attentionSource === undefined ? null : record(dto.attentionSource);
  const attentionSource = rawSource === null ? null : { taskId: uuid(rawSource.taskId), agentName: text(rawSource.agentName, 400) };
  const rawResult = dto.result === null || dto.result === undefined ? null : record(dto.result);
  const result = rawResult === null ? null : { text: prose(rawResult.text, 20_000), completedAt: integer(rawResult.completedAt) };
  if (result !== null && state !== "completed") throw new Error("Invalid task");
  return { id, owner: userId, question, result, ...collaborationSummary(dto.collaboration), attention, attentionSource, operations, rehearsal: rehearsalFlag(dto.rehearsal), title: dto.title === undefined ? (input.split(/\r?\n/).find(line => line.trim()) ?? "").trim().slice(0, 80) : text(dto.title, 160), input, source: sourceProvider, agent: agentRef, state, createdAt: integer(request.createdAt), revision: integer(request.revision, 1), revokedAt: nullableInteger(request.revokedAt), pins, approvals, selfApprovals, delegatedRequester: delegated(dto.delegatedRequester) };
}
const callStateNames = ["submitted", "running", "input_required", "auth_required", "completed", "failed", "cancelled", "unknown"] as const;
function collaborationSummary(value: unknown): { collaboration: TaskView["collaboration"]; collaborating: boolean } {
  if (value === undefined || value === null) return { collaboration: null, collaborating: false };
  const row = record(value), children = list(row.children, 64).map(item => oneOf(record(item).state, callStateNames));
  const hasParent = row.parent !== null && row.parent !== undefined; if (hasParent) record(row.parent);
  return { collaboration: { hasParent, children: children.length }, collaborating: children.some(state => state !== "completed" && state !== "failed" && state !== "cancelled") };
}
export const TASK_LIST_MAX = 100;
export function taskList(value: unknown, owner: string): TaskView[] { const tasks = list(value, TASK_LIST_MAX).map(item => taskView(item, owner)); unique(tasks.map(item => item.id)); return tasks; }

/** Whether GET /personal-tasks/summary says the server runs in rehearsal mode. Absent is off; a malformed value is an error. */
export function taskRehearsalMode(value: unknown): boolean { return rehearsalFlag(record(value).rehearsal); }
export interface TaskCounts { all: number; attention: number; running: number; done: number }
/** Strict read of GET /personal-tasks/summary. A malformed answer is an error, never a guess. */
export function taskCounts(value: unknown): TaskCounts {
  const row = record(value);
  return { all: integer(row.all), attention: integer(row.attention), running: integer(row.running), done: integer(row.done) };
}
