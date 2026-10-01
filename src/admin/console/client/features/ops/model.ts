// Browser-only projections of ops-task-schema / OpsAdmin. No Runtime imports.
export type Column = "pending" | "executing" | "attention" | "ended";
export const columns: ReadonlyArray<readonly [Column, string]> = [["pending", "待开始"], ["executing", "执行中"], ["attention", "需要关注"], ["ended", "已结束"]];
export function columnFor(status: string): Column | null {
  switch (status) {
    case "queued": return "pending";
    case "running": case "cancelling": return "executing";
    case "waiting": case "unknown_outcome": return "attention";
    case "completed": case "failed": case "cancelled": return "ended";
    default: return null;
  }
}
export const labels: Record<string, string> = { queued: "等待开始", running: "运行中", cancelling: "已请求取消，尚未确认终止", waiting: "等待用户操作", unknown_outcome: "远程结果未知（执行已终结）", completed: "执行完成", failed: "执行失败", cancelled: "已确认取消；先前影响未回滚" };
export function terminal(task: Task): boolean { return columnFor(task.status) === "ended" || task.status === "unknown_outcome"; }
export interface TargetRef { targetId: string; configVersion: number }
export interface Snapshot { agentRevision: number; skills: Array<{ name: string; digest: string }>; knowledgeBases: Array<{ kbId: string; revision: string | null }>; targets: TargetRef[] }
export interface Task {
  taskId: string; scope: { provider: "board"; boardId: string; agentId: string; installationId: string; bindingEpoch: number; operatorId: string };
  clientRequestId: string; prompt: string; explicitTargetIds: string[]; snapshot: Snapshot; retryOfTaskId: string | null;
  status: string; revision: number; eventCursor: number; grantId: string | null; runId: string | null; sessionId: string | null;
  pendingActionId: string | null; createdAt: number; updatedAt: number; observedAt: number | null; executionAt: number | null; terminalAt: number | null; cancellationRequestedAt: number | null;
  result: { summary?: string; quality?: string; limitations: string[]; references: unknown[] } | null;
  error: { code: string; message: string } | null; logCapture: { state: string }; delivery: { state: string };
}
export interface TaskEvent { taskId: string; cursor: number; source: string; eventId: string; kind: string; revision: number; observedAt: number; eventAt: number | null; data: Record<string, unknown> }
export interface GrantChoice { mode: "read_only" | "full_control"; durationMs: number }
export interface SubmitPayload { boardId: string; agentId: string; expectedBindingEpoch: number; expectedAgentRevision: number; clientRequestId: string; prompt: string; targets: TargetRef[]; grant?: GrantChoice; predecessorTaskId?: string }
export interface PendingAction { actionId: string; taskId: string; revision: number; kind: string; status: string; ownerOperatorId: string; prompt: string; expiresAt: number }
export interface Grant { grantId: string; taskId: string; revision: number; expiresAt: number; revokedAt: number | null; issuer: { operatorId: string }; scope: { targetIds: TargetRef[]; operationKinds: string[]; sideEffectCeiling: string; pathScopes: string[] } }
export interface Detail { task: Task; events: { items: TaskEvent[]; nextCursor: number | null }; pendingAction: PendingAction | null; grants: Grant[]; grantAudit: Array<{ action: string; operatorId: string; grantRevision: number; createdAt: number }>; manualEffectApprovalAvailable: boolean }

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("数据契约异常：需要对象");
  return value as Record<string, unknown>;
}
export function text(value: unknown): string { if (typeof value !== "string") throw new Error("数据契约异常：需要文本"); return value; }
export function number(value: unknown, min = 0): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error("数据契约异常：无效修订或时间"); return value; }
export function bool(value: unknown): boolean { if (typeof value !== "boolean") throw new Error("数据契约异常：缺少能力标记"); return value; }
export function list<T>(value: unknown, parse: (value: unknown) => T, max = 100): T[] { if (!Array.isArray(value) || value.length > max) throw new Error("数据契约异常：无效或过大列表"); return value.map(parse); }
const nullableText = (value: unknown) => value === null ? null : text(value);
const nullableTime = (value: unknown) => value === null ? null : number(value);
export function targetRef(value: unknown): TargetRef { const v = record(value); return { targetId: text(v.targetId), configVersion: number(v.configVersion, 1) }; }
export function parseSnapshot(value: unknown): Snapshot {
  const v = record(value); return { agentRevision: number(v.agentRevision, 1),
    skills: list(v.skills, value => { const s = record(value); return { name: text(s.name), digest: text(s.digest) }; }, 64),
    knowledgeBases: list(v.knowledgeBases, value => { const kb = record(value); return { kbId: text(kb.kbId), revision: nullableText(kb.revision) }; }, 64), targets: list(v.targets, targetRef, 64) };
}
export function parseTask(value: unknown, boardId: string): Task {
  const v = record(value), s = record(v.scope);
  if (s.provider !== "board" || s.boardId !== boardId) throw new Error("任务不属于当前看板");
  const result = v.result === null ? null : record(v.result), error = v.error === null ? null : record(v.error);
  return { taskId: text(v.taskId), scope: { provider: "board", boardId, agentId: text(s.agentId), installationId: text(s.installationId), bindingEpoch: number(s.bindingEpoch, 1), operatorId: text(s.operatorId) },
    clientRequestId: text(v.clientRequestId), prompt: text(v.prompt), explicitTargetIds: list(v.explicitTargetIds, text, 64), snapshot: parseSnapshot(v.snapshot), retryOfTaskId: nullableText(v.retryOfTaskId),
    status: text(v.status), revision: number(v.revision, 1), eventCursor: number(v.eventCursor, 1), grantId: nullableText(v.grantId), runId: nullableText(v.runId), sessionId: nullableText(v.sessionId), pendingActionId: nullableText(v.pendingActionId),
    createdAt: number(v.createdAt), updatedAt: number(v.updatedAt), observedAt: nullableTime(v.observedAt), executionAt: nullableTime(v.executionAt), terminalAt: nullableTime(v.terminalAt), cancellationRequestedAt: nullableTime(v.cancellationRequestedAt),
    result: result === null ? null : { ...(result.summary === undefined ? {} : { summary: text(result.summary) }), ...(result.quality === undefined ? {} : { quality: text(result.quality) }), limitations: list(result.limitations, text, 16), references: list(result.references, value => value, 64) },
    error: error === null ? null : { code: text(error.code), message: text(error.message) }, logCapture: { state: text(record(v.logCapture).state) }, delivery: { state: text(record(v.delivery).state) } };
}

export interface Board { boardId: string; displayName: string; enabled: boolean; revision: number }
export interface Binding { boardId: string; agentId: string; installationId: string; bindingEpoch: number; state: string; enabled: boolean; revision: number }
export interface Agent { agentId: string; displayName: string; revision: number }
export interface Target { target: TargetRef & { displayName: string; user: string; host: string; enforcement: string; pathScopes: string[]; enabled: boolean }; eligible: boolean; reason: string }
export interface Composer { board: Board; binding: Binding; agent: Agent; snapshot: Snapshot; targets: Target[]; executionAvailable: boolean }
export type Actions = Record<"cancel" | "retry" | "issueGrant" | "narrowGrant" | "revokeGrant", boolean>;
export type DetailEnvelope = Detail & { actions: Actions; executionAvailable: boolean };
export function envelope(value: unknown): Record<string, unknown> {
  const v = record(value); if (v.schemaVersion !== 1) throw new Error("数据契约版本不兼容"); bool(v.executionAvailable); bool(v.manualEffectApprovalAvailable); return v;
}
export function parseBoard(value: unknown): Board { const v = record(value); if (v.provider !== "board") throw new Error("不是看板通道"); return { boardId: text(v.boardId), displayName: text(v.displayName), enabled: bool(v.enabled), revision: number(v.revision, 1) }; }
export function parseBinding(value: unknown, boardId: string): Binding {
  const v = record(value); if (v.boardId !== boardId) throw new Error("绑定作用域不一致");
  return { boardId, agentId: text(v.agentId), installationId: text(v.installationId), bindingEpoch: number(v.bindingEpoch, 1), state: text(v.state), enabled: bool(v.enabled), revision: number(v.revision, 1) };
}
export function parseAgents(value: unknown): Agent[] { return list(value, record, 10000).filter(v => v.kind === "local" && v.enabled === true).map(v => ({ agentId: text(v.agentId), displayName: text(v.displayName), revision: number(v.revision, 1) })); }
export function parseComposer(value: unknown, boardId: string, agentId: string): Composer {
  const v = envelope(value), agent = record(v.agent), board = parseBoard(v.board), binding = parseBinding(v.binding, boardId);
  if (board.boardId !== boardId || binding.agentId !== agentId || agent.agentId !== agentId) throw new Error("Agent 作用域不一致");
  const targets = list(v.targets, value => { const v = record(value), t = record(v.target), b = record(v.binding);
    if (b.agentId !== agentId || b.targetId !== t.targetId) throw new Error("目标分配作用域不一致");
    return { target: { ...targetRef(t), displayName: text(t.displayName), user: text(t.user), host: text(t.host), enforcement: text(t.enforcement), enabled: bool(t.enabled), pathScopes: list(t.pathScopes, text, 64) }, eligible: bool(v.eligible) && bool(b.enabled) && bool(t.enabled), reason: text(v.reason) }; }, 64);
  return { board, binding, agent: { agentId, displayName: text(agent.displayName), revision: number(agent.revision, 1) },
    snapshot: parseSnapshot({ agentRevision: agent.revision, skills: agent.skills, knowledgeBases: agent.knowledgeBases, targets: targets.map(item => item.target) }), targets, executionAvailable: bool(v.executionAvailable) };
}
export function parseDetail(value: unknown, boardId: string, taskId: string): DetailEnvelope {
  const v = envelope(value), task = parseTask(v.task, boardId); if (task.taskId !== taskId) throw new Error("任务作用域不一致");
  const page = record(v.events), action = v.pendingAction === null ? null : record(v.pendingAction);
  const pendingAction = action === null ? null : { actionId: text(action.actionId), taskId: text(action.taskId), revision: number(action.revision, 1), kind: text(action.kind), status: text(action.status), ownerOperatorId: text(action.ownerOperatorId), prompt: text(action.prompt), expiresAt: number(action.expiresAt) };
  if (pendingAction && (pendingAction.taskId !== taskId || pendingAction.actionId !== task.pendingActionId || pendingAction.ownerOperatorId !== task.scope.operatorId)) throw new Error("等待操作锚点不一致");
  const events = list(page.items, value => { const e = record(value); if (e.taskId !== taskId) throw new Error("事件作用域不一致"); return { taskId, cursor: number(e.cursor, 1), source: text(e.source), eventId: text(e.eventId), kind: text(e.kind), revision: number(e.revision, 1), observedAt: number(e.observedAt), eventAt: nullableTime(e.eventAt), data: record(e.data) }; });
  // Fail closed until the service supplies the corresponding owner action flag.
  const rawActions = v.actions === undefined ? {} : record(v.actions);
  const actions: Actions = { cancel: rawActions.cancel === true, retry: rawActions.retry === true, issueGrant: rawActions.issueGrant === true, narrowGrant: rawActions.narrowGrant === true, revokeGrant: rawActions.revokeGrant === true };
  return { task, events: { items: events, nextCursor: nullableTime(page.nextCursor) }, pendingAction, actions, executionAvailable: bool(v.executionAvailable), manualEffectApprovalAvailable: bool(v.manualEffectApprovalAvailable),
    grants: list(v.grants, value => { const g = record(value), scope = record(g.scope); if (g.taskId !== taskId) throw new Error("授权作用域不一致"); return { grantId: text(g.grantId), taskId, revision: number(g.revision, 1), expiresAt: number(g.expiresAt), revokedAt: nullableTime(g.revokedAt), issuer: { operatorId: text(record(g.issuer).operatorId) }, scope: { targetIds: list(scope.targetIds, targetRef, 64), operationKinds: list(scope.operationKinds, text, 5), sideEffectCeiling: text(scope.sideEffectCeiling), pathScopes: list(scope.pathScopes, text, 64) } }; }),
    grantAudit: list(v.grantAudit, value => { const a = record(value); return { action: text(a.action), operatorId: text(a.operatorId), grantRevision: number(a.grantRevision, 1), createdAt: number(a.createdAt) }; }, 1000) };
}

export function keepSnapshot(previous: Task | undefined, next: Task): Task {
  if (!previous) return next;
  if (previous.taskId !== next.taskId || JSON.stringify(previous.scope) !== JSON.stringify(next.scope)) throw new Error("任务作用域不一致");
  if (next.revision < previous.revision || next.eventCursor < previous.eventCursor) return previous;
  if (terminal(previous) && previous.status !== next.status) throw new Error("终态投影不一致；必须核对，不能覆盖原始执行事实");
  return next;
}
export function mergeEvents(previous: TaskEvent[], incoming: TaskEvent[], limit = 100): TaskEvent[] {
  const result = [...previous]; const identities = new Set(result.map(event => JSON.stringify([event.source, event.eventId])));
  for (const event of incoming) {
    const key = JSON.stringify([event.source, event.eventId]);
    if (identities.has(key)) continue;
    const last = result.at(-1);
    if (last && event.cursor !== last.cursor + 1) throw new Error("事件游标缺口；重新读取权威历史");
    result.push(event); identities.add(key);
  }
  return result.slice(-limit);
}
export class SubmissionIntent {
  readonly payload: Readonly<SubmitPayload>;
  constructor(payload: Omit<SubmitPayload, "clientRequestId">, clientRequestId: string) {
    const copy = structuredClone({ ...payload, clientRequestId });
    copy.targets.forEach(Object.freeze); Object.freeze(copy.targets); if (copy.grant) Object.freeze(copy.grant);
    this.payload = Object.freeze(copy);
  }
}
/** Timer handle that is a number in the browser and a Timeout under Node types. */
export type PollTimerHandle = ReturnType<typeof setTimeout>;
export interface PollClock { setTimeout(fn: () => void, delay: number): PollTimerHandle; clearTimeout(id: PollTimerHandle): void }
const clock: PollClock = { setTimeout: (fn, delay) => globalThis.setTimeout(fn, delay), clearTimeout: id => globalThis.clearTimeout(id) };
/** Completion-scheduled reads, not intervals. A transport that ignores abort still cannot overlap. */
export class BoundedPoller {
  private timer: PollTimerHandle | undefined; private pending: Promise<void> | null = null; private stopped = false; private failures = 0;
  constructor(private readonly read: () => Promise<void>, private readonly enabled: () => boolean, private readonly interval: number, private readonly clock: PollClock = clock, private readonly repeat: () => boolean = enabled) {}
  pause(): void { if (this.timer !== undefined) this.clock.clearTimeout(this.timer); this.timer = undefined; }
  dispose(): void { this.stopped = true; this.pause(); }
  refresh(): Promise<void> {
    this.pause();
    if (this.stopped || !this.enabled()) return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = (async () => {
      try { await this.read(); this.failures = 0; } catch { this.failures++; }
      finally {
        this.pending = null;
        if (!this.stopped && this.enabled() && this.repeat()) this.timer = this.clock.setTimeout(() => { void this.refresh(); }, Math.min(30000, this.interval * 2 ** Math.min(this.failures, 5)));
      }
    })();
    return this.pending;
  }
}
