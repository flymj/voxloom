import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";

const PATH = "/api/auth/v1/capability-shares";
const GRANTS = "/api/auth/v1/grants";
export interface SkillShare { grantId: string; revision: number; status: "active" | "suspended"; audience: string; names: string[] | "all" }
/** Tolerant read of the signed-in account's grants: only live skill grants, malformed rows dropped. */
export function parseSkillShares(value: unknown): SkillShare[] {
  const list = (value as { grants?: unknown } | null)?.grants;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw: Record<string, unknown>): SkillShare[] => {
    if (!raw || raw.family !== "skill" || typeof raw.grantId !== "string" || typeof raw.revision !== "number" || (raw.status !== "active" && raw.status !== "suspended") || !Array.isArray(raw.items)) return [];
    const all = raw.items.some((i: Record<string, unknown>) => i?.kind === "skill_library");
    const names = raw.items.flatMap((i: Record<string, unknown>) => i?.kind === "skill" && typeof i.name === "string" ? [i.name] : []);
    if (!all && !names.length) return [];
    const audience = typeof raw.audienceName === "string" && raw.audienceName ? raw.audienceName : String((raw.audience as { ref?: unknown } | undefined)?.ref ?? "");
    return [{ grantId: raw.grantId, revision: raw.revision, status: raw.status, audience: audience || "（未知群）", names: all ? "all" : names }];
  });
}
interface Tool { name: string; access: "read" | "write" | "high" }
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
        ? [{ serverId: s.serverId, tools: s.tools.flatMap((t: Record<string, unknown>): Tool[] => t && typeof t.name === "string" ? [{ name: t.name, access: t.access === "write" || t.access === "high" ? t.access : "read" }] : []) }] : []),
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
  header.append(title, reload);
  const skillList = el("div", "object-list");
  node.append(header, message, list, skillList);
  let disposed = false, busy = false, epoch = 0;
  const current = () => !disposed && ctx.isCurrent();
  function row(s: CapabilityShare) {
    const tr = el("tr"), what = el("td"), use = el("td"), act = el("td");
    if (s.mode === "account") what.append(el("div", "", "账号能力 · 插件：" + (s.pluginIds.join("、") || "（未选择）")));
    else {
      what.append(el("div", "", "选定 MCP 能力"));
      for (const server of s.sharedMcp) {
        const line = el("div", "hint"); line.append(el("strong", "", server.serverId + "："));
        for (const t of server.tools) { line.append(" ", el("span", "", t.name), " ", el("span", "tag", t.access === "high" ? "高" : t.access === "write" ? "写" : "读")); }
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
  function renderSkills(shares: SkillShare[]) {
    skillList.replaceChildren();
    if (!shares.length) return;
    skillList.append(el("h3", "", "共享给群的 Skill"), note("你的 Skill 库（全部或选定几个）被分享给了这些群。撤回后该群下一次运行起不再看到，需管理员重新配置并经你同意才能恢复。"));
    const table = el("table", "agents-table fluid dense"), head = el("tr"), body = el("tbody");
    for (const label of ["群", "共享内容", "状态", "操作"]) head.append(el("th", "", label));
    const thead = el("thead"); thead.append(head);
    for (const s of shares) {
      const tr = el("tr");
      tr.append(el("td", "", s.audience), el("td", "", s.names === "all" ? "整个 Skill 库（含以后新增）" : "Skill：" + s.names.join("、")), el("td", "", s.status === "active" ? "生效" : "已暂停"),
        (() => { const td = el("td"); td.append(button("撤回此 Skill 共享", () => { void withdrawSkill(s); })); return td; })());
      body.append(tr);
    }
    table.append(thead, body); skillList.append(tableScroll(table));
  }
  async function refreshSkills(e: number) {
    try { const value = await ctx.request(GRANTS); if (!current() || e !== epoch) return; renderSkills(parseSkillShares(value)); }
    catch { if (current() && e === epoch) skillList.replaceChildren(); }
  }
  async function withdrawSkill(s: SkillShare) {
    if (busy || !current()) return;
    const answer = await ctx.dialogs.ask("撤回 Skill 共享", `撤回后，群「${s.audience}」下一次运行起将不再看到你分享的 Skill，且需管理员重新配置并经你同意才能恢复。`, [["no", "取消"], ["yes", "确认撤回"]], "no");
    if (!current() || answer !== "yes") return;
    busy = true;
    try { await ctx.request(`${GRANTS}/${encodeURIComponent(s.grantId)}/withdraw`, { method: "POST", body: { expectedRevision: s.revision } }); if (!current()) return; message.textContent = "已撤回。"; await refresh(); }
    catch { if (current()) { await refresh(); if (current()) message.textContent = "撤回失败；该共享可能已变化，列表已重新读取。"; } }
    finally { busy = false; }
  }
  async function refresh() {
    if (!current()) return; const e = ++epoch;
    void refreshSkills(e);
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
  return { node, isDirty: () => false, isBusy: () => busy, beforeLeave: async () => !busy || !current(), refresh, dispose() { disposed = true; epoch++; list.replaceChildren(); skillList.replaceChildren(); message.textContent = ""; } };
}
