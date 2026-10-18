import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, note, select, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { createKbPicker, parseVisibleKbs, type KbPicker, type VisibleKb } from "../../ui/kb-picker.ts";
import { parseAgentKnowledgePatch, parseInstallationMutation, parseKbCatalog, repositories, type Agent, type Conversation, type Installation, type KbCatalogEntry, type Workspace } from "./model.ts";
import { installationEditorDefinition } from "./editor.ts";
import { createSharedMcpSection } from "./shared-mcp.ts";
import { createSharedSkillsSection } from "./shared-skills.ts";
import { dreamJournal, type DreamJournal } from "./view.ts";

export function createInstallationsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), headActions = el("div", "buttons"), list = el("div", "object-list"), detail = el("div", "panel"), message = status(); node.dataset.feature = "installations"; node.dataset.design = "v2"; detail.hidden = true;
  let rows: Installation[] = [], conversations: Conversation[] = [], agents: Agent[] = [], workspaces: Workspace[] = [], kbs: KbCatalogEntry[] = [], visibleKbs: VisibleKb[] | null = null;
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
      // The visible listing (own + platform-shared + user sources) supersedes the
      // own-KnowLoom catalog; when it is unavailable the legacy checkboxes stay.
      visibleKbs = parseVisibleKbs(await ctx.request("/knowledge/visible").catch(() => null));
      kbs = visibleKbs ? [] : parseKbCatalog(await ctx.request("/knowloom/kbs").catch(() => null));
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
    let kbPicker: KbPicker | null = null, kbBaseline: string[] = [];
    const definition = installationEditorDefinition({ agents: () => agents, workspaces, item, preselect, conversations: () => conversations, installations: () => rows }, async (path, body, parse, v) => {
      // Knowledge association lives on the Agent, so a changed selection is a
      // separate CAS write that must land before the binding claims it.
      const agent = agents.find(a => a.agentId === String(v.agentId));
      const wanted = kbPicker ? kbPicker.selected() : kbs.filter(kb => v["kb-" + kb.kbId] === true).map(kb => kb.kbId);
      let knowledgePatched = false;
      if (agent && JSON.stringify([...agent.knowloomKbs].sort()) !== JSON.stringify([...wanted].sort())) {
        await write("/agents/" + encodeURIComponent(agent.agentId), { expectedRevision: agent.revision, knowloomKbs: wanted }, e, value => parseAgentKnowledgePatch(value, agent, wanted), "PATCH");
        knowledgePatched = true; kbBaseline = [...wanted];
      }
      try { return await write(path, body, e, parse); }
      catch (error) {
        if (knowledgePatched && current() && e === epoch) { const text = "知识库关联已保存，但会话绑定未完成；请重新读取核对两者状态，勿重复保存。"; message.textContent = text; if (dialogMessage) dialogMessage.textContent = text; }
        throw error;
      }
    });
    const { spaces, pinChoices, unboundIn } = definition;
    const initial: FormValues = { ...definition.initial };
    const seed = agents.find(a => a.agentId === (item?.agentId ?? ""));
    for (const kb of kbs) initial["kb-" + kb.kbId] = seed?.knowloomKbs.includes(kb.kbId) ?? false;
    if (visibleKbs) {
      kbBaseline = [...(seed?.knowloomKbs ?? [])];
      kbPicker = createKbPicker(visibleKbs, kbBaseline, () => {});
    }
    const pickerHost = kbPicker ? el("div", "form-section") : null;
    if (pickerHost && kbPicker) pickerHost.append(el("h3", "", "知识库"), note("勾选即写入所选 Agent 的知识作用域；对该 Agent 绑定的每个会话都生效。"), kbPicker.node);
    const own = createFeatureForm({ ...ctx, isCurrent: () => current() && writable(), guard: () => guard(e) }, {
      ...definition, initial,
      ...(pickerHost && kbPicker ? { extra: pickerHost, extraDirty: () => JSON.stringify([...kbPicker!.selected()].sort()) !== JSON.stringify([...kbBaseline].sort()), onDiscard: () => kbPicker!.setSelected(kbBaseline) } : {}),
      fields: [...definition.fields, ...kbs.map(kb => ({ key: "kb-" + kb.kbId, label: kb.name, meta: kb.kbId, kind: "checkbox" as const, section: "kbs", ...(kb.queryable ? {} : { tag: "不可查询" }) }))],
      validate: v => blocked ? "请先重新读取并接受最新状态。" : definition.validate?.(v) ?? null,
      sections: { ...definition.sections, ...(kbs.length ? { kbs: { title: "知识库", hint: "勾选即写入所选 Agent 的知识作用域；对该 Agent 绑定的每个会话都生效。", filterable: true } } : {}) },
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
    if (item) {
      // Administrator-only setting with its own route and CAS write; it never
      // travels through the binding body shared with the contextual editor.
      const saved = item, modes = select("installation-taskMode", [["conversation", "普通对话"], ["private_task", "私有任务（发起人身份）"]], saved.taskMode);
      const section = el("div", "form-section");
      section.append(field("任务模式", modes, "私有任务模式下，发给 Agent 的请求会成为发起人本人的私有任务，使用发起人自己绑定的工作账号。"), button("保存任务模式", () => { if (modes.value !== saved.taskMode) void action(saved, "task-mode", modes.value as Installation["taskMode"]); }));
      dialog.append(section);
      const conversation = conversations.find(c => c.connectionId === saved.connectionId && c.conversationId === saved.conversationId);
      const shared = createSharedMcpSection({ item: saved, conversation, request: (path, init) => ctx.request(path, init as never), writable, isCurrent: () => current() && e === epoch,
        onSaved: async (_saved, kind) => {
          close(); await load();
          if (!current()) return;
          message.textContent = kind === "mode" ? "群共享方式已保存。" : "群共享设置已保存。";
          // A new mode usually needs a second step (picking MCP tools), so keep the editor within reach.
          const next = kind === "mode" ? rows.find(row => row.installationId === saved.installationId) : undefined;
          if (next && (next.groupShareMode === "mcp" || next.groupShareMode === "mcp_shared_only")) void edit(next);
        } });
      if (shared) dialog.append(shared);
      const sharedSkills = createSharedSkillsSection({ item: saved, conversation, operator: ctx.session.operator === true, request: (path, init) => ctx.request(path, init as never), writable, isCurrent: () => current() && e === epoch });
      if (sharedSkills) dialog.append(sharedSkills);
    }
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
    const reseedKnowledge = () => { const next = agents.find(a => a.agentId === get("agentId").value); if (kbPicker) { kbBaseline = [...(next?.knowloomKbs ?? [])]; kbPicker.setSelected(kbBaseline); return; } for (const kb of kbs) (get("kb-" + kb.kbId) as unknown as HTMLInputElement).checked = next?.knowloomKbs.includes(kb.kbId) ?? false; own.syncSections(); };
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
  async function action(item: Installation, kind: string, taskMode?: Installation["taskMode"]) {
    if (form && !(await beforeLeave())) return;
    if (!current() || !writable() || isBusy() || blocked) return;
    const latest = rows.find(row => row.installationId === item.installationId); if (!latest) return; item = latest;
    const e = epoch; busy = true;
    try {
      if (kind === "unbind" || (kind === "web-access" && !item.webAccessEnabled)) {
        const who = item.conversationId; const answer = await ctx.dialogs.ask(kind === "unbind" ? "解绑" : "扩大外网访问", kind === "unbind" ? `解绑 ${who}（${item.installationId}）后保留历史，但不再接收新消息。` : `允许 ${who}（${item.installationId}）网页搜索和访问外网；查询可能发送至外部服务。`, [["no", "取消"], ["yes", kind === "unbind" ? "确认解绑" : "确认扩大外网访问"]], "no");
        guard(e); if (answer !== "yes") return;
      }
      const body = { expectedRevision: item.revision, ...(kind === "reply-mode" ? { replyMode: item.replyMode === "adaptive" ? "mention_only" : "adaptive" } : {}), ...(kind === "task-mode" ? { taskMode } : {}), ...(kind === "web-access" ? { enabled: !item.webAccessEnabled } : {}) };
      const fields = kind === "reply-mode" ? { replyMode: body.replyMode } : kind === "task-mode" ? { taskMode } : kind === "web-access" ? { webAccessEnabled: body.enabled } : { state: kind === "pause" ? "paused" : kind === "resume" ? "active" : "unbound_retained" };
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
    const table = el("table", "agents-table fluid dense"), head = el("tr"), thead = el("thead"), body = el("tbody");
    for (const label of ["会话", "渠道 / 连接", "Agent", "绑定状态", "操作"]) head.append(el("th", "", label));
    thead.append(head);
    const key = (item: { connectionId: string; conversationId: string }) => JSON.stringify([item.connectionId, item.conversationId]);
    const bindings = new Map<string, Installation>();
    for (const item of rows) {
      const previous = bindings.get(key(item));
      if (!previous || (previous.state === "unbound_retained" && item.state !== "unbound_retained") || (previous.state === item.state && item.revision > previous.revision)) bindings.set(key(item), item);
    }
    const sessions = new Map(conversations.filter(c => c.provider !== "chat").map(c => [key(c), c]));
    const keys = new Set([...sessions.keys(), ...bindings.keys()]);
    for (const id of keys) {
      const item = bindings.get(id), conversation = sessions.get(id), row = el("tr"), actions = el("td");
      const state = !item || item.state === "unbound_retained" ? "未绑定" : item.state === "paused" ? "已绑定 · 已暂停" : "已绑定";
      row.append(el("td", "", conversation?.displayName ?? item!.conversationId), el("td", "", (conversation?.provider ?? "") + " · " + (conversation?.connectionId ?? item!.connectionId)), el("td", "", item && item.state !== "unbound_retained" ? agents.find(a => a.agentId === item.agentId)?.displayName ?? item.agentId : "—"), el("td", "", state));
      if (item) {
        const menu = el("details", "row-menu"), summary = el("summary", "", "管理"); menu.append(summary);
        menu.append(control("更换绑定", () => { void edit(item); }), control("自省日志", () => { void journal(item); }, false));
        if (item.state === "active" || item.state === "paused") menu.append(control(item.state === "active" ? "暂停" : "恢复", () => { void action(item, item.state === "active" ? "pause" : "resume"); }));
        if (item.state !== "unbound_retained") menu.append(control("解绑并保留历史", () => { void action(item, "unbind"); }));
        menu.append(control(item.replyMode === "adaptive" ? "仅提及时回复" : "启用自适应回复", () => { void action(item, "reply-mode"); }), control(item.webAccessEnabled ? "关闭网页访问" : "启用网页访问", () => { void action(item, "web-access"); })); actions.append(menu);
      } else if (conversation) actions.append(control("绑定", () => { void edit(undefined, conversation); }));
      row.append(actions); body.append(row);
    }
    table.append(thead, body); list.append(tableScroll(table));
    if (!keys.size) list.append(note("尚未发现会话。"));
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
