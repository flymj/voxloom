import { button, el, field, icon, note } from "../../ui/dom.ts";
import { dateText } from "../personal-account/metadata.ts";
import { relativeTime } from "./badge.ts";
import { taskBadgeNode } from "./badge-view.ts";
import { statusBadge } from "../../ui/badges.ts";
import type { SelfApproval, TaskOperation, TaskView } from "./model.ts";
import { rehearsalBadge, REHEARSAL_DATA_NOTICE, REHEARSAL_WRITE_NOTICE } from "./rehearsal.ts";
import { sources } from "./view.ts";
import { publishSection, type PublishInput } from "./publish.ts";
import { loadTrace, tracePanel, traceReasons, traceStepNode, type TraceLoader } from "./trace.ts";
import type { EventLoader } from "./event-stream.ts";
import { streamPanel } from "./stream-view.ts";
import { collaborationPanel, linkedText, type CollaborationOptions } from "./collaboration.ts";

/** Owner commands. Absent (or a revoked / unavailable task): the detail is read-only. */
export interface TaskActions {
  decide(approvalId: string, revision: number, decision: "approve" | "reject"): void;
  resume(): void; reply(message: string): void; cancel(): void;
  retry?(message: string): void;
  /** Open another page of the Console (the account page). */
  go(hash: string): void;
}
export type DetailTab = "result" | "process" | "collab" | "telemetry";
type Approval = TaskView["approvals"][number];

const approvalStates = { pending: "待确认", approved: "已批准", consumed: "已使用", rejected: "已拒绝" };
/** Chinese labels for the seven catalog actions. Raw ids are technical records and stay under 执行过程. */
const actionLabels: Readonly<Record<string, string>> = {
  "a1.workitem.get": "查看工作项", "a1.ci.run.get": "查看流水线运行", "acode.project.get": "查看代码项目",
  "dws.doc.search": "搜索文档", "dws.doc.fetch": "读取文档", "dws.todo.self.create": "创建我的待办", "dws.chat.messages": "读取群消息",
};
export const actionLabel = (actionId: string): string => Object.hasOwn(actionLabels, actionId) ? actionLabels[actionId]! : "个人操作";
function providerName(provider: string, task: TaskView): string {
  if (provider === "a1") return "a1 + acode";
  if (provider === "github") return "GitHub";
  if (provider === "dws") return "DWS";
  const identity = task.pins.find(pin => pin.provider === provider)?.identity;
  const name = identity && identity.displayName !== identity.subjectId ? identity.displayName : "钉钉身份";
  return name + "（" + provider.slice(-8) + "）";
}
export const liveStates: ReadonlyArray<TaskView["state"]> = ["waiting_for_account", "waiting_for_approval", "waiting_for_input", "queued", "running"];

function rows(className: string, values: ReadonlyArray<readonly [string, string]>): HTMLElement {
  const dl = el("dl", className);
  for (const [name, value] of values) dl.append(el("dt", "", name), el("dd", "", value));
  return dl;
}
/** The 09 operation preview: what will happen if the owner approves. */
function operation(approval: Approval, task: TaskView): HTMLElement {
  return rows("operation", [["操作", actionLabel(approval.actionId)], ["目标", approval.target], ["执行账号", providerName(approval.provider, task)], ["预期影响", approval.effect], ["到期", dateText(approval.expiresAt)]]);
}

const selfKinds: Record<SelfApproval["kind"], string> = { agent_config: "修改自己的配置", agent_skills: "启用技能", control_tool: "执行一项账号管理操作" };
const selfActions: Record<SelfApproval["items"][number]["action"], string> = { set: "改为", add: "新增", change: "变更", remove: "移除" };
const selfStates: Record<SelfApproval["state"], string> = { pending: "待确认", approved: "写入中", applied: "已批准并写入", rejected: "已拒绝", expired: "已过期", stale: "未写入（Agent 已变化）", failed: "写入失败" };
/** The Agent's proposal as the host rendered it: every field with before -> after, and which items need the owner's confirmation. */
function selfChange(approval: SelfApproval, live: boolean, actions: TaskActions): HTMLElement {
  const box = el("div", "self-change");
  box.append(el("p", "", "Agent 提议" + selfKinds[approval.kind] + "（基于 Agent 版本 " + approval.agentRevision + "）。标为“需要你确认”的项会扩大 Agent 的能力；批准后这些项连同无需确认的项一并写入，对之后的运行生效。拒绝或到期则不会修改任何内容。"));
  for (const item of approval.items) box.append(rows("operation", [[item.label, selfActions[item.action] + "：" + item.before + " → " + item.after], ["级别", item.tier === "confirm" ? "需要你确认" : "无需确认"]]));
  box.append(rows("operation", [["到期", dateText(approval.expiresAt)]]));
  if (live) {
    const row = el("div", "buttons");
    row.append(button("批准", () => actions.decide(approval.approvalId, approval.revision, "approve"), "button primary"), button("拒绝", () => actions.decide(approval.approvalId, approval.revision, "reject"), "button danger"));
    box.append(row);
  }
  return box;
}
/** Pending proposals outside the waiting_for_approval card (the run may already be over; the proposal stays decidable until it expires). */
function selfApprovalNodes(task: TaskView, live: boolean, actions: TaskActions): HTMLElement[] {
  const pending = task.selfApprovals.filter(item => item.state === "pending");
  if (!pending.length || task.state === "waiting_for_approval") return [];
  const card = el("section", "action-needed"); card.append(el("h3", "", "Agent 请求修改自己，等你确认"));
  for (const approval of pending) card.append(selfChange(approval, live, actions));
  return [card];
}

/** "为什么停了": on request, the trace steps that explain a stopped or never-started task, with the way to the full trace. */
function reasonNodes(trace: TraceInput | undefined, automatic = false): HTMLElement[] {
  if (!trace) return [];
  const box = el("div", "trace-reasons"), row = el("div", "buttons");
  const show = button("查看原因", () => {
    if (show.disabled) return;
    show.disabled = true; box.replaceChildren(note("正在读取执行轨迹…"));
    void loadTrace(trace.load).then(steps => {
      if (!trace.alive()) return;
      const reasons = traceReasons(steps), list = el("ol", "trace-steps");
      for (const step of reasons) list.append(traceStepNode(step));
      box.replaceChildren(...(reasons.length ? [list] : [note(steps.length ? "轨迹中没有记录到异常步骤。" : "这件任务没有记录到执行轨迹。")]), note("完整步骤见「Telemetry」。"));
    }, () => { if (trace.alive()) { box.replaceChildren(note("执行轨迹读取失败，请重试。")); show.disabled = false; } });
  }, "button small");
  row.append(show);
  if (automatic) queueMicrotask(() => { if (trace.alive()) show.click(); });
  return [row, box];
}

function stateCard(task: TaskView, live: boolean, actions: TaskActions, trace?: TraceInput, onRevision?: (revisionId: string) => void): HTMLElement {
  switch (task.state) {
    case "waiting_for_input": {
      const card = el("section", "action-needed");
      card.append(el("h3", "", "Agent 需要你回复"), el("p", "personal-question", task.question ?? "等待你的回复。"));
      if (live) {
        const reply = el("textarea"); reply.id = "personal-task-reply"; reply.name = reply.id; reply.rows = 4;
        const row = el("div", "buttons"); row.append(button("回复", () => actions.reply(reply.value), "button primary"));
        card.append(field("回复内容", reply, "回复会继续这个任务，最多 4000 个字符。"), row);
      }
      return card;
    }
    case "waiting_for_approval": {
      const card = el("section", "action-needed");
      card.append(el("h3", "", "待你确认一项操作"), el("p", "", "有具体操作等待你确认。授权账号不等于批准这次操作，批准前不会执行。"));
      if (task.rehearsal) card.append(note("演练：批准后也不会执行任何真实操作，只会返回“未执行”回执。", "hint rehearsal-note"));
      const pending = task.approvals.filter(item => item.state === "pending");
      const selfPending = task.selfApprovals.filter(item => item.state === "pending");
      if (!pending.length && !selfPending.length) card.append(note("暂时没有待确认的具体操作，请稍后重新读取。"));
      for (const approval of selfPending) card.append(selfChange(approval, live, actions));
      for (const approval of pending) {
        card.append(operation(approval, task));
        if (live) {
          const row = el("div", "buttons");
          row.append(button("批准", () => actions.decide(approval.approvalId, approval.revision, "approve"), "button primary"), button("拒绝", () => actions.decide(approval.approvalId, approval.revision, "reject"), "button danger"));
          card.append(row);
        }
      }
      return card;
    }
    case "waiting_for_account": {
      const card = el("section", "action-needed"), names = task.pins.map(pin => providerName(pin.provider, task)).join("、");
      card.append(el("h3", "", "连接你的" + (names ? " " + names : "工作账号")), el("p", "", "这件事需要先连接所需的工作账号。连接后点击“恢复”继续原任务，不用重新输入，也不会使用管理员的账号。"));
      const link = el("a", "", "去「我的账号」连接") as HTMLAnchorElement; link.href = "#account";
      link.addEventListener("click", event => { event.preventDefault(); actions.go("#account"); });
      const line = el("p", "action-link"); line.append("账号需要在「我的账号」中连接，", link, "。"); card.append(line);
      if (live) { const row = el("div", "buttons"); row.append(button("恢复", () => actions.resume(), "button primary")); card.append(row); }
      return card;
    }
    case "queued": case "running": {
      const card = el("div", "running"), line = el("div", "row");
      line.append(icon("clock"), task.state === "queued" ? "已排队，等待开始执行" : "正在执行中");
      card.append(line, el("p", "", "任务已接收。你可以离开页面，稍后回来查看；进度和结果会保存在这里。")); return card;
    }
    case "completed": {
      const card = el("section", "result");
      if (task.result === null) {
        card.append(el("h3", "", "本轮运行已结束"), el("p", "muted", "结果在此会话中不可用"));
        return card;
      }
      const label = el("div", "result-label");
      label.append(el("span", "", "任务结果"), el("span", "", "本轮运行已结束 · " + relativeTime(task.result.completedAt)));
      const body = el("p", "result-text");
      // `revision_id=<uuid>` in the report opens the artifact row in 协作 when that tab exists.
      if (onRevision) body.append(...linkedText(task.result.text, onRevision)); else body.textContent = task.result.text;
      card.append(label, body); return card;
    }
    case "failed": case "cancelled": {
      const card = el("div", "result");
      card.append(el("h3", "", "任务已停止"), el("p", "", task.state === "failed" ? "执行失败，未完成的操作不会自动重试。需要时可以重新提出请求。" : "执行已取消，未继续执行，也不会因为刷新页面而重试。需要时可以重新提出请求。"), ...reasonNodes(trace, task.state === "failed"));
      if (live && task.state === "failed" && actions.retry) {
        const retryBox = el("div"), edit = el("textarea"); edit.id = "personal-task-retry"; edit.rows = 5; edit.value = task.input;
        const retry = button("重新发起", () => {
          retry.hidden = true;
          retryBox.append(note("这会创建新任务。请修改请求，只重做未完成的部分；已完成的操作可能再次执行，结果未知的操作请先核对。"), field("新的任务请求", edit), button("提交新任务", () => actions.retry?.(edit.value), "button primary"));
        }, "button primary");
        card.append(retry, retryBox);
      }
      return card;
    }
    case "unknown": {
      const card = el("div", "result");
      card.append(el("h3", "", "状态未确认"), el("p", "", "无法确认此任务的执行状态，请重新读取；不能据此判断操作已执行或未执行。"), ...reasonNodes(trace)); return card;
    }
    case "unavailable": {
      const card = el("div", "result");
      card.append(el("h3", "", "请求已保留，执行尚不可用"), el("p", "", "执行功能暂不可用。保留请求不代表操作已执行；当前不能作出决定。"), ...reasonNodes(trace));
      for (const approval of task.approvals.filter(item => item.state === "pending")) card.append(operation(approval, task));
      return card;
    }
  }
}

const outcomeLabels: Record<TaskOperation["outcome"], string> = { completed: "已完成", failed: "失败", unknown: "结果未知", cancelled: "已取消" };
const JSON_VIEW_MAX = 4000;
function prettyJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? "null";
  return text.length > JSON_VIEW_MAX ? text.slice(0, JSON_VIEW_MAX) + "\n…（已截断）" : text;
}
function jsonDetails(summary: string, value: unknown): HTMLElement {
  const box = el("details", "operation-json"); box.append(el("summary", "", summary), el("pre", "", prettyJson(value))); return box;
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Documents of a doc search result in any of the plausible envelopes, or null when nothing is recognizable. */
function searchHits(result: unknown): Array<{ title: string; url: string | null }> | null {
  const candidates: unknown[] = [result];
  if (isRecord(result)) for (const key of ["result", "items", "documents", "docs", "data"]) candidates.push(result[key]);
  const inner = isRecord(result) && isRecord(result.result) ? result.result : null;
  if (inner) for (const key of ["items", "documents", "docs", "data", "list"]) candidates.push(inner[key]);
  for (const candidate of candidates) {
    if (!Array.isArray(candidate) || !candidate.length) continue;
    const hits = candidate.flatMap(item => {
      if (!isRecord(item)) return [];
      const title = [item.title, item.name].find((value): value is string => typeof value === "string" && value.trim() !== "");
      if (title === undefined) return [];
      const link = [item.url, item.link].find((value): value is string => typeof value === "string" && /^https:\/\/[^\s]+$/.test(value));
      return [{ title: title.trim().slice(0, 200), url: link ?? null }];
    });
    if (hits.length) return hits.slice(0, 10);
  }
  return null;
}
/** One short owner-private summary per personal operation. Technical ids stay in 执行过程. */
function operationSummary(operation: TaskOperation): HTMLElement {
  const item = el("div", "operation-item"), head = el("div", "operation-head");
  head.append(el("strong", "", actionLabel(operation.actionId)), el("span", "operation-outcome " + operation.outcome, outcomeLabels[operation.outcome]));
  item.append(head);
  if (operation.outcome === "unknown") item.append(note("无法确认这项操作是否已执行，请先到对应的工作应用核对，不要直接重试。"));
  if (operation.outcome === "failed") item.append(note("这项操作未完成，也没有产生结果。"));
  if (operation.outcome !== "completed") return item;
  if (operation.actionId === "dws.todo.self.create") {
    // A rehearsal write executed nothing: never say it was created.
    if (operation.rehearsal) item.append(el("p", "operation-created rehearsal-note", REHEARSAL_WRITE_NOTICE));
    else item.append(el("p", "operation-created", "已创建"));
    if (operation.result !== null) item.append(jsonDetails("查看回执", operation.result));
  } else if (operation.result === null) {
    item.append(note("结果过大或不可显示。"));
  } else {
    const hits = operation.actionId === "dws.doc.search" ? searchHits(operation.result) : null;
    if (hits) {
      const list = el("ul", "operation-hits");
      for (const hit of hits) {
        const row = el("li");
        if (hit.url) { const link = el("a", "", hit.title) as HTMLAnchorElement; link.href = hit.url; link.target = "_blank"; link.rel = "noopener noreferrer"; row.append(link); } else row.append(hit.title);
        list.append(row);
      }
      item.append(list);
    } else item.append(jsonDetails("查看结果", operation.result));
  }
  if (operation.rehearsal && operation.actionId !== "dws.todo.self.create") item.append(note(REHEARSAL_DATA_NOTICE, "hint rehearsal-note"));
  if (operation.truncated) item.append(note("结果已截断，仅显示部分内容。"));
  return item;
}
function operationNodes(task: TaskView): HTMLElement[] {
  if (!task.operations.length) return [];
  const box = el("section", "operations"); box.append(el("h3", "", "个人操作"));
  for (const operation of task.operations) box.append(operationSummary(operation));
  return [box];
}

function resultNodes(task: TaskView, live: boolean, actions: TaskActions, trace?: TraceInput, publish?: PublishInput, onRevision?: (revisionId: string) => void): HTMLElement[] {
  const nodes: HTMLElement[] = [stateCard(task, live, actions, trace, onRevision), ...selfApprovalNodes(task, live, actions), ...operationNodes(task)];
  const publishing = live ? publishSection(task, publish) : null; if (publishing) nodes.push(publishing);
  if (task.revokedAt !== null) nodes.push(note("请求授权已撤销；此记录不能证明执行已取消或完成。", "hint revoked-note"));
  const request = el("details", "request"); request.append(el("summary", "", "查看我发出的原始请求"), el("p", "", task.input)); nodes.push(request);
  const scope = el("div", "scope-note"); scope.append(icon("user"), el("span", "", "结果仅本人可见")); nodes.push(scope);
  if (live && liveStates.includes(task.state)) { const row = el("div", "task-actions"); row.append(button("取消任务", () => actions.cancel(), "button danger")); nodes.push(row); }
  return nodes;
}

function section(title: string): HTMLElement { const box = el("section", "process-section"); box.append(el("h3", "", title)); return box; }
const stateEvents: Record<TaskView["state"], [string, boolean]> = {
  waiting_for_account: ["等待工作账号连接", true], waiting_for_approval: ["等待你确认操作", true], waiting_for_input: ["等待你的回复", true], queued: ["已排队", true], running: ["执行中", true],
  completed: ["执行完成", false], failed: ["执行失败", false], cancelled: ["已取消", false], unknown: ["执行状态未确认", true], unavailable: ["执行尚不可用", true],
};
/** Only events the fields prove: creation, revocation, and the current/final status. */
function timeline(task: TaskView): HTMLElement {
  const events: Array<{ title: string; wait: boolean; time?: number }> = [{ title: "请求已创建", wait: false, time: task.createdAt }];
  if (task.revokedAt !== null) events.push({ title: "请求授权已撤销", wait: true, time: task.revokedAt });
  const [title, wait] = stateEvents[task.state];
  events.push({ title, wait, ...(task.state === "completed" && task.result ? { time: task.result.completedAt } : {}) });
  const list = el("ol", "timeline");
  for (const event of events) {
    const item = el("li"), head = el("div", "timeline-head");
    head.append(el("span", "", event.title)); if (event.time !== undefined) head.append(el("time", "", dateText(event.time)));
    item.append(el("span", event.wait ? "event-dot wait" : "event-dot"), head); list.append(item);
  }
  return list;
}

function processNodes(task: TaskView, caller: string, agentName: string | undefined): HTMLElement[] {
  const facts = section("技术记录");
  facts.append(rows("process-facts", [["任务 ID", task.id], ["发起人", caller + " · " + task.owner], ["Agent", task.agent.agentId + " · 版本 " + task.agent.revision + (agentName ? " · " + agentName : "")], ["Agent 所有者", task.agent.ownerAccountId], ["来源", sources[task.source]], ["请求版本", String(task.revision)], ["收到于", dateText(task.createdAt)]]));
  const accounts = section("本次请求的工作账号");
  if (!task.pins.length) accounts.append(note("本次请求未固定工作账号。"));
  for (const pin of task.pins) {
    const row = el("div", "process-item"); row.append(el("strong", "", providerName(pin.provider, task)));
    row.append(note(pin.identity ? pin.identity.displayName + " · " + (pin.identity.organizationId || "未提供组织") : "尚未选择外部身份"));
    if (pin.identity) row.append(note("外部身份：" + pin.identity.subjectId));
    row.append(note(pin.generation === null ? "尚未固定授权版本" : "授权版本：" + pin.generation)); accounts.append(row);
  }
  const approvals = section("具体操作确认");
  if (!task.approvals.length) approvals.append(note("暂无操作确认请求。"));
  for (const approval of task.approvals) {
    const row = el("div", "process-item"); row.append(el("strong", "", "操作 " + approval.actionId));
    row.append(rows("process-facts", [["工作账号", providerName(approval.provider, task)], ["目标", approval.target], ["预期影响", approval.effect], ["状态", approvalStates[approval.state]], ["到期于", dateText(approval.expiresAt)]])); approvals.append(row);
  }
  if (task.selfApprovals.length) {
    const own = section("Agent 自我修改确认");
    for (const approval of task.selfApprovals) {
      const row = el("div", "process-item"); row.append(el("strong", "", selfKinds[approval.kind]));
      row.append(rows("process-facts", [["状态", selfStates[approval.state]], ["基于 Agent 版本", String(approval.agentRevision)], ["到期于", dateText(approval.expiresAt)], ...approval.items.map(item => [item.label + (item.tier === "confirm" ? "（需确认）" : ""), item.before + " → " + item.after] as const), ...(approval.outcome === null ? [] : [["结果", approval.outcome] as const])])); own.append(row);
    }
    approvals.append(...own.childNodes);
  }
  const operations = section("个人操作记录");
  if (!task.operations.length) operations.append(note("暂无已记录的个人操作。"));
  for (const operation of task.operations) {
    const row = el("div", "process-item"); row.append(el("strong", "", "操作 " + operation.actionId));
    row.append(rows("process-facts", [["操作 ID", operation.operationId], ["结果", outcomeLabels[operation.outcome]], ["完成于", dateText(operation.completedAt)]])); operations.append(row);
  }
  const events = section("过程"); events.append(timeline(task));
  return [facts, accounts, approvals, operations, events];
}

function panelOptions(events: EventsInput, showQuestion: boolean, initial?: string): { alive(): boolean; followMs?: number; onTerminal(): void; showQuestion: boolean; initial?: string } {
  const options: { alive(): boolean; followMs?: number; onTerminal(): void; showQuestion: boolean; initial?: string } = { alive: events.alive, onTerminal: events.onTerminal, showQuestion };
  if (initial !== undefined) options.initial = initial;
  if (events.followMs !== undefined) options.followMs = events.followMs;
  return options;
}

/** Reads this task's step trace; `alive` is false once this detail is no longer the one on screen. Absent: no trace UI. */
export interface TraceInput { load: TraceLoader; alive(): boolean }
/** Live run events of a still-running task; `onTerminal` fires once when the log reaches its end. Absent: no live panel. */
export interface EventsInput { load: EventLoader; alive(): boolean; onTerminal(): void; followMs?: number }
/** What the 协作 tab needs; absent (or a task without `collaboration`): no tab. */
export type CollaborationInput = Omit<CollaborationOptions, "live"> & { load(): Promise<unknown> };
export interface DetailOptions { collaboration?: CollaborationInput; caller: string; agentName: string | undefined; tab: DetailTab; onTab(tab: DetailTab): void; actions: TaskActions; interactive: boolean; trace?: TraceInput; events?: EventsInput; publish?: PublishInput }
/** The right-hand detail: head, meta, tabs. Both tab bodies are built once, so a reply draft survives a tab switch. */
export function taskDetail(task: TaskView, options: DetailOptions): HTMLElement[] {
  const live = options.interactive && !task.linkedHistory && task.revokedAt === null && task.state !== "unavailable";
  const top = el("div", "detail-top"), needsYou = live && (task.attention !== null || task.state === "waiting_for_input" || task.state === "waiting_for_approval" || task.state === "waiting_for_account");
  top.append(taskBadgeNode(task));
  if (needsYou) top.append(statusBadge("warn", "需要你处理"));
  if (task.rehearsal) top.append(rehearsalBadge());
  if (task.linkedHistory) top.append(statusBadge("neutral", "已关联帐号的历史任务"));
  top.append(el("span", "detail-id", "TASK " + task.id.slice(0, 8)));
  const meta = rows("detail-meta", [["来源", sources[task.source]], ["发起者", options.caller], ["Agent", options.agentName ?? "助手"], ["范围", "仅本人可见"]]);
  // The trace is read only when Telemetry is first shown (or the owner asks why a task stopped), never on every list render.
  const steps = options.trace ? tracePanel(options.trace.load, { live: liveStates.includes(task.state), alive: options.trace.alive, taskId: task.id }) : null;
  // The waiting_for_input card shows the question next to the reply box; the panel must not say it a second time. A running task's card text area becomes the panel, so the panel seeds the card's copy and the first paint already names the state.
  const stream = options.events && live && liveStates.includes(task.state) ? streamPanel(options.events.load, panelOptions(options.events, task.state !== "waiting_for_input", task.state === "running" ? stateEvents[task.state][0] : undefined)) : null;
  const collab = options.collaboration && task.collaboration !== null ? collaborationPanel(options.collaboration.load, { ...options.collaboration, live: liveStates.includes(task.state) }) : null;
  // A revision token in the report switches to 协作 and reveals the row.
  let openRevision: ((revisionId: string) => void) | undefined;
  const resultBase = resultNodes(task, live, options.actions, options.trace, options.publish, collab === null ? undefined : id => openRevision?.(id));
  // A running task's static progress line says less than the live panel, so the panel takes the card's text area; the card shell and the owner actions keep their place. Queued and waiting states keep their copy: it names what the panel cannot.
  if (stream !== null && task.state === "running") resultBase[0]!.replaceChildren(stream.node);
  const panels: Record<DetailTab, HTMLElement[]> = { result: stream === null || task.state === "running" ? resultBase : [resultBase[0]!, stream.node, ...resultBase.slice(1)], process: processNodes(task, options.caller, options.agentName), collab: collab ? [collab.node] : [], telemetry: steps ? [steps.node] : [note("此任务没有可用的执行轨迹。")] };
  const body = el("div", "task-body"), tabs = el("div", "detail-tabs");
  body.id = "task-tabpanel"; body.setAttribute("role", "tabpanel");
  tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "任务详情视图");
  const buttons = new Map<DetailTab, HTMLButtonElement>(), order: DetailTab[] = collab ? ["result", "process", "collab", "telemetry"] : ["result", "process", "telemetry"];
  const show = (tab: DetailTab) => {
    body.replaceChildren(...panels[tab]); body.setAttribute("aria-labelledby", "task-tab-" + tab);
    if (tab === "telemetry") steps?.start();
    if (tab === "collab") collab?.start();
    if (tab === "result") stream?.start();
    for (const [key, item] of buttons) { item.className = key === tab ? "active" : ""; item.setAttribute("aria-selected", String(key === tab)); item.setAttribute("tabindex", key === tab ? "0" : "-1"); }
  };
  openRevision = id => { options.onTab("collab"); show("collab"); collab?.reveal(id); buttons.get("collab")?.focus(); };
  const labels: Record<DetailTab, string> = { result: "任务与结果", process: "执行过程", collab: "协作", telemetry: "Telemetry" };
  for (const key of order) {
    const label = labels[key];
    const item = button(label, () => { options.onTab(key); show(key); }, "");
    item.id = "task-tab-" + key; item.setAttribute("role", "tab"); item.setAttribute("aria-controls", body.id);
    item.addEventListener("keydown", (event: KeyboardEvent) => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      const next = order[(order.indexOf(key) + step + order.length) % order.length]!;
      options.onTab(next); show(next); buttons.get(next)?.focus();
    });
    buttons.set(key, item); tabs.append(item);
  }
  show(order.includes(options.tab) ? options.tab : "result");
  const sourceNote = task.attentionSource ? [note("待处理项来自成员子任务「" + task.attentionSource.agentName + "」。" + (collab ? "请在“协作”页签里处理。" : ""), "hint attention-source")] : [];
  const marked = task.rehearsal ? [note("演练任务：使用示例数据，不会连接 DWS，也不会执行任何真实操作。", "hint rehearsal-note")] : [];
  const title = el("h2", "", task.title || "（未命名任务）"); title.title = task.title;
  return [top, title, ...marked, ...sourceNote, meta, tabs, body];
}
