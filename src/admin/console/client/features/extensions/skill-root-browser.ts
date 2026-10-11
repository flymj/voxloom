import type { FeatureContext } from "../types.ts";
import { button, el, field, input, note, status } from "../../ui/dom.ts";
import { clearSkillNodes } from "./skill-picker.ts";

interface Directory { name: string; path: string }
interface BrowseResult {
  path: string; parentPath: string | null; directories: Directory[];
  roots: Array<{ label: string; path: string }>;
  complete: boolean; status: "ready" | "empty" | "missing" | "unreadable";
}
export interface RootSaveResult { ok: boolean; error?: string }
const safePath = (value: unknown): value is string => typeof value === "string" && value.startsWith("/") && value.length <= 1024 && !/[\u0000-\u001f\u007f]/u.test(value);
function parseBrowse(value: unknown): BrowseResult {
  if (!value || typeof value !== "object") throw new Error("Invalid directory listing");
  const row = value as BrowseResult;
  if (!safePath(row.path) || row.parentPath !== null && !safePath(row.parentPath) ||
    !["ready", "empty", "missing", "unreadable"].includes(row.status) || typeof row.complete !== "boolean" ||
    !Array.isArray(row.directories) || row.directories.length > 2000 || !Array.isArray(row.roots) || row.roots.length > 32 ||
    row.directories.some(item => !item || typeof item.name !== "string" || !item.name || !safePath(item.path)) ||
    row.roots.some(item => !item || typeof item.label !== "string" || !safePath(item.path))) throw new Error("Invalid directory listing");
  return row;
}

/** The operator browses and adds a shared source in the same scoped dialog. */
export function createSkillRootBrowser(ctx: FeatureContext, host: HTMLElement, options: {
  canSave(): boolean;
  onAdd(path: string, label: string): Promise<RootSaveResult>;
  onClose(): void;
  restoreFocus(): void;
}) {
  let dialog: HTMLDialogElement | null = null, disposed = false, generation = 0, saving = false;
  let update = () => {};
  const current = () => !disposed && ctx.isCurrent() && host.isConnected;
  let previousFocus: Element | null = null;
  function close(force = false) {
    const owner = dialog; if (!owner || saving && !force) return;
    dialog = null; generation++; saving = false; update = () => {};
    if (owner.open) owner.close(); clearSkillNodes(owner); owner.remove();
    if (current()) {
      options.onClose();
      if (previousFocus?.isConnected && "focus" in previousFocus) (previousFocus as HTMLElement).focus();
      else options.restoreFocus();
    }
    previousFocus = null;
  }
  function open() {
    if (!current() || dialog || !ctx.session.operator || !options.canSave()) return;
    ctx.guard(); previousFocus = document.activeElement;
    const owner = el("dialog", "skill-root-browser"), header = el("div", "skill-root-browser-head"), heading = el("h2", "", "添加 Skill 发现目录");
    heading.id = "skill-root-browser-title"; owner.setAttribute("aria-labelledby", heading.id);
    header.append(heading, note("选择包含 Skills 的文件夹，保存后所有账号均可使用其中的 Skills。"));
    const body = el("div", "skill-root-browser-body"), footer = el("div", "skill-root-browser-footer");
    let result: BrowseResult | null = null, loading = false, attempted: string | undefined, location = "", label = "", customLabel = false, error = "";
    let shortcuts: BrowseResult["roots"] = [], homePath = "";
    const live = (token: number) => current() && dialog === owner && owner.isConnected && token === generation;
    function action(text: string, fn: () => void, disabled = false, className = "button") {
      const control = button(text, () => { if (current() && dialog === owner && control.isConnected && !control.disabled) { try { ctx.guard(); } catch { return; } fn(); } }, className);
      control.disabled = disabled; return control;
    }
    function render() {
      clearSkillNodes(body); clearSkillNodes(footer);
      const rail = el("aside", "skill-root-browser-places"); rail.append(el("h3", "", "常用位置"), action("主目录", () => { void load(); }, loading || saving));
      for (const root of shortcuts.filter(root => root.path !== homePath)) {
        const control = action(root.label, () => { void load(root.path); }, loading || saving);
        control.title = root.path; if (result?.path === root.path) control.setAttribute("aria-current", "location"); rail.append(control);
      }
      const content = el("div", "skill-root-browser-content"), toolbar = el("div", "skill-root-location");
      const path = input("skill-root-location", location); path.setAttribute("aria-label", "文件夹路径"); path.placeholder = "粘贴路径并前往"; path.disabled = loading || saving;
      path.addEventListener("input", () => { if (current() && path.isConnected && !saving) { location = path.value; update(); } });
      path.addEventListener("keydown", event => { if (event.key === "Enter" && !loading && !saving) { event.preventDefault(); void load(location.trim()); } });
      toolbar.append(action("上一级", () => { if (result?.parentPath) void load(result.parentPath); }, loading || saving || !result?.parentPath), path, action("前往", () => { void load(location.trim()); }, loading || saving));
      const feedback = status(); feedback.textContent = saving ? "正在保存并刷新 Skills…" : loading ? "正在读取文件夹…" : error; if (error) feedback.setAttribute("role", "alert");
      const directories = el("div", "skill-root-directories"); directories.setAttribute("aria-label", "文件夹列表");
      for (const folder of result?.directories ?? []) directories.append(action("打开 " + folder.name, () => { void load(folder.path); }, loading || saving, "skill-root-folder"));
      if (!loading && result && !result.directories.length) directories.append(note(result.status === "empty" ? "没有子文件夹，可添加当前目录。" : result.status === "missing" ? "目录不存在，请返回上一级。" : result.status === "unreadable" ? "目录无法读取，请选择其他目录。" : "没有可选子文件夹。"));
      if (!loading && !result && error) directories.append(action("重试读取", () => { void load(attempted); }, saving));
      if (result && !result.complete) directories.append(note("目录较大，未完整列出。可粘贴完整路径前往。"));
      content.append(toolbar, feedback, directories); body.append(rail, content);
      const selection = el("div", "skill-root-selection"); selection.append(el("span", "", "选中目录"), el("code", "", result?.path ?? "尚未选择"));
      const name = input("skill-root-label", label); name.placeholder = "默认使用文件夹名称"; name.maxLength = 60; name.disabled = loading || saving;
      name.addEventListener("input", () => { if (current() && name.isConnected && !saving) { label = name.value; customLabel = !!label.trim(); } });
      const actions = el("div", "skill-root-browser-actions"), cancel = action("取消", () => close(), saving), save = action("添加并保存", () => { void add(); }, loading || saving || !result || !["ready", "empty"].includes(result.status) || !options.canSave(), "button primary");
      actions.append(cancel, save); footer.append(selection, field("显示名称（可选）", name), actions);
      update = () => { save.disabled = loading || saving || !result || location.trim() !== result.path || !["ready", "empty"].includes(result.status) || !options.canSave(); }; update();
      owner.setAttribute("aria-busy", String(loading || saving));
    }
    async function load(path?: string) {
      if (saving || !current()) return;
      const token = ++generation; attempted = path; loading = true; error = ""; render();
      try {
        ctx.guard(); const raw = await ctx.request("/settings/skill-roots/browse" + (path ? "?path=" + encodeURIComponent(path) : ""));
        if (!live(token)) return; result = parseBrowse(raw); shortcuts = result.roots; location = result.path; if (path === undefined) homePath = result.path;
        if (!customLabel) label = result.path.split("/").filter(Boolean).at(-1)?.slice(0, 60) || "Skills";
      } catch (cause) {
        if (!live(token)) return; result = null;
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : "";
        error = code === "skill_root_private" ? "此目录为 VoxLoom 私有数据目录，请选择其他目录。" : code === "skill_root_symlink" ? "此路径包含符号链接，请选择实际目录。" : "目录读取失败，请重试或返回主目录。";
      } finally { if (live(token)) { loading = false; render(); owner.querySelector<HTMLInputElement>("#skill-root-location")?.focus(); } }
    }
    async function add() {
      if (loading || saving || !result || location.trim() !== result.path || !options.canSave()) return;
      const token = generation, selected = result.path; saving = true; error = ""; render();
      try {
        ctx.guard(); const saved = await options.onAdd(selected, label.trim() || selected.split("/").filter(Boolean).at(-1) || "Skills");
        if (!live(token)) return;
        saving = false; if (saved.ok) { close(); return; } error = saved.error || "目录未保存，请重试。";
      } catch { if (live(token)) { saving = false; error = "操作结果未确认，请取消并刷新目录核对。"; } }
      if (live(token)) render();
    }
    owner.addEventListener("cancel", event => { event.preventDefault(); close(); });
    owner.addEventListener("close", () => { if (dialog === owner) close(); });
    owner.append(header, body, footer); dialog = owner; document.body.append(owner); owner.showModal(); void load();
  }
  return { open, isOpen: () => dialog !== null, updateControls() { update(); }, dispose() { disposed = true; close(true); } };
}
