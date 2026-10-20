import type { FeatureContext, FeaturePage } from "../types.ts";
import { featureOn } from "../../core/features.ts";
import { ApiError } from "../../core/errors.ts";
import { loadBindingData, openBindingDrawer } from "../installations/binding.ts";
import { explain, isRevisionConflict, isStale } from "../installations/messages.ts";
import { button, el, field, note, select } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../ui/feature-form.ts";
import { conflictBar, dataTable, drawer, emptyState, errorBar, foldSection, masterDetail, pageShell, relativeTime, statusBadge, stepper, toast, type MenuItem, type StatusKind } from "../../ui/index.ts";
import { connectionEditorDefinition } from "./editor.ts";
import { parseConnectionMutation, providers, type Agent, type Connection, type Conversation, type Installation, type Provider } from "./model.ts";

const providerName = (id: string) => providers.find(p => p[0] === id)?.[1] ?? id;
/** One status per connection: stopped by the operator, or what the live link reports (spec 3: green / orange / red / grey). */
export function connectionStatus(c: Pick<Connection, "enabled" | "healthState" | "healthStale">): { kind: StatusKind; text: string } {
  if (!c.enabled) return { kind: "neutral", text: "已停用" };
  if (c.healthStale) return { kind: "warn", text: "状态过期" };
  switch (c.healthState) {
    case "ready": return { kind: "ok", text: "已连接" };
    case "connecting": return { kind: "warn", text: "连接中" };
    case "degraded": return { kind: "error", text: "连接异常" };
    default: return { kind: "neutral", text: "已停止" };
  }
}
const BOUND_TEXT: Record<string, string> = { active: "已绑定", paused: "已暂停", unbound_retained: "已解绑保留" };

/** 入站连接 (spec 6.8): connection list with a detail pane (settings form, default Agent, discovered sessions) and an 接入连接 drawer. */
export function createConnectionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vc-page"); node.dataset.feature = "connections";
  let rows: Connection[] | null = null, agents: Agent[] = [], discovered: Conversation[] = [], installations: Installation[] = [];
  let loading = false, loadFailed = false, disposed = false, busy = false, epoch = 0, updatedAt: number | null = null;
  let search = "", selectedId: string | null = null, conflictId: string | null = null;
  let form: ReturnType<typeof createFeatureForm> | null = null, slot: HTMLElement | null = null;
  /** The form of the open add / send-test drawer, so leaving the page honours its draft too. */
  let aux: ReturnType<typeof createFeatureForm> | null = null;
  const foldState = new Map<string, boolean>();
  const open: Array<{ close(): void }> = [];
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);

  const shell = pageShell({
    title: "入站连接", subtitle: "",
    primary: { label: "接入连接", onClick: () => openAdd() },
    refresh: { onClick: () => { void load(); }, updatedAt: () => updatedAt },
  });
  const errorHost = el("div", "vc-errors"), emptyBox = el("div");
  const sessionsOf = (c: Connection) => discovered.filter(d => d.connectionId === c.connectionId);
  const selected = () => (rows ?? []).find(c => c.connectionId === selectedId) ?? null;
  const agentName = (id: string | null) => id ? agents.find(a => a.agentId === id)?.displayName ?? id : "未设置";

  const table = dataTable<Connection>({
    columns: [
      { key: "name", label: "连接", render: c => { const w = el("div", "vc-name"); w.append(el("strong", "", c.displayName)); return w; } },
      { key: "provider", label: "渠道", render: c => providerName(c.provider) },
      { key: "status", label: "状态", render: c => { const s = connectionStatus(c); return statusBadge(s.kind, s.text); } },
      { key: "agent", label: "默认 Agent", render: c => agentName(c.defaultAgentId) },
      { key: "sessions", label: "会话数", render: c => String(sessionsOf(c).length) },
    ],
    rows: [], rowId: c => c.connectionId, empty: emptyBox,
    onSelect: id => { void choose(id); },
    rowMenu: c => {
      const items: MenuItem[] = [{ label: "编辑", onClick: () => { void choose(c.connectionId); } }, { label: c.enabled ? "停用" : "启用", onClick: () => { void toggle(c); }, disabled: !writable() }];
      if (c.provider === "dingtalk" || c.provider === "feishu") items.push({ label: "发送测试", onClick: () => openSmoke(c), disabled: !writable() });
      items.push({ label: "删除", onClick: () => { void remove(c); }, danger: true, disabled: !writable() });
      return items;
    },
    filterBar: { search: { placeholder: "搜索连接名称", onChange: v => { search = v; paintRows(); } }, counts: "" },
  });
  const detailHost = el("div", "vc-detail-host");
  const md = masterDetail({ list: table.el, detail: detailHost, minListWidth: 460, drawerTitle: "连接详情" });
  node.append(shell.el, errorHost, md.el);
  md.onSelect(id => { if (id === selectedId) return; selectedId = id; conflictId = null; table.select(id); paintDetail(); });

  async function choose(id: string) {
    if (id !== selectedId && form?.isDirty() && !(await form.beforeLeave())) { table.select(selectedId); return; }
    if (current()) md.select(id);
  }
  function paintEmpty() {
    emptyBox.replaceChildren(
      loading && rows === null ? el("p", "vl-empty-text", "正在读取连接…")
        : loadFailed && rows === null ? errorBar({ message: "连接列表读取失败，状态未知。", retry: () => { void load(); } })
        : (rows ?? []).length ? el("p", "vl-empty-text", "没有符合条件的连接。")
        : emptyState({ message: "连接让钉钉、飞书等渠道的消息进入 VoxLoom。接入后，渠道里的群和单聊会出现在「会话」中，再绑定 Agent。", action: { label: "接入连接", onClick: () => openAdd() } }));
  }
  function paintRows() {
    const all = rows ?? [], q = search.trim().toLowerCase();
    const shown = all.filter(c => !q || (c.displayName + " " + providerName(c.provider)).toLowerCase().includes(q));
    paintEmpty(); table.setRows(shown);
    if (selectedId !== null) table.select(selectedId);
    table.setCounts(`${shown.length} 个`);
    shell.setSubtitle(rows === null ? "" : `${all.length} 个连接 · ${all.filter(c => c.enabled).length} 已启用`);
    shell.tick();
  }

  // --- data ------------------------------------------------------------------------------------------------------
  async function load(): Promise<boolean> {
    if (!current()) return false;
    const scope = ++epoch; loading = true; loadFailed = false; errorHost.replaceChildren(); if (rows === null) paintEmpty();
    try {
      const data = await Promise.all([ctx.request("/channels"), ctx.request("/agents"), ctx.request("/conversations/discovered"), ctx.request("/installations")]);
      if (!current() || scope !== epoch) return false;
      rows = (data[0] as Connection[]).filter(c => providers.some(p => p[0] === c.provider)); agents = data[1] as Agent[];
      discovered = (data[2] as Conversation[]).filter(c => c.provider !== "chat"); installations = (data[3] as Installation[]).filter(i => i.provider !== "chat");
      updatedAt = Date.now();
      if (selectedId !== null && !rows.some(c => c.connectionId === selectedId)) { selectedId = null; md.select(null); }
    } catch (error) {
      if (!current() || scope !== epoch || isStale(error)) return false;
      loadFailed = true;
      errorHost.replaceChildren(errorBar({ message: "连接列表读取失败：" + explain(error), retry: () => { void load(); } }));
      return false;
    } finally { if (scope === epoch) loading = false; }
    if (!current()) return false;
    paintRows(); if (!form?.isDirty()) paintDetail();
    return true;
  }

  /** A CAS write. A stale revision turns into the conflict bar; every other failure is the caller's toast. */
  async function write(path: string, method: "POST" | "PATCH", body: unknown, parse: (value: unknown) => unknown, on: Connection) {
    if (!current() || !writable()) throw new Error("当前会话只读，无法保存。");
    try { const value = await ctx.request(path, { method, body }); if (!current()) throw new DOMException("Stale", "AbortError"); return parse(value); }
    catch (error) { if (current() && isRevisionConflict(error)) { conflictId = on.connectionId; showConflict(); } throw error; }
  }
  const fail = (error: unknown) => { if (current() && !isStale(error)) toast("error", explain(error)); };

  // --- detail ----------------------------------------------------------------------------------------------------
  /** The conflict bar lives in a slot so a stale revision never rebuilds the pane and drops an unsaved draft. */
  function showConflict() {
    const c = selected();
    if (!slot || !c || conflictId !== c.connectionId) { slot?.replaceChildren(); return; }
    slot.replaceChildren(conflictBar({ onView: () => { void viewDiff(c); }, onReload: () => { conflictId = null; void load().then(() => { if (current()) paintDetail(); }); } }));
  }
  function paintDetail() {
    form?.dispose(); form = null;
    const c = selected();
    if (!c) { detailHost.replaceChildren(el("p", "vl-empty-text vc-placeholder", "选择左侧的连接查看设置和已发现的会话。")); return; }
    const root = el("div", "vc-detail");
    const head = el("div", "vc-detail-head"), titles = el("div", "vc-detail-titles"), badges = el("div", "vc-detail-badges"), actions = el("div", "vc-detail-actions");
    const status = connectionStatus(c);
    titles.append(el("h2", "", c.displayName), el("p", "vl-page-subtitle", providerName(c.provider)));
    badges.append(statusBadge(status.kind, status.text));
    const mutate = (label: string, run: () => void, className = "button small") => { const b = button(label, run, className); b.disabled = !writable(); return b; };
    actions.append(mutate(c.enabled ? "停用" : "启用", () => { void toggle(c); }));
    if (c.provider === "dingtalk" || c.provider === "feishu") actions.append(mutate("发送测试", () => openSmoke(c)));
    actions.append(mutate("删除", () => { void remove(c); }, "button small danger"));
    head.append(titles, badges, actions); root.append(head);
    slot = el("div", "vc-conflict-slot"); root.append(slot); showConflict();

    const fold = (key: string, title: string, summary: () => string, fallbackOpen: boolean) => {
      const f = foldSection({ title, summary, open: foldState.get(key) ?? fallbackOpen });
      f.el.querySelector(".vl-fold-head")?.addEventListener("click", () => foldState.set(key, f.isOpen()));
      root.append(f.el); return f;
    };
    // 连接设置: the existing form, saved with the connection revision.
    const settings = fold("settings", "连接设置", () => `修订 ${c.revision}`, true);
    const hint = c.provider === "pzone" ? "接入已有 PZone bot：网关 / handle / token。内置流式回复，无需卡片模板；默认 Agent 会绑定新帖子。" : c.provider === "workbench" ? "本地工作台为单例，创建时由主机签发凭据，不回填凭据。" : "保存连接配置不会绑定 Agent，也不会自动发送测试。";
    settings.body.append(note(hint));
    const wrap = el("div", "vc-form");
    const definition = connectionEditorDefinition({ provider: c.provider, item: c, hasWorkbench: () => (rows ?? []).some(r => r.provider === "workbench") },
      (path, body, method, parse) => write(path, method, body, parse, c));
    const own = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => { ctx.guard(); if (!current()) throw new DOMException("Stale", "AbortError"); } }, {
      ...definition, autoScroll: false, title: "连接设置",
      onSaved: async () => { conflictId = null; await load(); if (current()) { paintDetail(); toast("ok", "连接已保存"); } },
    });
    form = own; wrap.append(own.node); settings.body.append(wrap);

    // 默认 Agent
    const candidates = agents.filter(a => a.enabled && a.kind === "local");
    const defaults = fold("default", "默认 Agent", () => agentName(c.defaultAgentId), true);
    defaults.body.append(note(c.provider === "pzone" ? "默认 Agent 仅用于新的 PZone 帖子自动绑定；不会改绑已有会话。" : "仅影响新单聊自动绑定；不会改绑已有会话。"));
    const choice = select("connection-defaultAgentId", [["", "不自动绑定"], ...candidates.map(a => [a.agentId, a.displayName] as [string, string])], c.defaultAgentId ?? "");
    const row = el("div", "vc-behavior-row"); row.append(field("默认 Agent", choice));
    const save = mutate("保存默认 Agent", () => { void saveDefault(c, choice.value); }); row.append(save); defaults.body.append(row);

    // 已发现的会话
    const found = sessionsOf(c);
    const list = fold("sessions", "已发现的会话", () => `${found.length} 个`, true);
    if (!found.length) list.body.append(note("还没有发现会话。在渠道里给机器人发一条消息，会话就会出现在这里。"));
    const items = el("div", "vc-list");
    for (const d of found) {
      const bound = installations.find(i => i.connectionId === d.connectionId && i.conversationId === d.conversationId);
      const line = el("div", "vc-item"), main = el("div", "vc-item-main"), act = el("div", "vc-item-actions");
      main.append(el("strong", "", d.displayName), el("span", "muted", [d.conversationKind === "group" ? "群聊" : d.conversationKind === "direct" ? "单聊" : "会话", typeof d.lastSeenAt === "number" ? "最近发现 " + relativeTime(d.lastSeenAt) : ""].filter(Boolean).join(" · ")));
      act.append(bound ? statusBadge(bound.state === "active" ? "ok" : bound.state === "paused" ? "warn" : "neutral", BOUND_TEXT[bound.state] ?? bound.state) : statusBadge("warn", "待绑定"));
      if (!bound) act.append(mutate("绑定", () => { void openBind(d); }));
      line.append(main, act); items.append(line);
    }
    list.body.append(items);
    detailHost.replaceChildren(root);
  }
  async function saveDefault(c: Connection, value: string) {
    if (!current() || busy || (c.defaultAgentId ?? "") === value) return;
    if (form?.isDirty() && !(await form.beforeLeave())) return;
    busy = true;
    try {
      await write("/channels/" + encodeURIComponent(c.connectionId) + "/default-agent", "POST", { expectedRevision: c.revision, defaultAgentId: value || null },
        v => parseConnectionMutation(v, { connectionId: c.connectionId, provider: c.provider, revision: c.revision, fields: { defaultAgentId: value || null } }), c);
      busy = false; conflictId = null; await load(); if (current()) { paintDetail(); toast("ok", "默认 Agent 已保存"); }
    } catch (error) { fail(error); } finally { busy = false; }
  }
  async function toggle(start: Connection) {
    if (!current() || busy || !writable()) return;
    if (form?.isDirty() && !(await form.beforeLeave())) return;
    const c = rows?.find(r => r.connectionId === start.connectionId) ?? start;
    busy = true;
    try {
      await write("/channels/" + encodeURIComponent(c.connectionId) + (c.enabled ? "/disable" : "/enable"), "POST", { expectedRevision: c.revision },
        v => parseConnectionMutation(v, { connectionId: c.connectionId, provider: c.provider, revision: c.revision, fields: { enabled: !c.enabled } }), c);
      busy = false; conflictId = null; await load(); if (current()) { paintDetail(); toast("ok", c.enabled ? "连接已停用" : "连接已启用"); }
    } catch (error) { fail(error); } finally { busy = false; }
  }
  async function remove(start: Connection) {
    if (!current() || busy || !writable()) return;
    const c = rows?.find(r => r.connectionId === start.connectionId) ?? start;
    const bound = installations.filter(i => i.connectionId === c.connectionId && (i.state === "active" || i.state === "paused")).length;
    if (bound > 0) { toast("warn", `「${c.displayName}」仍有 ${bound} 个已绑定的会话；请先在「会话」页解绑后再删除。`); return; }
    const answer = await ctx.dialogs.ask("删除连接", `删除「${c.displayName}」将同时清除 ${sessionsOf(c).length} 个已发现会话与游标，凭据一并失效，不可恢复。`, [["no", "取消"], ["yes", "确认删除"]] as const, "no");
    if (!current() || answer !== "yes") return;
    busy = true;
    try {
      const result = await ctx.request("/channels/" + encodeURIComponent(c.connectionId), { method: "DELETE", body: { expectedRevision: c.revision } }) as { deleted?: boolean; connectionId?: string };
      if (!current()) return;
      if (result.deleted !== true || result.connectionId !== c.connectionId) { toast("error", "删除结果未能确认，请刷新后核对。"); await load(); return; }
      if (selectedId === c.connectionId) { selectedId = null; md.select(null); }
      busy = false; await load(); if (current()) toast("ok", `已删除连接「${c.displayName}」`);
    } catch (error) {
      if (!current() || isStale(error)) return;
      const code = (error as { code?: unknown } | null)?.code;
      if (isRevisionConflict(error) && code !== "channel_bound") { conflictId = c.connectionId; showConflict(); }
      else if (code === "channel_bound") { toast("warn", "该连接仍有已绑定的会话；请先在「会话」页解绑后再删除。"); await load(); }
      else toast("error", explain(error));
    } finally { busy = false; }
  }
  async function viewDiff(c: Connection) {
    try {
      const latest = (await ctx.request("/channels") as Connection[]).find(r => r.connectionId === c.connectionId);
      if (!current()) return;
      const view = (r: Connection) => ({ 名称: r.displayName, 状态: connectionStatus(r).text, 默认Agent: agentName(r.defaultAgentId), 卡片模板: r.streamingCardTemplateId ?? "无", 代码卡片模板: r.codingCardTemplateId ?? "无", 凭据版本: String(r.secretGeneration) } as Record<string, string>);
      if (!latest) { await ctx.dialogs.ask("查看差异", "这个连接已在别处被删除。载入最新后列表会更新。", [["ok", "知道了"]] as const, "ok"); return; }
      const a = view(c), b = view(latest), lines = Object.keys(a).filter(k => a[k] !== b[k]).map(k => `${k}：${a[k]} → ${b[k]}`);
      await ctx.dialogs.ask("查看差异", lines.length ? lines.join("\n") + "\n载入最新会放弃本页未保存的修改。" : "可见设置没有差异，只是修订号已更新。载入最新后即可继续修改。", [["ok", "知道了"]] as const, "ok");
    } catch (error) { fail(error); }
  }

  // --- drawers ---------------------------------------------------------------------------------------------------
  async function openBind(conversation: Conversation) {
    if (!current() || !writable()) return;
    try {
      const data = await loadBindingData(ctx);
      if (!current()) return;
      const panel = openBindingDrawer({ ctx, data, alive: current, writable, preselect: data.conversations.find(d => d.connectionId === conversation.connectionId && d.conversationId === conversation.conversationId), onPartial: text => toast("warn", text),
        onSaved: async () => { await load(); if (current()) { paintDetail(); toast("ok", "已绑定"); } } });
      open.push(panel);
    } catch (error) { fail(error); }
  }
  /** 接入连接: 填写, then 保存. No dry-run check exists for a new connection (a real send needs a saved one), so there are two steps. */
  function openAdd(provider: Provider = "dingtalk", name = "") {
    if (!current() || !writable() || rows === null) return;
    let inner: ReturnType<typeof createFeatureForm> | null = null, createdId: string | null = null;
    const steps = stepper(["填写", "保存"]);
    const panel = drawer({ title: "接入连接", onClose: () => { inner?.dispose(); if (aux === inner) aux = null; inner = null; } });
    open.push(panel);
    const host = el("div", "vc-form");
    const offered = providers.filter(([id]) => id === "feishu" ? featureOn("channel:feishu") : id === "pzone" ? featureOn("channel:pzone") : true);
    const choice = select("connection-provider", offered, offered.some(p => p[0] === provider) ? provider : "dingtalk");
    panel.body.append(steps.el, field("连接类型", choice), host);
    function mount(kind: Provider, display: string) {
      inner?.dispose(); host.replaceChildren(); steps.set(0);
      const definition: FeatureFormDefinition = connectionEditorDefinition({ provider: kind, name: display, hasWorkbench: () => (rows ?? []).some(r => r.provider === "workbench") },
        async (path, body, method, parse) => {
          if (!current() || !writable()) throw new Error("当前会话只读，无法保存。");
          const value = parse(await ctx.request(path, { method, body })); if (!current()) throw new DOMException("Stale", "AbortError");
          createdId = (value as Connection).connectionId; return value;
        });
      host.append(note(kind === "pzone" ? "接入已有 PZone bot：网关 / handle / token。内置流式回复，无需卡片模板；默认 Agent 会绑定新帖子。" : kind === "workbench" ? "本地工作台为单例，创建时由主机签发凭据，不回填凭据。" : "保存后后台会尝试连接，状态显示在列表中；保存不会绑定 Agent，也不会自动发送测试。"));
      const own = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => { ctx.guard(); if (!current()) throw new DOMException("Stale", "AbortError"); } }, {
        ...definition, autoScroll: false, title: "接入连接",
        validate: v => { const problem = definition.validate?.(v) ?? null; steps.set(problem ? 0 : 1); return problem; },
        onError: () => steps.set(0),
        onSaved: async () => {
          panel.close(); await load();
          if (!current()) return;
          if (createdId && (rows ?? []).some(c => c.connectionId === createdId)) { md.select(createdId); table.select(createdId); }
          toast("ok", "连接已接入"); ctx.notify("连接已保存。");
        },
      });
      inner = own; aux = own; host.append(own.node);
    }
    choice.addEventListener("change", () => {
      if (!providers.some(p => p[0] === choice.value) || inner?.isBusy()) return;
      const draft = (inner?.node.querySelector('[name="displayName"]') as HTMLInputElement | null)?.value ?? "";
      mount(choice.value as Provider, draft);
    });
    mount(provider, name);
    panel.footer.append(button("取消", () => panel.close(), "button"));
  }
  function openSmoke(start: Connection) {
    if (!current() || !writable()) return;
    const c = rows?.find(r => r.connectionId === start.connectionId) ?? start;
    const panel = drawer({ title: "发送测试", onClose: () => { inner?.dispose(); if (aux === inner) aux = null; } });
    open.push(panel);
    let inner: ReturnType<typeof createFeatureForm> | null = null;
    panel.body.append(note("会发送一条真实测试消息，不触发 Agent。群与用户目标必须二选一；保存或绑定不会自动发送。"));
    const host = el("div", "vc-form"); panel.body.append(host);
    inner = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => { ctx.guard(); if (!current()) throw new DOMException("Stale", "AbortError"); } }, {
      id: "connection", title: "发送测试", leaveBehavior: "discard_only", autoScroll: false, saveLabel: "授权发送测试",
      fields: [
        { key: "conversationId", label: "已发现群", kind: "select", options: [["", "请选择群"], ...discovered.filter(d => d.connectionId === c.connectionId && d.conversationKind === "group").map(d => [d.conversationId, d.displayName] as [string, string])] },
        { key: "userId", label: c.provider === "feishu" ? "用户 Open ID" : "员工 UserId" }],
      validate: v => (!!String(v.conversationId).trim() === !!String(v.userId).trim()) ? "群与用户目标必须二选一。" : null,
      submit: async v => {
        const body = Object.freeze({ conversationId: String(v.conversationId).trim() || null, userId: String(v.userId).trim() || null, expectedRevision: c.revision, expectedSecretGeneration: c.secretGeneration });
        const target = body.conversationId ? discovered.find(d => d.connectionId === c.connectionId && d.conversationId === body.conversationId)?.displayName ?? "所选群" : "所填用户";
        const answer = await ctx.dialogs.ask("真实发送授权及重复发送风险", `将通过「${c.displayName}」向${target}发送一条真实测试消息。之前结果未知的测试可能已经送达，刷新或重新打开页面也不能排除。请先核对目标群里的消息，再明确接受重复发送风险并授权本次发送。`, [["no", "取消"], ["yes", "确认真实发送并接受重复风险"]] as const, "no");
        if (!current() || answer !== "yes" || !writable()) throw new ApiError(400, "cancelled", "已取消，没有发送任何消息。");
        try {
          const result = await ctx.request("/channels/" + encodeURIComponent(c.connectionId) + "/smoke", { method: "POST", body }) as { ok?: boolean; via?: string; providerMessageId?: string };
          if (!current()) return;
          if (result.ok === true && result.providerMessageId) toast("ok", "测试消息已送达。");
          else toast("warn", "结果未知，可能已经送达；先核对群消息，不会自动重试。");
        } catch (error) {
          if (!current()) return;
          if (isRevisionConflict(error)) { conflictId = c.connectionId; toast("warn", "连接的修订或凭据已变化，本次未发送。请载入最新后重新确认发送目标。"); showConflict(); }
          else toast("warn", "结果未知，可能已经送达；先核对群消息，不会自动重试。");
        }
        panel.close();
      },
    });
    aux = inner; host.append(inner.node);
    panel.footer.append(button("取消", () => panel.close(), "button"));
  }

  paintRows(); paintDetail();
  return {
    node, refresh: async () => { if (form?.isBusy()) return; await load(); },
    isDirty: () => !!form?.isDirty() || !!aux?.isDirty(), isBusy: () => busy || loading || !!form?.isBusy() || !!aux?.isBusy(),
    async beforeLeave() { if (!current()) return true; if (busy || form?.isBusy() || aux?.isBusy()) return false; if (aux && !(await aux.beforeLeave())) return false; return form ? await form.beforeLeave() : true; },
    dispose() { disposed = true; epoch++; shell.dispose(); form?.dispose(); form = null; md.dispose(); for (const d of open) d.close(); open.length = 0; node.replaceChildren(); },
  };
}
