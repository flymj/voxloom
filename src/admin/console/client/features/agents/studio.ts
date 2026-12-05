import { button, el, note } from "../../ui/dom.ts";
import type { AgentFieldChange } from "./model.ts";

/** Presentation-only shell for the agent editor: grouped sections, one visible panel,
 * capability sub-tabs and per-section dirty marks. Draft and validation rules stay in view.ts. */
export interface StudioVisibility { operator: boolean; record: boolean; attention: boolean }
export interface StudioSectionDef { id: string; group: string; title: string; description: string; footer: string; parts: string[] }

const SECTIONS: StudioSectionDef[] = [
  { id: "basic", group: "身份与模型", title: "基本信息", description: "名称、头像与运行方式；这些信息对可访问此 Agent 的成员可见", footer: "生效范围：保存后对所有新会话与新任务生效", parts: ["basic"] },
  { id: "model", group: "身份与模型", title: "模型与思考", description: "主模型、备用模型与思考强度", footer: "备用模型只切换一次，避免多层重试放大", parts: ["model"] },
  { id: "platform", group: "身份与模型", title: "平台与发布", description: "仅平台操作者可见：执行位置与 A2A 对外发布", footer: "平台选项变更会影响外部可见性，保存前请确认", parts: ["platform"] },
  { id: "instructions", group: "行为与资源", title: "指令", description: "Agent 的角色、边界与工作方式", footer: "恢复内置指令只替换草稿，需保存后生效", parts: ["instructions"] },
  { id: "capabilities", group: "行为与资源", title: "能力绑定", description: "Skill、MCP 与知识库共用一份草稿", footer: "能力变更对正在运行的任务不追溯", parts: ["skills", "mcp", "knowledge"] },
  { id: "workspaces", group: "行为与资源", title: "工作目录", description: "Agent 可读写的目录与默认目录", footer: "删除目录只解除绑定，不删除磁盘内容", parts: ["workspaces"] },
  { id: "intro", group: "对外与限制", title: "介绍与名片", description: "对外介绍给使用者看；协作名片给其他 Agent 与成员看", footer: "介绍与名片随 Agent 版本保存，可被其他账号读取", parts: ["intro", "card"] },
  { id: "record", group: "对外与限制", title: "协作记录", description: "其他 Agent 与此 Agent 的协作历史", footer: "只读视图，随任务实时更新", parts: ["record"] },
  { id: "attention", group: "对外与限制", title: "通知节奏", description: "任务进展与结果的通知频率", footer: "保存后对此 Agent 的新任务生效", parts: ["attention"] },
  { id: "limits", group: "对外与限制", title: "访问与限额", description: "聊天访问范围、执行上限与经验整理", footer: "放宽访问范围会消耗所有者模型额度", parts: ["limits"] },
];
const TABS = [["skills", "Skill"], ["mcp", "MCP"], ["knowledge", "知识库"]] as const;
type TabId = typeof TABS[number][0];
// className strings and parentNode walks, not classList/closest: the app harness's DOM stub has neither.
function setClass(node: HTMLElement, name: string, on: boolean) {
  const parts = node.className.split(/\s+/).filter(part => part && part !== name);
  if (on) parts.push(name);
  node.className = parts.join(" ");
}
function fieldOf(node: HTMLElement | null): HTMLElement | null {
  let current: any = node?.parentNode ?? null;
  while (current) {
    if (String(current.className ?? "").split(/\s+/).includes("field")) return current as HTMLElement;
    current = current.parentNode;
  }
  return null;
}

export function studioSections(view: StudioVisibility): StudioSectionDef[] {
  return SECTIONS.filter(section => section.id === "platform" || section.id === "intro" ? view.operator
    : section.id === "record" ? view.record : section.id === "attention" ? view.attention : true);
}

export interface StudioLayoutOptions extends StudioVisibility {
  /** Control groups built by the editor; keys are the `parts` of the section definitions. */
  groups: Record<string, HTMLElement>;
  /** Panel-head actions per section id (停用 Agent, 重新读取模型目录, 恢复内置指令…). */
  headActions?: Record<string, HTMLElement[]>;
}

export function createStudioLayout(options: StudioLayoutOptions) {
  const nav = el("nav", "as-nav"); nav.setAttribute("aria-label", "配置分类");
  const panelHost = el("div", "as-panels");
  const panels = new Map<string, HTMLElement>(), navButtons = new Map<string, HTMLButtonElement>();
  const summaries = new Map<string, HTMLElement>(), revisions: HTMLElement[] = [];
  const sections = studioSections(options);
  const tabButtons = new Map<TabId, HTMLButtonElement>();
  let active = sections[0]?.id ?? "basic";
  function activate(id: string) {
    if (!panels.has(id)) return;
    active = id;
    for (const [key, control] of navButtons) control.setAttribute("aria-current", key === id ? "true" : "false");
    for (const [key, panel] of panels) panel.hidden = key !== id;
  }
  let group = "";
  for (const section of sections) {
    if (section.group !== group) { group = section.group; nav.append(el("div", "as-group", group)); }
    const control = button(section.title, () => activate(section.id), "as-item");
    control.dataset.target = section.id; navButtons.set(section.id, control); nav.append(control);
    const panel = el("section", "as-panel"); panel.id = "section-" + section.id; panel.dataset.panel = section.id;
    const head = el("div", "as-ph"), titles = el("div", "as-titles");
    titles.append(el("h2", "", section.title), note(section.description));
    const acts = el("div", "as-acts"), summary = el("span", "as-summary"); summary.hidden = true;
    summaries.set(section.id, summary); acts.append(summary, ...(options.headActions?.[section.id] ?? []));
    head.append(titles, acts);
    const body = el("div", "as-pb");
    if (section.id === "capabilities") {
      const tabs = el("div", "as-tabs");
      for (const [id, label] of TABS) {
        const tab = button(label, () => activateTab(id), ""); tab.dataset.tab = id; tabButtons.set(id, tab); tabs.append(tab);
      }
      acts.append(tabs);
    }
    for (const part of section.parts) { const content = options.groups[part]; if (content) body.append(content); }
    const footer = el("div", "as-pf"), revision = el("span", "as-rev");
    revisions.push(revision); footer.append(el("span", "", section.footer), revision);
    panel.append(head, body, footer); panels.set(section.id, panel); panelHost.append(panel);
  }
  const tabPanels = Object.fromEntries(TABS.filter(([id]) => options.groups[id]).map(([id]) => [id, options.groups[id]!])) as Record<TabId, HTMLElement>;
  function activateTab(id: TabId) {
    if (!tabPanels[id]) return;
    for (const [key, panel] of Object.entries(tabPanels)) panel.hidden = key !== id;
    for (const [key, tab] of tabButtons) setClass(tab, "as-on", key === id);
  }
  let dirtyControls: HTMLElement[] = [];
  nav.append(note("一次只看一个分区。所有分区共用顶部同一份草稿，保存配置一次提交，不运行 Agent。", "as-tip"));
  activate(active); activateTab("skills");
  return {
    nav, panelsHost: panelHost, panels, tabPanels, activate, activateTab,
    section: () => active,
    setDirty(fields: AgentFieldChange[]) {
      for (const control of dirtyControls) setClass(control, "as-dirty", false);
      dirtyControls = [];
      const dirtySections = new Set(fields.map(field => field.section));
      for (const [id, control] of navButtons) setClass(control, "as-dirty", dirtySections.has(id));
      for (const field of fields) {
        if (!field.controlId) continue;
        const control = fieldOf(panelHost.querySelector("#" + field.controlId));
        if (control) { setClass(control, "as-dirty", true); dirtyControls.push(control); }
      }
    },
    setCounts(counts: { skills?: number; mcp?: string; kbs?: number }) {
      for (const [id, label] of TABS) {
        const value = id === "skills" ? counts.skills : id === "mcp" ? counts.mcp : counts.kbs;
        const tab = tabButtons.get(id);
        if (tab && value !== undefined) tab.textContent = `${label} · ${value}`;
      }
    },
    setRevision(revision: number | null) { for (const item of revisions) item.textContent = revision === null ? "新建" : `修订 v${revision}`; },
    setSummary(id: string, text: string) { const target = summaries.get(id); if (!target) return; target.textContent = text; target.hidden = !text; },
  };
}
export type StudioLayout = ReturnType<typeof createStudioLayout>;
