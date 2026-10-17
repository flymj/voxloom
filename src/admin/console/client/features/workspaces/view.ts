import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, input } from "../../ui/dom.ts";
import { conflictBar, dataTable, describeError, drawer, emptyState, errorBar, fieldError, pageShell, toast, type Drawer } from "../../ui/index.ts";
import { isConflict, joinRoot, logicalPath, parseWorkspace, parseWorkspaces, relativeError, type Workspace } from "./model.ts";

type Usage = Map<string, string[]>;
const sessionKey = (c: { connectionId?: unknown; conversationId?: unknown }) => JSON.stringify([c.connectionId, c.conversationId]);

/** 代码仓库 (spec 6.10): name, logical location, sessions that use it; registration happens in a drawer. */
export function createWorkspacesPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vr-page"); node.dataset.design = "v2"; node.dataset.feature = "repositories";
  let disposed = false, epoch = 0, busy = false, loaded = false, loading = false, updatedAt: number | null = null, root: string | undefined;
  let rows: Workspace[] = [], usage: Usage | null = null, panel: Drawer | null = null, draftDirty = false;
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const valid = (token: number) => current() && token === epoch;
  const shell = pageShell({ title: "代码仓库", subtitle: "", primary: { label: "登记仓库", onClick: () => openDrawer() }, secondary: { label: "前往会话绑定", onClick: () => { if (current()) { ctx.guard(); ctx.navigate("#installations"); } } }, refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } });
  const errorHost = el("div", "vc-errors"), emptyBox = el("div"), body = el("div", "vr-body vl-fill");
  const table = dataTable<Workspace>({
    columns: [
      { key: "name", label: "名称", render: row => { const w = el("div", "vc-name"); w.append(el("strong", "", row.displayName)); if (!row.enabled) w.append(el("span", "muted", "已停用")); return w; } },
      { key: "location", label: "位置", render: row => { const place = logicalPath(row.rootPath, root, ctx.session.operator); const c = el("span", "mono", place ?? "不在你的 projects 目录内"); return c; } },
      { key: "sessions", label: "用于会话", render: row => { const names = usage?.get(row.codingWorkspaceId); if (!names) return "—"; const c = el("span", "", `${names.length} 个`); if (names.length) c.title = names.join("、"); return c; } },
    ],
    rows: [], rowId: row => row.codingWorkspaceId, empty: emptyBox,
    rowMenu: row => [{ label: row.enabled ? "停用" : "启用", onClick: () => { void toggle(row); }, disabled: busy || !current() }],
    filterBar: { search: { placeholder: "搜索仓库名称或位置", onChange: value => { search = value; paint(); } }, counts: "" },
  });
  let search = "";
  body.append(table.el); node.append(shell.el, errorHost, body);
  function paint() {
    const q = search.trim().toLowerCase();
    const shown = rows.filter(row => !q || (row.displayName + " " + (logicalPath(row.rootPath, root, ctx.session.operator) ?? "")).toLowerCase().includes(q));
    emptyBox.replaceChildren(!loaded ? el("p", "vl-empty-text", loading ? "正在读取代码仓库…" : "") : rows.length ? el("p", "vl-empty-text", "没有符合条件的仓库。") : emptyState({ message: "还没有登记代码仓库。登记只是让会话可以选用它，不会授权任何 Agent，也不会授予写入权限。", action: { label: "登记仓库", onClick: () => openDrawer() } }));
    table.setRows(shown); const text = loaded ? `${rows.length} 个仓库` : ""; shell.setSubtitle(text); table.setCounts(loaded ? `${shown.length} 个` : ""); shell.tick();
  }
  function fail(error: unknown, prefix = "") { const d = describeError(error); toast("error", prefix + d.message); }
  async function toggle(row: Workspace) {
    if (!current() || busy) return; busy = true; const token = epoch;
    try {
      const answer = await ctx.dialogs.ask("变更仓库状态", (row.enabled ? "停用 " : "启用 ") + row.displayName + "？此操作不删除目录，也不新增会话授权。", [["cancel", "取消"], ["yes", "确认操作"]] as const, "cancel");
      if (answer !== "yes" || !valid(token)) return;
      ctx.guard(); const result = parseWorkspace(await ctx.request("/coding-workspaces/" + encodeURIComponent(row.codingWorkspaceId) + "/" + (row.enabled ? "disable" : "enable"), { method: "POST", body: { expectedRevision: row.revision } }));
      if (!valid(token)) return;
      if (result.codingWorkspaceId !== row.codingWorkspaceId || result.enabled === row.enabled) throw new Error("unconfirmed");
      rows = rows.map(item => item.codingWorkspaceId === row.codingWorkspaceId ? result : item); paint(); toast("ok", "仓库状态已更新；会话授权未改变。");
    } catch (error) {
      if (!valid(token)) return;
      if (isConflict(error)) errorHost.replaceChildren(conflictBar({ onView: () => { void viewLatest(row.codingWorkspaceId); }, onReload: () => { void refresh(); } }));
      else fail(error, "操作未完成：");
    } finally { busy = false; }
  }
  async function viewLatest(id: string) {
    const token = epoch;
    try { const latest = parseWorkspaces(await ctx.request("/coding-workspaces")).find(row => row.codingWorkspaceId === id); if (valid(token) && latest) toast("neutral", `${latest.displayName} 现为${latest.enabled ? "已启用" : "已停用"}（修订 ${latest.revision}）。`); }
    catch (error) { if (valid(token)) fail(error); }
  }
  function openDrawer() {
    if (!current() || panel || !loaded) return; const token = epoch;
    const name = input("workspace-create-displayName", ""), rel = input("workspace-create-rootPath", "");
    name.maxLength = 200; rel.placeholder = "例如 my-repo"; rel.setAttribute("autocomplete", "off");
    const nameField = field("显示名称", name), relField = field("项目目录", rel, "相对于你的 projects 目录");
    const save = button("登记仓库", () => { void submit(); }, "button primary"), cancel = button("取消", () => panel?.close());
    const drw = drawer({ title: "登记仓库", width: 480, onClose: () => { panel = null; draftDirty = false; name.value = ""; rel.value = ""; }, confirmClose: async () => !(name.value || rel.value) || await ctx.dialogs.ask("放弃登记？", "已填写的内容将丢弃。", [["stay", "继续填写"], ["leave", "放弃"]] as const, "stay") === "leave" });
    panel = drw; drw.body.append(nameField, relField); drw.footer.append(cancel, save);
    for (const control of [name, rel]) control.addEventListener("input", () => { draftDirty = true; fieldError(control, ""); });
    async function submit() {
      if (!valid(token) || busy) return; busy = true;
      const displayName = name.value.trim(); let bad = false;
      if (!displayName) { fieldError(name, "请填写显示名称。"); bad = true; } else if (displayName.length > 200) { fieldError(name, "显示名称最多 200 个字符。"); bad = true; }
      const problem = relativeError(rel.value); if (problem) { fieldError(rel, problem); bad = true; }
      if (bad || !root) { busy = false; return; }
      drw.setBusy(true);
      try {
        ctx.guard(); parseWorkspace(await ctx.request("/coding-workspaces", { method: "POST", body: { displayName, rootPath: joinRoot(root, rel.value) } }));
        if (!valid(token)) return; draftDirty = false; drw.close(); toast("ok", "仓库已登记；尚未绑定或授权任何会话。"); ctx.notify("仓库已登记；尚未绑定或授权任何会话。"); busy = false; await refresh();
      } catch (error) {
        if (valid(token)) { const d = describeError(error); fieldError(rel, "登记未完成：" + (d.code ? d.message : "请确认目录已存在，且位于你的 projects 目录内。")); }
      } finally { busy = false; if (panel === drw) drw.setBusy(false); }
    }
    name.focus();
  }
  async function loadUsage(token: number, names: Map<string, string>): Promise<Usage | null> {
    try {
      const [installations, discovered] = await Promise.all([ctx.request("/installations"), ctx.request("/conversations/discovered").catch(() => [])]);
      if (!valid(token) || !Array.isArray(installations)) return null;
      const titles = new Map((Array.isArray(discovered) ? discovered : []).flatMap((c: Record<string, unknown>) => c && typeof c.displayName === "string" && c.displayName ? [[sessionKey(c), c.displayName] as const] : []));
      const out: Usage = new Map([...names.keys()].map(id => [id, []]));
      for (const item of installations as Array<Record<string, unknown>>) {
        if (!item || item.state === "unbound_retained") continue;
        const bound = Array.isArray(item.repositoryBindings) ? (item.repositoryBindings as Array<Record<string, unknown>>).map(b => b.codingWorkspaceId) : typeof item.codingWorkspaceId === "string" ? [item.codingWorkspaceId] : [];
        for (const id of bound) if (typeof id === "string") out.get(id)?.push(titles.get(sessionKey(item)) ?? "未命名会话");
      }
      return out;
    } catch { return null; }
  }
  async function refresh() {
    if (!current() || busy || loading) return;
    const token = ++epoch; loading = true; errorHost.replaceChildren(); paint();
    try {
      ctx.guard(); const [items, allowed] = await Promise.all([ctx.request("/coding-workspaces"), ctx.request("/workspace-root")]);
      if (!valid(token)) return;
      const value = allowed as { rootPath?: unknown }; if (!value || typeof value.rootPath !== "string" || !value.rootPath.startsWith("/")) throw new Error("invalid root");
      rows = parseWorkspaces(items); root = value.rootPath; loaded = true; updatedAt = Date.now(); usage = null; paint();
      usage = await loadUsage(token, new Map(rows.map(row => [row.codingWorkspaceId, row.displayName])));
      if (valid(token)) paint();
    } catch (error) {
      if (valid(token)) { rows = []; root = undefined; loaded = false; const d = describeError(error); errorHost.replaceChildren(errorBar({ code: d.code, message: "代码仓库读取失败，当前状态未知：" + d.message, retry: () => { void refresh(); } })); paint(); }
    } finally { if (token === epoch) loading = false; }
  }
  paint();
  return { node, refresh, isDirty: () => draftDirty && panel !== null, isBusy: () => busy,
    async beforeLeave() { if (!current()) return true; if (busy) return false; if (panel && draftDirty) { const answer = await ctx.dialogs.ask("离开代码仓库", "尚未登记的内容将丢失。", [["stay", "继续编辑"], ["leave", "放弃修改"]] as const, "stay"); if (answer !== "leave") return false; } panel?.close(); return true; },
    dispose() { disposed = true; epoch++; panel?.close(); panel = null; shell.dispose(); rows = []; usage = null; root = undefined; node.replaceChildren(); },
  };
}
