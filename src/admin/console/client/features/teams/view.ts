import { button, el, input, note, select } from "../../ui/dom.ts";
import type { TeamCheck, TeamRecord } from "./model.ts";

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
/** One inline check finding: blocking is red, a warning amber. The text is the server's message, never HTML. */
export function checkMark(message: string, blocking: boolean): HTMLElement {
  const node = el("p", "team-check-mark " + (blocking ? "blocking" : "warning"), message);
  node.setAttribute("role", blocking ? "alert" : "note");
  return node;
}

export type Readiness = TeamCheck | "loading" | "error" | undefined;
/** Readiness of one team for list rows and the team head. A stopped team is "已停用" whatever the check says. */
export function readinessBadge(team: Pick<TeamRecord, "enabled">, check: Readiness): HTMLElement {
  if (!team.enabled) return el("span", "badge", "已停用");
  if (check === undefined || check === "loading") return el("span", "badge wait", "检查中…");
  if (check === "error") return el("span", "badge wait", "未能检查");
  if (check.status === "blocked") return el("span", "badge blocked", "有阻断");
  const node = el("span", "badge good", "可运行");
  if (check.warnings.length) node.textContent = "可运行 · " + check.warnings.length + " 条提醒";
  return node;
}
export type StatusFilter = "all" | "ready" | "blocked" | "disabled";
export const statusFilters: ReadonlyArray<readonly [StatusFilter, string]> = [["all", "全部"], ["ready", "可运行"], ["blocked", "有阻断"], ["disabled", "停用"]];
export function matchesStatus(team: Pick<TeamRecord, "enabled">, check: Readiness, filter: StatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "disabled") return !team.enabled;
  if (!team.enabled || typeof check !== "object") return false;
  return filter === "ready" ? check.status === "ready" : check.status === "blocked";
}

export interface TeamRowInfo { team: TeamRecord; coordinator: string; purpose: string; check: Readiness }
export interface TeamListActions { open(team: TeamRecord): void; run(team: TeamRecord): void; create(): void }
export interface ListControls { search: HTMLInputElement; filter: HTMLSelectElement; count: HTMLElement }
export function listControls(query: string, filter: StatusFilter, changed: () => void): ListControls {
  const search = input("team-search", query, "search"); search.placeholder = "搜索团队、协调者或说明"; search.setAttribute("aria-label", "搜索团队");
  search.addEventListener("input", changed);
  const status = select("team-status-filter", statusFilters.map(([key, label]) => [key, label] as const), filter); status.setAttribute("aria-label", "按状态筛选");
  status.addEventListener("change", changed);
  return { search, filter: status, count: el("span", "total-pill") };
}
/** Rows are stacked cards, not table cells: a team name and purpose stay readable at any width. */
export function renderTeamRows(host: HTMLElement, rows: readonly TeamRowInfo[], total: number, actions: TeamListActions): void {
  host.replaceChildren();
  if (!total) {
    const empty = el("div", "first-use");
    empty.append(el("h3", "", "还没有协作团队"), note("团队让一个协调 Agent 带着几位成员，按分工协作完成任务。"), button("新建团队", actions.create, "button primary"));
    host.append(empty); return;
  }
  if (!rows.length) { host.append(note("没有匹配的团队，换个关键词或状态试试。")); return; }
  for (const { team, coordinator, purpose, check } of rows) {
    const row = el("article", "team-row"), main = el("div", "team-row-main"), meta = el("div", "team-row-meta"), ops = el("div", "buttons");
    row.dataset.teamId = team.teamId;
    main.append(el("strong", "", team.name), el("p", "hint team-purpose", purpose));
    meta.append(el("span", "", "协调者 " + coordinator), el("span", "", team.members.length + " 位成员"), readinessBadge(team, check));
    const run = button("运行", () => actions.run(team), "button primary"), open = button("打开", () => actions.open(team));
    run.setAttribute("aria-label", "运行 " + team.name); open.setAttribute("aria-label", "打开 " + team.name);
    ops.append(run, open);
    row.append(main, meta, ops); host.append(row);
  }
}
