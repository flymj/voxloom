import type { FeatureContext, FeaturePage } from "../types.ts";
import { providers } from "../connections/model.ts";
import { featureOn } from "../../core/features.ts";
import { button, el } from "../../ui/dom.ts";
import { conflictBar, dataTable, emptyState, errorBar, masterDetail, pageShell, statusBadge, toast, type MenuItem } from "../../ui/index.ts";
import { loadBindingData, openBindingDrawer, sessionKey, type BindingData } from "./binding.ts";
import { buildSessionDetail, STATE_TEXT, stateKind, type FoldName, type SessionAction, type SessionRow } from "./detail.ts";
import { explain, isRevisionConflict, isStale } from "./messages.ts";
import { parseInstallationMutation, parseSharedMcp, type Installation } from "./model.ts";

const STATUS_FILTER = [{ value: "", label: "全部" }, { value: "active", label: "已绑定" }, { value: "paused", label: "已暂停" }, { value: "unbound_retained", label: "已解绑保留" }, { value: "pending", label: "待绑定" }];
const providerName = (id: string) => providers.find(p => p[0] === id)?.[1] ?? id;
const RANK: Record<string, number> = { active: 0, paused: 1, pending: 2, unbound_retained: 3 };
const rankOf = (row: SessionRow) => RANK[row.item?.state ?? "pending"] ?? 4;

/** The ?agent=<id> hint U5 puts in the hash when linking here from the Agent editor. */
export function agentHint(hash: string): string | null {
  const match = /[?&]agent=([^&#]*)/u.exec(hash);
  if (!match) return null;
  try { const id = decodeURIComponent(match[1]!.replace(/\+/g, " ")); return id || null; } catch { return null; }
}

/** 会话 (spec 6.8): sessions list with a detail pane holding binding, repositories, group knowledge and group sharing. */
export function createInstallationsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vc-page"); node.dataset.feature = "installations";
  let data: BindingData | null = null, skillCounts = new Map<string, number>(), platformWeb: boolean | null = null;
  let loading = false, loadFailed = false, disposed = false, busy = false, epoch = 0, updatedAt: number | null = null;
  let search = "", statusFilter = "", agentFilter: string | null = null, appliedHint: string | null = null;
  let selectedKey: string | null = null, conflictKey: string | null = null;
  const openFolds = new Map<FoldName, boolean>();
  let detail: ReturnType<typeof buildSessionDetail> | null = null;
  let drawerOpen: ReturnType<typeof openBindingDrawer> | null = null;
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);

  // The gateway scopes signed-in accounts to their own tenant, whose sessions they may manage.
  const operator = ctx.session.operator === true;
  const canManage = operator || ctx.session.user?.enabled === true;
  const shell = pageShell({
    title: "会话", subtitle: "",
    ...(canManage ? { primary: { label: "绑定新会话", onClick: () => openBind() } } : {}),
    refresh: { onClick: () => { void load(); }, updatedAt: () => updatedAt },
  });
  const errorHost = el("div", "vc-errors"), filterHost = el("div", "vc-chips"), emptyBox = el("div");
  const agentName = (id: string) => data?.agents.find(a => a.agentId === id)?.displayName ?? id;
  const connectionName = (id: string) => data?.connections.get(id) ?? id;
  const channelLabel = (row: SessionRow) => `${providerName(row.provider)} · ${connectionName(row.connectionId)}`;

  function allRows(): SessionRow[] {
    if (!data) return [];
    const bindings = new Map<string, Installation>();
    for (const item of data.rows) {
      const key = sessionKey(item), previous = bindings.get(key);
      if (!previous || (previous.state === "unbound_retained" && item.state !== "unbound_retained") || (previous.state === item.state && item.revision > previous.revision)) bindings.set(key, item);
    }
    const sessions = new Map(data.conversations.map(c => [sessionKey(c), c]));
    const rows: SessionRow[] = [];
    for (const key of new Set([...sessions.keys(), ...bindings.keys()])) {
      const item = bindings.get(key), conversation = sessions.get(key), base = item ?? conversation!;
      rows.push({ key, connectionId: base.connectionId, conversationId: base.conversationId, provider: conversation?.provider ?? item?.provider ?? "", name: conversation?.displayName || base.conversationId, item, conversation });
    }
    return rows.sort((a, b) => rankOf(a) - rankOf(b) || a.name.localeCompare(b.name, "zh-CN"));
  }
  function visibleRows(): SessionRow[] {
    const q = search.trim().toLowerCase();
    return allRows().filter(row =>
      (agentFilter === null || row.item?.agentId === agentFilter)
      && (statusFilter === "" || (statusFilter === "pending" ? !row.item : row.item?.state === statusFilter))
      && (!q || [row.name, row.conversationId, channelLabel(row), row.item ? agentName(row.item.agentId) : ""].join(" ").toLowerCase().includes(q)));
  }
  const selected = (): SessionRow | null => allRows().find(r => r.key === selectedKey) ?? null;

  function sharingCell(row: SessionRow): Node | string {
    const item = row.item;
    if (!item || item.state === "unbound_retained") return "—";
    const cell = el("span", "vc-badges");
    const entries = parseSharedMcp(item.sharedMcp), mode = item.groupShareMode ?? (entries.length ? "mcp" : "none");
    if (mode === "mcp" || mode === "mcp_shared_only") cell.append(statusBadge(entries.some(e => e.status !== "active") ? "warn" : "neutral", "MCP"));
    if (mode === "account") cell.append(statusBadge(item.sharingStatus && item.sharingStatus !== "active" && item.sharingStatus !== "none" ? "warn" : "neutral", "账号能力"));
    if ((skillCounts.get(item.installationId) ?? 0) > 0) cell.append(statusBadge("neutral", "Skill"));
    return cell.childNodes.length ? cell : "—";
  }
  const table = dataTable<SessionRow>({
    columns: [
      { key: "name", label: "会话", render: r => { const c = el("div", "vc-name"); c.append(el("strong", "", r.name), el("span", "muted", providerName(r.provider))); return c; } },
      { key: "channel", label: "渠道 / 连接", render: r => connectionName(r.connectionId) },
      { key: "agent", label: "Agent", render: r => r.item && r.item.state !== "unbound_retained" ? agentName(r.item.agentId) : "—" },
      { key: "status", label: "状态", render: r => {
        const c = el("span", "vc-badges");
        c.append(r.item ? statusBadge(stateKind(r.item.state), STATE_TEXT[r.item.state]) : statusBadge("warn", "待绑定"));
        if (r.item && r.item.state !== "unbound_retained" && !r.conversation) c.append(statusBadge("neutral", "未发现"));
        return c;
      } },
      { key: "share", label: "共享", render: sharingCell },
    ],
    rows: [], rowId: r => r.key, empty: emptyBox,
    onSelect: id => { void choose(id); },
    ...(canManage ? { rowMenu: (r: SessionRow) => {
      const item = r.item, items: MenuItem[] = [];
      if (!item) return [{ label: "绑定", onClick: () => openBind(r.conversation), disabled: !writable() }];
      items.push({ label: "编辑", onClick: () => { void choose(r.key, true); } });
      if (item.state === "active" || item.state === "paused") items.push({ label: item.state === "active" ? "暂停" : "恢复", onClick: () => { void act(item, item.state === "active" ? "pause" : "resume"); }, disabled: !writable() });
      if (item.state !== "unbound_retained") items.push({ label: "解绑", onClick: () => { void act(item, "unbind"); }, danger: true, disabled: !writable() });
      return items;
    } } : {}),
    filterBar: { search: { placeholder: "搜索会话、Agent 或连接", onChange: v => { search = v; paintRows(); } },
      filters: [{ key: "status", label: "状态", options: STATUS_FILTER, onChange: v => { statusFilter = v; paintRows(); } }], counts: "" },
  });
  const detailHost = el("div", "vc-detail-host");
  const md = masterDetail({ list: table.el, detail: detailHost, minListWidth: 460, drawerTitle: "会话详情" });
  node.append(shell.el, errorHost, filterHost, md.el);
  md.onSelect(key => { if (key === selectedKey) return; selectedKey = key; conflictKey = null; table.select(key); paintDetail(); });

  /** Selecting another session must not drop a draft silently. */
  async function choose(key: string, reveal = false) {
    if (key !== selectedKey && detail && !(await detail.confirmLeave())) { table.select(selectedKey); return; }
    if (!current()) return;
    if (key !== selectedKey) md.select(key); else table.select(key);
    if (reveal) detail?.reveal("binding");
  }

  function paintEmpty() {
    const hasRows = allRows().length > 0;
    emptyBox.replaceChildren(
      loading && data === null ? el("p", "vl-empty-text", "正在读取会话…")
        : loadFailed && data === null ? errorBar({ message: "会话列表读取失败，状态未知。", retry: () => { void load(); } })
        : hasRows ? el("p", "vl-empty-text", "没有符合条件的会话。")
        : emptyState(canManage ? { message: "会话是渠道里的一个群或单聊。绑定 Agent 后，这个会话里的消息由它回复。", action: { label: "绑定新会话", onClick: () => openBind() } }
          : { message: "还没有会话。在钉钉里私聊机器人，或把它加进群，会话就会出现在这里。" }));
  }
  function paintFilters() {
    filterHost.replaceChildren();
    if (agentFilter === null) return;
    const chip = el("div", "vc-chip");
    chip.append(el("span", "", `仅显示 Agent「${agentName(agentFilter)}」的会话`), button("显示全部", () => { agentFilter = null; paintRows(); }, "button small"));
    filterHost.append(chip);
  }
  function paintRows() {
    const all = allRows(), rows = visibleRows();
    paintEmpty(); paintFilters(); table.setRows(rows);
    if (selectedKey !== null) table.select(selectedKey);
    const bound = all.filter(r => r.item?.state === "active").length, paused = all.filter(r => r.item?.state === "paused").length, pending = all.filter(r => !r.item).length;
    table.setCounts(`${rows.length} 个`);
    shell.setSubtitle(data === null ? "" : `${all.length} 个会话 · ${bound} 已绑定` + (paused ? ` · ${paused} 已暂停` : "") + (pending ? ` · ${pending} 待绑定` : ""));
    shell.tick();
  }
  const conflictFor = (row: SessionRow) => conflictBar({ onView: () => { void viewDiff(row); }, onReload: () => { void reloadLatest(); } });
  function paintDetail() {
    detail?.dispose(); detail = null;
    const row = selected();
    if (!row || !data) { detailHost.replaceChildren(el("p", "vl-empty-text vc-placeholder", "选择左侧的会话查看绑定、群知识和群共享。")); return; }
    const conflict = conflictKey === row.key ? conflictFor(row) : null;
    detail = buildSessionDetail({
      ctx, row, data: () => data!, platformWebAccess: () => platformWeb, alive: current, writable, operator, canManage, skillGrantCount: () => row.item ? skillCounts.get(row.item.installationId) ?? 0 : 0, agentName, channelLabel, conflict, openFolds,
      onFold: (name, open) => { openFolds.set(name, open); },
      act: (kind, value) => { if (row.item) void act(row.item, kind, value); },
      bind: () => openBind(row.conversation),
      onBindingConflict: () => { conflictKey = row.key; detail?.setConflict(conflictFor(row)); },
      onChanged: async message => { await load(); if (current()) toast("ok", message); },
      onPartial: text => toast("warn", text),
    });
    detailHost.replaceChildren(detail.el);
  }

  // --- data ------------------------------------------------------------------------------------------------------
  async function loadSkillCounts() {
    const counts = new Map<string, number>();
    {
      try {
        const value = await ctx.request("/grants?family=skill") as { grants?: unknown };
        for (const g of Array.isArray(value?.grants) ? value.grants as Array<Record<string, unknown>> : []) {
          const audience = g?.audience as { ref?: unknown } | undefined;
          if (g?.status === "active" && typeof audience?.ref === "string") counts.set(audience.ref, (counts.get(audience.ref) ?? 0) + 1);
        }
      } catch { /* The Skill badge is an enrichment; the list stays usable without it. */ }
    }
    return counts;
  }
  /** The operator's platform default, only shown to operators (a participant console reads its own tenant settings, which is not the platform). */
  async function loadPlatformWeb(): Promise<boolean | null> {
    if (ctx.session.operator !== true) return null;
    try { const value = await ctx.request("/settings") as { webAccessEnabled?: unknown }; return typeof value?.webAccessEnabled === "boolean" ? value.webAccessEnabled : null; }
    catch { return null; }
  }
  async function load(): Promise<boolean> {
    if (!current()) return false;
    const scope = ++epoch; loading = true; loadFailed = false; errorHost.replaceChildren(); if (data === null) paintEmpty();
    try {
      const [next, counts, web] = await Promise.all([loadBindingData(ctx), loadSkillCounts(), loadPlatformWeb()]);
      if (!current() || scope !== epoch) return false;
      data = next; skillCounts = counts; platformWeb = web; updatedAt = Date.now();
      applyHint();
      if (selectedKey !== null && !allRows().some(r => r.key === selectedKey)) { selectedKey = null; md.select(null); }
    } catch (error) {
      if (!current() || scope !== epoch || isStale(error)) return false;
      loadFailed = true;
      errorHost.replaceChildren(errorBar({ message: "会话列表读取失败：" + explain(error), retry: () => { void load(); } }));
      return false;
    } finally { if (scope === epoch) loading = false; }
    if (!current()) return false;
    paintRows();
    if (!detail?.isDirty()) paintDetail();
    else void detail.refresh();
    return true;
  }
  /** `?agent=` in the location hash narrows the list once per distinct hint. */
  function applyHint() {
    const hint = agentHint(window.location.hash);
    if (hint !== appliedHint) { appliedHint = hint; agentFilter = hint; }
  }

  // --- actions ---------------------------------------------------------------------------------------------------
  async function act(start: Installation, kind: SessionAction, value?: string) {
    if (!current() || busy || !writable()) return;
    if (detail && !(await detail.confirmLeave())) return;
    const item = data?.rows.find(r => r.installationId === start.installationId) ?? start;
    const who = allRows().find(r => r.key === sessionKey(item))?.name ?? item.conversationId;
    if (kind === "unbind" || (kind === "web-access" && value === "on")) {
      const answer = await ctx.dialogs.ask(kind === "unbind" ? "解绑会话" : "开启网页访问",
        kind === "unbind" ? `解绑「${who}」后保留历史，但不再接收新消息。` : `允许「${who}」的 Agent 搜索和访问外网；查询内容可能发送至外部服务。`,
        [["no", "取消"], ["yes", kind === "unbind" ? "确认解绑" : "确认开启"]] as const, "no");
      if (!current() || answer !== "yes") return;
    }
    busy = true;
    try {
      const body = { expectedRevision: item.revision, ...(kind === "reply-mode" ? { replyMode: value } : {}), ...(kind === "task-mode" ? { taskMode: value } : {}), ...(kind === "web-access" ? { webAccess: value } : {}), ...(kind === "text-guards" ? { textGuards: JSON.parse(value ?? "{}") as unknown } : {}) };
      const fields = kind === "reply-mode" ? { replyMode: value } : kind === "task-mode" ? { taskMode: value } : kind === "web-access" ? { webAccess: value } : kind === "text-guards" ? { textGuards: JSON.parse(value ?? "{}") as unknown } : { state: kind === "pause" ? "paused" : kind === "resume" ? "active" : "unbound_retained" };
      const result = await ctx.request("/installations/" + encodeURIComponent(item.installationId) + "/" + kind, { method: "POST", body });
      if (!current()) return;
      parseInstallationMutation(result, { installationId: item.installationId, revision: item.revision, connectionId: item.connectionId, conversationId: item.conversationId, fields: { agentId: item.agentId, ...fields } });
      busy = false;
      conflictKey = null;
      await load(); if (current()) { paintDetail(); toast("ok", { pause: "已暂停", resume: "已恢复", unbind: "已解绑，历史已保留", "reply-mode": "回复方式已保存", "web-access": "网页访问设置已保存", "task-mode": "任务模式已保存", "text-guards": "文本守卫已保存" }[kind]); }
    } catch (error) {
      if (!current() || isStale(error)) return;
      if (isRevisionConflict(error)) { const row = allRows().find(r => r.key === sessionKey(item)); if (row) { conflictKey = row.key; if (row.key === selectedKey) detail?.setConflict(conflictFor(row)); else toast("warn", "「" + row.name + "」已在别处更新，请选中它后载入最新。"); } }
      else toast("error", explain(error));
    } finally { busy = false; }
  }
  async function reloadLatest() {
    conflictKey = null;
    detail?.dispose(); detail = null;
    await load(); if (current()) paintDetail();
  }
  /** 查看差异: what the stored binding looks like now compared with the pane the user is editing from. */
  async function viewDiff(row: SessionRow) {
    if (!current()) return;
    const mine = row.item;
    try {
      const latest = (await ctx.request("/installations") as Installation[]).find(i => i.installationId === mine?.installationId);
      if (!current()) return;
      if (!mine || !latest) { await ctx.dialogs.ask("查看差异", "这个会话的绑定已在别处被移除。载入最新后列表会更新。", [["ok", "知道了"]] as const, "ok"); return; }
      const label = (i: Installation) => ({
        Agent: agentName(i.agentId), 状态: STATE_TEXT[i.state], 修订策略: i.agentRevisionPolicy === "pinned" ? `固定修订 ${i.pinnedAgentRevision}` : "跟随最新",
        回复方式: i.replyMode === "adaptive" ? "自适应回复" : "仅提及时回复", 任务模式: ({ conversation: "普通对话", private_task: "私有任务", answer_only: "仅问答" } as const)[i.taskMode], 网页访问: ({ inherit: "跟随平台设置", on: "开启", off: "关闭" } as const)[i.webAccess],
        接入附加指令: i.runPolicy?.extraPrompt || "无",
        接入技能范围: i.runPolicy?.skillMode === "none" ? "禁用自定义技能" : i.runPolicy?.skillMode === "selected" ? "仅使用：" + i.runPolicy.skills.join("、") : "继承现有技能",
        问答通道: i.runPolicy?.qaLane === "never" ? "关闭" : "自动",
        ...(featureOn("group-memory") ? { 梦境时刻: i.dreamTimeOverride ?? "继承" } : {}),
      } as Record<string, string>);
      const before = label(mine), after = label(latest);
      const lines = Object.keys(before).filter(k => before[k] !== after[k]).map(k => `${k}：${before[k]} → ${after[k]}`);
      await ctx.dialogs.ask("查看差异", lines.length ? lines.join("\n") + "\n载入最新会放弃本页未保存的修改。" : "可见设置没有差异，只是修订号已更新。载入最新后即可继续修改。", [["ok", "知道了"]] as const, "ok");
    } catch (error) { if (current() && !isStale(error)) toast("error", explain(error)); }
  }

  // --- drawer ----------------------------------------------------------------------------------------------------
  function openBind(preselect?: SessionRow["conversation"]) {
    if (!current() || !data || !writable()) { if (current() && data && !writable()) toast("warn", "当前账号是只读状态，不能绑定会话。"); return; }
    drawerOpen?.close();
    drawerOpen = openBindingDrawer({
      ctx, data, alive: current, writable, preselect,
      onPartial: text => toast("warn", text),
      onSaved: async saved => {
        const key = sessionKey(saved);
        await load();
        if (!current()) return;
        if (allRows().some(r => r.key === key)) { md.select(key); table.select(key); }
        toast("ok", "已绑定"); ctx.notify("会话已绑定。");
      },
    });
  }

  paintRows(); paintDetail();
  return {
    node, refresh: async () => { if (detail?.isBusy()) return; await load(); },
    isDirty: () => !!detail?.isDirty() || (drawerOpen?.root.isConnected === true && drawerOpen.isDirty()),
    isBusy: () => busy || loading || !!detail?.isBusy() || (drawerOpen?.root.isConnected === true && drawerOpen.isBusy()),
    async beforeLeave() { if (!current()) return true; if (busy || detail?.isBusy()) return false; return detail ? await detail.confirmLeave() : true; },
    dispose() { disposed = true; epoch++; shell.dispose(); detail?.dispose(); detail = null; md.dispose(); drawerOpen?.close(); drawerOpen = null; node.replaceChildren(); },
  };
}
