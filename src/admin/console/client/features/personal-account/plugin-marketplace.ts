import { newCommandId } from "../../core/command-id.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, icon, note, status } from "../../ui/dom.ts";
import { scrub } from "./metadata.ts";
import { canConnect, parsePlugin, parsePluginCatalog, pluginStatus, type PluginCatalogItem } from "./plugin-contract.ts";
import { pluginLifecycle } from "./plugin-lifecycle.ts";
import { createPluginAuthPanel } from "./plugin-auth-panel.ts";
export interface PluginMarketplaceOptions {view?: "installed" | "marketplace" | "manage"; pluginId?: string; pollMs?: number}
export function createPluginMarketplace(ctx: FeatureContext, options: PluginMarketplaceOptions = {}): FeaturePage {
  const node = el("div", "plugin-marketplace"), tabs = el("nav", "plugin-tabs"), content = el("div", "plugin-marketplace-content"), message = status(); tabs.setAttribute("aria-label", "个人插件视图"); node.append(tabs, content, message);
  let child: FeaturePage | null = null; const life = pluginLifecycle(ctx, node, () => child?.dispose()); let view = options.view ?? "marketplace", pluginId = options.pluginId, busy = false;
  function clear() { child?.dispose(); child = null; scrub(content); }
  async function show(next: PluginMarketplaceOptions["view"], id?: string) { if (!life.live() || busy) return; const previousEpoch = life.epoch(); if (child && !await child.beforeLeave()) return; if (!life.valid(previousEpoch)) return; life.stop(); clear(); view = next ?? "installed"; pluginId = id; const hash = "#personal/accounts" + (view === "marketplace" ? "/marketplace" : view === "manage" && id ? "/plugins/" + id : ""); if (ctx.replaceSubviewHash) ctx.replaceSubviewHash(hash); else ctx.navigate(hash); await refresh(); }
  function renderTabs() { scrub(tabs); for (const [key, label] of [["installed", "已安装"], ["marketplace", "插件市场"]] as const) { const tab = button(label, () => void show(key), "button" + (view === key ? " active" : "")); tab.setAttribute("aria-current", view === key ? "page" : "false"); tabs.append(tab); } }
  async function install(item: PluginCatalogItem) { if (!life.live() || busy) return; busy = true; const epoch = life.begin(); for (const control of Array.from(content.querySelectorAll("button"))) control.disabled = true; try { const value = await ctx.request("/api/auth/v1/plugins/" + item.id + "/installation", {method: "PUT", body: {installed: true, expectedRevision: item.installation.revision, idempotencyKey: newCommandId()}, signal: life.signal()}); if (!life.valid(epoch)) return; const result = parsePlugin(value); if (result.id !== item.id) throw new Error("Mismatched installation"); } catch { if (life.valid(epoch)) message.textContent = "安装结果尚未确认，正在重新读取；不会自动连接账号。"; } finally { if (life.valid(epoch)) { busy = false; await refresh(); } } }
  async function refresh() { if (!life.live() || busy) return; const epoch = life.begin(); clear(); renderTabs(); message.textContent = "正在读取插件…";
    try { const raw = await ctx.request("/api/auth/v1/plugins", {signal: life.signal()}); if (!life.valid(epoch)) return; const items = parsePluginCatalog(raw); message.textContent = "";
      if (view === "manage") { const item = items.find(item => item.id === pluginId); if (!item) { content.append(note("此插件暂不可用，请返回插件市场。")); return; } child = createPluginAuthPanel(ctx, item, options); content.append(child.node); await child.refresh(); return; }
      const rows = view === "marketplace" ? items.filter(item => item.availability.global !== "removed") : items.filter(item => item.installation.installed);
      if (!rows.length) content.append(note(view === "marketplace" ? "暂无可用插件。" : "尚未安装插件，前往插件市场按需安装。", "plugin-empty"));
      const renderRow = (item: PluginCatalogItem, retained = false) => { const row = el("article", "plugin-row"), symbol = el("span", "plugin-icon"), copy = el("div", "plugin-copy"); row.dataset.pluginId = item.id; symbol.append(icon(item.display.icon === "code" ? "tool" : item.display.icon === "office" ? "book" : "model")); copy.append(el("h3", "", item.display.name), note(item.display.description)); if (item.account?.identity) copy.append(note(item.account.identity.displayName, "plugin-identity")); const badge = el("span", "plugin-status", pluginStatus(item));
        const label = retained ? "管理授权" : !item.installation.installed && item.availability.global !== "removed" ? "安装" : canConnect(item) && item.account?.state !== "connected" && !item.activeAuthSessionId ? "连接账号" : "管理";
        row.append(symbol, copy, badge, button(label, () => { if (label === "安装") void install(item); else void show("manage", item.id); }, "button")); return row; };
      const list = el("div", "plugin-list"); list.setAttribute("aria-label", view === "marketplace" ? "插件市场" : "已安装插件"); for (const item of rows) list.append(renderRow(item)); content.append(list);
      const retained = items.filter(item => !rows.some(row => row.id === item.id) && item.account && item.account.state !== "not_connected"); if (retained.length) { const group = el("section", "plugin-retained"); group.append(el("h2", "", "保留的账号授权"), note("卸载或全局移除插件不会撤销已有授权。")); for (const item of retained) group.append(renderRow(item, true)); content.append(group); }
    } catch { if (life.valid(epoch)) { clear(); message.textContent = "暂时无法读取插件，请稍后重新读取。"; content.append(button("重新读取", () => void refresh())); } }
  }
  return {node, refresh, isDirty: () => life.live() && (child?.isDirty() ?? false), isBusy: () => life.live() && (busy || (child?.isBusy() ?? false)), beforeLeave: async () => !life.live() || (!busy && (await child?.beforeLeave() ?? true)), dispose() { child?.dispose(); life.dispose(); }};
}
