import { servicePortrait, serviceProfileSummary } from "./service-profile.ts";
import type { FeaturePage } from "../types.ts";
import type { EditorView } from "../../core/editor.ts";
import { button, check, el, field, icon, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { emptyAgentDraft, emptyServiceProfile, serviceProfileLimits, limitKeys, qcaReady, validateAgentSelection, validateAgentSkills, type Effort, type AgentDraft, type AgentRecord, type ModelChoices, type WorkspaceDirectory, sandboxLabel, validWorkspacePath } from "./model.ts";
import { type SkillPicker, type SkillPickerContext } from "../extensions/skill-picker.ts";
import { createSkillTablePicker } from "../extensions/skill-table-picker.ts";
import { parseCatalog } from "../extensions/model.ts";
import { createKbPicker, parseVisibleKbs, renderKbNames, type KbPicker } from "../../ui/kb-picker.ts";
import { parseAvailable, type McpAvailable } from "../mcp/model.ts";
import { selectionValue } from "../extensions/picker-model.ts";
import { loadTeams, teamsOfAgent } from "../teams/model.ts";
import { BUILTIN_AGENT_INSTRUCTIONS } from "voxloom:agent-instructions";

const kindLabel = (kind: AgentDraft["kind"], long = false) => kind === "local" ? (long ? "本地 Agent" : "本地") : kind === "a2a" ? (long ? "外部 A2A Agent" : "A2A") : (long ? "QCA Agent" : "QCA");
function workspaceRows(agent: AgentRecord): string[][] {
  const status = agent.workspaceStatus;
  if (agent.kind !== "local" || !Array.isArray(agent.workspaceDirectories)) return [];
  const dir = status?.directories.find(item => item.isDefault);
  const configured = agent.workspaceDirectories.find(item => item.isDefault);
  const defaultPath = dir ? dir.path : configured?.kind === "home" ? "默认工作目录" : configured?.path ?? "";
  return [["工作目录", agent.workspaceDirectories.length + " 个 · 默认 " + defaultPath], ...(status ? [["写入状态", status.reason]] : [])];
}
export interface ListFilters { search: string; kind: string; enabled: string }
export function createAgentList(filters: ListFilters, actions: {
  knowledge?(path: string): Promise<unknown>; title?: string; remove?(agent: AgentRecord): void; create(): void; reload(): void; select(id: string | null): void;
  edit(id: string): void; toggle(agent: AgentRecord): void; openWorkspace?(id: string): void;
}) {
  const node = el("section", "page"); node.dataset.design = "v2";
  const header = el("header", "page-head");
  const titleWrap = el("div"); const titleLine = el("div", "title-line");
  const totalPill = el("span", "total-pill"); totalPill.hidden = true;
  titleLine.append(el("h1", "", actions.title ?? "Agents"), totalPill, el("span", "tag scope", "能力与行为"));
  titleWrap.append(titleLine, note("配置能力与行为。保存配置不会运行 Agent 或发送消息。"));
  const headActions = el("div", "buttons");
  const create = button("创建 Agent", actions.create, "button primary");
  const reload = button("重新加载", actions.reload);
  headActions.append(create, reload);
  header.append(titleWrap, headActions);
  const layout = el("div", "workspace-grid"); const panel = el("section", "panel list-panel");
  panel.setAttribute("aria-label", "Agent 列表");
  const toolbar = el("div", "table-toolbar");
  const search = input("agent-search", filters.search, "search"); search.placeholder = "搜索名称、模型…";
  search.setAttribute("aria-label", "搜索 Agent");
  const searchLabel = el("label", "search"); searchLabel.append(icon("search"), search);
  const kind = select("agent-kind-filter", [["all", "全部类型"], ["local", "本地"], ["qca", "QCA"], ["a2a", "外部 A2A"]], filters.kind);
  const enabled = select("agent-status-filter", [["all", "全部状态"], ["enabled", "已启用"], ["disabled", "已停用"]], filters.enabled);
  toolbar.append(searchLabel, field("类型", kind), field("状态", enabled));
  const message = status(); const summary = el("div", "summary-line"); summary.hidden = true;
  const table = el("table", "agents-table"); const tableWrap = tableScroll(table);
  const thead = el("thead"); const tr = el("tr");
  for (const name of ["Agent / 标识", "类型 / 能力", "模型 / 远端目标", "修订", "状态"]) { const th = el("th", "", name); th.setAttribute("scope", "col"); tr.append(th); }
  thead.append(tr); const body = el("tbody"); table.append(thead, body);
  const footer = el("div", "table-foot"); const tally = el("span"); const hint = el("span", "", "选择一行查看详情"); hint.hidden = true;
  footer.append(tally, hint); panel.append(toolbar, message, summary, tableWrap, footer);
  const detail = el("aside", "panel detail"); detail.setAttribute("aria-label", "选中 Agent 详情"); detail.tabIndex = -1;
  layout.append(panel, detail); node.append(header, layout);
  const rowButtons = new Map<string, HTMLButtonElement>();
  let records: AgentRecord[] = [], selected: string | null = null, loading = false, messageText = "", busy = false, loaded = false;
  const tallySpan = (count: number, label: string) => { const item = el("span"); item.append(el("strong", "", String(count)), document.createTextNode(label)); return item; };
  function rows() {
    const query = filters.search.trim().toLocaleLowerCase();
    const visible = records.filter(agent => (!query || (agent.displayName + " " + agent.modelId).toLocaleLowerCase().includes(query))
      && (filters.kind === "all" || agent.kind === filters.kind)
      && (filters.enabled === "all" || agent.enabled === (filters.enabled === "enabled")));
    body.replaceChildren(); rowButtons.clear();
    for (const agent of visible) {
      const row = el("tr", selected === agent.agentId ? "selected" : "");
      const name = el("td"); const choose = button(agent.displayName, () => actions.select(agent.agentId), "agent-name");
      choose.setAttribute("aria-pressed", String(selected === agent.agentId));
      rowButtons.set(agent.agentId, choose);
      row.addEventListener("click", event => { if (event.target !== choose) actions.select(agent.agentId); });
      const identity = el("div", "agent-row-identity"), label = el("div");
      label.append(choose, el("span", "agent-sub mono", agent.agentId));
      identity.append(servicePortrait(agent.serviceProfile.portrait), label); name.append(identity);
      const capabilities = el("td"); capabilities.append(el("span", "", kindLabel(agent.kind)), el("span", "agent-sub", agent.capabilityPacks.join(" · ")));
      const target = el("td", "mono", agent.kind === "qca" ? agent.qcaAgentId : agent.kind === "a2a" ? agent.a2aCardUrl : agent.modelId);
      if (agent.kind === "qca") target.append(el("span", "agent-sub", "环境 · " + agent.qcaEnvironmentId));
      const state = el("td"); state.append(el("span", agent.enabled ? "status" : "status off", agent.enabled ? "已启用" : "已停用"));
      row.append(name, capabilities, target, el("td", "mono", "v" + agent.revision), state);
      body.append(row);
    }
    summary.hidden = !loaded; summary.replaceChildren();
    if (loaded) { const on = records.filter(agent => agent.enabled).length; summary.append(tallySpan(on, "个已启用"), tallySpan(records.length - on, "个已停用")); }
    tally.textContent = loading ? "正在读取 Agent…" : !loaded ? "尚未读取完整 Agent 列表" : `显示 ${visible.length} / ${records.length} 个 Agent`;
    hint.hidden = !loaded;
    if (!loading && visible.length === 0) {
      const empty = !loaded ? "尚未读取 Agent 列表，请重新加载。" : records.length ? "没有匹配的 Agent，请调整筛选。" : "还没有 Agent。点击「创建 Agent」开始配置。";
      const row = el("tr"), cell = el("td", "empty", empty); cell.colSpan = 5; row.append(cell); body.append(row);
    }
  }
  function details() {
    detail.replaceChildren(); const agent = records.find(item => item.agentId === selected);
    detail.hidden = !agent;
    layout.className = "workspace-grid" + (agent ? " has-detail" : "");
    if (!agent) return;
    const heading = el("header", "detail-head");
    const identity = el("div", "detail-heading"); identity.append(servicePortrait(agent.serviceProfile.portrait));
    const titleBox = el("div", "detail-title"); titleBox.append(el("h2", "", agent.displayName), el("p", "mono", agent.agentId));
    identity.append(titleBox, el("span", agent.enabled ? "status" : "status off", agent.enabled ? "已启用" : "已停用"));
    heading.append(identity, button("关闭详情", () => actions.select(null), "button small"));
    const content = el("div", "detail-body");
    const properties = el("dl", "properties");
    const targetProperties = agent.kind === "qca" ? [["远端 Agent", agent.qcaAgentId], ["远端环境", agent.qcaEnvironmentId]] : agent.kind === "a2a" ? [["Agent Card", agent.a2aCardUrl], ["认证", agent.a2aAuth === "bearer" ? "Bearer 令牌" + (agent.a2aTokenConfigured ? "（已配置）" : "（未配置）") : "无"]] : [["模型", agent.modelId]];
    for (const [key, value] of [["执行位置", kindLabel(agent.kind, true)], ...targetProperties, ["修订", "v" + agent.revision], ["状态", agent.enabled ? "已启用" : "已停用"], ["能力", agent.capabilityPacks.join(" · ")], ["知识库", agent.knowloomKbs.length ? "已绑定 " + agent.knowloomKbs.length + " 个知识库" : "未关联"], ["技能", agent.skills.map(skill => skill.name).join("、") || "未绑定"], ["PZone", agent.pzoneAccess], ...workspaceRows(agent), ...(agent.kind === "local" ? [["对外发布（A2A）", agent.a2aPublished ? "已发布" : "未发布"]] : []), ...(agent.kind === "local" && agent.a2aPublished ? [["Agent Card", `/a2a/agents/${agent.agentId}/.well-known/agent-card.json`]] : [])]) { const cell = el("dd", "", value); properties.append(el("dt", "", key), cell); if (key === "知识库" && actions.knowledge) renderKbNames(cell, agent.knowloomKbs, actions.knowledge, () => selected === agent.agentId); }
    const buttons = el("div", "buttons"); const edit = button("完整配置", () => actions.edit(agent.agentId), actions.openWorkspace ? "button" : "button primary");
    if (actions.openWorkspace) {
      const workspace = button("打开工作区", () => actions.openWorkspace?.(agent.agentId), "button primary");
      workspace.disabled = busy; buttons.append(workspace);
    }
    // Capture the displayed target; never read selection after confirmation.
    const toggle = button(agent.enabled ? "停用 Agent" : "启用 Agent", () => actions.toggle(structuredClone(agent)));
    edit.disabled = busy; toggle.disabled = busy; buttons.append(edit, toggle);
    if (actions.remove) {
      const remove = button("删除 Agent", () => actions.remove?.(structuredClone(agent)));
      remove.disabled = busy || agent.enabled;
      buttons.append(remove);
      content.append(note("删除前请先停用，并解除会话、连接、团队、用户组和定时任务关联。历史记录与工作目录会保留。"));
    }
    const instructionHead = el("div", "section-heading"); instructionHead.append(el("h3", "", "指令"));
    content.append(serviceProfileSummary(agent.serviceProfile), properties, instructionHead, el("pre", "instruction-summary", agent.instructions), buttons, note("启停为独立操作。修改仅在服务器确认保存后生效。"));
    detail.append(heading, content);
  }
  search.addEventListener("input", () => { filters.search = search.value; rows(); });
  kind.addEventListener("change", () => { filters.kind = kind.value; rows(); });
  enabled.addEventListener("change", () => { filters.enabled = enabled.value; rows(); });
  return {
    node,
    update(next: AgentRecord[], id: string | null, pending: boolean, text: string, actionBusy: boolean, hasLoaded: boolean) {
      const previous = selected;
      records = next; selected = id; loading = pending; messageText = text; busy = actionBusy; loaded = hasLoaded;
      message.textContent = messageText; message.hidden = !messageText; reload.disabled = loading || busy; search.disabled = busy;
      totalPill.textContent = loaded ? String(records.length) : ""; totalPill.hidden = !loaded;
      node.setAttribute("aria-busy", String(loading)); rows(); details();
      if (selected !== previous) {
        if (!detail.hidden) detail.focus();
        else if (previous) (rowButtons.get(previous) ?? search).focus();
      }
    },
  };
}

const sections = [["basic", "基本信息"], ["profile", "服务介绍"], ["model", "模型与思考强度"], ["instructions", "指令"], ["resources", "知识与技能"], ["workspaces", "工作目录"], ["limits", "权限与限制"]] as const;
const limitLabels: Record<typeof limitKeys[number], string> = { maxConcurrentTasks: "并发任务数", maxChildAgentsPerTask: "每任务子 Agent 数", maxTaskRuntimeSeconds: "单任务执行上限（秒）", maxChildRuntimeSeconds: "子 Agent 执行上限（秒）", maxToolCallsPerTask: "每任务工具调用次数" };
export function createAgentEditor(initial: EditorView<AgentDraft>, catalog: ModelChoices, modelMessage: string, actions: {
  compact?: boolean; bindings?: FeaturePage;
  /** Resolved directories and write decision of the saved Agent (not part of the draft). */
  workspaceStatus?(): AgentRecord["workspaceStatus"];
  change(draft: AgentDraft): void; save(): void; back(): void; reload(): void; reloadModels(): void;
  confirmInstructionReset?(): Promise<boolean>;
  skills?: SkillPickerContext;
  /** Scope for GET /knowledge/visible; without it the plain textarea is used. */
  kbs?: SkillPickerContext;
  /** Scope for GET /mcp/available; without it no MCP section is shown. */
  mcp?: SkillPickerContext;
}, initialSection = "basic") {
  const node = el("section", "page editor-page" + (actions.compact ? " agent-config-dense" : "")); node.dataset.design = "v2";
  const header = el("header", "page-head");
  const identity = el("div"); const titleLine = el("div", "title-line");
  const title = el("h1", "", initial.objectId ? "完整配置" : "创建 Agent"); const revisionPill = el("span", "total-pill", initial.objectId ? "v" + initial.revision : "新建");
  titleLine.append(title, revisionPill);
  const revision = note("", "mono muted"); identity.append(titleLine, revision);
  const tools = el("div", "buttons"); const saveState = status();
  const back = button("返回列表", actions.back); const cancel = button(actions.compact ? "取消修改" : "取消", actions.compact ? actions.reload : actions.back);
  back.hidden = !!actions.compact; revision.hidden = !!actions.compact; const save = button("保存配置", requestSave, "button primary");
  tools.append(saveState, back, cancel, save); header.append(identity, tools);
  const layout = el("div", "editor-layout"), nav = el("nav", "settings-nav"), form = el("form", "editor-form");
  nav.setAttribute("aria-label", "配置分类"); form.id = "agent-form";
  // Controller validation spans hidden categories; native validation cannot
  // focus a required control in another category when Enter submits the form.
  form.noValidate = true;
  form.addEventListener("submit", event => { event.preventDefault(); requestSave(); });
  const error = status(); error.className = "message error";
  const reload = button("重新读取最新配置", actions.reload, "button small"); reload.hidden = !initial.objectId;
  const notices = el("div", "editor-notices"); notices.append(error, reload);
  const fields = el("fieldset"); const contents = el("div", "form-panel");
  const sectionNodes = new Map<string, HTMLElement>(); const navButtons = new Map<string, HTMLButtonElement>();
  let draft = structuredClone(initial.draft!); let state = initial; let activeSection = initialSection;
  let disposed = false, externalBusy = false;
  function selectionError() { return validateAgentSkills(draft, !state.objectId) ?? validateAgentSelection(draft, catalog, state.objectId ? state.original : null); }
  function requestSave() {
    if (disposed || !node.isConnected || fields.disabled) return;
    const message = selectionError();
    if (message) { error.textContent = message; error.hidden = false; return; }
    actions.save();
  }
  function change(patch: Partial<AgentDraft>) {
    if (disposed || !node.isConnected || fields.disabled) return;
    draft = { ...draft, ...patch };
    if (draft.pendingSkills === undefined) delete draft.pendingSkills;
    actions.change(draft); save.disabled = fields.disabled || !!selectionError() || (state.objectId !== null && !state.dirty);
  }
  function switchSection(id: string) {
    activeSection = id;
    if (actions.compact) { if (id === "resources") { void loadSkills(); void loadKbs(); } return; }
    for (const [key, section] of sectionNodes) section.hidden = key !== id;
    for (const [key, control] of navButtons) { control.className = key === id ? "active" : ""; control.setAttribute("aria-current", key === id ? "page" : "false"); }
    if (id === "resources") { void loadSkills(); void loadKbs(); }
  }
  for (const [id, label] of sections) {
    const control = button(label, () => switchSection(id), ""); nav.append(control); navButtons.set(id, control);
    const section = el("section", "config-section"); section.append(el("h2", "", label)); sectionNodes.set(id, section); contents.append(section);
  }
  const basic = sectionNodes.get("basic")!, models = sectionNodes.get("model")!, instructions = sectionNodes.get("instructions")!, resources = sectionNodes.get("resources")!, limits = sectionNodes.get("limits")!;
  const workspaces = sectionNodes.get("workspaces")!;
  const profile = sectionNodes.get("profile")!, portraitPreview = el("div");
  const portrait = select("field-service-portrait", [["engineering", "研发协作"], ["project", "项目协作"], ["research", "资料研究"], ["panda", "熊猫"], ["fox", "狐狸"], ["cat", "猫咪"], ["robot", "机器人"]], (draft.serviceProfile ?? emptyServiceProfile()).portrait);
  const profileControls = new Map<keyof typeof serviceProfileLimits, HTMLInputElement | HTMLTextAreaElement>();
  let introRow: HTMLElement | null = null;
  const renderPortrait = () => portraitPreview.replaceChildren(servicePortrait((draft.serviceProfile ?? emptyServiceProfile()).portrait));
  portrait.addEventListener("change", () => {
    if (!["engineering", "project", "research", "panda", "fox", "cat", "robot"].includes(portrait.value)) return;
    change({ serviceProfile: { ...(draft.serviceProfile ?? emptyServiceProfile()), portrait: portrait.value as "engineering" | "project" | "research" | "panda" | "fox" | "cat" | "robot" } }); renderPortrait();
  });
  profile.append(field("服务头像", portrait), portraitPreview, note("服务介绍展示给可访问此 Agent 的使用者；请勿填写内部指令或秘密。"));
  for (const [key, label] of [["specialty", "擅长方向"], ["tagline", "一句话介绍"], ["intro", "能力说明"], ["example", "示例提问"]] as const) {
    const control = key === "intro" ? el("textarea") : input("field-service-" + key, "");
    control.id = "field-service-" + key; control.value = (draft.serviceProfile ?? emptyServiceProfile())[key]; control.maxLength = serviceProfileLimits[key];
    control.addEventListener("input", () => change({ serviceProfile: { ...(draft.serviceProfile ?? emptyServiceProfile()), [key]: control.value } }));
    profileControls.set(key, control);
    const row = field(label, control, key === "intro" ? `说明擅长什么、能完成什么、通常交付什么；成员和团队会看到（最多 ${serviceProfileLimits[key]} 个字符，纯文本，可分段）。` : `最多 ${serviceProfileLimits[key]} 个字符，仅限纯文本，请保持单行。`);
    if (key === "intro") introRow = row;
    profile.append(row);
  }
  renderPortrait();
  const name = input("field-displayName", draft.displayName); name.required = true; name.maxLength = 120;
  name.addEventListener("input", () => change({ displayName: name.value }));
  const kind = select("field-kind", [["local", "本地 Agent"], ["qca", "QCA Agent"], ["a2a", "外部 A2A Agent"]], draft.kind);
  const remote = el("div"), readiness = note("", "hint warning"), conversion = note("", "hint warning");
  const identityControls = new Map<"qcaAgentId" | "qcaEnvironmentId", HTMLSelectElement>();
  const savedRemote = () => state.objectId !== null && state.original?.kind === "qca" ? state.original : null;
  function identities(key: "qcaAgentId" | "qcaEnvironmentId") { return key === "qcaAgentId" ? catalog.qca?.agents ?? [] : catalog.qca?.environments ?? []; }
  for (const [key, label, hint] of [["qcaAgentId", "远端 Agent", "版本在每次委派时按平台当时的值钉住，不保存在本记录中。"], ["qcaEnvironmentId", "远端环境", "远端会话在这个环境里运行。"]] as const) {
    const control = select("field-" + key, [], draft[key]); control.required = true;
    control.addEventListener("change", () => {
      const value = control.value;
      if (value === "" || savedRemote()?.[key] === value || (qcaReady(catalog) && identities(key).some(item => item.id === value))) change({ [key]: value });
      control.value = draft[key];
    });
    identityControls.set(key, control); remote.append(field(label, control, hint));
  }
  const a2a = el("div"), a2aUrl = input("field-a2aCardUrl", draft.a2aCardUrl), a2aAuth = select("field-a2aAuth", [["none", "无认证"], ["bearer", "Bearer 令牌"]], draft.a2aAuth);
  a2aUrl.maxLength = 2048; a2aUrl.placeholder = "https://agent.example.com/.well-known/agent-card.json";
  a2aUrl.addEventListener("input", () => change({ a2aCardUrl: a2aUrl.value }));
  a2aAuth.addEventListener("change", () => { change({ a2aAuth: a2aAuth.value === "bearer" ? "bearer" : "none" }); renderA2a(); });
  const a2aToken = input("field-a2aToken", ""); a2aToken.type = "password"; a2aToken.autocomplete = "off"; a2aToken.maxLength = 4096;
  const a2aTokenState = note("", "hint"), a2aTokenMessage = note("", "hint warning"), a2aTokenBox = el("div");
  let a2aConfigured = (state.original as Partial<AgentRecord> | null)?.a2aTokenConfigured === true, a2aTokenBusy = false;
  const a2aRequest = () => actions.skills ?? actions.kbs;
  async function a2aTokenCall(clear: boolean) {
    const ctx = a2aRequest(), objectId = state.objectId, token = a2aToken.value.trim();
    if (!ctx || !objectId || a2aTokenBusy || disposed || (!clear && token.length < 8)) { if (!clear && token.length < 8) { a2aTokenMessage.textContent = "令牌至少 8 个字符，不含空白。"; } return; }
    a2aTokenBusy = true; a2aTokenMessage.textContent = ""; renderA2a();
    try {
      ctx.guard();
      await ctx.request("/agents/" + encodeURIComponent(objectId) + "/a2a-token", clear ? { method: "DELETE" } : { method: "PUT", body: { token } });
      if (disposed || !ctx.isCurrent()) return;
      a2aConfigured = !clear; a2aToken.value = ""; a2aTokenMessage.textContent = clear ? "令牌已清除。" : "令牌已保存（不再显示）。";
    } catch { if (!disposed) a2aTokenMessage.textContent = clear ? "清除令牌失败，请重试。" : "保存令牌失败：请检查令牌格式（可见 ASCII，8-4096 字符，无空白）后重试。"; }
    finally { a2aTokenBusy = false; if (!disposed) renderA2a(); }
  }
  const a2aSave = button("保存令牌", () => { void a2aTokenCall(false); }, "button small"), a2aClear = button("清除令牌", () => { void a2aTokenCall(true); }, "button small");
  a2aTokenBox.append(field("Bearer 令牌（只写）", a2aToken, "令牌不会回显；保存或清除立即生效，无需保存配置。"), a2aSave, a2aClear, a2aTokenState, a2aTokenMessage);
  a2a.append(field("Agent Card 地址", a2aUrl, "外部 A2A Agent 的 Agent Card URL：https，或本机回环 http。该 Agent 只能通过 agent_call 被调用，不能接待会话或启动个人任务。"), field("认证", a2aAuth), a2aTokenBox);
  function renderA2a() {
    a2a.hidden = draft.kind !== "a2a"; a2aUrl.value = draft.a2aCardUrl; a2aAuth.value = draft.a2aAuth;
    a2aTokenBox.hidden = draft.a2aAuth !== "bearer";
    const saved = state.objectId !== null && state.original?.kind === "a2a";
    a2aToken.disabled = !saved || a2aTokenBusy; a2aSave.disabled = !saved || a2aTokenBusy || !a2aRequest(); a2aClear.disabled = !saved || a2aTokenBusy || !a2aConfigured || !a2aRequest();
    a2aTokenState.textContent = !saved ? "先保存创建（或转换为）外部 A2A Agent，再设置令牌。" : a2aConfigured ? "已配置令牌" : "尚未配置令牌";
  }
  function renderRemote() {
    remote.hidden = draft.kind !== "qca"; renderA2a();
    const ready = qcaReady(catalog);
    for (const option of kind.querySelectorAll("option")) if (option.value === "qca") option.disabled = !ready && !savedRemote();
    readiness.hidden = !!actions.compact && draft.kind !== "qca";
    qcaReload.hidden = !!actions.compact && draft.kind !== "qca";
    readiness.textContent = ready ? "QCA 在远端执行编程任务，不能接待会话；不需要本地模型。" : catalog.qcaMessage || catalog.qca?.issues[0] || (catalog.qca ? "QCA 目录未就绪或缺少 Agent / 环境，请到设置检查集成凭据后重新读取。" : "正在读取 QCA 平台…");
    for (const [key, control] of identityControls) {
      control.replaceChildren(); const placeholder = el("option", "", "请选择" + (key === "qcaAgentId" ? "远端 Agent" : "远端环境")); placeholder.value = ""; control.append(placeholder);
      const values = identities(key);
      const retained = new Set([draft[key], savedRemote()?.[key]].filter((id): id is string => !!id));
      for (const id of retained) if (!values.some(item => item.id === id)) { const option = el("option", "", id + "（不在目录中；仅保留现有绑定）"); option.value = id; option.disabled = savedRemote()?.[key] !== id; control.append(option); }
      for (const item of values) { const option = el("option", "", item.name + " (" + item.id + ")"); option.value = item.id; option.disabled = !ready && savedRemote()?.[key] !== item.id; control.append(option); }
      control.value = draft[key];
    }
  }
  type ExecutionDraft = Pick<AgentDraft, "modelId" | "thinkingEffort" | "capabilityPacks" | "skills" | "qcaAgentId" | "qcaEnvironmentId">;
  const executionDraft = (value: AgentDraft): ExecutionDraft => structuredClone({ modelId: value.modelId, thinkingEffort: value.thinkingEffort, capabilityPacks: value.capabilityPacks, skills: value.skills, qcaAgentId: value.qcaAgentId, qcaEnvironmentId: value.qcaEnvironmentId });
  let localDraft = executionDraft(draft.kind === "local" ? draft : state.original?.kind === "local" ? state.original : emptyAgentDraft());
  let a2aStash: Pick<AgentDraft, "a2aCardUrl" | "a2aAuth" | "a2aSkills"> = { a2aCardUrl: "", a2aAuth: "none", a2aSkills: [] };
  const remoteDrafts: Record<"qca" | "a2a", ExecutionDraft> = {
    qca: draft.kind === "qca" ? executionDraft(draft) : { modelId: "qca:remote", thinkingEffort: null, capabilityPacks: ["coding"], skills: [], qcaAgentId: "", qcaEnvironmentId: "" },
    a2a: draft.kind === "a2a" ? executionDraft(draft) : { modelId: "a2a:remote", thinkingEffort: null, capabilityPacks: ["assistant"], skills: [], qcaAgentId: "", qcaEnvironmentId: "" },
  };
  kind.addEventListener("change", () => {
    const next = kind.value === "qca" ? "qca" : kind.value === "a2a" ? "a2a" : "local";
    if (next === draft.kind) return;
    if (next === "qca" && !qcaReady(catalog) && !savedRemote()) { kind.value = draft.kind; return; }
    if (draft.kind === "local") localDraft = executionDraft(draft); else remoteDrafts[draft.kind] = executionDraft(draft);
    if (draft.kind === "a2a") a2aStash = { a2aCardUrl: draft.a2aCardUrl, a2aAuth: draft.a2aAuth, a2aSkills: draft.a2aSkills };
    change({ kind: next, ...(next === "local" ? {} : { a2aPublished: false }), ...(next === "a2a" ? a2aStash : { a2aCardUrl: "", a2aAuth: "none" as const, a2aSkills: [] }), ...(next === "local" ? localDraft : remoteDrafts[next]), ...(next === "local" && draft.pendingSkills ? { skills: selectionValue(draft.pendingSkills).skills } : {}) });
    conversion.textContent = next === "a2a" ? "已切换为外部 A2A Agent：使用远端模型 a2a:remote，仅通过 agent_call 被调用，不使用本地技能、思考强度，也不能接待会话。填写 Agent Card 地址后保存；返回本地会恢复本地草稿。" : "已切换执行模型与能力：QCA 使用远端模型 qca:remote、仅编程能力，不使用本地思考强度或技能；返回本地会恢复本地草稿。不会自动授权或运行；公开范围等其他配置保持不变，QCA 不能接待会话，保存前请明确检查。";
    renderRemote(); renderCapabilities(); renderPublish(); refreshModels(); renderSkills();
    if (activeSection === "resources") { void loadSkills(); void loadKbs(); }
  });
  const capabilityTitle = el("h3", "", "基础能力");
  const qcaReload = button("重新读取 QCA 目录", actions.reloadModels, "button small");
  basic.append(field("Agent 名称", name, "最多 120 个字符。"), field("执行位置", kind, "支持本地、QCA 与外部 A2A。新 QCA 选择必须来自就绪目录；已有归档标识可明确保留。"), readiness, qcaReload, remote, a2a, conversion, capabilityTitle);
  const capabilities = el("div", "agent-capability-checks");
  for (const [capability, label] of [["assistant", "问答与协作"], ["coding", "编程任务"], ["exec", "执行任务"]] as const) capabilities.append(check("field-capability-" + capability, label, draft.capabilityPacks.includes(capability), checked => {
    if (draft.kind === "local") change({ capabilityPacks: checked ? [...draft.capabilityPacks.filter(value => value !== capability), capability] : draft.capabilityPacks.filter(value => value !== capability) });
  }));
  function renderCapabilities() { for (const control of capabilities.querySelectorAll("input")) { control.disabled = draft.kind !== "local"; control.checked = draft.capabilityPacks.includes(control.id.slice("field-capability-".length) as AgentDraft["capabilityPacks"][number]); } }
  const capabilityNote = note("能力不等于授权；具体仓库、网络和投递权限仍由会话与宿主控制。已有 QCA 记录的模型与能力原值保留，编辑其他字段不会隐式升级。"); basic.append(capabilities, capabilityNote);
  const publishRow = check("field-a2aPublished", "对外发布（A2A）", draft.a2aPublished === true, checked => { if (draft.kind === "local") change({ a2aPublished: checked }); });
  const publishHint = note("", "hint");
  function renderPublish() {
    const control = publishRow.querySelector("input")!;
    control.disabled = draft.kind !== "local"; control.checked = draft.kind === "local" && draft.a2aPublished === true;
    publishHint.textContent = draft.kind !== "local" ? "仅本地 Agent 可以对外发布；QCA 与外部 A2A Agent 不可发布。"
      : draft.a2aPublished ? "发布后，持有 A2A Key 且获准使用该 Agent 的外部 A2A 调用方可通过 /a2a/agents/<agentId>/.well-known/agent-card.json 发现并调用它。" : "未发布的 Agent 不会出现在 A2A 服务中。";
  }
  renderPublish(); basic.append(publishRow, publishHint);
  function modelChoices(): Array<[string, string]> {
    const choices: Array<[string, string]> = [["", "请选择模型"]];
    if (draft.modelId && !catalog.options.some(option => option.id === draft.modelId)) choices.push([draft.modelId, draft.modelId + "（当前模型，目录未返回）"]);
    choices.push(...catalog.options.map(option => [option.id, option.label] as [string, string]));
    return choices;
  }
  const model = select("field-modelId", modelChoices(), draft.modelId); model.required = true;
  const manualModel = input("field-modelId-manual", draft.modelId);
  const manualField = field("手动填写模型标识", manualModel, "目录为空或不可用时，可明确填写 provider:model 标识；不会自动选择或调用模型。");
  const effortHost = el("div");
  function renderEffort(message = "") {
    effortHost.replaceChildren();
    const supported: Effort[] = draft.kind === "local" ? ["auto", ...(catalog.efforts[draft.modelId] ?? []).filter(value => value !== "auto")] : [];
    const unsupported = draft.thinkingEffort !== null && !supported.includes(draft.thinkingEffort);
    const effort = select("field-thinkingEffort", [["", "使用模型默认"], ...supported.map(value => [value, value === "auto" ? "自动（Runtime 每轮选择）" : value] as [string, string])], unsupported ? "" : draft.thinkingEffort ?? "");
    effort.disabled = draft.kind !== "local" || unsupported;
    effort.addEventListener("change", () => { const value = supported.find(item => item === effort.value) ?? null; change({ thinkingEffort: value }); });
    effortHost.append(field("思考强度", effort, draft.kind !== "local" ? "远端 Agent 不使用本地思考强度。" : "自动由 Runtime 根据任务和每轮进展选择；固定强度按模型目录提供。默认值交由模型决定。"));
    if (unsupported) effortHost.append(note(`目录未确认当前强度 ${draft.thinkingEffort}；保存其他字段会保留原值。可显式清除并使用模型默认。`, "hint warning"), button("清除当前思考强度", () => { change({ thinkingEffort: null }); renderEffort("已清除当前思考强度，使用模型默认。"); }, "button small"));
    if (message) effortHost.append(note(message, "hint warning"));
  }
  function selectModel(value: string) {
    if (draft.kind !== "local") return;
    const supported = catalog.efforts[value] ?? [];
    const clear = draft.thinkingEffort !== null && draft.thinkingEffort !== "auto" && !supported.includes(draft.thinkingEffort);
    change({ modelId: value, ...(clear ? { thinkingEffort: null } : {}) });
    refreshModels(); renderEffort(clear ? "新模型未支持原思考强度，已清除并使用模型默认；保存前请确认。" : "");
  }
  model.addEventListener("change", () => selectModel(model.value));
  manualModel.addEventListener("input", () => selectModel(manualModel.value));
  const catalogNote = note("", "hint warning");
  function updateCatalogNote() {
    catalogNote.textContent = modelMessage || catalog.modelMessage || (!catalog.options.length ? "模型目录为空。可手动填写模型标识，或到设置配置模型后重新读取；不会自动选择模型。" : "");
    catalogNote.hidden = draft.kind !== "local" || !catalogNote.textContent;
    manualField.hidden = draft.kind !== "local" || (!!catalog.options.length && !modelMessage && !catalog.modelMessage && catalog.options.some(option => option.id === draft.modelId));
    manualModel.disabled = draft.kind !== "local"; model.disabled = draft.kind !== "local";
  }
  function refreshModels() {
    model.replaceChildren();
    for (const [value, label] of modelChoices()) { const option = el("option", "", label); option.value = value; model.append(option); }
    model.value = draft.modelId; manualModel.value = draft.modelId; updateCatalogNote(); renderEffort();
  }
  models.append(field("使用的模型", model), manualField, effortHost, catalogNote);
  models.append(button("重新读取模型目录", actions.reloadModels, "button small"), note("模型凭据在设置中统一管理。QCA 使用远端模型，不需要本地模型。保存不会调用模型。"));
  const instruction = el("textarea", "instructions-input"); instruction.id = "field-instructions"; instruction.name = "instructions"; instruction.value = draft.instructions; instruction.maxLength = 64000; instruction.required = initial.objectId !== null; instruction.rows = actions.compact ? 5 : 18;
  instruction.addEventListener("input", () => change({ instructions: instruction.value }));
  const resetInstructions = button("恢复内置指令", () => { void resetInstructionDraft(); }, "button small");
  let resetPending = false;
  async function resetInstructionDraft() {
    if (resetPending || fields.disabled) return;
    const before = draft.instructions, objectId = state.objectId, original = JSON.stringify(state.original);
    resetPending = true; resetInstructions.disabled = true;
    try {
      const confirmed = !before.trim() || before === BUILTIN_AGENT_INSTRUCTIONS || (actions.confirmInstructionReset
        ? await actions.confirmInstructionReset()
        : typeof window.confirm === "function" && window.confirm("恢复内置指令会替换当前文本，仅修改草稿，不会保存。确认替换？"));
      if (!confirmed || !node.isConnected || fields.disabled || state.objectId !== objectId || JSON.stringify(state.original) !== original || draft.instructions !== before) return;
      instruction.value = BUILTIN_AGENT_INSTRUCTIONS; change({ instructions: BUILTIN_AGENT_INSTRUCTIONS });
    } finally { resetPending = false; resetInstructions.disabled = false; }
  }
  instructions.append(field("Agent 指令", instruction, initial.objectId ? "编辑时指令不能为空。纯文本内容不会作为 HTML 执行。" : "创建时留空使用服务器默认指令。最多 64000 个字符。"), resetInstructions, note("恢复只更新当前草稿；替换已有文本前会请求确认，仍需点击保存配置。"));
  const knowledge = el("textarea"); knowledge.id = "field-knowloomKbs"; knowledge.value = draft.knowloomKbs.join("\n"); knowledge.rows = 5;
  knowledge.addEventListener("input", () => change({ knowloomKbs: knowledge.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) }));
  const knowledgeHost = el("div"), knowledgeNote = note("", "hint warning");
  knowledge.hidden = true;
  knowledgeHost.append(el("h3", "", "知识库"), knowledge, knowledgeNote);
  const refreshKbs = button("刷新知识库", () => { kbLoaded = false; void loadKbs(); }, "button small");
  knowledgeHost.append(refreshKbs);
  let kbPicker: KbPicker | null = null, kbLoaded = false;
  const mcpHost = el("div"), mcpNote = note("", "hint warning"), mcpList = el("div", "check-grid");
  mcpHost.append(el("h3", "", "MCP 服务"), mcpNote, mcpList);
  mcpHost.hidden = !actions.mcp;
  let mcpRows: McpAvailable[] | null = null, mcpLoaded = false;
  const mcpBoxes = new Map<string, HTMLInputElement>();
  function renderMcp() {
    mcpList.replaceChildren(); mcpBoxes.clear();
    if (mcpRows === null) return;
    const selected = draft.mcpServers ?? [];
    const rows: McpAvailable[] = [...mcpRows, ...selected.filter(id => !mcpRows!.some(r => r.serverId === id)).map(id => ({ serverId: id, label: id + "（已不可用）", readOnly: true, credentialConfigured: true }))];
    if (!rows.length) { mcpList.append(note("暂无可用的 MCP 服务。可在「MCP 服务」中添加。")); return; }
    for (const row of rows) {
      const item = check("field-mcp-" + row.serverId, row.label, selected.includes(row.serverId), on => {
        const next = new Set(draft.mcpServers ?? []);
        if (on) next.add(row.serverId); else next.delete(row.serverId);
        change({ mcpServers: [...next] });
      });
      const box = item.querySelector("input") as HTMLInputElement; box.disabled = fields.disabled; mcpBoxes.set(row.serverId, box);
      item.append(el("span", "tag", row.readOnly ? "只读" : "可写"));
      if (!row.credentialConfigured) item.append(el("span", "hint warning", "凭证未配置，调用将失败"));
      mcpList.append(item);
    }
  }
  async function loadMcp() {
    const ctx = actions.mcp;
    if (!ctx || mcpLoaded || disposed || !node.isConnected) return;
    mcpLoaded = true;
    try {
      ctx.guard(); const payload = await ctx.request("/mcp/available"); ctx.guard();
      if (disposed || !ctx.isCurrent()) return;
      mcpRows = parseAvailable(payload); mcpNote.textContent = ""; renderMcp();
    } catch { if (!disposed && ctx.isCurrent()) { mcpLoaded = false; mcpNote.textContent = "MCP 服务列表读取失败；已有绑定已保留。"; } }
  }
  async function loadKbs() {
    void loadMcp();
    const ctx = actions.kbs;
    if (!ctx || kbLoaded || disposed || !node.isConnected) return;
    kbLoaded = true; refreshKbs.disabled = true;
    try {
      ctx.guard(); const payload = await ctx.request("/knowledge/visible"); const rows = parseVisibleKbs(payload); ctx.guard();
      const awaitedSourcesUnavailable = (payload as { sources?: Array<{ available: boolean }> }).sources?.some(source => !source.available) ?? false;
      if (disposed || !ctx.isCurrent()) return;
      if (!rows) throw new Error("invalid");
      const created = createKbPicker(rows, draft.knowloomKbs, refs => change({ knowloomKbs: refs }));
      created.setBusy(fields.disabled); kbPicker = created;
      knowledgeHost.replaceChildren(el("h3", "", "知识库"), refreshKbs, created.node, knowledgeNote);
      knowledgeNote.textContent = (awaitedSourcesUnavailable ? "部分知识来源暂不可用；已选知识库仍保留。" : "");
    } catch { if (!disposed && ctx.isCurrent()) { kbLoaded = false; knowledgeNote.textContent = "知识库列表读取失败；已有绑定已保留，请点击刷新知识库重试。"; } }
    finally { if (!disposed && ctx.isCurrent()) refreshKbs.disabled = fields.disabled; }
  }
  resources.append(knowledgeHost, mcpHost);
  if (!actions.compact) resources.append(el("h3", "", "已绑定技能"));
  const skills = el("div"), skillMessage = note("", "hint warning");
  let picker: SkillPicker | null = null, loadedPicker: SkillPicker | null = null, pickerBusy = false;
  function disposePicker() { picker?.dispose(); picker = null; loadedPicker = null; }
  function renderSkills() {
    disposePicker(); skills.replaceChildren(); skillMessage.textContent = "";
    if (draft.kind !== "local") {
      skills.append(note("远端 Agent 不使用本地技能，远端技能由平台管理。"));
      if (draft.pendingSkills) skills.append(note("本地技能草稿已保留；切回本地后可继续配置。保存 QCA 前须先处理该草稿。", "hint warning"));
      return;
    }
    if (!state.objectId || state.original?.kind !== "local") {
      const prompt = state.objectId ? "先保存切换为本地，再选择技能。" : "先保存创建，再选择技能。";
      skills.append(note(prompt + "保存后会留在这里继续配置，不会运行 Agent。"), button("保存并继续配置", () => { switchSection("resources"); requestSave(); }, "button primary")); return;
    }
    if (!actions.skills) {
      for (const skill of draft.skills) skills.append(note(skill.name + " · " + skill.digest, "mono"));
      return;
    }
    const ctx = actions.skills, objectId = state.objectId, revision = state.revision;
    const current = () => !disposed && node.isConnected && ctx.isCurrent() && state.objectId === objectId && state.revision === revision && draft.kind === "local";
    const baseline = state.original?.skills ?? [];
    const created = createSkillTablePicker({ ...ctx, isCurrent: current }, {
      agentId: objectId, selected: baseline, ...(draft.pendingSkills ? { initialDraft: draft.pendingSkills } : {}),
      onChange(selection, next) {
        if (!current() || picker !== created || fields.disabled) return;
        // Loading and busy notifications are not edits. Keep provenance/status
        // only once a real selection differs from the saved baseline.
        const pendingSkills = next.dirty ? selection : undefined;
        if (JSON.stringify(pendingSkills) === JSON.stringify(draft.pendingSkills)) return;
        change({ skills: pendingSkills ? selectionValue(selection).skills : structuredClone(baseline), pendingSkills });
      },
    });
    picker = created; pickerBusy = fields.disabled; picker.setBusy(pickerBusy);
    skills.append(skillMessage, picker.node, note("名称与摘要固定保留；勾选只修改草稿，顶部保存配置时统一应用。"));
  }
  async function loadSkills() {
    const ctx = actions.skills, target = picker;
    if (!ctx || !target || disposed || !node.isConnected || fields.disabled || loadedPicker === target) return;
    const objectId = state.objectId, revision = state.revision;
    const current = () => !disposed && node.isConnected && ctx.isCurrent() && picker === target && state.objectId === objectId && state.revision === revision;
    loadedPicker = target;
    const metadata = (async () => {
      try {
        ctx.guard(); const payload = await ctx.request("/agents/" + encodeURIComponent(objectId!) + "/skills");
        if (!current()) return;
        target.updateInstalled(parseCatalog(payload).skills);
      } catch { if (current()) skillMessage.textContent = "已安装技能读取失败；固定快照与选择草稿仍保留，保存时会重新检查安装版本。"; }
    })();
    // The picker must be connected before any read is started.
    await Promise.all([metadata, target.load()]);
  }
  if (actions.compact) {
    const skillFold = el("details", "agent-skills-fold");
    skillFold.append(el("summary", "", "技能 · " + draft.skills.length + " 个已绑定"), skills); resources.append(skillFold);
  } else resources.append(skills);
  resources.append(check("field-discloseKnowledgeSources", "展示知识来源", draft.discloseKnowledgeSources, value => change({ discloseKnowledgeSources: value })), note("允许引用文档名与行号；机器路径、帐号目录、知识库标识与快照编号始终隐藏。"), check("field-discloseCodePaths", "展示代码路径", draft.discloseCodePaths, value => change({ discloseCodePaths: value })), note("只允许显示本轮引用的静态或联邦知识正文中的路径，不披露机器、系统或私有根目录；Runtime、工具、工作区和动态记忆产生的路径仍隐藏。"));
  for (const key of limitKeys) {
    const control = input("field-" + key, draft.limits[key] === null ? "" : String(draft.limits[key]), "number"); control.min = "1"; control.step = "1";
    control.addEventListener("input", () => {
      const parsed = control.value === "" ? null : Number(control.value);
      // An incomplete native number (e.g. '-') has an empty value but is not
      // an intentional blank limit. Keep it invalid and JSON-dirty.
      const value = control.validity.badInput || (parsed !== null && !Number.isFinite(parsed)) ? -1 : parsed;
      change({ limits: { ...draft.limits, [key]: value } });
    });
    limits.append(field(limitLabels[key], control, key === "maxTaskRuntimeSeconds" ? "正整数；留空不设整轮执行时限。单次工具仍按各自超时设置执行。" : "正整数，留空继承默认限制。"));
  }
  const execution = select("field-codingExecutionMode", [["background", "后台任务"], ["foreground", "前台执行"]], draft.codingExecutionMode);
  execution.addEventListener("change", () => change({ codingExecutionMode: execution.value === "foreground" ? "foreground" : "background" }));
  const access = select("field-pzoneAccess", [["off", "仅自己可调用"], ["registered", "已登录用户可调用"], ["public", "匿名访客也可调用"]], draft.pzoneAccess);
  access.addEventListener("change", () => change({ pzoneAccess: access.value === "public" ? "public" : access.value === "registered" ? "registered" : "off" }));
  const dream = input("field-dreamTime", draft.dreamTime ?? "", "time"); dream.addEventListener("input", () => change({ dreamTime: dream.value || null }));
  limits.append(field("编程执行方式", execution), field("聊天访问范围", access, "仅自己：所有者仍可调用；已登录用户：其他注册用户可创建并调用单聊；匿名访客：无需登录也可创建并调用单聊。均消耗所有者的模型额度。共享单聊不提供文件、命令、项目或仓库、知识库、MCP 和后台任务能力。开放匿名调用须再次确认；QCA 不能接待会话。"), field("经验整理默认时间", dream, "HH:mm，可留空；不是定时运行 Agent。"));
  // Read-only: where this Agent is used. Teams are edited on their own page, so these are plain hash links.
  const teamLine = el("div", "field"), teamCtx = a2aRequest();
  teamLine.append(el("span", "field-label", "所属团队"));
  const teamList = el("span", "hint", teamCtx && state.objectId ? "读取中…" : "保存后显示");
  teamLine.append(teamList); limits.append(teamLine);
  if (teamCtx && state.objectId) {
    const agentId = state.objectId;
    void (async () => {
      try {
        teamCtx.guard();
        const found = teamsOfAgent(await loadTeams(teamCtx.request), agentId);
        if (disposed || !teamCtx.isCurrent()) return;
        teamList.replaceChildren();
        if (!found.length) { teamList.textContent = "未加入任何团队"; return; }
        found.forEach((item, index) => {
          const anchor = el("a", "", item.team.name + "（" + item.role + "）"); anchor.setAttribute("href", "#teams/" + encodeURIComponent(item.team.teamId));
          if (index) teamList.append(document.createTextNode("、"));
          teamList.append(anchor);
        });
      } catch { if (!disposed) teamList.textContent = "团队信息读取失败"; }
    })();
  }
  const wsTable = el("table", "agents-table fluid workspace-dirs"), wsHost = tableScroll(wsTable), wsHint = note("", "hint"), wsError = note("", "hint warning");
  const wsPath = input("field-workspace-path", ""); wsPath.placeholder = "绝对路径，例如 /…/projects/repo"; wsPath.maxLength = 1024; wsPath.autocomplete = "off";
  let wsKey = "";
  const wsStatus = () => actions.workspaceStatus?.();
  function setDirectories(next: WorkspaceDirectory[]) { change({ workspaceDirectories: next }); }
  function renderWorkspaces(force = false) {
    const list = draft.workspaceDirectories ?? [], status = wsStatus();
    const key = JSON.stringify([list, status]);
    if (!force && key === wsKey) return; wsKey = key;
    const focusId = (document.activeElement as HTMLElement | null)?.id ?? "";
    const head = el("tr"); for (const label of ["目录", "访问", "默认", "操作"]) { const th = el("th", "", label); th.setAttribute("scope", "col"); head.append(th); }
    const thead = el("thead"); thead.append(head); const tbody = el("tbody");
    list.forEach((entry, index) => {
      const row = el("tr"), label = el("td");
      if (entry.kind === "home") {
        const resolved = status?.directories.find(item => item.kind === "home");
        label.append(el("span", "", "默认工作目录（自动创建）"));
        if (resolved) label.append(el("span", "agent-sub mono", resolved.path));
      } else label.append(el("span", "mono", entry.path));
      const access = select("workspace-access-" + index, [["read_write", "读写"], ["read_only", "只读"]], entry.access);
      access.setAttribute("aria-label", "访问权限");
      access.addEventListener("change", () => { if (access.value === "read_write" || access.value === "read_only") setDirectories(list.map((item, i) => i === index ? { ...item, access: access.value as WorkspaceDirectory["access"] } : item)); });
      const radio = input("workspace-default-" + index, "", "radio"); radio.name = "field-workspace-default"; radio.checked = entry.isDefault; radio.setAttribute("aria-label", "设为默认");
      radio.addEventListener("change", () => { if (radio.checked) setDirectories(list.map((item, i) => ({ ...item, isDefault: i === index }))); });
      const actionsCell = el("td");
      if (entry.kind === "path") actionsCell.append(button("删除", () => {
        const rest = list.filter((_, i) => i !== index);
        setDirectories(entry.isDefault ? rest.map(item => ({ ...item, isDefault: item.kind === "home" })) : rest);
      }, "button small"));
      const accessCell = el("td"), defaultCell = el("td"); accessCell.append(access); defaultCell.append(radio);
      row.append(label, accessCell, defaultCell, actionsCell); tbody.append(row);
    });
    wsTable.replaceChildren(thead, tbody);
    wsHint.textContent = status ? "沙箱：" + sandboxLabel(status.sandbox) + " · " + status.reason : "";
    wsHint.hidden = !status;
    if (focusId) { wsTable.querySelector<HTMLElement>("#" + focusId)?.focus(); }
  }
  function addWorkspace() {
    const path = wsPath.value.trim().replace(/\/+$/u, "");
    if (!validWorkspacePath(path)) { wsError.textContent = "请输入不含 .. 的绝对路径。"; wsError.hidden = false; return; }
    if ((draft.workspaceDirectories ?? []).some(item => item.kind === "path" && item.path === path)) { wsError.textContent = "该目录已在列表中。"; wsError.hidden = false; return; }
    if ((draft.workspaceDirectories ?? []).length >= 16) { wsError.textContent = "工作目录最多 16 个。"; wsError.hidden = false; return; }
    wsError.hidden = true; wsPath.value = "";
    setDirectories([...(draft.workspaceDirectories ?? []), { kind: "path", path, access: "read_write", isDefault: false }]);
  }
  wsError.hidden = true;
  wsPath.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); addWorkspace(); } });
  workspaces.append(note("每个 Agent 默认有一个自动创建的读写工作目录，可再添加其他目录并指定访问权限与默认目录；不存在的目录会自动创建。"), wsHost, wsHint, field("添加目录", wsPath, "绝对路径，不得包含 ..。"), wsError, button("添加目录", addWorkspace, "button small"));
  renderWorkspaces(true);
  renderRemote(); renderCapabilities(); refreshModels(); renderSkills(); switchSection(activeSection);
  const bindingLock = el("fieldset", "agent-binding-lock"), bindingHint = note("", "hint");
  if (actions.compact) {
    nav.hidden = true;
    const basicRows = Array.from(basic.children);
    const portraitLine = el("div", "agent-avatar-line"); portraitLine.append(portrait.parentNode!, portraitPreview);
    basic.replaceChildren(basicRows[0]!, portraitLine, ...basicRows.slice(1));
    // Capabilities sit with knowledge and skills as one "能力范围" card, so basic info and model stay balanced.
    resources.querySelector("h2")!.textContent = "能力范围";
    resources.prepend(resources.querySelector("h2")!, capabilities, capabilityNote);
    capabilityTitle.remove();
    // The reload is a header action in the desk, not a row of its own above the form.
    tools.prepend(reload);
    // 能力说明 is what members and teams read about this Agent, so it sits with the basics; the other profile fields stay folded.
    if (introRow) basic.append(introRow);
    const common = el("div", "agent-common-grid");
    for (const key of ["basic", "model", "resources", "workspaces"]) {
      const section = sectionNodes.get(key)!; section.hidden = false; common.append(section);
    }
    const folds = el("div", "agent-config-folds");
    for (const [key, label] of [["profile", "服务介绍"], ["instructions", "指令"], ["limits", "高级设置"]] as const) {
      const fold = el("details"), summary = el("summary", "", label), section = sectionNodes.get(key)!;
      section.hidden = false; fold.append(summary, section); folds.append(fold);
    }
    contents.replaceChildren(common, folds);
    if (actions.bindings) { bindingLock.append(actions.bindings.node); }
    else contents.prepend(note("保存 Agent 后，即可在这里绑定会话和代码仓库。"));
  }
  fields.append(contents); form.append(notices, fields); layout.append(nav, ...(actions.compact && actions.bindings ? [bindingHint, bindingLock] : []), form); node.append(header, layout, note("跨分类保留同一份草稿，顶部统一保存。配置修改不会触发运行或测试发送。", "page-foot"));
  const syncBindingState = () => {
    if (!actions.compact || disposed || !node.isConnected) return;
    const held = !!actions.bindings && (actions.bindings.isDirty() || actions.bindings.isBusy());
    fields.disabled = state.status === "saving" || externalBusy || held;
    reload.disabled = externalBusy || held || state.status === "saving";
    save.disabled = fields.disabled || !!selectionError() || (state.objectId !== null && !state.dirty);
    bindingLock.disabled = state.status === "saving" || externalBusy || state.dirty;
    if (held) bindingHint.textContent = "请先保存或取消当前会话配置，再修改 Agent。";
    else bindingHint.textContent = state.dirty ? "Agent 有未保存修改；先保存配置，再修改会话绑定。" : "会话绑定单独保存；模型、能力和知识库使用顶部「保存配置」。";
  };
  bindingLock.addEventListener("input", syncBindingState); bindingLock.addEventListener("change", syncBindingState);
  const bindingTimer = actions.bindings ? setInterval(syncBindingState, 250) : null;
  return {
    node,
    section: () => activeSection,
    load: async () => { if (actions.compact || activeSection === "resources") await Promise.all([loadSkills(), loadKbs()]); },
    dispose() { disposed = true; if (bindingTimer !== null) clearInterval(bindingTimer); disposePicker(); },
    updateModels(next: ModelChoices, message: string) {
      catalog = next; modelMessage = message;
      refreshModels(); renderRemote();
      save.disabled = fields.disabled || !!selectionError() || (state.objectId !== null && !state.dirty);
      const text = state.error || selectionError() || ""; error.textContent = text; error.hidden = !text;
    },
    update(next: EditorView<AgentDraft>, busy = false) {
      if (disposed) return;
      const changedIdentity = state.objectId !== next.objectId || state.revision !== next.revision;
      state = next; externalBusy = busy;
      // Input events update chrome only: never replace a focused form control.
      if (next.draft) draft = structuredClone(next.draft);
      const saving = next.status === "saving" || busy;
      fields.disabled = saving;
      if (actions.compact) {
        bindingLock.disabled = saving || next.dirty;
        bindingHint.textContent = next.dirty ? "Agent 有未保存修改；先保存配置，再修改会话绑定。" : "会话绑定单独保存；模型、能力和知识库使用顶部「保存配置」。";
      }
      save.disabled = saving || !!selectionError() || (next.objectId !== null && !next.dirty); back.disabled = saving; cancel.disabled = saving || (!!actions.compact && !next.dirty); reload.disabled = saving;
      if (changedIdentity) {
        const profile = draft.serviceProfile ?? emptyServiceProfile(); portrait.value = profile.portrait;
        for (const [key, control] of profileControls) control.value = profile[key]; renderPortrait();
        renderSkills(); if (activeSection === "resources") { void loadSkills(); void loadKbs(); } }
      renderWorkspaces();
      if (mcpRows !== null) for (const [id, box] of mcpBoxes) { box.checked = (draft.mcpServers ?? []).includes(id); box.disabled = saving; }
      if (kbPicker) { if (JSON.stringify(kbPicker.selected()) !== JSON.stringify(draft.knowloomKbs)) kbPicker.setSelected(draft.knowloomKbs); kbPicker.setBusy(saving); }
      if (picker && pickerBusy !== saving) { pickerBusy = saving; picker.setBusy(saving); }
      for (const control of navButtons.values()) control.disabled = saving;
      revision.textContent = next.objectId ? `${next.objectId} · 基于 v${next.revision}` : "新配置 · 尚未创建";
      revisionPill.textContent = next.objectId ? "v" + next.revision : "新建";
      saveState.textContent = saving ? "正在保存…" : next.dirty ? "有未保存更改" : "配置已同步";
      const message = next.error || selectionError() || ""; error.textContent = message; error.hidden = !message;
      title.textContent = next.objectId ? (actions.compact ? "" : "完整配置 · ") + (next.draft?.displayName || "Agent") : "创建 Agent";
    },
  };
}
