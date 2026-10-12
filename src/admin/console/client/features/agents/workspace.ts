import { renderKbNames } from "../../ui/kb-picker.ts";
import { serviceProfileSummary } from "./service-profile.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { createWorkflowScope, type WorkflowResource } from "../../core/workflow.ts";
import { staleScope } from "../../core/errors.ts";
import { agentAssistantHash, agentEditHash, agentListHash } from "../../core/routes.ts";
import { button, el, field, note, select, status } from "../../ui/dom.ts";
import { loadAgents, type AgentRecord } from "./model.ts";
import { createContextualConnectionEditor } from "../connections/editor.ts";
import { parseConnectionMutation, providers, type Connection, type Provider } from "../connections/model.ts";
import { createContextualInstallationEditor } from "../installations/editor.ts";
import { parseInstallationMutation, type Conversation, type Installation } from "../installations/model.ts";
import { routineStatus, type Routine } from "../routines/model.ts";
import { createAgentSchedulesPage } from "./schedules.ts";

type ConnectionSummary = Pick<Connection, "connectionId" | "provider" | "displayName" | "enabled" | "revision" | "healthState" | "healthStale">;
type InstallationSummary = Pick<Installation, "installationId" | "provider" | "connectionId" | "conversationId" | "agentId" | "state" | "enabled" | "revision" | "agentRevisionPolicy" | "pinnedAgentRevision">;
interface Target { connectionId: string; conversationId: string; installationId?: string }
interface SavedTarget extends Target { resource: WorkflowResource }
const sections = [["use", "使用"], ["capabilities", "能力"], ["destinations", "使用位置"], ["routines", "定时任务"]] as const;
type Section = typeof sections[number][0];
const verificationGate = "尚未完成端到端验证：真实任务执行与 Agent 会话测试尚未接入。不会自动发送消息；连接健康不是 Agent 验证结果。";
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("Invalid owned list");
  return value;
}
function unique<T>(items: T[], key: (item: T) => string): T[] {
  if (new Set(items.map(key)).size !== items.length) throw new Error("Ambiguous owned list");
  return items;
}
function connections(value: unknown): ConnectionSummary[] {
  return unique(rows(value).filter(row => providers.some(([provider]) => provider === row.provider)).map(row => {
    const item = parseConnectionMutation(row, { provider: row.provider as Provider });
    // Never retain response extras, credentials, or provider diagnostic text.
    return { connectionId: item.connectionId, provider: item.provider, displayName: item.displayName, enabled: item.enabled, revision: item.revision, healthState: item.healthState, healthStale: item.healthStale === true };
  }), row => row.connectionId);
}
function conversations(value: unknown): Conversation[] {
  return unique(rows(value).map(row => {
    if (![row.connectionId, row.conversationId, row.displayName, row.provider].every(text)) throw new Error("Invalid discovered conversation");
    return { connectionId: String(row.connectionId), conversationId: String(row.conversationId), displayName: String(row.displayName), provider: String(row.provider) };
  }), row => JSON.stringify([row.connectionId, row.conversationId]));
}
function installations(value: unknown): InstallationSummary[] {
  return unique(rows(value).map(row => {
    const item = parseInstallationMutation(row, { connectionId: String(row.connectionId), conversationId: String(row.conversationId), fields: {} });
    return { installationId: item.installationId, provider: item.provider, connectionId: item.connectionId, conversationId: item.conversationId, agentId: item.agentId, state: item.state, enabled: item.enabled, revision: item.revision, agentRevisionPolicy: item.agentRevisionPolicy, pinnedAgentRevision: item.pinnedAgentRevision };
  }), row => row.installationId);
}
function health(item: ConnectionSummary): string {
  const state = ({ stopped: "已停止", connecting: "后台正在连接，尚未就绪", ready: "传输已就绪（不代表 Agent 已验证）", degraded: "连接异常，请检查连接配置" } as Record<string, string>)[item.healthState] ?? "健康状态未知";
  return `${item.enabled ? "连接已启用" : "连接未启用"} · ${state}${item.healthStale ? " · 健康信息已过期，请重新检查" : ""}`;
}

/** Saved Agent workspace. Same host/context as Resources; only the shared
 * editors write, and only public receipts return to this page. */
export function createAgentWorkspace(ctx: FeatureContext, agentId: string, compact = false): FeaturePage {
  const scope = createWorkflowScope(ctx, "Agent workspace"), local = scope.context;
  const node = el("section", compact ? "agent-bindings-inline" : "page"); node.dataset.design = "v2";
  const header = el("header", "page-head"), identity = el("div"), title = el("h1", "", "Agent 工作区"), summary = note("");
  identity.append(title, summary);
  const tools = el("div", "buttons"), message = status(), progress = status();
  const assistantEntry = button("配置助手", () => go(agentAssistantHash(agentId)));
  assistantEntry.setAttribute("aria-label", "配置助手：用对话修改此 Agent");
  const fullConfig = button("完整配置", () => go(agentEditHash(agentId)));
  tools.append(button("返回 Agents", () => go(agentListHash(agentId))), button("重新读取 Agent", () => { void transition(async () => { await readAgent(true); }); }), fullConfig, assistantEntry);
  header.append(identity, tools);
  const nav = el("nav", "settings-nav"); nav.setAttribute("aria-label", "Agent 工作区分类");
  const contents = el("div", "editor-form"), panels = new Map<Section, HTMLElement>(), tabs = new Map<Section, HTMLButtonElement>();
  for (const [key, label] of sections) {
    const control = button(label, () => { void transition(async () => { section = key; renderSections(); if (key === "destinations" && !locationsLoaded) await readLocations(); if (key === "routines") await Promise.all([routinesLoaded ? Promise.resolve() : readRoutines(), personalSchedules?.refresh()]); }); }, "");
    const panel = el("section", "panel form-panel config-section"); panel.append(el("h2", "", label));
    panels.set(key, panel); tabs.set(key, control); nav.append(control); contents.append(panel);
  }
  const layout = el("div", "editor-layout"); layout.append(nav, contents); node.append(header, message, layout);
  const use = panels.get("use")!, capabilities = panels.get("capabilities")!, destinations = panels.get("destinations")!, routines = panels.get("routines")!;
  const publicProfile = el("div");
  use.append(publicProfile, note("个人工具使用调用者账号的授权，不使用 Agent 创建者账号。平台操作者不能代替个人授权。"), note("真实任务执行尚未接入，当前不能从这里运行 Agent。这里不创建无法保存的任务草稿，也不会显示虚构的执行结果。"), button("配置使用位置", () => { void transition(async () => { section = "destinations"; renderSections(); if (!locationsLoaded) await readLocations(); }); }, "button primary"));
  const capabilityDetails = el("dl", "properties"); capabilities.append(capabilityDetails, note("知识库属于 Agent 级能力，影响所有使用位置；此处不提供群级知识权限开关。能力不等于仓库授权。"));
  const savedList = el("div"), connectionSelect = select("workspace-connection", [], ""), conversationSelect = select("workspace-conversation", [], "");
  const connectionHealth = note(""), controls = el("div", "buttons"), bindingHost = el("fieldset"), result = el("div");
  const closeBinding = button("收起会话配置", () => { void transition(() => { dropBinding(); renderDestinations(); }); });
  const addConnection = button("添加钉钉连接", () => { void openConnection(); });
  const editConnection = button("配置连接", () => { void openConnection(selectedConnection); });
  const check = button("重新检查", () => { if (interactive() && !busy() && !overlayPage && !opening) void readLocations(); });
  const configure = button("配置此会话", () => { void startBinding({ connectionId: selectedConnection, conversationId: selectedConversation }); }, "button primary");
  controls.append(addConnection, editConnection, check);
  destinations.append(el("h3", "", "已保存的使用位置"), savedList, el("h3", "", "接入钉钉会话"), field(compact ? "入站连接" : "钉钉入站连接", connectionSelect, "只显示当前身份拥有的入站连接，不包括推送机器人。"), controls, connectionHealth,
    note("重新检查只读取服务器已记录的健康状态，不启动或重启连接。新连接由后台尝试连接，启用不等于已连接。"), field("已发现会话", conversationSelect, "请选择此连接下的确切会话。已有绑定须明确编辑，不会替换其他 Agent。未发现时可在钉钉侧检查机器人是否已加入目标会话。"), configure, progress, bindingHost, result, note(verificationGate));
  const routineList = el("div"), legacyRoutines = el("details", "agent-legacy-routines");
  legacyRoutines.append(el("summary", "", "会话推送计划"), note("原有会话推送计划在此单独管理。"), routineList,
    button("重新读取会话推送计划", () => { if (interactive() && !busy()) void readRoutines(); }), button("管理会话推送计划", () => go("#routines")));
  routines.querySelector("h2")?.remove(); routines.append(legacyRoutines);

  let disposed = false, section: Section = compact ? "destinations" : "use", changing = false, opening = false;
  let agent: AgentRecord | undefined, agentMatches = false, agentRead = 0, locationsRead = 0, routineRead = 0;
  let readingAgent = false, readingLocations = false, locationsLoaded = false, locationsReady = false, installationsLoaded = false, routinesLoaded = false;
  let channelRows: ConnectionSummary[] = [], conversationRows: Conversation[] = [], installationRows: InstallationSummary[] = [];
  let selectedConnection = "", selectedConversation = "", connectionReceipt: WorkflowResource | undefined;
  let binding: FeaturePage | undefined, overlayPage: FeaturePage | undefined, bindingEpoch = 0;
  let saved: SavedTarget | undefined, verified = false;
  function current(): boolean { if (disposed) return false; if (!scope.isCurrent()) { dispose(); return false; } return true; }
  const interactive = () => current() && node.isConnected;
  const busy = () => current() && (changing || (!!binding && readingAgent) || !!binding?.isBusy() || !!personalSchedules?.isBusy());
  const personalSchedules = local.session.operator ? undefined : createAgentSchedulesPage({ ...local, isCurrent: current, navigate: go,
    request: async (path, options) => {
      scope.guard();
      if (options?.method && options.method !== "GET" && (changing || opening || overlayPage || binding?.isBusy())) throw new Error("请先完成当前会话配置操作。");
      return local.request(path, options);
    },
  }, agentId);
  if (personalSchedules) routines.replaceChildren(personalSchedules.node, legacyRoutines);
  const availableAgent = () => !readingAgent && agentMatches && agent?.enabled === true && agent.kind === "local";
  const dingTalkConnections = () => channelRows.filter(row => compact || row.provider === "dingtalk");
  const selectedChannel = () => dingTalkConnections().find(row => row.connectionId === selectedConnection);
  const targetConversation = (target: Target & { provider?: string }) => conversationRows.find(row => row.provider === (target.provider ?? (compact ? channelRows.find(row => row.connectionId === target.connectionId)?.provider : "dingtalk")) && row.connectionId === target.connectionId && row.conversationId === target.conversationId);
  function available(target: Target): boolean {
    if (!locationsReady || !availableAgent() || !dingTalkConnections().some(row => row.connectionId === target.connectionId) || !targetConversation(target)) return false;
    const mapped = installationRows.filter(row => row.connectionId === target.connectionId && row.conversationId === target.conversationId);
    return target.installationId === undefined ? mapped.length === 0 : mapped.length === 1 && mapped[0]!.installationId === target.installationId && mapped[0]!.agentId === agentId && mapped[0]!.provider === (compact ? channelRows.find(row => row.connectionId === target.connectionId)?.provider : "dingtalk");
  }
  function dropBinding() { bindingEpoch++; const old = binding; binding = undefined; old?.dispose(); bindingHost.replaceChildren(); }
  function go(hash: string) { if (interactive()) ctx.navigate(hash); }
  async function transition(action: () => void | Promise<void>) {
    if (!interactive()) return;
    if (busy() || readingAgent || opening || overlayPage) { message.textContent = "请等待当前操作完成，再切换或配置。"; return; }
    const child = binding, e = bindingEpoch; changing = true;
    try {
      const allowed = await child?.beforeLeave() ?? true;
      if (!interactive() || binding !== child || e !== bindingEpoch || !allowed || child?.isBusy()) return;
    } catch { return; }
    finally { changing = false; }
    // Only the leave decision is a navigation fence. Read-only loads may be
    // abandoned; overlays delegate their own dirty/busy state to the host.
    try { await action(); }
    catch { if (current()) message.textContent = "操作未完成，当前选择与草稿仍保留，请重试。"; }
    finally { if (current()) renderDestinations(); }
  }
  function renderSections() {
    for (const [key, panel] of panels) panel.hidden = key !== section;
    for (const [key, control] of tabs) { control.className = key === section ? "active" : ""; control.setAttribute("aria-current", key === section ? "page" : "false"); }
    fullConfig.className = section === "capabilities" ? "button primary" : "button";
  }
  function renderAgent() {
    const viewer = local.session.operator ? "平台操作者" : local.session.user?.displayName || local.session.user?.username || "当前用户";
    title.textContent = agent?.displayName ?? "Agent 工作区";
    summary.textContent = agent ? `${agent.agentId} · v${agent.revision} · ${agent.enabled ? "已启用" : "已停用"} · ${agent.kind === "local" ? "本地 Agent" : agent.kind === "a2a" ? "外部 A2A Agent" : "QCA Agent"} · 当前查看者：${viewer}` : `当前查看者：${viewer}`;
    fullConfig.disabled = !agent;
    publicProfile.replaceChildren(...(agent ? [serviceProfileSummary(agent.serviceProfile)] : []));
    capabilityDetails.replaceChildren();
    if (agent) for (const [key, value] of [["模型", agent.modelId], ["知识库", ""], ["技能", agent.skills.map(skill => skill.name).join("、") || "未绑定"], ["允许的能力", agent.capabilityPacks.join(" · ")]]) { const cell = el("dd", "", value); capabilityDetails.append(el("dt", "", key), cell); if (key === "知识库") renderKbNames(cell, agent.knowloomKbs, local.request, current); }
  }
  function setOptions(control: HTMLSelectElement, values: Array<[string, string]>, selected: string) {
    control.replaceChildren();
    for (const [id, label] of values) { const option = el("option", "", label); option.value = id; control.append(option); }
    if (selected && !values.some(([id]) => id === selected)) { const option = el("option", "", "原选择不可用 · " + selected); option.value = selected; option.disabled = true; control.append(option); }
    control.value = selected;
  }
  function verifySaved(): boolean {
    if (!saved || !locationsReady) return false;
    const resource = saved.resource;
    const matches = installationRows.filter(row => row.installationId === resource.resourceId);
    return matches.length === 1 && matches[0]!.revision === saved.resource.revision && matches[0]!.agentId === agentId && matches[0]!.connectionId === saved.connectionId && matches[0]!.conversationId === saved.conversationId && matches[0]!.provider === (compact ? channelRows.find(row => row.connectionId === saved!.connectionId)?.provider : "dingtalk") && matches[0]!.state === "active" && matches[0]!.enabled && !!targetConversation(saved) && dingTalkConnections().some(row => row.connectionId === saved!.connectionId);
  }
  function renderDestinations() {
    if (!current()) return;
    setOptions(connectionSelect, [["", compact ? "请选择入站连接" : "请选择钉钉连接"], ...dingTalkConnections().map(row => [row.connectionId, row.displayName + " · " + row.connectionId] as [string, string])], selectedConnection);
    const candidates = conversationRows.filter(row => row.connectionId === selectedConnection && available(row));
    setOptions(conversationSelect, [["", "请选择已发现会话"], ...candidates.map(row => [row.conversationId, row.displayName + " · " + row.conversationId] as [string, string])], selectedConversation);
    const channel = selectedChannel();
    connectionHealth.textContent = channel ? health(channel) : selectedConnection ? "所选连接不可用，请重新检查当前身份的连接。" : compact ? "选择入站连接，再选择已发现会话。" : "选择或添加钉钉入站连接后，再选择会话。";
    if (agent && !availableAgent()) connectionHealth.append(note(agent.kind === "qca" ? "QCA Agent 不能接待会话。" : agent.kind === "a2a" ? "外部 A2A Agent 不能接待会话。" : !agent.enabled ? "请先在完整配置中确认 Agent 启用状态。" : "Agent 配置已变化，请重新读取 Agent 后再配置。"));
    addConnection.disabled = !availableAgent() || !!binding?.isBusy();
    editConnection.disabled = !availableAgent() || !channel || !locationsReady || !!binding?.isBusy();
    conversationSelect.disabled = !locationsReady || !availableAgent() || !channel || !!binding?.isBusy();
    configure.disabled = !available({ connectionId: selectedConnection, conversationId: selectedConversation }) || !!binding?.isBusy();
    configure.hidden = !!binding || !selectedConnection;
    addConnection.className = !selectedConnection && !binding ? "button primary" : "button";
    check.disabled = readingLocations;
    closeBinding.hidden = !compact || !binding; closeBinding.disabled = !!binding?.isBusy();
    savedList.replaceChildren();
    const own = installationRows.filter(row => row.agentId === agentId);
    if (!own.length) savedList.append(note(installationsLoaded ? "尚无已保存的使用位置。" : locationsLoaded ? "未能读取已保存的使用位置，当前状态尚未确认，请重新检查。" : "尚未读取使用位置。"));
    for (const item of own) {
      const conn = channelRows.find(row => row.connectionId === item.connectionId), conv = targetConversation(item);
      const row = el("article", "config-section"), name = conv?.displayName ?? item.conversationId;
      if (compact) row.append(el("strong", "", name), note(`${conn?.displayName ?? item.provider} · ${item.state === "active" && item.enabled ? "已绑定" : "已暂停或解除"} · ${item.agentRevisionPolicy === "pinned" ? "固定 v" + item.pinnedAgentRevision : "跟随最新"}`));
      else row.append(el("h3", "", name), note(`${conn?.displayName ?? item.connectionId} · ${item.connectionId} · ${item.conversationId}`), note(`绑定：${({ active: "已启用", paused: "已暂停", unbound_retained: "已解除（历史保留）" })[item.state]} · ${item.enabled ? "启用" : "停用"} · v${item.revision} · ${item.agentRevisionPolicy === "pinned" ? "固定 Agent v" + item.pinnedAgentRevision : "跟随最新 Agent"}`), note(conn ? health(conn) : "连接健康不可用"));
      const edit = button("编辑会话 · " + name, () => { void startBinding(item); }); edit.disabled = !available(item); row.append(edit); savedList.append(row);
    }
    result.replaceChildren();
    if (saved) result.append(el("h3", "", verified ? "已配置的会话" : "绑定已保存，读取确认尚未完成"), note(verified ? `${targetConversation(saved)?.displayName ?? saved.conversationId} · 绑定 v${saved.resource.revision}。可在钉钉目标会话中按机器人接待方式发起请求；本页不会代发。` : "保存回执已保留，当前绑定尚未确认。请重新检查；不会重复保存或自动重发。"));
    progress.textContent = connectionReceipt ? `连接已保存 · ${connectionReceipt.resourceId} · v${connectionReceipt.revision}。${locationsReady ? "请选择目标会话继续配置。" : "后续读取未完成，选择已保留。"}` : "";
  }
  async function readAgent(accept = false) {
    const r = ++agentRead; readingAgent = true; bindingHost.disabled = true;
    try {
      const list = await loadAgents(local.request); if (!current() || r !== agentRead) return;
      const found = list.find(row => row.agentId === agentId);
      if (!found) { agentMatches = false; message.textContent = "未找到这个 Agent，或当前身份无权读取。请返回 Agents 或重新读取。"; }
      else if (binding && !accept && (found.revision !== agent?.revision || found.enabled !== agent?.enabled)) { agentMatches = false; message.textContent = "Agent 配置已变化，当前绑定草稿仍基于原修订。请明确重新读取 Agent。"; }
      else { if (accept) dropBinding(); agent = found; agentMatches = true; message.textContent = ""; }
    } catch { if (current() && r === agentRead) message.textContent = "Agent 读取失败，已读取的配置与选择仍保留，请重新读取。"; }
    if (current() && r === agentRead) {
      readingAgent = false; bindingHost.disabled = false; renderAgent(); renderDestinations();
      personalSchedules?.setConversationAvailable(agentMatches && agent?.enabled === true && agent.kind === "local" && agent.capabilityPacks.includes("assistant"));
    }
  }
  async function readLocations() {
    if (!current() || readingLocations) return;
    const r = ++locationsRead; readingLocations = true; locationsReady = false; renderDestinations();
    const values = await Promise.allSettled([local.request("/channels").then(connections), local.request("/conversations/discovered").then(conversations), local.request("/installations").then(installations)]);
    if (!current() || r !== locationsRead) return;
    if (values[0].status === "fulfilled") channelRows = values[0].value;
    if (values[1].status === "fulfilled") conversationRows = values[1].value;
    if (values[2].status === "fulfilled") { installationRows = values[2].value; installationsLoaded = true; }
    readingLocations = false; locationsLoaded = true; locationsReady = values.every(value => value.status === "fulfilled");
    verified = verifySaved();
    if (!locationsReady) message.textContent = "使用位置读取未完成，之前的选择与已保存步骤仍保留。请重新检查，不会重复提交。";
    else if (!agentMatches) message.textContent = "请重新读取 Agent 后再配置使用位置。";
    else message.textContent = "";
    renderDestinations();
  }
  async function readRoutines() {
    const r = ++routineRead;
    try {
      const value = await local.request("/routines"); if (!current() || r !== routineRead) return;
      const own = rows(value).filter(row => row.agentId === agentId);
      if (own.some(row => !text(row.displayName) || !text(row.status) || !text(row.scheduleLabel) || typeof row.enabled !== "boolean")) throw new Error("Invalid routine");
      routineList.replaceChildren(); routinesLoaded = true;
      for (const row of own) { const item = row as unknown as Routine; routineList.append(note(`${item.displayName} · ${routineStatus(item.status)} · ${item.enabled ? "启用" : "停用"} · ${item.scheduleLabel}`)); }
      if (!own.length) routineList.append(note("此 Agent 暂无会话推送计划。"));
    } catch { if (current() && r === routineRead) message.textContent = "会话推送计划读取失败，请重试；未保存或启动任何任务。"; }
  }
  connectionSelect.addEventListener("change", () => {
    const next = connectionSelect.value; connectionSelect.value = selectedConnection;
    if (next === selectedConnection) return;
    void transition(() => { if (next && !dingTalkConnections().some(row => row.connectionId === next)) return; dropBinding(); selectedConnection = next; selectedConversation = ""; renderDestinations(); });
  });
  conversationSelect.addEventListener("change", () => {
    const next = conversationSelect.value; conversationSelect.value = selectedConversation;
    if (next === selectedConversation) return;
    void transition(() => { if (next && !available({ connectionId: selectedConnection, conversationId: next })) return; dropBinding(); selectedConversation = next; renderDestinations(); });
  });
  async function openConnection(connectionId?: string) {
    if (!interactive() || !availableAgent()) return;
    await transition(async () => {
      if (!availableAgent()) return;
      if (!ctx.openEditor) { message.textContent = "当前页面不支持内嵌连接编辑器，请在支持此功能的控制台中重试。"; return; }
      if (connectionId !== undefined && !dingTalkConnections().some(row => row.connectionId === connectionId)) return;
      opening = true;
      try {
        const outcome = await ctx.openEditor({ purpose: "Agent DingTalk connection", title: connectionId ? "配置钉钉连接" : "添加钉钉连接", create(editorContext, actions) {
          scope.guard();
          overlayPage = createContextualConnectionEditor(editorContext, { provider: compact && connectionId ? channelRows.find(row => row.connectionId === connectionId)!.provider : "dingtalk", ...(connectionId === undefined ? {} : { connectionId }), onSaved(ref) { scope.guard(); actions.complete(ref); } });
          return overlayPage;
        } });
        if (!current()) return;
        if (outcome.status === "saved") {
          const resource = scope.validateResource(outcome.resource);
          if (connectionId !== undefined && resource.resourceId !== connectionId) throw new Error("Mismatched connection");
          dropBinding(); connectionReceipt = resource; selectedConnection = resource.resourceId; selectedConversation = "";
          await readLocations();
        }
      } finally { opening = false; overlayPage = undefined; }
    });
  }
  async function startBinding(target: Target) {
    const fixed: Target = { connectionId: target.connectionId, conversationId: target.conversationId, ...(target.installationId ? { installationId: target.installationId } : {}) };
    await transition(async () => {
      if (!available(fixed) || readingLocations) return;
      dropBinding(); selectedConnection = fixed.connectionId; selectedConversation = fixed.conversationId;
      const e = bindingEpoch, revision = agent!.revision;
      const guard = () => { scope.guard(); if (disposed || e !== bindingEpoch) throw staleScope(); };
      const childContext: FeatureContext = { ...local, guard, isCurrent: () => current() && e === bindingEpoch,
        request: async (path, options) => {
          guard();
          if (options?.method && options.method !== "GET" && (opening || readingAgent || readingLocations || !available(fixed))) throw new Error("Binding target unavailable");
          const value = await local.request(path, options); guard();
          if (path === "/agents") {
            const list = await loadAgents(async () => value); guard();
            const latest = list.find(row => row.agentId === agentId);
            if (!latest || latest.revision !== revision || latest.enabled !== agent?.enabled || latest.kind !== agent?.kind) {
              agentMatches = false; message.textContent = "Agent 配置已变化，当前绑定草稿仍保留。请明确重新读取 Agent 后再配置。";
              renderDestinations();
              throw new Error("Agent changed");
            }
          }
          return value;
        } };
      binding = createContextualInstallationEditor(childContext, { agentId, ...fixed, ...(compact ? { provider: channelRows.find(row => row.connectionId === fixed.connectionId)!.provider } : {}), onSaved: async ref => {
        guard(); saved = { ...fixed, resource: scope.validateResource(ref) }; verified = false; renderDestinations();
        await readLocations(); guard();
        if (!verified) throw new Error("Saved binding not confirmed");
      } });
      bindingHost.append(binding.node); renderDestinations(); await binding.refresh();
    });
  }
  async function beforeLeave(): Promise<boolean> {
    if (!interactive()) return true;
    if (busy()) return false;
    const child = binding, e = bindingEpoch;
    try {
      const allowed = (await child?.beforeLeave() ?? true) && (await personalSchedules?.beforeLeave() ?? true);
      return !interactive() || (allowed && child === binding && e === bindingEpoch && !busy());
    }
    catch { return !interactive(); }
  }
  function dispose() {
    if (disposed) return;
    disposed = true; scope.dispose(); agentRead++; locationsRead++; routineRead++;
    overlayPage?.dispose(); overlayPage = undefined; dropBinding(); personalSchedules?.dispose();
    agent = undefined; channelRows = []; conversationRows = []; installationRows = []; saved = undefined; connectionReceipt = undefined;
    selectedConnection = selectedConversation = "";
    for (const control of node.querySelectorAll<HTMLInputElement>("input,select,textarea")) control.value = "";
    for (const child of Array.from(node.querySelectorAll("*")).reverse()) child.textContent = "";
    node.replaceChildren();
  }
  if (compact) {
    header.hidden = true; nav.hidden = true;
    const panel = panels.get("destinations")!;
    panel.querySelector("h2")!.textContent = "会话与代码仓库";
    const add = el("details", "agent-location-add"), summary = el("summary", "", "添加会话");
    add.append(summary, connectionSelect.parentNode!, controls, connectionHealth, conversationSelect.parentNode!, configure);
    panel.replaceChildren(el("h2", "", "会话与代码仓库"), savedList, add, progress, bindingHost, closeBinding, result,
      note("代码仓库在会话配置中授权；个人工具与机器使用任务发起者的个人资源。"));
    node.replaceChildren(message, panel, ...(personalSchedules ? [personalSchedules.node] : []));
  }
  renderSections(); renderAgent(); renderDestinations();
  return { node, isBusy: busy, isDirty: () => current() && (!!binding?.isDirty() || !!personalSchedules?.isDirty()), beforeLeave, dispose,
    async refresh() {
      if (!interactive() || busy() || opening) return;
      await Promise.all([
        (async () => { await readAgent(); if (current() && section === "destinations") await readLocations(); })(),
        compact || section === "routines" ? personalSchedules?.refresh() : undefined,
      ]);
    } };
}
