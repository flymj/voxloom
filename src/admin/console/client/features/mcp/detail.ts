import { button, el, note } from "../../ui/dom.ts";
import { confirmCheckbox, errorBar, levelBadge, relativeTime, statusBadge, foldSection, type StatusKind } from "../../ui/index.ts";
import { credentialLines, type CredentialPartRef } from "./credential-lines.ts";
import { LOWER_CONFIRM_TEXT, REASON_TEXT, SOURCE_TEXT, WRITE_EXPLAIN_TEXT } from "./messages.ts";
import { LEVELS, countsText, hostOf, isBlocked, type Level, type McpServer, type McpTool, type StatusState } from "./model.ts";

export interface ToolsState { kind: "loading" | "ready" | "error" | "needs_credential"; tools: McpTool[]; error: string }
export interface DetailView { server: McpServer; tools: ToolsState; editLevels: boolean; pending: { tool: string; level: Level } | null; busy: boolean }
export interface DetailActions {
  test(): void; edit(): void; credential(): void; remove(): void;
  rotate(part: CredentialPartRef): void; clear(part: CredentialPartRef): void;
  toggleEdit(): void; setLevel(tool: string, level: Level): void; confirmLevel(): void; cancelLevel(): void;
  setBlocked(tool: string, blocked: boolean): void; setWrite(allow: boolean): void; retryTools(): void;
}

const STATUS: Record<StatusState, [StatusKind, string]> = {
  connected: ["ok", "已连接"], missing_credential: ["warn", "缺凭据"], unauthorized: ["error", "401 未认证"], unreachable: ["error", "不可达"],
  invalid: ["error", "协议不兼容"], no_tools: ["warn", "工具为空"], unchecked: ["neutral", "未检查"],
};
export const statusView = (s: McpServer): { kind: StatusKind; text: string } => ({ kind: STATUS[s.status.state][0], text: STATUS[s.status.state][1] });
const lastError = (s: McpServer): string => ["connected", "unchecked"].includes(s.status.state) ? "无" : REASON_TEXT[s.status.state] ?? "无";

function block(title: string, ...content: Array<Node | string>): HTMLElement {
  const box = el("section", "vm-block"); box.append(el("h3", "", title), ...content); return box;
}
function toolsTable(v: DetailView, a: DetailActions): HTMLElement {
  const s = v.server, table = el("table", "vl-grid vm-tools"), head = el("tr");
  for (const text of ["工具", "级别 · 来源", "可用"]) head.append(el("th", "", text));
  const thead = el("thead"), body = el("tbody"); thead.append(head);
  for (const t of v.tools.tools) {
    const tr = el("tr"); tr.dataset.tool = t.name;
    const name = el("td", "vm-tool-name"); name.append(el("span", "mono", t.name)); if (t.description) name.append(el("span", "muted vm-desc", t.description));
    const levelCell = el("td", "vm-level-cell");
    if (v.editLevels) {
      const pick = el("select"); pick.id = "mcp-level-" + t.name; pick.setAttribute("aria-label", t.name + " 级别");
      for (const [value, text] of LEVELS) { const opt = el("option", "", text); opt.value = value; pick.append(opt); }
      pick.value = v.pending?.tool === t.name ? v.pending.level : t.level; pick.disabled = v.busy;
      pick.addEventListener("change", () => a.setLevel(t.name, pick.value as Level));
      levelCell.append(pick);
    } else levelCell.append(levelBadge(t.level, t.reason));
    levelCell.append(el("span", "muted vm-source", " " + (SOURCE_TEXT[t.levelSource] ?? "")));
    if (t.levelSource === "override") levelCell.append(el("span", "muted vm-source", "（服务声明：" + (LEVELS.find(([x]) => x === t.declaredLevel)?.[1] ?? "") + "）"));
    if (t.declarationChanged) levelCell.append(el("span", "vm-warn", " ⚠ 服务声明已变化"));
    if (s.readOnly && t.level !== "read" && t.share !== "denied") levelCell.append(el("span", "muted vm-source", " 只读模式下隐藏"));
    if (v.pending?.tool === t.name) {
      const panel = el("div", "vm-ack");
      const ok = button("确认修改", () => a.confirmLevel(), "button small primary"); ok.disabled = true;
      const c = confirmCheckbox(LOWER_CONFIRM_TEXT, checked => { ok.disabled = !checked; });
      c.el.querySelector("input")!.id = "mcp-ack-" + t.name;
      panel.append(c.el, ok, button("取消", () => a.cancelLevel(), "button small"));
      levelCell.append(panel);
    }
    const avail = el("td"), box = el("input"); box.type = "checkbox"; box.id = "mcp-tool-on-" + t.name; box.setAttribute("aria-label", "可用 " + t.name);
    const viaRule = isBlocked(s, t) && !s.tools.deny.includes(t.name);
    box.checked = !isBlocked(s, t); box.disabled = v.busy || viaRule; if (viaRule) box.title = "已被高级规则屏蔽";
    box.addEventListener("change", () => a.setBlocked(t.name, !box.checked));
    avail.append(box, el("span", "muted", box.checked ? " 可用" : viaRule ? " 规则屏蔽" : " 已屏蔽"));
    tr.append(name, levelCell, avail); body.append(tr);
  }
  table.append(thead, body); return table;
}

/** The detail pane of one MCP server (spec §4.2). Pure render from `v`; every interaction goes through `a`. */
export function renderDetail(v: DetailView, a: DetailActions): HTMLElement {
  const s = v.server, root = el("div", "vm-detail");
  const head = el("div", "vm-head"), title = el("div");
  title.append(el("h2", "", s.label), el("span", "mono muted", s.serverId));
  const acts = el("div", "vm-head-actions");
  acts.append(button("测试连接", a.test, "button small"), button("编辑", a.edit, "button small"), button("凭证", a.credential, "button small"), button("删除", a.remove, "button small danger"));
  head.append(title, acts);
  root.append(head, el("p", "vm-url mono", s.url), block("认证", credentialLines(s, { rotate: a.rotate, clear: a.clear })));

  const st = statusView(s), line = el("div", "vm-status");
  line.append(statusBadge(st.kind, st.text));
  if (s.status.checkedAt !== null) line.append(el("span", "muted", `（${relativeTime(s.status.checkedAt)}）`));
  if (s.status.counts) line.append(el("span", "muted", " " + countsText(s.status.counts)));
  line.append(el("p", "vm-lasterr", "最近错误：" + lastError(s)));
  root.append(block("状态", line));

  const used = el("div");
  const names = [...s.usedBy.agents.map(x => "助手「" + x.name + "」"), ...s.usedBy.installations.map(x => "群会话「" + x.label + "」")];
  used.append(el("p", "", names.length ? names.join("、") : "暂无"));
  root.append(block("用于", used));

  const write = el("label", "check-row flat"), wbox = el("input"); wbox.type = "checkbox"; wbox.id = "mcp-detail-write"; wbox.checked = !s.readOnly; wbox.disabled = v.busy;
  wbox.addEventListener("change", () => a.setWrite(wbox.checked));
  write.append(wbox, el("span", "", "允许写工具"));
  root.append(block("权限", write, note(s.readOnly ? "当前只读：写和高风险工具不会提供给 Agent。" : WRITE_EXPLAIN_TEXT)));

  const tools = el("div");
  if (v.tools.kind === "loading") tools.append(note("正在读取工具…"));
  else if (v.tools.kind === "needs_credential") tools.append(note("配置凭据后可查看工具。"));
  else if (v.tools.kind === "error") { tools.append(errorBar({ message: "无法读取工具：" + v.tools.error, retry: a.retryTools })); }
  else if (!v.tools.tools.length) tools.append(note("服务没有提供工具。"));
  else {
    const bar = el("div", "vm-tools-bar");
    bar.append(el("span", "muted", `共 ${v.tools.tools.length} 个`), button(v.editLevels ? "完成" : "调整级别", a.toggleEdit, "button small"));
    tools.append(bar, toolsTable(v, a));
  }
  root.append(block("工具", tools));

  const fold = foldSection({ title: "高级", summary: () => "静态请求头 · 超时 · 过滤规则" });
  const rules = [s.tools.allow.length ? "允许：" + s.tools.allow.join("、") : "", s.tools.deny.length ? "屏蔽：" + s.tools.deny.join("、") : "", s.tools.confirm.length ? "旧规则（需确认）：" + s.tools.confirm.join("、") : ""].filter(Boolean);
  fold.body.append(
    el("p", "", "静态请求头（明文）：" + (s.headerNames.length ? s.headerNames.join("、") : "无") + "；值不回显，可在「编辑」中修改"),
    el("p", "", "超时：" + (s.timeoutMs ? s.timeoutMs / 1000 + " 秒" : "默认")),
    el("p", "", "过滤规则（旧）：" + (rules.length ? rules.join("；") : "无")), el("p", "muted", "地址：" + hostOf(s.url)));
  root.append(fold.el);
  return root;
}
