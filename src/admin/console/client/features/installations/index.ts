import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { createFeatureForm, type FormField, type FormValues } from "../../ui/feature-form.ts";
import { bindingBody, parseAgentKnowledgePatch, parseInstallationMutation, parseKbCatalog, pinVersions, repositories, type Agent, type Conversation, type Installation, type KbCatalogEntry, type Workspace } from "./model.ts";
import { discovery, dreamJournal, type DreamJournal } from "./view.ts";

export function createInstallationsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), headActions = el("div", "buttons"), list = el("div", "object-list"), detail = el("div", "panel"), message = status(); node.dataset.feature = "installations"; node.dataset.design = "v2"; detail.hidden = true;
  let rows: Installation[] = [], conversations: Conversation[] = [], agents: Agent[] = [], workspaces: Workspace[] = [], kbs: KbCatalogEntry[] = [];
  let form: ReturnType<typeof createFeatureForm> | undefined;
  let dialog: HTMLDialogElement | null = null, dialogMessage: ReturnType<typeof status> | null = null, dialogReload: HTMLButtonElement | null = null, dialogAccept: HTMLButtonElement | null = null;
  let disposed = false, busy = false, epoch = 0, readEpoch = 0, navigation = 0, blocked = false, acceptedRead = false;
  let completion: symbol | null = null, lastSaved: { form: NonNullable<typeof form>; epoch: number } | undefined;
  const current = () => !disposed && ctx.isCurrent();
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);
  const isBusy = () => busy || completion !== null || !!form?.isBusy();
  const isDirty = () => blocked || !!form?.isDirty();
  function guard(e: number) { ctx.guard(); if (!current() || e !== epoch) throw new Error("Stale page"); }
  function syncDialogControls() {
    if (dialogReload) dialogReload.disabled = isBusy();
    if (dialogAccept) dialogAccept.disabled = !blocked || !acceptedRead || isBusy();
  }
  function closeDialog() {
    if (!dialog) return;
    const own = dialog; dialog = null; dialogMessage = null; dialogReload = null; dialogAccept = null;
    own.close?.(); own.remove();
  }
  async function attemptClose() {
    if (!form) { closeDialog(); return; }
    if (await form.beforeLeave()) close();
  }
  function close() { epoch++; form?.dispose(); form = undefined; lastSaved = undefined; closeDialog(); }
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
  function control(label: string, action: () => void, mutate = true, className = "button") {
    const b = button(label, () => { if (!current() || !b.isConnected || isBusy() || (mutate && (!writable() || blocked))) return; action(); }, className); b.disabled = mutate && (!writable() || blocked); return b;
  }
  function fail() { readEpoch++; blocked = true; acceptedRead = false; const text = "操作未完成（登录或修订可能已变化）；没有自动重发。保留草稿，请重新读取并接受最新状态。"; message.textContent = text; if (dialogMessage) dialogMessage.textContent = text; syncDialogControls(); }
  async function write(path: string, body: unknown, e: number, parse: (value: unknown) => unknown, method: "POST" | "PATCH" = "POST") {
    guard(e); if (!writable() || blocked) throw new Error("Readonly");
    try { const value = await ctx.request(path, { method, body }); guard(e); return parse(value); }
    catch { if (current() && e === epoch) fail(); throw new Error("请重新读取并接受最新状态。"); }
  }
  async function load() {
    if (!current()) return; const r = ++readEpoch;
    try {
      ctx.guard(); const data = await Promise.all([ctx.request("/installations"), ctx.request("/conversations/discovered"), ctx.request("/agents"), ctx.request("/coding-workspaces")]);
      if (!current() || r !== readEpoch) return; ctx.guard(); rows = (data[0] as Installation[]).filter(i => i.provider !== "chat"); conversations = (data[1] as Conversation[]).filter(c => c.provider !== "chat"); agents = (data[2] as Agent[]).map(a => ({ ...a, knowloomKbs: Array.isArray(a.knowloomKbs) ? a.knowloomKbs.filter((kb): kb is string => typeof kb === "string") : [] })); workspaces = data[3] as Workspace[];
      // A unreachable KnowLoom catalog must not blank the whole page: the KB
      // checkboxes are optional enrichment over the binding itself.
      kbs = parseKbCatalog(await ctx.request("/knowloom/kbs").catch(() => null));
      if (!current() || r !== readEpoch) return;
      if (blocked) acceptedRead = true; render(); syncDialogControls(); return true;
    } catch { if (current() && r === readEpoch) message.textContent = "读取失败；请重新读取。"; }
  }
  async function refresh() {
    if (!current() || isBusy()) return;
    if (!blocked && form?.isDirty()) { if (!(await beforeLeave()) || !current()) return; close(); }
    await load();
  }
  async function edit(item?: Installation, preselect?: Conversation) {
    if (!writable() || blocked || isBusy()) return;
    if (form && !(await beforeLeave())) return;
    if (!current() || blocked || isBusy()) return;
    if (item) { const id = item.installationId; item = rows.find(row => row.installationId === id); if (!item) return; }
    close(); const e = epoch;
    const prior = repositories(item);
    const spaces = workspaces.filter(w => w.enabled || prior.some(p => p.codingWorkspaceId === w.codingWorkspaceId));
    for (const p of prior) if (!spaces.some(w => w.codingWorkspaceId === p.codingWorkspaceId)) spaces.push({ codingWorkspaceId: p.codingWorkspaceId, displayName: "原仓库（不可用）", enabled: false });
    const candidates = agents.filter(a => a.enabled && a.kind === "local");
    const pinChoices = (agentId: string): Array<[string, string]> => pinVersions(candidates.find(a => a.agentId === agentId), item).map(revision => [String(revision), `${revision}${revision === candidates.find(a => a.agentId === agentId)?.revision ? "（当前修订）" : "（原固定修订）"}`]);
    const pins = pinChoices(item?.agentId ?? "");
    const connectionIds = [...new Set(conversations.map(c => c.connectionId))];
    const unboundIn = (connectionId: string) => conversations.filter(c => c.connectionId === connectionId && !rows.some(i => i.connectionId === c.connectionId && i.conversationId === c.conversationId));
    const fields: FormField[] = [
      ...(!item ? [{ key: "connectionId", label: "连接", kind: "select" as const, required: true, options: [["", "请选择连接"], ...connectionIds.map(id => [id, id])] as Array<[string, string]> }, { key: "conversationId", label: "会话", kind: "select" as const, required: true, options: (preselect ? [["", "请选择会话"], ...unboundIn(preselect.connectionId).map(c => [c.conversationId, c.displayName] as [string, string])] : [["", "请先选择连接"]]) as Array<[string, string]> }] : []),
      { key: "agentId", label: "Agent", required: true, kind: "select", options: [["", "请选择 Agent"], ...candidates.map(a => [a.agentId, a.displayName] as [string, string])] },
      { key: "agentRevisionPolicy", label: "Agent 修订策略", kind: "select", options: [["follow_latest", "跟随最新"], ["pinned", "固定修订"]] },
      { key: "pinnedAgentRevision", label: "固定版本", kind: "select", options: pins, hint: "仅固定修订时生效；保留原版本，升级须显式选择当前修订。" },
      ...kbs.map(kb => ({ key: "kb-" + kb.kbId, label: kb.name, meta: kb.kbId, kind: "checkbox" as const, section: "kbs", ...(kb.queryable ? {} : { tag: "不可查询" }) })),
      ...spaces.map(w => { const priorMode = prior.find(p => p.codingWorkspaceId === w.codingWorkspaceId)?.accessMode; return { key: "repository-" + w.codingWorkspaceId, label: w.displayName, kind: "select" as const, section: "repos", selectedValues: ["read_only", "controlled_write"], ...(w.enabled ? {} : { tag: "原授权不可用" + (priorMode ? " · " + priorMode : "") }), options: (w.enabled ? [["off", "不授权"], ["read_only", "只读"], ["controlled_write", "受控写入"]] : [["unavailable", "待处理：须收回"], ["off", "收回授权"]]) as Array<[string, string]> }; }),
      { key: "defaultRepositoryId", label: "默认仓库", kind: "select", options: [["", "单仓库自动默认；多仓库请显式选择"], ...spaces.map(w => [w.codingWorkspaceId, w.displayName] as [string, string])] },
      { key: "dreamTimeOverride", label: "梦境时刻覆盖", hint: "留空继承；none 关闭；HH:mm 覆盖。回复模式和网页访问另行设置。" },
    ];
    const initial: FormValues = { connectionId: preselect?.connectionId ?? "", conversationId: preselect?.conversationId ?? "", agentId: item?.agentId ?? "", agentRevisionPolicy: item?.agentRevisionPolicy ?? "follow_latest", pinnedAgentRevision: pins[0]?.[0] ?? "", dreamTimeOverride: item?.dreamTimeOverride ?? "", defaultRepositoryId: prior.find(p => p.isDefault)?.codingWorkspaceId ?? "" };
    for (const w of spaces) initial["repository-" + w.codingWorkspaceId] = w.enabled ? prior.find(p => p.codingWorkspaceId === w.codingWorkspaceId)?.accessMode ?? "off" : "unavailable";
    const seed = agents.find(a => a.agentId === (item?.agentId ?? ""));
    for (const kb of kbs) initial["kb-" + kb.kbId] = seed?.knowloomKbs.includes(kb.kbId) ?? false;
    const validate = (v: FormValues) => {
      if (blocked) return "请先重新读取并接受最新状态。";
      if (!item && (!conversations.some(c => c.connectionId === v.connectionId && c.conversationId === v.conversationId) || rows.some(i => i.connectionId === v.connectionId && i.conversationId === v.conversationId))) return "请选择尚未绑定的已发现会话；已有绑定请更换绑定。";
      try { bindingBody(v, spaces, agents, item); return null; } catch (error) { return (error as Error).message; }
    };
    const own = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => guard(e) }, { id: "installation", title: item ? "更换绑定" : "绑定新会话", fields, initial, saveLabel: "保存绑定", validate,
      sections: {
        ...(kbs.length ? { kbs: { title: "知识库", hint: "勾选即写入所选 Agent 的知识作用域；对该 Agent 绑定的每个会话都生效。", filterable: true } } : {}),
        ...(spaces.length ? { repos: { title: "代码仓库", hint: "每个仓库独立授权，可同时授予多个；未选择的仓库不获得任何访问。", countLabel: "已授权", wide: true } } : {}),
      },
      submit: async v => {
        const body = bindingBody(v, spaces, agents, item), { expectedRevision: _revision, ...fields } = body;
        // Knowledge association lives on the Agent, so a changed selection is a
        // separate CAS write that must land before the binding claims it.
        const agent = agents.find(a => a.agentId === String(v.agentId));
        const wanted = kbs.filter(kb => v["kb-" + kb.kbId] === true).map(kb => kb.kbId);
        let knowledgePatched = false;
        if (agent && JSON.stringify([...agent.knowloomKbs].sort()) !== JSON.stringify([...wanted].sort())) {
          await write("/agents/" + encodeURIComponent(agent.agentId), { expectedRevision: agent.revision, knowloomKbs: wanted }, e, value => parseAgentKnowledgePatch(value, agent, wanted), "PATCH");
          knowledgePatched = true;
        }
        try {
          return await write(item ? "/installations/" + encodeURIComponent(item.installationId) + "/rebind" : "/installations/bind", body, e, value => parseInstallationMutation(value, { ...(item ? { installationId: item.installationId, revision: item.revision } : {}), connectionId: item?.connectionId ?? String(v.connectionId), conversationId: item?.conversationId ?? String(v.conversationId), fields }));
        } catch (error) {
          if (knowledgePatched && current() && e === epoch) { const text = "知识库关联已保存，但会话绑定未完成；请重新读取核对两者状态，勿重复保存。"; message.textContent = text; if (dialogMessage) dialogMessage.textContent = text; }
          throw error;
        }
      },
      onSaved: () => complete(own, e),
    }); form = own;
    // A modal dialog keeps the binding editor where the user's eyes already
    // are; an inline editor mounted after a long discovery list opens below
    // the fold and reads as a dead button.
    dialog = el("dialog", "form-dialog");
    const bar = el("div", "dialog-bar");
    dialogMessage = status();
    dialogReload = button("重新读取", () => { void refresh(); });
    dialogAccept = button("接受最新状态", () => { void acceptLatest(); });
    bar.append(dialogMessage, dialogReload, dialogAccept, button("关闭", () => { void attemptClose(); }));
    dialog.append(bar, note("每个会话独立保存历史、知识与任务。仓库权限默认不授权；仅显式选择后生效。"));
    if (!spaces.length) dialog.append(note("尚未登记代码仓库：本次绑定不含仓库授权。"), button("前往编程工作区", () => { close(); ctx.navigate("#workspaces"); }));
    dialog.append(form.node);
    // Esc must not discard a draft or abandon an in-flight write silently.
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); void attemptClose(); });
    node.append(dialog);
    dialog.showModal();
    syncDialogControls();
    const get = (key: string) => form!.node.querySelector('[name="' + key + '"]') as HTMLSelectElement;
    const clearRepositories = () => { for (const w of spaces) if (w.enabled) get("repository-" + w.codingWorkspaceId).value = "off"; get("defaultRepositoryId").value = ""; own.syncSections(); };
    const updatePin = () => {
      const control = get("pinnedAgentRevision"), choices = pinChoices(get("agentId").value); control.replaceChildren();
      for (const [value, label] of choices) { const option = el("option", "", label); option.value = value; control.append(option); } control.value = choices[0]?.[0] ?? "";
    };
    const validEvent = () => current() && e === epoch && !isBusy() && !blocked;
    const reseedKnowledge = () => { const next = agents.find(a => a.agentId === get("agentId").value); for (const kb of kbs) (get("kb-" + kb.kbId) as unknown as HTMLInputElement).checked = next?.knowloomKbs.includes(kb.kbId) ?? false; own.syncSections(); };
    get("agentId").addEventListener("change", () => { if (validEvent()) { clearRepositories(); updatePin(); reseedKnowledge(); } });
    if (!item) {
      get("connectionId").addEventListener("change", () => {
        if (!validEvent()) return;
        const select = get("conversationId"); select.replaceChildren();
        const choices = [["", "请选择会话"], ...unboundIn(get("connectionId").value).map(c => [c.conversationId, c.displayName] as [string, string])];
        for (const [id, label] of choices) { const option = el("option", "", label); option.value = id!; select.append(option); }
        select.value = ""; get("agentId").value = ""; clearRepositories(); updatePin();
      });
      get("conversationId").addEventListener("change", () => { if (validEvent()) { get("agentId").value = ""; clearRepositories(); updatePin(); } });
    }
  }
  async function action(item: Installation, kind: string) {
    if (form && !(await beforeLeave())) return;
    if (!current() || !writable() || isBusy() || blocked) return;
    const latest = rows.find(row => row.installationId === item.installationId); if (!latest) return; item = latest;
    const e = epoch; busy = true;
    try {
      if (kind === "unbind" || (kind === "web-access" && !item.webAccessEnabled)) {
        const who = item.conversationId; const answer = await ctx.dialogs.ask(kind === "unbind" ? "解绑" : "扩大外网访问", kind === "unbind" ? `解绑 ${who}（${item.installationId}）后保留历史，但不再接收新消息。` : `允许 ${who}（${item.installationId}）网页搜索和访问外网；查询可能发送至外部服务。`, [["no", "取消"], ["yes", kind === "unbind" ? "确认解绑" : "确认扩大外网访问"]], "no");
        guard(e); if (answer !== "yes") return;
      }
      const body = { expectedRevision: item.revision, ...(kind === "reply-mode" ? { replyMode: item.replyMode === "adaptive" ? "mention_only" : "adaptive" } : {}), ...(kind === "web-access" ? { enabled: !item.webAccessEnabled } : {}) };
      const fields = kind === "reply-mode" ? { replyMode: body.replyMode } : kind === "web-access" ? { webAccessEnabled: body.enabled } : { state: kind === "pause" ? "paused" : kind === "resume" ? "active" : "unbound_retained" };
      await write("/installations/" + encodeURIComponent(item.installationId) + "/" + kind, body, e, value => parseInstallationMutation(value, { installationId: item.installationId, revision: item.revision, connectionId: item.connectionId, conversationId: item.conversationId, fields: { agentId: item.agentId, ...fields } })); close(); await load();
    } catch { /* write owns safe diagnostics */ } finally { busy = false; }
  }
  async function journal(item: Installation) {
    const e = epoch; busy = true;
    try { ctx.guard(); const data = await ctx.request("/installations/" + encodeURIComponent(item.installationId) + "/dream-journal") as DreamJournal; guard(e); detail.hidden = false; detail.replaceChildren(dreamJournal(data)); }
    catch { if (current() && e === epoch) message.textContent = "自省日志读取失败。"; } finally { busy = false; }
  }
  function renderHeadActions() {
    headActions.replaceChildren(reload, accept, control("绑定新会话", () => { void edit(); }, true, "button primary"));
  }
  function render() {
    list.replaceChildren(); renderHeadActions();
    for (const item of rows) {
      const row = el("article", "panel"); row.append(el("h2", "", conversations.find(c => c.connectionId === item.connectionId && c.conversationId === item.conversationId)?.displayName ?? item.conversationId), note(`${item.connectionId} · ${item.installationId} · ${item.state} · 修订 ${item.revision}`), note(`Agent ${agents.find(a => a.agentId === item.agentId)?.displayName ?? item.agentId} · ${item.agentRevisionPolicy} ${item.pinnedAgentRevision ?? ""}`), note("仓库：" + (repositories(item).map(r => `${workspaces.find(w => w.codingWorkspaceId === r.codingWorkspaceId)?.displayName ?? r.codingWorkspaceId} · ${r.accessMode} ${r.isDefault ? "默认" : ""}`).join("；") || "未授权")), control("更换绑定", () => { void edit(item); }), control("自省日志", () => { void journal(item); }, false));
      if (item.state === "active" || item.state === "paused") row.append(control(item.state === "active" ? "暂停" : "恢复", () => { void action(item, item.state === "active" ? "pause" : "resume"); }));
      if (item.state !== "unbound_retained") row.append(control("解绑并保留历史", () => { void action(item, "unbind"); }));
      row.append(control(item.replyMode === "adaptive" ? "仅提及时回复" : "启用自适应回复", () => { void action(item, "reply-mode"); }), control(item.webAccessEnabled ? "关闭网页访问" : "启用网页访问", () => { void action(item, "web-access"); })); list.append(row);
    }
    if (!rows.length) list.append(note("尚无会话绑定；只列出非 public chat 的安装。"));
    list.append(discovery(conversations, rows, conversation => { void edit(undefined, conversation); }));
  }
  const reload = button("重新读取", () => { void refresh(); });
  async function acceptLatest() {
    if (!current() || isBusy() || !blocked || !acceptedRead) return; const e = epoch;
    const answer = await ctx.dialogs.ask("接受最新状态", "放弃当前草稿并使用刚读取的修订；不会自动重发。", [["no", "继续编辑"], ["yes", "放弃草稿并接受"]], "no");
    if (!current() || e !== epoch || answer !== "yes") return; close(); blocked = false; acceptedRead = false; message.textContent = "已接受最新状态。"; render();
  }
  const accept = button("接受最新状态", () => { void acceptLatest(); });
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "会话绑定"));
  titleWrap.append(titleLine, note("每个会话独立保存历史、知识与任务；仓库权限默认不授权，仅显式选择后生效。"));
  // Populate once at creation so a failed first read still leaves the reload
  // and accept controls reachable; render() re-creates them with fresh state.
  renderHeadActions();
  header.append(titleWrap, headActions);
  node.append(header, message, list, detail);
  return { node, isDirty, isBusy, beforeLeave, refresh, dispose() { disposed = true; busy = false; epoch++; readEpoch++; navigation++; completion = null; lastSaved = undefined; form?.dispose(); form = undefined; closeDialog(); rows = []; conversations = []; agents = []; workspaces = []; list.replaceChildren(); detail.replaceChildren(); message.textContent = ""; } };
}
