import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el } from "../../ui/dom.ts";
import { dataTable, describeError, emptyState, errorBar, levelBadge, masterDetail, pageShell, relativeTime, toast, type PermissionLevel } from "../../ui/index.ts";

const PATH = "/api/auth/v1/capability-shares";
const GRANTS = "/api/auth/v1/grants";
const KB_SHARES = "/api/auth/v1/knowledge-shares";
/** 知识库共享: KBs this account lends (read-only retrieval) to the platform or to a group. Never carries credentials. */
export interface KbShare { shareId: string; kbIds: string[]; audience: "platform" | "installation"; audienceLabel: string; label: string; state: "active" | "withdrawn"; createdAt: number }
/** Tolerant read: malformed rows are dropped. */
export function parseKbShares(value: unknown): KbShare[] {
  const list = (value as { shares?: unknown } | null)?.shares;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw: Record<string, unknown>): KbShare[] => {
    const audience = (raw?.audience as { kind?: unknown } | undefined)?.kind;
    if (!raw || typeof raw.shareId !== "string" || !Array.isArray(raw.kbIds) || (raw.state !== "active" && raw.state !== "withdrawn") || (audience !== "platform" && audience !== "installation")) return [];
    return [{ shareId: raw.shareId, kbIds: raw.kbIds.filter((id): id is string => typeof id === "string"), audience, audienceLabel: typeof raw.audienceLabel === "string" && raw.audienceLabel ? raw.audienceLabel : "（未知群）",
      label: typeof raw.label === "string" ? raw.label : "", state: raw.state, createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0 }];
  });
}
export interface SkillShare { grantId: string; revision: number; status: "active" | "suspended"; audience: string; names: string[] | "all"; level: PermissionLevel }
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
    const max = (raw.policy as { maxLevel?: unknown } | undefined)?.maxLevel;
    return [{ grantId: raw.grantId, revision: raw.revision, status: raw.status, audience: audience || "（未知群）", names: all ? "all" : names, level: max === "read" || max === "high" ? max : "write" }];
  });
}
interface Tool { name: string; access: "read" | "write" | "high"; requestedLevel?: "read" | "write" | "high" }
export interface PendingItem { item: string; level: "write" | "high" }
/** K2: the audit item naming one of this account's KBs (`knowledge:<kbId>`); read/search only, never pending. */
export const isKnowledgeItem = (item: string) => item.startsWith("knowledge:");
export interface Confirmed { item: string; level: "read" | "write" | "high"; by: string; at: number }
interface Use { createdAt: number; senderId?: string; serverId: string; tool: string; outcome: string; kind?: "plugin"; level?: PermissionLevel }
export interface SharedPlugin { pluginId: string; name: string; level: PermissionLevel; requestedLevel: PermissionLevel }
export interface CapabilityShare {
  installationId: string; conversationName: string; agentName: string; mode: "mcp" | "mcp_shared_only" | "account"; pluginIds: string[]; plugins: SharedPlugin[];
  sharedMcp: Array<{ serverId: string; tools: Tool[] }>; knowledge: Array<{ accountId: string; kbIds: string[]; shareId: string; confirmedAt: number }>; pending: PendingItem[]; confirmations: Confirmed[]; lastChange: { by: string; at: number } | null; recentUse: Use[];
}
const text = (v: unknown) => typeof v === "string" ? v : "";
/** Tolerant read: malformed rows are dropped rather than shown. */
export function parseCapabilityShares(value: unknown): CapabilityShare[] {
  const list = (value as { shares?: unknown } | null)?.shares;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw): CapabilityShare[] => {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r !== "object" || typeof r.installationId !== "string" || (r.mode !== "mcp" && r.mode !== "mcp_shared_only" && r.mode !== "account")) return [];
    const change = r.lastChange as Record<string, unknown> | null;
    return [{
      installationId: r.installationId, conversationName: text(r.conversationName) || r.installationId, agentName: text(r.agentName), mode: r.mode,
      pluginIds: Array.isArray(r.pluginIds) ? r.pluginIds.filter((p): p is string => typeof p === "string") : [],
      plugins: (Array.isArray(r.plugins) ? r.plugins : []).flatMap((p: Record<string, unknown>): SharedPlugin[] => {
        const lv = (v: unknown): PermissionLevel => v === "write" || v === "high" ? v : "read";
        return p && typeof p.pluginId === "string" ? [{ pluginId: p.pluginId, name: text(p.name) || p.pluginId, level: lv(p.level), requestedLevel: lv(p.requestedLevel) }] : [];
      }),
      sharedMcp: (Array.isArray(r.sharedMcp) ? r.sharedMcp : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" && Array.isArray(s.tools)
        ? [{ serverId: s.serverId, tools: s.tools.flatMap((t: Record<string, unknown>): Tool[] => t && typeof t.name === "string" ? [{ name: t.name, access: t.access === "write" || t.access === "high" ? t.access : "read", ...(t.requestedLevel === "write" || t.requestedLevel === "high" ? { requestedLevel: t.requestedLevel } : {}) }] : []) }] : []),
      knowledge: (Array.isArray(r.knowledge) ? r.knowledge : []).flatMap((k: Record<string, unknown>) => k && Array.isArray(k.kbIds) && k.kbIds.length > 0 && typeof k.accountId === "string" && k.accountId !== "" && typeof k.shareId === "string" && k.shareId !== "" && typeof k.confirmedAt === "number"
        ? [{ accountId: k.accountId, kbIds: k.kbIds.filter((id): id is string => typeof id === "string"), shareId: k.shareId, confirmedAt: k.confirmedAt }] : []),
      // K2: knowledge grants are effective on save, so only write/high plugin and MCP items can ever be pending.
      pending: (Array.isArray(r.pending) ? r.pending : []).flatMap((p: Record<string, unknown>): PendingItem[] => p && typeof p.item === "string" && !isKnowledgeItem(p.item) && (p.level === "write" || p.level === "high") ? [{ item: p.item, level: p.level }] : []),
      confirmations: (Array.isArray(r.confirmations) ? r.confirmations : []).flatMap((c: Record<string, unknown>): Confirmed[] => {
        const by = c?.confirmedBy as Record<string, unknown> | undefined;
        return c && typeof c.item === "string" && (c.level === "write" || c.level === "high") && typeof c.confirmedAt === "number" ? [{ item: c.item, level: c.level, by: by?.kind === "account" ? "你本人" : "管理员", at: c.confirmedAt }] : [];
      }),
      lastChange: change && typeof change === "object" && typeof change.at === "number" ? { by: text(change.by), at: change.at } : null,
      recentUse: (Array.isArray(r.recentUse) ? r.recentUse : []).flatMap((u: Record<string, unknown>): Use[] => u && typeof u.createdAt === "number" ? [{ createdAt: u.createdAt, ...(typeof u.senderId === "string" ? { senderId: u.senderId } : {}), serverId: text(u.serverId), tool: text(u.tool), outcome: text(u.outcome),
        ...(u.kind === "plugin" ? { kind: "plugin" as const, level: (u.level === "write" || u.level === "high" ? u.level : "read") as PermissionLevel } : {}) }] : []),
    }];
  });
}
const OUTCOMES: Record<string, string> = { requested: "待确认", approved: "已确认", rejected: "被拒绝", expired: "已过期", ok: "成功", failed: "失败", unknown_outcome: "结果未知", upstream_error: "上游失败", hourly_limit: "超每小时限额", budget_exceeded: "超额度", refused_level_above_confirmed: "超出共享级别", refused_plugin_not_shared: "未共享", refused_share_changed: "共享已变更", refused_share_withdrawn: "共享已撤回", refused_source_disabled: "来源已停用", refused_installation_inactive: "群绑定已失效" };
const BY: Record<string, string> = { operator: "管理员", source_withdrawn: "来源账号撤回" };
const CONFIRM_WORDING = "同意后群里任何成员都能以你的身份执行这些写操作，不会再逐次询问你。";
const levelText = (level: string) => level === "high" ? "高危" : level === "write" ? "写" : "只读";
/** `mcp:server/tool` -> `server/tool`; `plugin:id` -> `插件 id`. Only write/high items reach this, so knowledge never does (K2). */
export const itemLabel = (item: string, plugins: readonly SharedPlugin[] = []) => item.startsWith("mcp:") ? item.slice(4)
  : item.startsWith("plugin:") ? `插件 ${plugins.find(p => p.pluginId === item.slice(7))?.name ?? item.slice(7)}` : item;
export const outcomeLabel = (o: string) => OUTCOMES[o] ?? o;
export const changerLabel = (by: string) => BY[by] ?? (by === "" ? "未知" : by);
export const timeLabel = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });

type Row =
  | { id: string; type: "MCP" | "插件" | "MCP+插件" | "群知识库"; group: string; share: CapabilityShare }
  | { id: string; type: "Skill"; group: string; skill: SkillShare }
  | { id: string; type: "知识库"; group: string; kb: KbShare };
const usedTool = (s: CapabilityShare, u: Use): PermissionLevel | null => u.kind === "plugin" ? u.level ?? null : s.sharedMcp.find(m => m.serverId === u.serverId)?.tools.find(t => t.name === u.tool)?.access ?? null;
const useLabel = (s: CapabilityShare, u: Use): string => u.kind === "plugin" ? `插件 ${s.plugins.find(p => p.pluginId === u.serverId)?.name ?? u.serverId}/${u.tool}` : `${u.serverId}/${u.tool}`;

/** 共享给群 (spec 6.12): MCP, plugin and Skill shares in one table with levels, recent use and 撤回. */
export function createCapabilitySharesPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vr-page participant-account capability-shares"); node.dataset.design = "v2"; node.dataset.feature = "capability-shares";
  let disposed = false, busy = false, epoch = 0, loaded = false, updatedAt: number | null = null, selectedId: string | null = null;
  let shares: CapabilityShare[] = [], skills: SkillShare[] = [], kbShares: KbShare[] = [];
  const current = () => !disposed && ctx.isCurrent();
  const shell = pageShell({ title: "共享给群", subtitle: "", refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } });
  const errorHost = el("div", "vc-errors"), emptyBox = el("div"), detailHost = el("div", "vc-detail-host");
  const rowsOf = (): Row[] => [
    // A group that only reads knowledge is listed through its knowledge-share row; a pending plugin/MCP item still needs this one.
    ...shares.filter(s => s.plugins.length > 0 || s.pluginIds.length > 0 || s.sharedMcp.length > 0 || s.pending.length > 0 || s.knowledge.length > 0).map((s): Row => ({ id: (s.mode === "mcp" ? "mcp:" : "plugin:") + s.installationId, type: s.plugins.length === 0 && s.pluginIds.length === 0 && s.sharedMcp.length === 0 ? "群知识库" : (s.plugins.length > 0 || s.pluginIds.length > 0) && s.sharedMcp.length > 0 ? "MCP+插件" : s.plugins.length > 0 || s.pluginIds.length > 0 ? "插件" : "MCP", group: s.conversationName, share: s })),
    ...skills.map((s): Row => ({ id: "skill:" + s.grantId, type: "Skill", group: s.audience, skill: s })),
    ...kbShares.map((s): Row => ({ id: "kb:" + s.shareId, type: "知识库", group: s.audience === "platform" ? "平台" : s.audienceLabel, kb: s })),
  ];
  const lastUse = (s: CapabilityShare) => s.recentUse.reduce<Use | null>((a, u) => !a || u.createdAt > a.createdAt ? u : a, null);
  const table = dataTable<Row>({
    columns: [
      { key: "type", label: "类型", width: "72px", render: row => row.type },
      { key: "group", label: "群", render: row => row.group },
      { key: "content", label: "内容", render: row => content(row) },
      { key: "use", label: "最近使用", render: row => {
        if (row.type === "Skill" || row.type === "知识库") return "—";
        const last = lastUse(row.share); if (!last) return "暂无使用记录";
        const box = el("span", "vs-use"); box.append(relativeTime(last.createdAt));
        if (row.share.recentUse.some(u => usedTool(row.share, u) === "high")) { const b = levelBadge("high"); b.classList.add("vs-high"); box.append(" ", b); }
        return box;
      } },
    ],
    rows: [], rowId: row => row.id, empty: emptyBox,
    onSelect: id => { selectedId = id; paintDetail(); md.select(id); },
    rowMenu: row => row.type === "知识库" && row.kb.state !== "active" ? [] : [{ label: "撤回", danger: true, disabled: busy, onClick: () => { void (row.type === "Skill" ? withdrawSkill(row.skill) : row.type === "知识库" ? withdrawKb(row.kb) : withdraw(row.share)); } }],
  });
  const md = masterDetail({ list: table.el, detail: detailHost, minListWidth: 480, drawerTitle: "共享详情" });
  node.append(shell.el, errorHost, md.el);
  md.onSelect(id => { if (id === null && selectedId !== null) { selectedId = null; table.select(null); paintDetail(); } });
  function content(row: Row): HTMLElement {
    const box = el("div", "vs-content");
    if ("kb" in row) {
      box.append(el("span", "", row.kb.kbIds.join("、")), " ", el("span", "vr-muted", row.kb.state === "active" ? "生效" : "已撤回"));
      return box;
    }
    if ("skill" in row) {
      box.append(levelBadge(row.skill.level), " ", el("span", "", row.skill.names === "all" ? "整个 Skill 库（含以后新增）" : row.skill.names.join("、")));
      if (row.skill.status === "suspended") box.append(" ", el("span", "vr-muted", "已暂停"));
      return box;
    }
    for (const plugin of row.share.plugins) {
      const chip = el("span", "vs-chip"), waiting = row.share.pending.some(p => p.item === `plugin:${plugin.pluginId}`);
      chip.append(levelBadge(plugin.level), " ", `插件 ${plugin.name}`);
      if (waiting) chip.append(" ", el("span", "vr-muted", "待你确认"));
      box.append(chip);
    }
    if (!row.share.plugins.length && row.share.pluginIds.length > 0) box.append(el("span", "", row.share.pluginIds.join("、")));
    else if (!row.share.plugins.length && row.type === "插件") box.append(el("span", "", "（未选择）"));
    for (const k of row.share.knowledge) {
      const chip = el("span", "vs-chip");
      chip.append(levelBadge("read"), " ", `知识库 ${k.kbIds.join("、")}`);
      box.append(chip);
    }
    if (row.type === "MCP" || row.type === "MCP+插件") {
      for (const server of row.share.sharedMcp) for (const t of server.tools) {
        const chip = el("span", "vs-chip"), waiting = row.share.pending.some(p => p.item === `mcp:${server.serverId}/${t.name}`);
        chip.append(levelBadge(t.access), " ", `${server.serverId}/${t.name}`);
        if (waiting) chip.append(" ", el("span", "vr-muted", "待你确认"));
        box.append(chip);
      }
      if (!box.children.length) box.append(el("span", "vr-muted", "选定 MCP 能力"));
    }
    // A pending item whose capability is no longer listed still needs a 内容 cell, never an empty one.
    if (!box.children.length) box.append(el("span", "vr-muted", "选定能力"));
    return box;
  }
  function paintDetail() {
    const row = rowsOf().find(r => r.id === selectedId);
    if (!row) { detailHost.replaceChildren(el("p", "vl-empty-text vc-placeholder", "选择左侧的共享，查看最近变更和使用记录。")); return; }
    const root = el("div", "vc-detail"), head = el("div", "vc-detail-head"), titles = el("div", "vc-detail-titles");
    titles.append(el("h2", "", row.group), el("p", "vl-page-subtitle", row.type === "Skill" ? "Skill 共享" : row.type === "知识库" ? "知识库共享（只读检索）" : `${row.type} 共享 · ${row.share.agentName || "—"}`));
    head.append(titles); root.append(head);
    const facts = el("dl", "vc-facts"), fact = (k: string, v: string) => { facts.append(el("dt", "", k), el("dd", "", v)); };
    if (row.type === "知识库") {
      fact("接收方", row.kb.audience === "platform" ? "平台" : `群「${row.kb.audienceLabel}」`); fact("知识库", row.kb.kbIds.join("、")); fact("状态", row.kb.state === "active" ? "生效" : "已撤回");
      root.append(facts); root.append(el("p", "hint", "接收方只能检索这些知识库，不能修改或再分享；撤回后立即失效。")); detailHost.replaceChildren(root); return;
    }
    if (row.type === "Skill") { fact("状态", row.skill.status === "active" ? "生效" : "已暂停"); fact("最近变更", "—"); root.append(facts); root.append(el("p", "hint", "Skill 被使用时的记录暂未提供。")); detailHost.replaceChildren(root); return; }
    const change = row.share.lastChange;
    fact("最近变更", change ? `${changerLabel(change.by)} · ${timeLabel(change.at)}` : "—"); root.append(facts);
    if (row.share.knowledge.length) {
      const kb = el("div", "vc-section"); kb.append(el("h3", "", "群可读你的知识库"), el("p", "hint", "只读检索；撤回后群立即不能再检索。"));
      for (const k of row.share.knowledge) kb.append(el("p", "hint", `${k.kbIds.join("、")} · 授予于 ${timeLabel(k.confirmedAt)}`));
      root.append(kb);
    }
      if (row.share.pending.length) root.append(pendingBlock(row.share));
    const done = row.share.confirmations;
    if (done.length) {
      const confirmed = el("div", "vc-section"); confirmed.append(el("h3", "", "已确认的写操作"));
      for (const c of done) confirmed.append(el("p", "hint", `${itemLabel(c.item, row.share.plugins)} · ${levelText(c.level)} · ${c.by} · ${timeLabel(c.at)}`));
      root.append(confirmed);
    }
    const section = el("div", "vc-section"); section.append(el("h3", "", "最近使用"));
    if (!row.share.recentUse.length) section.append(el("p", "hint", "暂无使用记录"));
    const list = el("div", "vc-list");
    for (const u of row.share.recentUse) {
      const line = el("div", "vc-item" + (usedTool(row.share, u) === "high" ? " vs-high" : "")), main = el("div", "vc-item-main"), level = usedTool(row.share, u);
      main.append(el("span", "", `${timeLabel(u.createdAt)} · ${useLabel(row.share, u)} · ${outcomeLabel(u.outcome)}${u.senderId ? " · " + u.senderId : ""}`));
      line.append(main); if (level) line.append(levelBadge(level)); list.append(line);
    }
    section.append(list); root.append(section); detailHost.replaceChildren(root);
  }
  /** 待确认: an operator asked to run these under this account's identity. Each item gets 同意 / 拒绝. */
  function pendingBlock(share: CapabilityShare): HTMLElement {
    const box = el("div", "vc-section vs-pending"); box.dataset.section = "pending";
    box.append(el("h3", "", "待确认"), el("p", "hint", CONFIRM_WORDING));
    for (const p of share.pending) {
      const line = el("div", "vc-item"), main = el("div", "vc-item-main");
      main.append(el("span", "", `${itemLabel(p.item, share.plugins)} · ${levelText(p.level)}`));
      line.append(main, button("同意", () => { void decide(share, p, "confirm"); }, "button small primary"), button("拒绝", () => { void decide(share, p, "decline"); }, "button small"));
      line.querySelectorAll("button").forEach(b => { b.disabled = busy; });
      box.append(line);
    }
    return box;
  }
  async function decide(share: CapabilityShare, p: PendingItem, kind: "confirm" | "decline") {
    if (busy || !current()) return;
    const answer = kind === "confirm"
      ? await ctx.dialogs.ask(`同意以你的身份执行${levelText(p.level)}操作`, `${itemLabel(p.item, share.plugins)}（${levelText(p.level)}）。${CONFIRM_WORDING}`, [["no", "取消"], ["yes", "同意"]] as const, "no")
      : await ctx.dialogs.ask("拒绝这项共享", `${itemLabel(p.item, share.plugins)} 将保持只读，群里不能以你的身份执行它。`, [["no", "取消"], ["yes", "拒绝"]] as const, "no");
    if (!current() || answer !== "yes") return;
    busy = true;
    try {
      await ctx.request(`${PATH}/${encodeURIComponent(share.installationId)}/${kind}`, { method: "POST", body: kind === "confirm"
        ? { items: [{ item: p.item, level: p.level }], acknowledged: [p.level === "high" ? "share_high" : "share_write"] } : { items: [{ item: p.item }] } });
      if (!current()) return; toast("ok", kind === "confirm" ? "已同意。" : "已拒绝。"); await refresh();
    } catch (error) { if (current()) { await refresh(); if (current()) toast("error", (kind === "confirm" ? "同意" : "拒绝") + "失败：" + describeError(error).message + "；列表已重新读取。"); } }
    finally { busy = false; }
  }
  function paint() {
    const rows = rowsOf(), groups = new Set(rows.map(r => r.group));
    emptyBox.replaceChildren(!loaded ? el("p", "vl-empty-text", "正在读取…") : emptyState({ message: "目前没有群在使用你的能力" }));
    table.setRows(rows); if (selectedId !== null && !rows.some(r => r.id === selectedId)) selectedId = null; table.select(selectedId);
    const waiting = shares.reduce((n, x) => n + x.pending.length, 0);
    shell.setSubtitle(loaded ? `${groups.size} 个群正在使用你的能力${waiting ? ` · ${waiting} 项待你确认` : ""}` : ""); paintDetail(); shell.tick();
  }
  async function refreshKbShares(e: number) {
    try { const value = await ctx.request(KB_SHARES); if (!current() || e !== epoch) return; kbShares = parseKbShares(value); paint(); }
    catch { if (current() && e === epoch) { kbShares = []; paint(); } }
  }
  async function refreshSkills(e: number) {
    try { const value = await ctx.request(GRANTS); if (!current() || e !== epoch) return; skills = parseSkillShares(value); paint(); }
    catch { if (current() && e === epoch) { skills = []; paint(); } }
  }
  async function refresh() {
    if (!current()) return; const e = ++epoch;
    const pending = Promise.all([refreshSkills(e), refreshKbShares(e)]);
    try { ctx.guard(); const value = await ctx.request(PATH); if (!current() || e !== epoch) return; shares = parseCapabilityShares(value); loaded = true; updatedAt = Date.now(); errorHost.replaceChildren(); paint(); }
    catch (error) { if (current() && e === epoch) { const d = describeError(error); errorHost.replaceChildren(errorBar({ code: d.code, message: "读取失败：" + d.message, retry: () => { void refresh(); } })); } }
    await pending;
  }
  async function confirmWithdraw(title: string, text: string): Promise<boolean> {
    const answer = await ctx.dialogs.ask(title, text, [["no", "取消"], ["yes", "确认撤回"]] as const, "no");
    return current() && answer === "yes";
  }
  async function doWithdraw(path: string, body?: unknown) {
    busy = true;
    try { await ctx.request(path, { method: "POST", ...(body === undefined ? {} : { body }) }); if (!current()) return; toast("ok", "已撤回。"); await refresh(); }
    catch (error) { if (current()) { await refresh(); if (current()) toast("error", "撤回失败：" + describeError(error).message + "；该共享可能已变化，列表已重新读取。"); } }
    finally { busy = false; }
  }
  async function withdrawKb(s: KbShare) {
    if (busy || !current()) return;
    if (!await confirmWithdraw("撤回知识库共享", `撤回后，${s.audience === "platform" ? "平台" : `群「${s.audienceLabel}」`}将立即不能再检索：${s.kbIds.join("、")}。`)) return;
    await doWithdraw(`${KB_SHARES}/${encodeURIComponent(s.shareId)}/withdraw`);
  }
  async function withdrawSkill(s: SkillShare) {
    if (busy || !current()) return;
    if (!await confirmWithdraw("撤回 Skill 共享", `撤回后，群「${s.audience}」下一次运行起将不再看到你分享的 Skill，且需管理员重新配置并经你同意才能恢复。`)) return;
    await doWithdraw(`${GRANTS}/${encodeURIComponent(s.grantId)}/withdraw`, { expectedRevision: s.revision });
  }
  async function withdraw(s: CapabilityShare) {
    if (busy || !current()) return;
    if (!await confirmWithdraw("撤回共享", `撤回后，群「${s.conversationName}」将立即不能再使用你的能力，且需管理员重新配置并经你同意才能恢复。`)) return;
    await doWithdraw(`${PATH}/${encodeURIComponent(s.installationId)}/withdraw`);
  }
  paint(); void refresh();
  return { node, isDirty: () => false, isBusy: () => busy, beforeLeave: async () => !busy || !current(), refresh, dispose() { disposed = true; epoch++; md.dispose(); shell.dispose(); shares = []; skills = []; kbShares = []; node.replaceChildren(); } };
}
