import type { FeatureContext, FeaturePage } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { button as domButton, el, note, status } from "../../ui/dom.ts";
import { createFeatureForm } from "../../ui/feature-form.ts";
import { isConflict, parseWorkspace, parseWorkspaces, validPath, type Workspace } from "./model.ts";

export function createWorkspacesPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page"), header = el("header", "page-head"), headActions = el("div", "buttons"), message = status(), list = el("div", "object-list"), editor = el("div"), conflictPanel = el("div", "panel");
  node.dataset.design = "v2"; conflictPanel.hidden = true;
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "编程工作区"));
  titleWrap.append(titleLine, note("登记不授权任何 Agent，也不会授予仓库写访问。绑定和访问上限由会话页面显式设置。"));
  headActions.append(button("前往会话绑定", () => { if (current()) { ctx.guard(); ctx.navigate("#installations"); } }));
  header.append(titleWrap, headActions);
  node.append(header, message, list, conflictPanel, editor);
  let disposed = false, epoch = 0, rendered = 0, busy = false, root: string | undefined;
  let rows: Workspace[] = [], form: ReturnType<typeof createFeatureForm> | null = null;
  const blocked = new Map<string, Workspace | null>();
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  function button(text: string, action: () => void) { const control = domButton(text, () => { if (current() && control.isConnected) action(); }); return control; }
  function clear(container: HTMLElement) { for (const child of Array.from(container.querySelectorAll("*")).reverse()) { if ("value" in child) (child as HTMLInputElement).value = ""; child.textContent = ""; } container.replaceChildren(); }
  const valid = (token: number) => current() && token === epoch;
  const fail = () => new ApiError(400, "workspace_failed", "操作未完成。请检查名称、账号允许目录及服务端路径校验后重试。");
  function createForm() {
    form?.dispose(); clear(editor);
    if (!root) return;
    const captured = epoch;
    form = createFeatureForm(ctx, { id: "workspace-create", title: "登记已有目录", saveLabel: "登记工作区", fields: [
      { key: "displayName", label: "显示名称", required: true },
      { key: "rootPath", label: "项目绝对目录", required: true, hint: "账号允许目录：" + root + "。目录必须已存在；符号链接和最终路径由服务端校验。" },
    ], validate(values) {
      if (String(values.displayName).trim().length > 200) return "显示名称最多 200 字符。";
      return validPath(String(values.rootPath).trim(), ctx.session.operator ? undefined : root) ? null : "请输入账号允许目录内的绝对路径，不得使用上级路径。";
    }, async submit(values) {
      if (!valid(captured)) throw fail(); ctx.guard();
      try { parseWorkspace(await ctx.request("/coding-workspaces", { method: "POST", body: { displayName: String(values.displayName).trim(), rootPath: String(values.rootPath).trim() } })); }
      catch { throw fail(); }
    }, async onSaved() { if (valid(captured)) { ctx.notify("工作区已登记；尚未绑定或授权任何会话。"); form?.dispose(); form = null; await refresh(); } } });
    editor.append(form.node);
  }
  function showConflicts() {
    clear(conflictPanel); conflictPanel.hidden = blocked.size === 0;
    for (const [id, latest] of blocked) {
      const token = epoch;
      conflictPanel.append(note("工作区版本冲突；普通刷新不会接受新版本。"), button("读取最新版本", () => { void readLatest(id, token); }));
      if (latest) conflictPanel.append(note(latest.displayName + " · 修订 " + latest.revision + (latest.enabled ? " · 已启用" : " · 已停用")), button("接受最新版本", () => {
        if (!valid(token) || busy || blocked.get(id) !== latest) return;
        rows = rows.map(row => row.codingWorkspaceId === id ? latest : row); blocked.delete(id); showConflicts(); render();
      }));
    }
  }
  async function readLatest(id: string, token: number) {
    if (!valid(token) || busy) return; busy = true;
    try { ctx.guard(); const latest = parseWorkspaces(await ctx.request("/coding-workspaces")).find(row => row.codingWorkspaceId === id); if (!valid(token)) return; if (!latest) throw fail(); blocked.set(id, latest); showConflicts(); }
    catch { if (valid(token)) message.textContent = "最新版本读取失败；操作仍被阻止。"; }
    finally { busy = false; }
  }
  function render() {
    const stamp = ++rendered; clear(list);
    if (!rows.length) list.append(note("尚未登记工作区。"));
    for (const row of rows) {
      const card = el("article", "panel"); card.append(el("h2", "", row.displayName), note(ctx.session.operator || (root && validPath(row.rootPath, root)) ? row.rootPath : "不在当前账号允许目录内（路径隐藏）"), note((row.enabled ? "已启用" : "已停用") + " · 修订 " + row.revision));
      card.append(button((row.enabled ? "停用 " : "启用 ") + row.displayName, () => { if (current() && rendered === stamp) void toggle(row, stamp); })); list.append(card);
    }
  }
  async function toggle(row: Workspace, stamp: number) {
    if (!current() || busy || form?.isBusy() || blocked.has(row.codingWorkspaceId)) return;
    busy = true; const token = epoch;
    try {
      const answer = await ctx.dialogs.ask("变更工作区状态", (row.enabled ? "停用 " : "启用 ") + row.displayName + "？此操作不删除目录，也不新增会话授权。", [["cancel", "取消"], ["yes", "确认操作"]] as const, "cancel");
      if (answer !== "yes" || !valid(token) || stamp !== rendered) return;
      ctx.guard(); const result = parseWorkspace(await ctx.request("/coding-workspaces/" + encodeURIComponent(row.codingWorkspaceId) + "/" + (row.enabled ? "disable" : "enable"), { method: "POST", body: { expectedRevision: row.revision } }));
      if (!valid(token)) return;
      if (result.codingWorkspaceId !== row.codingWorkspaceId || result.enabled === row.enabled) throw fail();
      rows = rows.map(item => item.codingWorkspaceId === row.codingWorkspaceId ? result : item); render(); message.textContent = "工作区状态已更新；会话授权未改变。";
    } catch (error) {
      if (!valid(token)) return;
      if (isConflict(error)) { blocked.set(row.codingWorkspaceId, null); showConflicts(); message.textContent = "版本冲突，请读取并明确接受最新版本。"; }
      else message.textContent = fail().message;
    } finally { busy = false; }
  }
  async function refresh() {
    if (!current() || busy || form?.isBusy()) return;
    if (form?.isDirty() || blocked.size) { message.textContent = "保留当前草稿和待接受版本；请先处理后刷新。"; return; }
    const token = ++epoch; rendered++; form?.dispose(); form = null; clear(editor); clear(list); message.textContent = "正在读取工作区…";
    try {
      ctx.guard(); const [items, allowed] = await Promise.all([ctx.request("/coding-workspaces"), ctx.request("/workspace-root")]);
      if (!valid(token)) return;
      const value = allowed as { rootPath?: unknown }; if (!value || typeof value.rootPath !== "string" || !validPath(value.rootPath)) throw fail();
      rows = parseWorkspaces(items); root = value.rootPath; render(); createForm(); message.textContent = "";
    } catch { if (valid(token)) { rows = []; root = undefined; message.textContent = "工作区或账号允许目录读取失败，当前状态未知。"; } }
  }
  return { node, refresh, isDirty: () => form?.isDirty() ?? false, isBusy: () => busy || (form?.isBusy() ?? false),
    async beforeLeave() { if (!current()) return true; if (busy) return false; return form ? form.beforeLeave() : true; },
    dispose() { disposed = true; epoch++; rendered++; form?.dispose(); form = null; rows = []; blocked.clear(); root = undefined; clear(node); },
  };
}
