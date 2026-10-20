import type { FeatureContext } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { clearSkillNodes } from "./skill-picker.ts";
import { createSkillRootBrowser, type RootSaveResult } from "./skill-root-browser.ts";

interface SkillRoot { id: string; label: string; path: string; error?: string }
export interface SkillRoots {
  readonly node: HTMLElement;
  load(): Promise<void>;
  /** Number of discovery roots currently loaded. */
  count(): number;
  isDirty(): boolean;
  isBusy(): boolean;
  updateControls(): void;
  beforeLeave(): Promise<boolean>;
  dispose(): void;
}
export interface SkillRootsOptions { onSaved?: () => void | Promise<void>; canWrite?: () => boolean; onStateChange?: () => void }
const rootProblems: Record<string, string> = {
  skill_root_invalid_path: "路径必须是规范的绝对路径。", skill_root_missing: "目录不存在。",
  skill_root_not_directory: "该路径不是目录。", skill_root_symlink: "路径含符号链接，请选择实际目录。",
  skill_root_private: "不能使用 VoxLoom 私有数据目录。", skill_root_duplicate: "该目录或名称编号已经存在。",
};
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid settings");
  return value as Record<string, unknown>;
}
function parseRoots(value: unknown, shared = false): SkillRoot[] {
  const settings = record(value), entries = shared ? settings.sharedSkillRoots ?? [] : settings.skillRoots;
  if (!Array.isArray(entries) || entries.length > 16) throw new Error("Invalid Skill roots");
  const ids = new Set<string>(), paths = new Set<string>();
  const roots = entries.map(value => {
    const row = record(value);
    if (typeof row.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(row.id) || ids.has(row.id) ||
      typeof row.label !== "string" || !row.label.trim() || row.label.length > 60 ||
      typeof row.path !== "string" || !row.path || row.path.length > 1024 || paths.has(row.path)) throw new Error("Invalid Skill root");
    ids.add(row.id); paths.add(row.path); return { id: row.id, label: row.label, path: row.path } as SkillRoot;
  });
  if (!shared && settings.skillRootStatus !== undefined) {
    if (!Array.isArray(settings.skillRootStatus)) throw new Error("Invalid root status");
    for (const value of settings.skillRootStatus) {
      const state = record(value);
      if (typeof state.id !== "string" || typeof state.ok !== "boolean") throw new Error("Invalid root status");
      const row = roots.find(root => root.id === state.id);
      if (row && !state.ok) row.error = typeof state.error === "string" && Object.hasOwn(rootProblems, state.error) ? rootProblems[state.error]! : "目录不可用，请检查路径。";
    }
  }
  return roots;
}
const refs = (roots: readonly SkillRoot[]) => roots.map(({ id, label, path }) => ({ id, label, path }));
function generatedId(label: string, path: string, roots: readonly SkillRoot[]): string {
  let hash = 2166136261;
  for (const character of label + "\n" + path) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  const stem = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 20) || "skills";
  const base = stem + "-" + (hash >>> 0).toString(16).padStart(8, "0"); let candidate = base, suffix = 2;
  while (roots.some(row => row.id === candidate)) candidate = base.slice(0, 27) + "-" + suffix++;
  return candidate;
}

export function createSkillRoots(ctx: FeatureContext, options: SkillRootsOptions = {}): SkillRoots {
  const node = el("section", "panel skill-roots-panel");
  let roots: SkillRoot[] = [], message = "", disposed = false, loaded = false, locked = false, busy = false, epoch = 0, rendered = 0;
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const live = (token: number) => current() && token === epoch;
  const writable = () => ctx.session.operator && loaded && !locked && !busy && (options.canWrite?.() ?? true);
  const browser = createSkillRootBrowser(ctx, node, { canSave: writable, onClose: () => { controls(); options.onStateChange?.(); }, restoreFocus: () => node.querySelector<HTMLButtonElement>("[data-add-root]")?.focus(), onAdd: async (path, label) => {
    if (label.length > 60) return { ok: false, error: "名称最多 60 字。" };
    if (roots.length >= 16) return { ok: false, error: "最多配置 16 个发现目录。" };
    if (roots.some(root => root.path === path)) return { ok: false, error: "该目录已经添加。" };
    return save([...refs(roots), { id: generatedId(label, path, roots), label, path }]);
  } });
  function action(text: string, fn: () => void, stamp: number, className?: string) {
    const control = button(text, () => {
      if (!current() || !control.isConnected || control.disabled || stamp !== rendered) return;
      try { ctx.guard(); } catch { return; } fn();
    }, className); return control;
  }
  function controls() {
    for (const control of Array.from(node.querySelectorAll<HTMLButtonElement>("button"))) control.disabled = browser.isOpen() || (control.dataset.refresh === "true" ? busy || !(options.canWrite?.() ?? true) : !writable());
    browser.updateControls(); node.setAttribute("aria-busy", String(busy));
  }
  function render() {
    const stamp = ++rendered, heading = el("div", "panel-title"), actions = el("div", "skill-roots-actions"), refresh = action("刷新目录", () => { void load(); }, stamp);
    refresh.dataset.refresh = "true"; actions.append(refresh);
    if (ctx.session.operator) {
      const add = action("添加目录", () => { browser.open(); controls(); options.onStateChange?.(); }, stamp, "button primary");
      add.dataset.addRoot = "true"; actions.append(add);
    }
    heading.append(el("h2", "", "Skill 发现目录"), actions);
    const feedback = status(); feedback.textContent = message; clearSkillNodes(node);
    node.append(heading, note(ctx.session.operator ? "统一管理共享发现目录。添加后立即可选，每个 Agent 单独选择 Skills。" : "这些发现目录由 operator 统一管理。选择下方 Agent，即可配置它使用的 Skills。"), feedback);
    if (roots.length) {
      const table = el("table", "agents-table fluid skill-roots-table"), head = el("tr");
      for (const label of ["名称", "目录", "状态", ...(ctx.session.operator ? [""] : [])]) head.append(el("th", "", label)); table.append(head);
      for (const root of roots) {
        const row = el("tr"), state = el("td", "", root.error || "可用"); if (root.error) state.setAttribute("role", "alert");
        row.append(el("td", "", root.label), el("td", "mono", root.path), state);
        if (ctx.session.operator) { const cell = el("td"); cell.append(action("删除目录 " + root.label, () => { void save(refs(roots.filter(item => item.id !== root.id))); }, stamp)); row.append(cell); }
        table.append(row);
      }
      node.append(tableScroll(table));
    } else if (loaded) node.append(note(ctx.session.operator ? "尚未添加发现目录。点击“添加目录”浏览并保存。" : "operator 尚未配置共享发现目录。"));
    controls();
  }
  async function load() {
    if (!current() || busy || browser.isOpen()) return;
    busy = true; const token = ++epoch; message = "正在读取发现目录…"; render(); options.onStateChange?.();
    try {
      ctx.guard(); const settings = await ctx.request("/settings"), own = parseRoots(settings), shared = ctx.session.operator ? [] : parseRoots(settings, true);
      if (!live(token)) return; ctx.guard(); roots = [...shared, ...own.filter(root => !shared.some(item => item.path === root.path))]; loaded = true; locked = false; message = "";
    } catch { if (live(token)) { loaded = false; locked = true; message = "发现目录读取失败，请刷新后重试。"; } }
    finally { if (live(token)) { busy = false; render(); options.onStateChange?.(); } }
  }
  async function save(next: Array<{ id: string; label: string; path: string }>): Promise<RootSaveResult> {
    if (!current() || !writable()) return { ok: false, error: "请先刷新目录后重试。" };
    busy = true; const token = ++epoch; message = "正在保存发现目录…"; render(); options.onStateChange?.(); let confirmed = false;
    try {
      ctx.guard(); const result = parseRoots(await ctx.request("/settings", { method: "PATCH", body: { skillRoots: next } }));
      if (!live(token)) return { ok: false }; ctx.guard();
      if (JSON.stringify(refs(result)) !== JSON.stringify(next)) throw new Error("Mismatched Skill roots");
      const persisted = parseRoots(await ctx.request("/settings"));
      if (!live(token)) return { ok: false }; ctx.guard();
      if (JSON.stringify(refs(persisted)) !== JSON.stringify(next)) throw new Error("Unconfirmed Skill roots");
      confirmed = true; roots = persisted; message = "目录已保存，正在刷新 Skills…"; render(); await options.onSaved?.();
      if (!live(token)) return { ok: false };
      message = "发现目录已保存。请在下方列表选择 Skills。"; ctx.notify("Skill 发现目录已保存。"); return { ok: true };
    } catch (cause) {
      if (!live(token)) return { ok: false };
      if (confirmed) { message = "目录已保存；Skills 列表刷新失败，请刷新列表。"; return { ok: true }; }
      const error = cause && typeof cause === "object" ? cause as { status?: number; code?: string; index?: number } : {};
      if (error.status === 400 || error.status === 403) {
        const reason = error.status === 403 ? "只有 operator 可以管理发现目录。" : error.code && Object.hasOwn(rootProblems, error.code) ? rootProblems[error.code]! : "目录未通过校验，请检查后重试。";
        message = "目录未保存。"; return { ok: false, error: reason };
      }
      locked = true; message = "操作结果未确认，请取消并刷新目录核对后继续。不会自动重发。"; return { ok: false, error: message };
    } finally { if (live(token)) { busy = false; render(); options.onStateChange?.(); } }
  }
  render();
  return { node, load, count: () => roots.length, isDirty: () => browser.isOpen(), isBusy: () => busy || browser.isOpen(), updateControls: controls,
    beforeLeave: async () => !current() || !busy && !browser.isOpen(),
    dispose() { disposed = true; browser.dispose(); epoch++; rendered++; busy = false; roots = []; clearSkillNodes(node); },
  };
}
