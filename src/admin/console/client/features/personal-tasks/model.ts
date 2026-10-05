import { identity, integer, nullableInteger, oneOf, providers, record, text, uuid, type Identity, type Provider } from "../personal-account/metadata.ts";
export const taskStates = ["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running", "completed", "failed", "cancelled", "unknown", "unavailable"] as const;
const actionIds = ["a1.workitem.get", "a1.ci.run.get", "acode.project.get", "dws.doc.search", "dws.doc.fetch", "dws.todo.self.create"] as const;
export interface TaskView {
  id: string; owner: string; input: string; source: "web" | "dingtalk" | "routine";
  agent: { ownerAccountId: string; agentId: string; revision: number };
  state: typeof taskStates[number]; createdAt: number; revision: number; revokedAt: number | null;
  pins: { provider: Provider; generation: number | null; identity: Identity | null }[];
  /** Only while the task waits for the owner's reply. */
  question: string | null;
  approvals: { approvalId: string; revision: number; actionId: string; provider: Provider; target: string; effect: string; state: "pending" | "approved" | "consumed" | "rejected"; expiresAt: number }[];
}
function list(value: unknown, maximum: number): unknown[] { if (!Array.isArray(value) || value.length > maximum) throw new Error("Invalid task"); return value; }
/** The Runtime's multi-line question: bounded, well-formed, no control characters besides line breaks and tabs. */
function prose(value: unknown): string { if (typeof value !== "string" || !value.trim() || value.length > 6000 || !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) throw new Error("Invalid task"); return value; }
function digest(value: unknown): void { if (!/^[0-9a-f]{64}$/.test(text(value, 64))) throw new Error("Invalid task"); }
function unique(values: string[]): void { if (new Set(values).size !== values.length) throw new Error("Invalid task"); }
/** Validate the parent DTO, retaining only owner-visible request metadata. */
export function taskView(value: unknown, owner: string, expectedId?: string): TaskView {
  const dto = record(value), request = record(dto.request), id = uuid(request.requestId), userId = uuid(request.userId);
  if (userId !== owner || (expectedId !== undefined && id !== expectedId)) throw new Error("Task unavailable");
  const source = record(request.source), sourceProvider = oneOf(source.provider, ["web", "dingtalk", "routine"] as const);
  text(source.connectionScope, 512); text(source.conversationId); text(source.messageId);
  const agent = record(request.agent), agentRef = { ownerAccountId: uuid(agent.ownerAccountId), agentId: text(agent.agentId), revision: integer(agent.revision) };
  const policy = record(request.policy); integer(policy.revision); integer(policy.catalogRevision, 1);
  const actions = list(policy.actionIds, 6).map(item => oneOf(item, actionIds)); if (!actions.length) throw new Error("Invalid task"); unique(actions);
  digest(request.inputDigest); oneOf(request.audience, ["private"]);
  const pins = list(request.accountPins, 2).map(item => { const pin = record(item); return { provider: oneOf(pin.provider, providers), generation: nullableInteger(pin.generation, 1), identity: identity(pin.identity) }; }); unique(pins.map(pin => pin.provider));
  const approvals = list(dto.approvals, 100).map(item => {
    const row = record(item); uuid(row.operationId); if (uuid(row.requestId) !== id) throw new Error("Invalid task"); digest(row.digest);
    integer(row.bindingGeneration, 1); oneOf(row.approvalClass, ["admission", "caller_exact"]); integer(row.operationRevision, 1); integer(row.createdAt);
    return { approvalId: uuid(row.approvalId), revision: integer(row.revision, 1), actionId: oneOf(row.actionId, actionIds), provider: oneOf(row.provider, providers), target: text(row.targetSummary, 1024), effect: text(row.effectSummary, 1024), state: oneOf(row.state, ["pending", "approved", "consumed", "rejected"] as const), expiresAt: integer(row.expiresAt) };
  }); unique(approvals.map(row => row.approvalId));
  const input = dto.input;
  if (typeof input !== "string" || !input.trim() || input.length > 65536 || !input.isWellFormed() || new TextEncoder().encode(input).length > 65536 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(input)) throw new Error("Invalid task");
  const state = oneOf(dto.status, taskStates);
  const question = dto.question === null || dto.question === undefined ? null : prose(dto.question);
  if (question !== null && state !== "waiting_for_input") throw new Error("Invalid task");
  return { id, owner: userId, question, input, source: sourceProvider, agent: agentRef, state, createdAt: integer(request.createdAt), revision: integer(request.revision, 1), revokedAt: nullableInteger(request.revokedAt), pins, approvals };
}
export function taskList(value: unknown, owner: string): TaskView[] { const tasks = list(value, 20).map(item => taskView(item, owner)); unique(tasks.map(item => item.id)); return tasks; }
