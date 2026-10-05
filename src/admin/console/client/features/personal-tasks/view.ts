import { button, el, note } from "../../ui/dom.ts";
import { dateText } from "../personal-account/metadata.ts";
import type { TaskView } from "./model.ts";
const states: Record<TaskView["state"], string> = { waiting_for_account: "等待工作账号", waiting_for_approval: "等待操作确认", waiting_for_input: "等待你的回复", queued: "已排队", running: "执行中", completed: "执行已完成", failed: "执行失败", cancelled: "执行已取消", unknown: "执行状态未确认", unavailable: "请求已保留，执行尚不可用" };
const sources = { web: "网页", dingtalk: "钉钉", routine: "定时任务" };
export function taskRows(tasks: TaskView[], open: (id: string) => void): HTMLElement {
  const panel = el("section", "panel personal-panel"), heading = el("div", "panel-title"); heading.append(el("h2", "", "本人请求"), el("span", "mono", String(tasks.length))); panel.append(heading);
  if (!tasks.length) panel.append(note("尚无个人任务。"));
  for (const task of tasks) {
    const row = el("div", "personal-row personal-task-row"), copy = el("div", "personal-copy"), state = el("div", "personal-state");
    copy.append(button(task.input, () => open(task.id), "personal-task-link"), note(task.agent.agentId + " · 版本 " + task.agent.revision + " · " + sources[task.source]));
    state.append(el("strong", "", states[task.state]), note(dateText(task.createdAt)));
    if (task.revokedAt !== null) state.append(note("请求授权已撤销；执行是否停止尚未确认。")); row.append(copy, state); panel.append(row);
  }
  return panel;
}
function facts(title: string, values: Array<[string, string]>): HTMLElement {
  const panel = el("section", "panel personal-panel"), header = el("div", "panel-title"), dl = el("dl", "personal-facts"); header.append(el("h2", "", title));
  for (const [name, value] of values) dl.append(el("dt", "", name), el("dd", "", value)); panel.append(header, dl); return panel;
}
export function taskDetail(task: TaskView, caller: string): HTMLElement {
  const content = el("div", "personal-task-detail");
  content.append(facts("任务请求", [["发起人", caller + " · " + task.owner], ["任务 ID", task.id], ["原始请求", task.input], ["Agent", task.agent.agentId + " · 版本 " + task.agent.revision], ["Agent 所有者", task.agent.ownerAccountId], ["来源", sources[task.source]], ["请求版本", String(task.revision)], ["收到于", dateText(task.createdAt)]]));
  const execution = facts("执行状态", [["状态", states[task.state]]]);
  if (task.state === "unavailable") execution.append(note("执行功能暂不可用。保留请求不代表操作已执行。"));
  if (task.revokedAt !== null) execution.append(note("请求授权已撤销；此记录不能证明执行已取消或完成。")); content.append(execution);
  const accountPanel = el("section", "panel personal-panel"), accountTitle = el("div", "panel-title"); accountTitle.append(el("h2", "", "本次请求的工作账号")); accountPanel.append(accountTitle);
  if (!task.pins.length) accountPanel.append(note("本次请求未固定工作账号。"));
  for (const pin of task.pins) {
    const row = el("div", "personal-row"), copy = el("div", "personal-copy"); copy.append(el("h3", "", pin.provider === "a1" ? "a1 + acode" : "DWS"));
    copy.append(note(pin.identity ? pin.identity.displayName + " · " + (pin.identity.organizationId || "未提供组织") : "尚未选择外部身份"));
    if (pin.identity) copy.append(note("外部身份：" + pin.identity.subjectId)); copy.append(note(pin.generation === null ? "尚未固定授权版本" : "授权版本：" + pin.generation)); row.append(copy); accountPanel.append(row);
  }
  content.append(accountPanel);
  const approvals = el("section", "panel personal-panel"), approvalTitle = el("div", "panel-title"); approvalTitle.append(el("h2", "", "具体操作确认")); approvals.append(approvalTitle, note("以下是已冻结的请求内容；执行功能暂不可用，当前不能作出决定。"));
  if (!task.approvals.length) approvals.append(note("暂无操作确认请求。"));
  for (const approval of task.approvals) approvals.append(facts("操作 " + approval.actionId, [["工作账号", approval.provider === "a1" ? "a1 + acode" : "DWS"], ["目标", approval.target], ["预期影响", approval.effect], ["状态", { pending: "待确认", approved: "已批准", consumed: "已使用" }[approval.state]], ["到期于", dateText(approval.expiresAt)]]));
  content.append(approvals); return content;
}
