import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, note, select, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../ui/feature-form.ts";
import { connectionBody, connectionFields, parseConnectionMutation, providers, validateConnection, type Agent, type Connection, type Conversation, type Installation, type Provider } from "./model.ts";

/** Discovery recency is an operator-facing moment, not an identifier: render the
 * viewer's local wall clock instead of raw epoch millis. */
function seenLabel(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "未知";
}

export function createConnectionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), headActions = el("div", "buttons"), list = el("div", "object-list"), editor = el("div"), message = status(); node.dataset.feature = "connections"; node.dataset.design = "v2";
  let rows: Connection[] = [], agents: Agent[] = [], discovered: Conversation[] = [], installations: Installation[] = [];
  let form: ReturnType<typeof createFeatureForm> | undefined;
  let disposed = false, busy = false, epoch = 0, readEpoch = 0, navigation = 0, blocked = false, acceptedRead = false;
  let completion: symbol | null = null, lastSaved: { form: NonNullable<typeof form>; epoch: number } | undefined;
  const current = () => !disposed && ctx.isCurrent();
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);
  const isBusy = () => busy || completion !== null || !!form?.isBusy();
  const isDirty = () => blocked || !!form?.isDirty();
  const guard = (e: number) => { ctx.guard(); if (!current() || e !== epoch) throw new Error("Stale editor"); };
  function close() { epoch++; form?.dispose(); form = undefined; lastSaved = undefined; editor.replaceChildren(); }
  /** A fenced write may already have completed server-side. Leaving must stay
   * possible, but only as an explicit choice that neither retries nor accepts. */
  async function leaveWithBlocked(): Promise<boolean> {
    const answer = await ctx.dialogs.ask("离开此页", "上一次操作结果未知，可能已在服务端完成。离开不会自动重发，也不会接受最新状态；请先核对目标修订与凭据版本。", [["stay", "留在此页核对"], ["leave", "离开此页"]] as const, "stay");
    return answer === "leave";
  }
  async function beforeLeave() {
    // A page that is no longer current holds nothing it can protect; refusing
    // from there strands navigation and logout with no recovery short of reload.
    if (!current()) return true;
    if (isBusy()) return false;
    const generation = ++navigation, own = form, e = epoch;
    if (!own) return blocked ? await leaveWithBlocked() : true;
    if (!(await own.beforeLeave())) return false;
    return current() && generation === navigation && !isBusy() && ((form === own && e === epoch) || (!form && lastSaved?.form === own && lastSaved.epoch === epoch));
  }
  async function complete(own: NonNullable<typeof form>, e: number) {
    guard(e); const token = Symbol(); completion = token;
    try {
      if (!(await load())) { if (current() && e === epoch) { fail(); message.textContent = "已保存，但重新读取未完成；请先重新读取并接受最新状态。"; } throw new Error("Reload incomplete"); }
      guard(e); if (form !== own) throw new Error("Editor superseded");
      close(); lastSaved = { form: own, epoch };
    } finally { if (completion === token) completion = null; }
  }
  async function choose(action: () => void) {
    if (!writable() || isBusy() || blocked) return;
    if (form && !(await beforeLeave())) return;
    if (!current() || isBusy() || blocked) return; close(); action();
  }
  function control(label: string, action: () => void, mutate = true, className = "button") {
    const b = button(label, () => { if (!current() || !b.isConnected || isBusy() || (mutate && (!writable() || blocked))) return; action(); }, className);
    b.disabled = mutate && (!writable() || blocked); return b;
  }
  function fail() { readEpoch++; blocked = true; acceptedRead = false; message.textContent = "操作未完成；未自动重发。请重新读取并接受最新状态后再操作，草稿已保留，凭据已清空。"; }
  async function write(path: string, body: unknown, method: "POST" | "PATCH", e: number, parse: (value: unknown) => unknown) {
    guard(e); if (!writable() || blocked) throw new Error("Read only");
    try { const result = await ctx.request(path, { method, body }); guard(e); return parse(result); }
    catch { if (current() && e === epoch) fail(); throw new Error("重新读取并接受最新状态后再操作。"); }
  }
  async function load() {
    if (!current()) return; const r = ++readEpoch;
    try {
      ctx.guard(); const data = await Promise.all([ctx.request("/channels"), ctx.request("/agents"), ctx.request("/conversations/discovered"), ctx.request("/installations")]);
      if (!current() || r !== readEpoch) return; ctx.guard();
      rows = (data[0] as Connection[]).filter(c => providers.some(p => p[0] === c.provider)); agents = data[1] as Agent[]; discovered = (data[2] as Conversation[]).filter(c => c.provider !== "chat"); installations = (data[3] as Installation[]).filter(i => i.provider !== "chat");
      if (blocked) acceptedRead = true; render(); return true;
    } catch { if (current() && r === readEpoch) message.textContent = "读取失败；请重新读取。"; }
  }
  async function refresh() {
    if (!current() || isBusy()) return;
    if (!blocked && form?.isDirty()) { if (!(await beforeLeave()) || !current()) return; close(); }
    await load();
  }
  function mount(def: FeatureFormDefinition) {
    const e = epoch;
    const own = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => guard(e) }, {
      ...def, validate: v => blocked ? "请重新读取并接受最新状态。" : def.validate?.(v) ?? null,
      onSaved: () => complete(own, e),
    }); form = own; editor.append(own.node);
  }
  function configure(provider: Provider, item?: Connection, name = "") {
    if (item) { const id = item.connectionId; item = rows.find(row => row.connectionId === id); if (!item) return; provider = item.provider; }
    const e = epoch;
    if (!item) {
      const choice = select("connection-provider", providers, provider);
      choice.addEventListener("change", () => {
        if (!current() || e !== epoch || isBusy() || blocked || !providers.some(p => p[0] === choice.value)) return;
        const name = (form?.node.querySelector('[name="displayName"]') as HTMLInputElement | null)?.value ?? "";
        close(); configure(choice.value as Provider, undefined, name);
      }); editor.append(field("连接类型", choice));
    }
    editor.append(note(provider === "pzone" ? "接入已有 PZone bot：网关 / handle / token。内置流式回复，无需卡片模板；默认 Agent 会绑定新帖子。" : provider === "workbench" ? "本地工作台为单例，创建时由主机签发 token，不回填凭据。" : "保存连接配置不会绑定 Agent，也不会自动发送测试。"));
    mount({ id: "connection", title: item ? "连接设置" : "接入连接", fields: connectionFields(provider, !!item),
      initial: item ? { ...item, defaultAgentId: item.defaultAgentId ?? "", streamingCardTemplateId: item.streamingCardTemplateId ?? "", codingCardTemplateId: item.codingCardTemplateId ?? "", reactionEmoji: item.reactionEmoji ?? "" } as unknown as Record<string, string | boolean> : { displayName: name }, saveLabel: "保存连接",
      validate: v => !item && provider === "workbench" && rows.some(r => r.provider === "workbench") ? "工作台为单例，已有连接请使用设置。" : validateConnection(provider, v),
      submit: v => write(item ? "/channels/" + encodeURIComponent(item.connectionId) : "/channels", connectionBody(provider, v, item), item ? "PATCH" : "POST", e, value => parseConnectionMutation(value, { provider, ...(item ? { connectionId: item.connectionId, revision: item.revision } : {}), fields: { displayName: String(v.displayName).trim() } })), 
    });
  }
  function defaultAgent(item: Connection) {
    const latest = rows.find(row => row.connectionId === item.connectionId); if (!latest) return; item = latest;
    const e = epoch; const candidates = agents.filter(a => a.enabled && a.kind === "local");
    editor.append(note(item.provider === "pzone" ? "默认 Agent 仅用于新的 PZone 帖子自动绑定；不会改绑已有会话。" : "仅影响新单聊自动绑定；不会改绑已有会话。"));
    mount({ id: "connection", title: "默认 Agent", fields: [{ key: "defaultAgentId", label: "默认 Agent", kind: "select", options: [["", "不自动绑定"], ...candidates.map(a => [a.agentId, a.displayName] as [string, string])] }], initial: { defaultAgentId: item.defaultAgentId ?? "" }, saveLabel: "保存默认 Agent",
      validate: v => v.defaultAgentId && !candidates.some(a => a.agentId === v.defaultAgentId) ? "请选择已启用的本地 Agent。" : null,
      submit: v => write("/channels/" + encodeURIComponent(item.connectionId) + "/default-agent", { expectedRevision: item.revision, defaultAgentId: v.defaultAgentId || null }, "POST", e, value => parseConnectionMutation(value, { connectionId: item.connectionId, provider: item.provider, revision: item.revision, fields: { defaultAgentId: v.defaultAgentId || null } })), 
    });
  }
  function smoke(item: Connection) {
    const latest = rows.find(row => row.connectionId === item.connectionId); if (!latest) return; item = latest;
    const e = epoch; editor.append(note("会发送一条真实测试消息，不触发 Agent。群与用户目标必须二选一；保存或绑定不会自动发送。"));
    mount({ id: "connection", title: "发送测试", leaveBehavior: "discard_only", fields: [
      { key: "conversationId", label: "已发现群", kind: "select", options: [["", "请选择群"], ...discovered.filter(c => c.connectionId === item.connectionId && c.conversationKind === "group").map(c => [c.conversationId, c.displayName] as [string, string])] },
      { key: "userId", label: item.provider === "feishu" ? "用户 Open ID" : "员工 UserId" }], saveLabel: "授权发送测试",
      validate: v => (!!String(v.conversationId).trim() === !!String(v.userId).trim()) ? "群与用户目标必须二选一。" : null,
      submit: async v => {
        const body = Object.freeze({ conversationId: String(v.conversationId).trim() || null, userId: String(v.userId).trim() || null, expectedRevision: item.revision, expectedSecretGeneration: item.secretGeneration });
        const answer = await ctx.dialogs.ask("真实发送授权及重复发送风险", `${item.displayName} · ${item.connectionId} · 修订 ${item.revision} · 凭据版本 ${item.secretGeneration} → ${body.conversationId ?? body.userId}。可能存在之前结果未知但已送达的测试；刷新或重新打开页面也不能排除。请先核对目标消息，再明确接受重复发送风险并授权本次真实发送。`, [["no", "取消"], ["yes", "确认真实发送并接受重复风险"]], "no");
        guard(e); if (answer !== "yes" || !writable()) throw new Error("Cancelled");
        try {
          const result = await ctx.request("/channels/" + encodeURIComponent(item.connectionId) + "/smoke", { method: "POST", body }) as { ok?: boolean; via?: string; providerMessageId?: string };
          guard(e); if (result.ok === true && result.providerMessageId) { message.textContent = `测试消息已送达。${result.via ?? ""} · 回执 ${result.providerMessageId} · 目标 ${body.conversationId ?? body.userId}`; }
          else message.textContent = "结果未知，可能已经送达；先核对群消息，不会自动重试。";
        } catch (error) {
          if (!current() || e !== epoch) return;
          if (error !== null && typeof error === "object" && "status" in error && error.status === 409) {
            fail(); message.textContent = "目标修订或凭据已变化，本次未发送。请重新读取并接受最新状态，再重新确认发送目标。";
            throw new Error("Target changed");
          }
          message.textContent = "结果未知，可能已经送达；先核对群消息，不会自动重试。";
        }
      },
    });
  }
  async function toggle(item: Connection) {
    if (form && !(await beforeLeave())) return; if (!writable() || blocked || isBusy()) return;
    const latest = rows.find(row => row.connectionId === item.connectionId); if (!latest) return; item = latest;
    const e = epoch; busy = true;
    try { await write("/channels/" + encodeURIComponent(item.connectionId) + (item.enabled ? "/disable" : "/enable"), { expectedRevision: item.revision }, "POST", e, value => parseConnectionMutation(value, { connectionId: item.connectionId, provider: item.provider, revision: item.revision, fields: { enabled: !item.enabled } })); close(); await load(); }
    catch { /* Safe message is set by write. */ } finally { busy = false; }
  }
  async function remove(item: Connection) {
    if (form && !(await beforeLeave())) return; if (!writable() || blocked || isBusy()) return;
    const latest = rows.find(row => row.connectionId === item.connectionId); if (!latest) return; item = latest;
    const e = epoch;
    const bound = installations.filter(i => i.connectionId === item.connectionId && (i.state === "active" || i.state === "paused")).length;
    if (bound > 0) { message.textContent = `${item.displayName} 仍有 ${bound} 个绑定会话；请先在会话绑定页解绑后再删除。`; return; }
    const conversations = discovered.filter(c => c.connectionId === item.connectionId).length;
    const answer = await ctx.dialogs.ask("删除连接", `${item.displayName} · ${item.connectionId} · 修订 ${item.revision}。删除将同时清除 ${conversations} 个已发现会话与游标，凭据一并失效，不可恢复。`, [["no", "取消"], ["yes", "确认删除"]], "no");
    guard(e); if (answer !== "yes" || !writable() || blocked || isBusy()) return;
    busy = true;
    try {
      const result = await ctx.request("/channels/" + encodeURIComponent(item.connectionId), { method: "DELETE", body: { expectedRevision: item.revision } }) as { deleted?: boolean; connectionId?: string };
      guard(e);
      if (result.deleted !== true || result.connectionId !== item.connectionId) { fail(); message.textContent = "删除回执不完整；请重新读取并接受最新状态。"; return; }
      close(); await load(); message.textContent = `已删除连接 ${item.displayName}。`;
    } catch (error) {
      if (!current() || e !== epoch) return;
      if (error !== null && typeof error === "object" && "status" in error && error.status === 409 && "code" in error && error.code === "channel_bound") { message.textContent = "该连接仍有绑定会话；请先在会话绑定页解绑后再删除。"; await load(); return; }
      fail(); message.textContent = "删除未完成；未自动重发。请重新读取并接受最新状态后再操作。";
    } finally { busy = false; }
  }
  function renderHeadActions() {
    headActions.replaceChildren(reload, accept, control("接入连接", () => { void choose(() => configure("dingtalk")); }, true, "button primary"));
  }
  function render() {
    list.replaceChildren(); renderHeadActions();
    for (const item of rows) {
      const identity = [item.provider, item.clientId, ...(item.robotCode && item.robotCode !== item.clientId ? [item.robotCode] : [])].join(" · ");
      const row = el("article", "panel"); row.append(el("h3", "", item.displayName), note(identity), note(`修订 ${item.revision} · 凭据版本 ${item.secretGeneration} · ${item.healthStale ? "stale" : item.healthState} · ${item.enabled ? "启用" : "停用"}`), note("默认 Agent：" + (agents.find(a => a.agentId === item.defaultAgentId)?.displayName ?? "未设置")));
      row.append(control("设置", () => { void choose(() => configure(item.provider, item)); }), control("默认 Agent", () => { void choose(() => defaultAgent(item)); }), control(item.enabled ? "停用" : "启用", () => { void toggle(item); }), control("删除", () => { void choose(() => remove(item)); }, true, "button danger"));
      if (item.provider === "dingtalk" || item.provider === "feishu") row.append(control("发送测试", () => { void choose(() => smoke(item)); })); list.append(row);
    }
    if (!rows.length) list.append(note("尚无连接。"));
    const discovery = el("section", "panel"), table = el("table", "agents-table fluid"), head = el("tr"), thead = el("thead"), body = el("tbody");
    const discoveryTitle = el("div", "panel-title"); discoveryTitle.append(el("h2", "", "已发现会话")); discovery.append(discoveryTitle);
    for (const label of ["会话", "渠道 / 连接", "类型", "绑定状态", "最近发现"]) head.append(el("th", "", label)); thead.append(head);
    for (const conversation of discovered) {
      const installation = installations.find(i => i.connectionId === conversation.connectionId && i.conversationId === conversation.conversationId), row = el("tr");
      for (const value of [conversation.displayName + " · " + conversation.conversationId, (conversation.provider ?? rows.find(c => c.connectionId === conversation.connectionId)?.provider ?? "") + " · " + conversation.connectionId, conversation.conversationKind === "group" ? "群聊" : conversation.conversationKind === "direct" ? "单聊" : "会话", installation ? "已绑定 · " + installation.state : "待绑定", seenLabel(conversation.lastSeenAt)]) row.append(el("td", "", value));
      body.append(row);
    }
    table.append(thead, body); discovery.append(tableScroll(table)); if (!discovered.length) discovery.append(note("尚未发现会话。")); list.append(discovery);
  }
  const reload = button("重新读取", () => { void refresh(); });
  const accept = button("接受最新状态", () => { void (async () => {
    if (!current() || isBusy() || !blocked || !acceptedRead) return;
    const e = epoch; const answer = await ctx.dialogs.ask("接受最新状态", "将放弃草稿并使用刚读取的版本；不会重发失败操作。", [["no", "继续编辑"], ["yes", "放弃草稿并接受"]], "no");
    if (!current() || e !== epoch || answer !== "yes") return; blocked = false; acceptedRead = false; close(); message.textContent = "已接受最新状态。"; render();
  })(); });
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "连接"));
  titleWrap.append(titleLine, note("接入入站渠道；发现会话、绑定与授权均在会话绑定页显式进行。"));
  // Populate once at creation so a failed first read still leaves the reload
  // and accept controls reachable; render() re-creates them with fresh state.
  renderHeadActions();
  header.append(titleWrap, headActions);
  node.append(header, message, list, editor);
  return { node, isDirty, isBusy, beforeLeave, refresh, dispose() { disposed = true; busy = false; epoch++; readEpoch++; navigation++; completion = null; lastSaved = undefined; form?.dispose(); form = undefined; rows = []; agents = []; discovered = []; installations = []; message.textContent = ""; list.replaceChildren(); } };
}
