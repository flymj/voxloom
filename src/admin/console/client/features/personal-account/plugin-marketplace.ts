import { isExtraDwsSlot } from "./plugin-contract.ts";
import { newCommandId } from "../../core/command-id.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, status } from "../../ui/dom.ts";
import { dataTable, describeError, emptyState, errorBar, masterDetail, pageShell, statusBadge, type MenuItem } from "../../ui/index.ts";
import { scrub } from "./metadata.ts";
import { canConnect, parsePlugin, parsePluginCatalog, pluginBadge, pluginDescription, type PluginCatalogItem } from "./plugin-contract.ts";
import { pluginLifecycle } from "./plugin-lifecycle.ts";
import { createPluginAuthPanel, type PluginAuthPanel } from "./plugin-auth-panel.ts";

/** `view` only preselects: "manage"+pluginId opens that plugin's detail, "marketplace" scrolls to the installable group. */
export interface PluginMarketplaceOptions {view?: "installed" | "marketplace" | "manage"; pluginId?: string; pollMs?: number}
type Row = {kind: "group"; id: string; label: string; hint?: string} | {kind: "installed" | "installable"; id: string; item: PluginCatalogItem};
const BASE = "#personal/accounts";

/** 工作帐号 (spec 6.7): one page, installed plugins first, installable ones below in a muted group. */
export function createPluginMarketplace(ctx: FeatureContext, options: PluginMarketplaceOptions = {}): FeaturePage {
  const node = el("section", "feature-page vl-page personal-resources"); node.dataset.feature = "work-accounts"; node.dataset.design = "v2";
  const message = status(), errorHost = el("div", "vc-errors"), emptyBox = el("div"), detailHost = el("div", "vc-detail-host");
  let child: PluginAuthPanel | null = null; const life = pluginLifecycle(ctx, node, () => child?.dispose());
  let items: PluginCatalogItem[] = [], loaded = false, busy = false, search = "", selectedId: string | null = options.pluginId ?? null, updatedAt: number | null = null, focusMarket = options.view === "marketplace";
  const shell = pageShell({title: "工作帐号", subtitle: "", refresh: {onClick: () => { void refresh(); }, updatedAt: () => updatedAt}});
  const isRetained = (item: PluginCatalogItem) => !item.installation.installed && !!item.account && item.account.state !== "not_connected";
  const installedOf = (item: PluginCatalogItem) => item.installation.installed || isRetained(item);
  const matches = (item: PluginCatalogItem) => { const q = search.trim().toLowerCase(); return !q || (item.display.name + " " + pluginDescription(item)).toLowerCase().includes(q); };
  const find = (id: string | null) => items.find(item => item.id === id) ?? null;

  const table = dataTable<Row>({
    columns: [
      {key: "name", label: "名称", render: row => row.kind === "group" ? el("strong", "vr-group", row.label) : el("strong", row.kind === "installable" ? "vr-muted" : "", row.item.display.name)},
      {key: "state", label: "状态 / 说明", render: row => {
        if (row.kind === "group") return row.hint ? el("span", "vr-muted", row.hint) : "";
        if (row.kind === "installable") return el("span", "vr-muted", pluginDescription(row.item));
        const badge = pluginBadge(row.item); const box = el("span", "vr-status"); box.append(statusBadge(badge.kind, badge.text)); return box;
      }},
      {key: "account", label: "账号 / 操作", render: row => {
        if (row.kind === "group") return "";
        if (row.kind === "installable") { const b = button("安装", () => { void install(row.item); }, "button small"); b.disabled = busy; return b; }
        const identity=row.item.account?.identity;
        if(identity && (row.item.id==="dws" || isExtraDwsSlot(row.item.id)) && identity.displayName===identity.subjectId) return "钉钉身份";
        return identity?.displayName ?? "—";
      }},
    ],
    rows: [], rowId: row => row.id, empty: emptyBox,
    onSelect: (id, row) => { if (row.kind === "group") { table.select(selectedId); return; } void choose(id, true); },
    rowMenu: row => row.kind !== "installed" ? [] : [
      {label: row.item.account?.state === "connected" ? "重新授权" : "授权", onClick: () => { void run(row.item, "auth"); }, disabled: !canConnect(row.item) || (!!row.item.activeAuthSessionId)},
      {label: "断开", onClick: () => { void run(row.item, "disconnect"); }, disabled: !row.item.account || row.item.account.state === "not_connected"},
      ...isExtraDwsSlot(row.item.id) ? [] : [{label: "卸载", onClick: () => { void run(row.item, "uninstall"); }, danger: true, disabled: !row.item.installation.installed}],
    ] satisfies MenuItem[],
    filterBar: {search: {placeholder: "搜索插件名称或说明", onChange: value => { search = value; paintRows(); }}, counts: ""},
  });
  const md = masterDetail({list: table.el, detail: detailHost, minListWidth: 440, drawerTitle: "工作帐号详情"});
  node.append(shell.el, errorHost, message, md.el);
  md.onSelect(id => { if (id === null && selectedId !== null) { selectedId = null; table.select(null); clearChild(); paintDetailEmpty(); hash(BASE); } });

  function hash(next: string) { if (!life.live()) return; if (ctx.replaceSubviewHash) ctx.replaceSubviewHash(next); else ctx.navigate(next); }
  function clearChild() { child?.dispose(); child = null; scrub(detailHost); }
  function paintDetailEmpty() { detailHost.replaceChildren(el("p", "vl-empty-text vc-placeholder", "选择左侧已安装的插件，管理授权、账号与可用能力。")); }
  function rows(): Row[] {
    const shown = items.filter(matches), installed = shown.filter(installedOf), installable = shown.filter(item => !installedOf(item) && item.availability.global !== "removed");
    const out: Row[] = [];
    if (installed.length || installable.length) out.push({kind: "group", id: "group:installed", label: "已安装", ...(installed.length ? {} : {hint: "尚未安装插件，可从下方安装。"})});
    for (const item of installed) out.push({kind: "installed", id: item.id, item});
    if (installable.length) { out.push({kind: "group", id: "group:installable", label: "可安装"}); for (const item of installable) out.push({kind: "installable", id: item.id, item}); }
    return out;
  }
  function paintRows() {
    const all = items.filter(item => item.availability.global !== "removed" || isRetained(item)), n = all.filter(installedOf).length, m = all.length - n;
    if (!loaded && errorHost.childNodes.length) emptyBox.replaceChildren();
    else emptyBox.replaceChildren(!loaded ? el("p", "vl-empty-text", "正在读取插件…") : items.length ? el("p", "vl-empty-text", "没有符合条件的插件。") : emptyState({message: "暂无可用插件。"}));
    const list = rows(); table.setRows(list); if (selectedId !== null && find(selectedId)) table.select(selectedId);
    const text = `已安装 ${n} · 可安装 ${m}`; shell.setSubtitle(loaded ? text : "");
    table.setCounts(loaded && search.trim() ? `筛选结果 ${list.filter(row => row.kind !== "group").length} 个` : "");
    shell.tick();
  }
  async function install(item: PluginCatalogItem) {
    if (!life.live() || busy) return; busy = true; const epoch = life.begin(); message.textContent = "";
    try {
      const value = await ctx.request("/api/auth/v1/plugins/" + item.id + "/installation", {method: "PUT", body: {installed: true, expectedRevision: item.installation.revision, idempotencyKey: newCommandId()}, signal: life.signal()});
      if (!life.valid(epoch)) return; if (parsePlugin(value).id !== item.id) throw new Error("Mismatched installation");
      selectedId = item.id;
    } catch (error) { if (life.valid(epoch)) message.textContent = "安装结果尚未确认，正在重新读取；不会自动连接账号。" + describeError(error).message; }
    finally { if (life.valid(epoch)) { busy = false; await refresh(); } }
  }
  async function choose(id: string | null, user = false) {
    if (!life.live()) return;
    if (id === selectedId && child) return;
    if (child && !await child.beforeLeave()) { table.select(selectedId); return; }
    if (!life.live()) return;
    selectedId = id; clearChild(); table.select(id);
    const item = find(id); if (!item) { paintDetailEmpty(); return; }
    if (user) hash(BASE + "/plugins/" + item.id);
    if (!installedOf(item)) { detailHost.replaceChildren(installable(item)); md.select(id); return; }
    const panel = createPluginAuthPanel(ctx, item, {...(options.pollMs === undefined ? {} : {pollMs: options.pollMs}), onChange: () => { void reload(); }, onProfileSelected: id=>{selectedId=id;table.select(id);md.select(id);hash(BASE+"/plugins/"+id);}});
    child = panel; detailHost.replaceChildren(panel.node); md.select(id); await panel.refresh();
  }
  function installable(item: PluginCatalogItem): HTMLElement {
    const box = el("div", "vc-detail"), titles = el("div", "vc-detail-titles");
    titles.append(el("h2", "", item.display.name), el("p", "vl-page-subtitle", pluginDescription(item)));
    const add = button("安装", () => { void install(item); }); add.disabled = busy;
    box.append(titles, el("p", "hint", "安装只为你自己启用，不会自动连接账号。"), add); return box;
  }
  async function run(item: PluginCatalogItem, action: "auth" | "disconnect" | "uninstall") {
    if (!life.live() || busy) return;
    if (action !== "auth") {
      const text = action === "disconnect" ? "断开 " + item.display.name + " 的账号授权？断开后需要重新授权才能使用。" : "卸载 " + item.display.name + "？账号授权仍会保留，可单独断开。";
      if (await ctx.dialogs.ask(action === "disconnect" ? "断开账号" : "卸载插件", text, [["no", "取消"], ["yes", "确认"]] as const, "no") !== "yes" || !life.live()) return;
    }
    await choose(item.id, true); child?.act(action);
  }
  /** Silent list reload: repaints rows without remounting the open detail. */
  async function reload() {
    if (!life.live()) return; const epoch = life.epoch();
    try { const next = parsePluginCatalog(await ctx.request("/api/auth/v1/plugins", {signal: life.signal()})); if (!life.live() || epoch !== life.epoch()) return; items = next; updatedAt = Date.now(); paintRows(); } catch { /* The open panel keeps its own state. */ }
  }
  async function refresh() {
    if (!life.live() || busy) return; const epoch = life.begin(); clearChild(); errorHost.replaceChildren(); message.textContent = ""; paintRows();
    try {
      const raw = await ctx.request("/api/auth/v1/plugins", {signal: life.signal()}); if (!life.valid(epoch)) return;
      items = parsePluginCatalog(raw); loaded = true; updatedAt = Date.now(); paintRows();
      if (focusMarket) { focusMarket = false; node.dataset.focus = "marketplace"; (node.querySelector(".vr-group") as HTMLElement | null)?.scrollIntoView?.({block: "start"}); }
      if (selectedId !== null && find(selectedId)) { const id = selectedId; selectedId = null; await choose(id); }
      else if (selectedId !== null) { selectedId = null; table.select(null); paintDetailEmpty(); message.textContent = "此插件暂不可用，请从列表中选择其他插件。"; }
      else paintDetailEmpty();
    } catch (error) { if (life.valid(epoch)) { clearChild(); const d = describeError(error); errorHost.replaceChildren(errorBar({code: d.code, message: "暂时无法读取插件：" + d.message, retry: () => { void refresh(); }})); paintRows(); } }
  }
  paintDetailEmpty();
  return {node, refresh, isDirty: () => life.live() && (child?.isDirty() ?? false), isBusy: () => life.live() && (busy || (child?.isBusy() ?? false)), beforeLeave: async () => !life.live() || (!busy && (await child?.beforeLeave() ?? true)), dispose() { md.dispose(); shell.dispose(); child?.dispose(); life.dispose(); }};
}
