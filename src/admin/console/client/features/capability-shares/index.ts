import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";

const PATH = "/api/auth/v1/capability-shares";
interface Tool { name: string; access: "read" | "write" }
interface Use { createdAt: number; senderId?: string; serverId: string; tool: string; outcome: string }
export interface CapabilityShare {
  installationId: string; conversationName: string; agentName: string; mode: "mcp" | "account"; pluginIds: string[];
  sharedMcp: Array<{ serverId: string; tools: Tool[] }>; lastChange: { by: string; at: number } | null; recentUse: Use[];
}
const text = (v: unknown) => typeof v === "string" ? v : "";
/** Tolerant read: malformed rows are dropped rather than shown. */
export function parseCapabilityShares(value: unknown): CapabilityShare[] {
  const list = (value as { shares?: unknown } | null)?.shares;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw): CapabilityShare[] => {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r !== "object" || typeof r.installationId !== "string" || (r.mode !== "mcp" && r.mode !== "account")) return [];
    const change = r.lastChange as Record<string, unknown> | null;
    return [{
      installationId: r.installationId, conversationName: text(r.conversationName) || r.installationId, agentName: text(r.agentName), mode: r.mode,
      pluginIds: Array.isArray(r.pluginIds) ? r.pluginIds.filter((p): p is string => typeof p === "string") : [],
      sharedMcp: (Array.isArray(r.sharedMcp) ? r.sharedMcp : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" && Array.isArray(s.tools)
        ? [{ serverId: s.serverId, tools: s.tools.flatMap((t: Record<string, unknown>): Tool[] => t && typeof t.name === "string" ? [{ name: t.name, access: t.access === "write" ? "write" : "read" }] : []) }] : []),
      lastChange: change && typeof change === "object" && typeof change.at === "number" ? { by: text(change.by), at: change.at } : null,
      recentUse: (Array.isArray(r.recentUse) ? r.recentUse : []).flatMap((u: Record<string, unknown>): Use[] => u && typeof u.createdAt === "number" ? [{ createdAt: u.createdAt, ...(typeof u.senderId === "string" ? { senderId: u.senderId } : {}), serverId: text(u.serverId), tool: text(u.tool), outcome: text(u.outcome) }] : []),
    }];
  });
}
const OUTCOMES: Record<string, string> = { requested: "待确认", approved: "已确认", rejected: "被拒绝", expired: "已过期", ok: "成功", upstream_error: "上游失败", hourly_limit: "超每小时限额", budget_exceeded: "超额度" };
const BY: Record<string, string> = { operator: "管理员", source_withdrawn: "来源账号撤回" };
export const outcomeLabel = (o: string) => OUTCOMES[o] ?? o;
export const changerLabel = (by: string) => BY[by] ?? (by === "" ? "未知" : by);
export const timeLabel = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });

export function createCapabilitySharesPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page participant-account capability-shares"); node.dataset.design = "v2"; node.dataset.feature = "capability-shares";
  const header = el("header", "page-head"), title = el("div"), list = el("div", "object-list"), message = status();
  title.append(el("h1", "", "我的能力被共享到"), note("别人（管理员）把你的 MCP 工具或插件能力共享到了哪些群。你可以随时撤回，撤回后该群立即不能再使用。"));
  const reload = button("重新读取", () => { void refresh(); });
  header.append(title, reload); node.append(header, message, list);
  let disposed = false, busy = false, epoch = 0;
  const current = () => !disposed && ctx.isCurrent();
  function row(s: CapabilityShare) {
    const tr = el("tr"), what = el("td"), use = el("td"), act = el("td");
    if (s.mode === "account") what.append(el("div", "", "账号能力 · 插件：" + (s.pluginIds.join("、") || "（未选择）")));
    else {
      what.append(el("div", "", "选定 MCP 能力"));
      for (const server of s.sharedMcp) {
        const line = el("div", "hint"); line.append(el("strong", "", server.serverId + "："));
        for (const t of server.tools) { line.append(" ", el("span", "", t.name), " ", el("span", "tag", t.access === "write" ? "写" : "读")); }
        what.append(line);
      }
    }
    if (s.recentUse.length === 0) use.append(note("暂无使用记录"));
    for (const u of s.recentUse) use.append(el("div", "hint", `${timeLabel(u.createdAt)} · ${u.serverId}/${u.tool} · ${outcomeLabel(u.outcome)}${u.senderId ? " · " + u.senderId : ""}`));
    act.append(button("撤回", () => { void withdraw(s); }));
    tr.append(el("td", "", s.conversationName), el("td", "", s.agentName), what, el("td", "", s.lastChange ? `${changerLabel(s.lastChange.by)} · ${timeLabel(s.lastChange.at)}` : "—"), use, act);
    return tr;
  }
  function render(shares: CapabilityShare[]) {
    list.replaceChildren();
    if (!shares.length) { list.append(note("目前没有群在使用你的能力。")); return; }
    const table = el("table", "agents-table fluid dense"), head = el("tr"), body = el("tbody");
    for (const label of ["群", "Agent", "共享内容", "最近变更", "最近使用", "操作"]) head.append(el("th", "", label));
    const thead = el("thead"); thead.append(head);
    for (const s of shares) body.append(row(s));
    table.append(thead, body); list.append(tableScroll(table));
  }
  async function refresh() {
    if (!current()) return; const e = ++epoch;
    try { ctx.guard(); const value = await ctx.request(PATH); if (!current() || e !== epoch) return; render(parseCapabilityShares(value)); message.textContent = ""; }
    catch { if (current() && e === epoch) message.textContent = "读取失败；请重新读取。"; }
  }
  async function withdraw(s: CapabilityShare) {
    if (busy || !current()) return;
    const answer = await ctx.dialogs.ask("撤回共享", `撤回后，群「${s.conversationName}」将立即不能再使用你的能力，且需管理员重新配置并经你同意才能恢复。`, [["no", "取消"], ["yes", "确认撤回"]], "no");
    if (!current() || answer !== "yes") return;
    busy = true;
    try { await ctx.request(`${PATH}/${encodeURIComponent(s.installationId)}/withdraw`, { method: "POST" }); if (!current()) return; message.textContent = "已撤回。"; await refresh(); }
    catch { if (current()) { await refresh(); if (current()) message.textContent = "撤回失败；该共享可能已变化，列表已重新读取。"; } }
    finally { busy = false; }
  }
  void refresh();
  return { node, isDirty: () => false, isBusy: () => busy, beforeLeave: async () => !busy || !current(), refresh, dispose() { disposed = true; epoch++; list.replaceChildren(); message.textContent = ""; } };
}
