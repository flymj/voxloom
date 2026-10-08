import { button, el, note, tableScroll } from "../../ui/dom.ts";
import type { TeamRecord, TrialRecord } from "./model.ts";

export function area(id: string, value: string, rows = 2): HTMLTextAreaElement {
  const node = el("textarea"); node.id = id; node.name = id; node.value = value; node.rows = rows; return node;
}
export function section(title: string, hint = ""): HTMLElement {
  const node = el("section", "panel"), head = el("div", "panel-title"); head.append(el("h2", "", title));
  if (hint) head.append(el("span", "", hint));
  node.append(head); return node;
}
/** The exact text the host injects: kept in collapsed blocks so a long coordinator brief does not push the editor away. */
export function collapsible(title: string, text: string): HTMLElement {
  const node = el("details", "team-preview"); node.append(el("summary", "", title), el("pre", "instruction-summary", text)); return node;
}
export function link(text: string, hash: string, go: (hash: string) => void): HTMLAnchorElement {
  const node = el("a", "", text); node.setAttribute("href", hash);
  node.addEventListener("click", event => { event.preventDefault(); go(hash); });
  return node;
}

export interface TeamListActions {
  edit(team: TeamRecord): void; trial(team: TeamRecord): void; remove(team: TeamRecord): void;
  coordinatorName(team: TeamRecord): string; go(hash: string): void;
}
export function renderTeamList(host: HTMLElement, teams: readonly TeamRecord[], trials: Record<string, TrialRecord>, actions: TeamListActions, busy: boolean): void {
  const panel = el("section", "panel"), title = el("div", "panel-title");
  title.append(el("h2", "", "协作团队"), el("span", "", "一个协调 Agent 加若干角色成员；协调者只调用团队成员。"));
  const table = el("table", "agents-table fluid"), head = el("tr");
  for (const label of ["团队", "协调者", "成员", "状态", "上次试运行", "操作"]) head.append(el("th", "", label));
  table.append(head);
  for (const team of teams) {
    const row = el("tr"), state = el("td"), run = el("td"), ops = el("td");
    state.append(el("span", team.enabled ? "status" : "status off", team.enabled ? "已启用" : "已停用"), el("span", "tag scope", team.policy.restrictCalls ? "限定调用" : "不限定"));
    const trial = trials[team.teamId];
    if (trial) run.append(link(new Date(trial.at).toLocaleString("zh-CN"), "#tasks/" + trial.taskId, actions.go)); else run.append(document.createTextNode("—"));
    const edit = button("编辑 " + team.name, () => actions.edit(team)), test = button("试运行 " + team.name, () => actions.trial(team)), del = button("删除 " + team.name, () => actions.remove(team));
    for (const control of [edit, test, del]) control.disabled = busy;
    ops.append(edit, test, del);
    row.append(el("td", "", team.name), el("td", "", actions.coordinatorName(team)), el("td", "", team.members.length + " 个"), state, run, ops);
    table.append(row);
  }
  panel.append(title, tableScroll(table));
  if (!teams.length) panel.append(note("尚无团队。点击“新建团队”，选择协调者并添加角色成员。"));
  host.replaceChildren(panel);
}
