import { servicePortrait } from "./service-profile.ts";
import { parseAgentRecord, renderAgentRecord } from "./record.ts";
import { createAttentionPanel } from "./attention.ts";
import { featureOn } from "../../core/features.ts";
import type { EditorView } from "../../core/editor.ts";
import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { conflictBar, describeError, errorBar, foldSection, statusBadge } from "../../ui/index.ts";
import { advancedChangedCount, changedAgentFields, changedFieldLabels, emptyAgentDraft, emptyServiceProfile, parseListText, serviceProfileCardLimits, serviceProfileLimits, limitKeys, qcaReady, sandboxHint, validWorkspacePath, validateAgentSelection, validateAgentSkills, validateKnowledgeSelection, workspaceLabel, type Effort, type AgentDraft, type AgentRecord, type ModelChoices, type WorkspaceDirectory } from "./model.ts";
import { createStudioLayout, type StudioLayout } from "./studio.ts";
import { type SkillPickerContext } from "../extensions/skill-picker.ts";
import { sameRefs } from "../extensions/model.ts";
import { createSkillEffectiveView, type SkillEffectiveView } from "../skills/effective-view.ts";
import { createKbPicker, mergeVisibleCatalog, parseVisibleCatalog, staleVisibleCatalog, type KbPicker, type VisibleCatalog } from "../../ui/kb-picker.ts";
import { parseAvailable, parseServers, type McpAvailable, type McpServer } from "../mcp/model.ts";
import { statusView } from "../mcp/detail.ts";
import { selectionValue } from "../extensions/picker-model.ts";
import { loadTeams, teamsOfAgent } from "../teams/model.ts";
import { BUILTIN_AGENT_INSTRUCTIONS } from "voxloom:agent-instructions";
import type { StatusKind } from "../../ui/index.ts";

export { createAgentList, type ListFilters } from "./list.ts";

const sections = [["basic", "基本与模型"], ["instructions", "指令"], ["capabilities", "能力"], ["workspaces", "工作目录"], ["intro", "介绍"], ["record", "协作记录"], ["attention", "通知节奏"], ["advanced", "高级"]] as const;
const limitLabels: Record<typeof limitKeys[number], string> = { maxConcurrentTasks: "并发任务数", maxChildAgentsPerTask: "每任务子 Agent 数", maxTaskRuntimeSeconds: "单任务执行上限（秒）", maxChildRuntimeSeconds: "子 Agent 执行上限（秒）", maxToolCallsPerTask: "每任务工具调用次数" };
const CJK = /[㐀-鿿]/u;
export interface AgentEditorActions {
  /** R9: the platform operator edits the platform-only options (执行位置, QCA/A2A, 发布, 聊天访问范围, 介绍…); a participant's Agent is a local one. */
  operator?: boolean;
  /** Resolved directories and write decision of the saved Agent (not part of the draft). */
  workspaceStatus?(): AgentRecord["workspaceStatus"];
  change(draft: AgentDraft, options?: { preserveFeedback?: boolean }): void; save(): void; back(): void; reload(): void; reloadModels(): void;
  confirmInstructionReset?(): Promise<boolean>;
  skills?: SkillPickerContext;
  /** 「去管理」 in the Skill summary: open the Skill page. */
  manageSkills?(): void;
  /** 「去管理」 in the MCP summary; absent for audiences without the MCP page. */
  manageMcp?(): void;
  /** Scope for GET /knowledge/visible; without it the plain textarea is used. */
  kbs?: SkillPickerContext;
  /** The owner's 协作记录 section (GET /api/auth/v1/agents/:id/record); without it the section is not shown. */
  record?: SkillPickerContext & { openTask(taskId: string): void };
  /** The owner's 通知节奏 section (GET/PUT /api/auth/v1/agents/:id/attention); without it the section is not shown. */
  attention?: SkillPickerContext;
  /** Scope for GET /mcp/available; without it no MCP section is shown. */
  mcp?: SkillPickerContext;
  /** 「已用于 N 个会话 [管理会话]」; absent for the operator. count() is null while unknown. */
  sessions?: { count(): number | null; manage(): void };
  /** Jump to the 定时任务 tab (participants). */
  schedules?(): void;
  /** 试一试: home with this Agent preselected. Without it the button is disabled with a tooltip. */
  tryIt?(): void;
  openAssistant?(): void;
  /** 导出给 operator (participants only): opens the export drawer for the saved Agent. */
  exportToOperator?(): void;
  /** 历史 dropdown node owned by the host. */
  history?: HTMLElement;
  /** Enabled state of the saved Agent and the toggle; the confirmation lives in the host. */
  enabled?(): boolean | null;
  toggle?(): void;
}

export function createAgentEditor(initial: EditorView<AgentDraft>, catalog: ModelChoices, modelMessage: string, actions: AgentEditorActions, initialSection = "basic") {
  const node = el("section", "page editor-page vl-page va-page"); node.dataset.design = "v2";
  const operator = actions.operator === true;
  if (operator) node.dataset.layout = "studio";
  const header = el("header", "va-head");
  const identity = el("div", "va-title"); const titleLine = el("div", "title-line va-title-line");
  const title = el("h1", "", initial.objectId ? "" : "创建 Agent"); const revisionPill = el("span", "total-pill", initial.objectId ? "v" + initial.revision : "新建");
  const stateHost = el("span", "va-state"), modelLine = el("span", "muted va-model");
  const backButton = button("‹ Agents", actions.back, "button small text");
  const headerPortrait = el("span", "va-head-avatar");
  titleLine.append(backButton, ...(operator ? [headerPortrait] : []), title, revisionPill, stateHost, modelLine);
  const subLine = el("p", "va-sub"); const sessionText = el("span"), sessionManage = button("管理会话", () => actions.sessions?.manage(), "button small text");
  const schedulesLink = button("定时任务", () => actions.schedules?.(), "button small text"), toggleButton = button("停用 Agent", () => actions.toggle?.(), "button small text");
  subLine.append(sessionText, sessionManage, schedulesLink, ...(operator ? [] : [toggleButton]));
  identity.append(titleLine, subLine);
  const tools = el("div", "buttons va-tools"); const saveState = status();
  const tryButton = button("试一试", () => actions.tryIt?.());
  const assistantButton = button("配置助手", () => actions.openAssistant?.());
  const exportButton = button("导出给 operator", () => actions.exportToOperator?.());
  const cancel = button("取消修改", actions.reload); const save = button("保存配置", requestSave, "button primary");
  tools.append(saveState, ...(actions.history ? [actions.history] : []), tryButton, assistantButton, exportButton, cancel, save); header.append(identity, tools);
  const layout = el("div", operator ? "as-main" : "va-body"), nav = el("nav", "va-nav"), form = el("form", operator ? "editor-form as-form" : "editor-form va-scroll vl-scroll");
  nav.setAttribute("aria-label", "配置分类"); form.id = "agent-form";
  // Controller validation spans every section; native validation cannot focus a required control that is scrolled away.
  form.noValidate = true;
  form.addEventListener("submit", event => { event.preventDefault(); requestSave(); });
  const notices = el("div", "va-notices"), diffNote = note("", "hint"); diffNote.hidden = true;
  const fields = el("fieldset"); const contents = el("div", "form-panel va-sections");
  const sectionNodes = new Map<string, HTMLElement>(); const navButtons = new Map<string, HTMLButtonElement>();
  let draft = structuredClone(initial.draft!); let state = initial; let activeSection = sections.some(([id]) => id === initialSection) ? initialSection : "basic";
  let disposed = false, externalBusy = false, showDiff = false;
  let studio: StudioLayout | null = null;
  // Controls are built into logical groups once; the operator's studio panels and the
  // participant's stacked sections assemble the same groups differently.
  const group = () => el("div", "as-group-body");
  const G = { basic: group(), model: group(), platform: group(), instructions: group(), skills: group(), mcp: group(), knowledge: group(), workspaces: group(), intro: group(), card: group(), limits: group(), record: group(), attention: group() };
  function selectionIssue(): { message: string; section: string } | null {
    const skillError = validateAgentSkills(draft, !state.objectId);
    if (skillError) return { message: skillError, section: "capabilities" };
    const original = state.objectId ? state.original : null, confirmKbs = !!actions.kbs && !operator;
    const message = validateAgentSelection(draft, catalog, original, confirmKbs);
    if (!message) return null;
    return { message, section: validateKnowledgeSelection(draft, original, confirmKbs) ? "capabilities" : "model" };
  }
  function selectionError() { return selectionIssue()?.message ?? null; }
  function requestSave() {
    if (disposed || !node.isConnected || fields.disabled) return;
    const issue = selectionIssue();
    if (issue) { studio?.activate(issue.section); showMessage(issue.message); return; }
    actions.save();
  }
  function showMessage(message: string) {
    notices.replaceChildren();
    if (message) notices.append(errorBar({ message: CJK.test(message) ? message : describeError({ message }).message }));
  }
  function change(patch: Partial<AgentDraft>) {
    if (disposed || !node.isConnected || fields.disabled) return;
    draft = { ...draft, ...patch };
    const proof = currentKnowledgeConfirmation(draft);
    if (proof) draft.knowledgeConfirmation = proof; else delete draft.knowledgeConfirmation;
    if (draft.pendingSkills === undefined) delete draft.pendingSkills;
    actions.change(draft); save.disabled = state.status === "conflict" || fields.disabled || !!selectionError() || (state.objectId !== null && !state.dirty);
    refreshChrome();
  }
  function refreshChrome() {
    if (!studio) { introFold?.refresh(); cardFold?.refresh(); advancedFold?.refresh(); return; }
    studio.setDirty(changedAgentFields(draft, state.original));
    const selected = draft.mcpServers ?? [], rows = mcpRows;
    const total = rows === null ? null : rows.length + selected.filter(id => !rows.some(row => row.serverId === id)).length;
    studio.setCounts({ skills: draft.skills.length, mcp: total === null ? "…" : `${selected.length}/${total}`, kbs: draft.knowloomKbs.length });
    studio.setRevision(state.objectId === null ? null : state.revision);
    const filled = [...introSummary(), ...cardSummary()];
    studio.setSummary("intro", filled.length ? "已填 " + filled.join("、") : "未填写");
    studio.setSummary("limits", `非默认 ${advancedChangedCount(operator ? draft : { ...draft, pzoneAccess: "off" })} 项`);
  }
  function switchSection(id: string) {
    if (studio) { studio.activate(id === "advanced" ? "limits" : id); return; }
    activeSection = id;
    for (const [key, control] of navButtons) { control.className = key === id ? "active" : ""; control.setAttribute("aria-current", key === id ? "true" : "false"); }
    sectionNodes.get(id)?.scrollIntoView?.({ block: "start" });
  }
  if (!operator) for (const [id, label] of sections) {
    const section = el("section", "config-section va-section"); section.id = "section-" + id; section.append(el("h2", "", label)); sectionNodes.set(id, section);
    // R9: 介绍 (the service profile) is edited by the platform operator only.
    if (id === "intro" && actions.operator !== true) { section.hidden = true; continue; }
    if (id === "record" && (!actions.record || !initial.objectId)) { section.hidden = true; continue; }
    if (id === "attention" && (!actions.attention || !initial.objectId)) { section.hidden = true; continue; }
    const control = button(label, () => switchSection(id), ""); nav.append(control); navButtons.set(id, control); contents.append(section);
  }
  const basic = sectionNodes.get("basic"), advanced = sectionNodes.get("advanced");
  let recordLoaded = false;
  async function loadRecord() {
    const ctx = actions.record, agentId = state.objectId;
    if (!ctx || !agentId || recordLoaded || disposed || !node.isConnected) return;
    recordLoaded = true;
    const body = el("div"); body.append(note("正在读取协作记录…")); G.record.replaceChildren(body);
    try {
      ctx.guard(); const payload = await ctx.request(`/api/auth/v1/agents/${encodeURIComponent(agentId)}/record`); ctx.guard();
      if (disposed || !ctx.isCurrent()) return;
      G.record.replaceChildren(renderAgentRecord(parseAgentRecord(payload), taskId => ctx.openTask(taskId)));
    } catch { if (!disposed && ctx.isCurrent()) { recordLoaded = false; body.replaceChildren(note("协作记录读取失败，稍后重试。")); } }
  }
  let attentionLoaded = false;
  async function loadAttention() {
    const ctx = actions.attention, agentId = state.objectId;
    if (!ctx || !agentId || attentionLoaded || disposed || !node.isConnected) return;
    attentionLoaded = true;
    const panel = createAttentionPanel(ctx, `/api/auth/v1/agents/${encodeURIComponent(agentId)}/attention`, "agent");
    G.attention.replaceChildren(panel.node);
    await panel.load();
  }
  // The platform-only controls are built either way (their state machine is shared) but only mounted for the operator,
  // or in 基本与模型 for a participant who opened an existing non-local Agent (so it is never a trap).
  const identityGrid = el("div", "va-grid"), modelGrid = el("div", "va-grid");
  const portraitPreview = el("div", "va-avatar-preview");
  const portrait = select("field-service-portrait", [["engineering", "研发协作"], ["project", "项目协作"], ["research", "资料研究"], ["panda", "熊猫"], ["fox", "狐狸"], ["cat", "猫咪"], ["robot", "机器人"]], (draft.serviceProfile ?? emptyServiceProfile()).portrait);
  const renderPortrait = () => {
    const portrait = (draft.serviceProfile ?? emptyServiceProfile()).portrait;
    portraitPreview.replaceChildren(servicePortrait(portrait));
    if (operator) headerPortrait.replaceChildren(servicePortrait(portrait));
  };
  portrait.addEventListener("change", () => {
    if (!["engineering", "project", "research", "panda", "fox", "cat", "robot"].includes(portrait.value)) return;
    change({ serviceProfile: { ...(draft.serviceProfile ?? emptyServiceProfile()), portrait: portrait.value as "engineering" | "project" | "research" | "panda" | "fox" | "cat" | "robot" } }); renderPortrait();
  });
  renderPortrait();
  const profileControls = new Map<keyof typeof serviceProfileLimits, HTMLInputElement | HTMLTextAreaElement>();
  const profileLabels = [["specialty", "擅长方向"], ["tagline", "一句话介绍"], ["example", "示例提问"], ["intro", "能力说明"]] as const;
  const introSummary = () => {
    const profile = draft.serviceProfile ?? emptyServiceProfile();
    return profileLabels.filter(([key]) => profile[key].trim() !== "").map(([, label]) => label) as string[];
  };
  const cardSummary = () => {
    const profile = draft.serviceProfile ?? emptyServiceProfile();
    return [["擅长标签", (profile.strengths ?? []).length > 0], ["何时交给它", (profile.whenToCall ?? "") !== ""], ["不适合", (profile.notFor ?? "") !== ""], ["示例任务", (profile.examples ?? []).length > 0]].filter(([, on]) => on).map(([label]) => String(label));
  };
  const introFold = operator ? null : foldSection({ title: "介绍", summary: () => { const filled = introSummary(); return filled.length ? "已填 " + filled.join("、") : "未填写"; } });
  G.intro.append(note("介绍展示给可访问此 Agent 的使用者和团队；请勿填写内部指令或秘密。"));
  for (const [key, label] of profileLabels) {
    const control = key === "intro" ? el("textarea") : input("field-service-" + key, "");
    control.id = "field-service-" + key; control.value = (draft.serviceProfile ?? emptyServiceProfile())[key]; control.maxLength = serviceProfileLimits[key];
    if (key === "intro") (control as HTMLTextAreaElement).rows = 4;
    control.addEventListener("input", () => change({ serviceProfile: { ...(draft.serviceProfile ?? emptyServiceProfile()), [key]: control.value } }));
    profileControls.set(key, control);
    G.intro.append(field(label, control, key === "intro" ? `说明擅长什么、能完成什么、通常交付什么（最多 ${serviceProfileLimits[key]} 个字符，纯文本，可分段）。` : `最多 ${serviceProfileLimits[key]} 个字符，仅限纯文本，请保持单行。`));
  }
  // Collaboration card: what other Agents and teammates read when deciding whom to hand a task to. Empty values are not stored.
  const setCard = (patch: Partial<Record<"strengths" | "whenToCall" | "notFor" | "examples" | "cardFacts", string[] | string | undefined>>) => {
    const next: Record<string, unknown> = { ...(draft.serviceProfile ?? emptyServiceProfile()) };
    for (const [key, value] of Object.entries(patch)) { if (value === undefined || (Array.isArray(value) && value.length === 0) || value === "") delete next[key]; else next[key] = value; }
    change({ serviceProfile: next as unknown as NonNullable<AgentDraft["serviceProfile"]> });
  };
  const strengths = input("field-service-strengths", (draft.serviceProfile?.strengths ?? []).join("、")); strengths.maxLength = 400;
  strengths.addEventListener("input", () => setCard({ strengths: parseListText(strengths.value) }));
  const whenToCall = el("textarea"); whenToCall.id = "field-service-whenToCall"; whenToCall.rows = 3; whenToCall.maxLength = serviceProfileCardLimits.whenToCall; whenToCall.value = draft.serviceProfile?.whenToCall ?? "";
  whenToCall.addEventListener("input", () => setCard({ whenToCall: whenToCall.value }));
  const notFor = el("textarea"); notFor.id = "field-service-notFor"; notFor.rows = 3; notFor.maxLength = serviceProfileCardLimits.notFor; notFor.value = draft.serviceProfile?.notFor ?? "";
  notFor.addEventListener("input", () => setCard({ notFor: notFor.value }));
  const examples = el("textarea"); examples.id = "field-service-examples"; examples.rows = 3; examples.value = (draft.serviceProfile?.examples ?? []).join("\n");
  examples.addEventListener("input", () => setCard({ examples: examples.value.split("\n").map(item => item.trim()).filter(item => item !== "") }));
  const cardFacts = select("field-service-cardFacts", [["full", "展示技能、知识库和工具名称"], ["profile", "只展示上面的介绍"]], draft.serviceProfile?.cardFacts ?? "full");
  cardFacts.addEventListener("change", () => setCard({ cardFacts: cardFacts.value === "profile" ? "profile" : undefined }));
  const cardControls: Array<[HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, (profile: NonNullable<AgentDraft["serviceProfile"]>) => string]> = [
    [strengths, p => (p.strengths ?? []).join("、")], [whenToCall, p => p.whenToCall ?? ""], [notFor, p => p.notFor ?? ""], [examples, p => (p.examples ?? []).join("\n")], [cardFacts, p => p.cardFacts ?? "full"],
  ];
  const cardFold = operator ? null : foldSection({ title: "协作名片", summary: () => { const filled = cardSummary(); return filled.length ? "已填 " + filled.join("、") : "未填写"; } });
  G.card.append(note("其他 Agent 和成员据此判断要不要把任务交给它。请勿填写内部指令或秘密。"),
    field("擅长标签", strengths, `用顿号或逗号分隔，最多 ${serviceProfileCardLimits.strengths} 个，每个不超过 ${serviceProfileCardLimits.strengthChars} 字，例如：SQL 调优、合同审阅。`),
    field("何时交给它", whenToCall, `适合交给它的任务（最多 ${serviceProfileCardLimits.whenToCall} 个字符，纯文本）。`),
    field("不适合的任务", notFor, `不要交给它的任务（最多 ${serviceProfileCardLimits.notFor} 个字符，纯文本）。`),
    field("示例任务", examples, `每行一个，最多 ${serviceProfileCardLimits.examples} 个，每个不超过 ${serviceProfileCardLimits.exampleChars} 个字符；上面的“示例提问”会排在最前。`),
    field("向其他账号展示", cardFacts, "其他账号查看或调用此 Agent 时，能否看到它启用的技能、知识库和工具名称（只有名称，没有内容和地址）。你自己的账号始终可见。"));
  const name = input("field-displayName", draft.displayName); name.required = true; name.maxLength = 120;
  name.addEventListener("input", () => change({ displayName: name.value }));
  // Controls of features this build does not include stay out of the editor, unless the Agent already uses them.
  const qcaOn = featureOn("qca") || draft.kind === "qca", a2aOn = featureOn("a2a") || draft.kind === "a2a";
  const kind = select("field-kind", [["local", "本地 Agent"], ...(qcaOn ? [["qca", "QCA Agent"] as [string, string]] : []), ...(a2aOn ? [["a2a", "外部 A2A Agent"] as [string, string]] : [])], draft.kind);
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
    readiness.hidden = draft.kind !== "qca";
    qcaReload.hidden = draft.kind !== "qca";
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
  type ExecutionDraft = Pick<AgentDraft, "modelId" | "backupModelId" | "thinkingEffort" | "skills" | "qcaAgentId" | "qcaEnvironmentId" | "continuousTask">;
  const executionDraft = (value: AgentDraft): ExecutionDraft => structuredClone({ modelId: value.modelId, backupModelId: value.backupModelId ?? null, thinkingEffort: value.thinkingEffort, skills: value.skills, continuousTask: value.continuousTask ?? { enabled: false }, qcaAgentId: value.qcaAgentId, qcaEnvironmentId: value.qcaEnvironmentId });
  let localDraft = executionDraft(draft.kind === "local" ? draft : state.original?.kind === "local" ? state.original : emptyAgentDraft());
  let a2aStash: Pick<AgentDraft, "a2aCardUrl" | "a2aAuth" | "a2aSkills"> = { a2aCardUrl: "", a2aAuth: "none", a2aSkills: [] };
  const remoteDrafts: Record<"qca" | "a2a", ExecutionDraft> = {
    qca: draft.kind === "qca" ? executionDraft(draft) : { continuousTask: { enabled: false }, modelId: "qca:remote", backupModelId: null, thinkingEffort: null, skills: [], qcaAgentId: "", qcaEnvironmentId: "" },
    a2a: draft.kind === "a2a" ? executionDraft(draft) : { continuousTask: { enabled: false }, modelId: "a2a:remote", backupModelId: null, thinkingEffort: null, skills: [], qcaAgentId: "", qcaEnvironmentId: "" },
  };
  kind.addEventListener("change", () => {
    const next = kind.value === "qca" ? "qca" : kind.value === "a2a" ? "a2a" : "local";
    if (next === draft.kind) return;
    if (next === "qca" && !qcaReady(catalog) && !savedRemote()) { kind.value = draft.kind; return; }
    if (draft.kind === "local") localDraft = executionDraft(draft); else remoteDrafts[draft.kind] = executionDraft(draft);
    if (draft.kind === "a2a") a2aStash = { a2aCardUrl: draft.a2aCardUrl, a2aAuth: draft.a2aAuth, a2aSkills: draft.a2aSkills };
    change({ kind: next, ...(next === "local" ? {} : { a2aPublished: false }), ...(next === "a2a" ? a2aStash : { a2aCardUrl: "", a2aAuth: "none" as const, a2aSkills: [] }), ...(next === "local" ? localDraft : remoteDrafts[next]), ...(next === "local" && draft.pendingSkills ? { skills: selectionValue(draft.pendingSkills).skills } : {}) });
    conversion.textContent = next === "a2a" ? "已切换为外部 A2A Agent：使用远端模型 a2a:remote，仅通过 agent_call 被调用，不使用本地技能、思考强度，也不能接待会话。填写 Agent Card 地址后保存；返回本地会恢复本地草稿。" : "已切换执行模型：QCA 使用远端模型 qca:remote，不使用本地思考强度或技能；返回本地会恢复本地草稿。不会自动授权或运行；公开范围等其他配置保持不变，QCA 不能接待会话，保存前请明确检查。";
    renderRemote(); renderPublish(); refreshModels(); renderSkills();
    void loadSkills(); void loadKbs();
  });
  const qcaReload = button("重新读取 QCA 目录", actions.reloadModels, "button small");
  const publishRow = check("field-a2aPublished", "对外发布（A2A）", draft.a2aPublished === true, checked => { if (draft.kind === "local") change({ a2aPublished: checked }); });
  const publishHint = note("", "hint");
  function renderPublish() {
    const control = publishRow.querySelector("input")!;
    control.disabled = draft.kind !== "local"; control.checked = draft.kind === "local" && draft.a2aPublished === true;
    publishHint.textContent = draft.kind !== "local" ? "仅本地 Agent 可以对外发布；QCA 与外部 A2A Agent 不可发布。"
      : draft.a2aPublished ? "发布后，持有 A2A Key 且获准使用该 Agent 的外部 A2A 调用方可通过 /a2a/agents/<agentId>/.well-known/agent-card.json 发现并调用它。" : "未发布的 Agent 不会出现在 A2A 服务中。";
  }
  renderPublish();
  function modelChoices(): Array<[string, string]> {
    const choices: Array<[string, string]> = [["", "请选择模型"]];
    if (draft.modelId && !catalog.options.some(option => option.id === draft.modelId)) choices.push([draft.modelId, draft.modelId + "（当前模型，目录未返回）"]);
    choices.push(...catalog.options.map(option => [option.id, option.label] as [string, string]));
    return choices;
  }
  const model = select("field-modelId", modelChoices(), draft.modelId); model.required = true;
  const backup = select("field-backupModelId", [], draft.backupModelId ?? "");
  backup.addEventListener("change", () => { if (draft.kind === "local") change({ backupModelId: backup.value || null }); });
  const backupField = field("备用模型（可选）", backup, "主模型调用失败时，自动切换一次并继续同一任务。不会重新执行已完成的操作。");
  function refreshBackup() {
    backup.replaceChildren();
    const choices: Array<[string, string]> = [["", "不使用备用模型"]];
    if (draft.backupModelId && draft.backupModelId === draft.modelId) choices.push([draft.backupModelId, (catalog.options.find(option => option.id === draft.backupModelId)?.label ?? draft.backupModelId) + "（与主模型相同，请重选）"]);
    else if (draft.backupModelId && !catalog.options.some(option => option.id === draft.backupModelId)) choices.push([draft.backupModelId, draft.backupModelId + "（当前备用模型不可用）"]);
    choices.push(...catalog.options.filter(option => option.id !== draft.modelId).map(option => [option.id, option.label] as [string, string]));
    for (const [value, label] of choices) { const option = el("option", "", label); option.value = value; backup.append(option); }
    backup.value = draft.backupModelId ?? "";
    backup.disabled = draft.kind !== "local";
    backupField.hidden = draft.kind !== "local";
  }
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
    refreshBackup();
    model.replaceChildren();
    for (const [value, label] of modelChoices()) { const option = el("option", "", label); option.value = value; model.append(option); }
    model.value = draft.modelId; manualModel.value = draft.modelId; updateCatalogNote(); renderEffort();
  }

  const avatarRow = field("头像", portrait); avatarRow.append(portraitPreview);
  const wide = (node: HTMLElement) => { node.className += " va-span"; return node; };
  refreshBackup();
  identityGrid.append(field("Agent 名称", name), ...(operator ? [avatarRow] : []));
  modelGrid.append(field("使用的模型", model), backupField, effortHost, manualField);
  const reloadModelsButton = button("重新读取模型目录", actions.reloadModels, "button small");
  G.basic.append(identityGrid);
  G.model.append(modelGrid, wide(catalogNote));
  if (!operator) G.model.append(reloadModelsButton);
  // 「仅问答」 is a conversation setting (installation task mode answer_only), not an Agent role: the former read-only flag has no control here.
  G.basic.append(note("只回答、不执行任务，是会话的设置：在「会话」详情的任务模式里选择「仅问答」。同一个 Agent 可以在一个群里改代码、在另一个群里只答问题。"));
  const continuousRow = check("field-continuousTask", "允许持续任务", draft.continuousTask?.enabled === true, enabled => change({ continuousTask: { enabled } }));
  const continuousHint = note("Agent 可按你的目标持续检查、处理并等待下一轮；开启能力后，由你交给它具体任务。", "hint");
  function renderContinuous() {
    const control = continuousRow.querySelector("input")!;
    control.disabled = draft.kind !== "local";
    control.checked = draft.continuousTask?.enabled === true;
    continuousRow.hidden = draft.kind !== "local";
    continuousHint.hidden = draft.kind !== "local";
  }
  G.basic.append(continuousRow, continuousHint); renderContinuous();

  // 平台选项：operator 有独立分区；参与者只在打开非本地 Agent 时挂进「基本与模型」。
  const platformHost = operator || draft.kind !== "local" ? G.platform : null;
  if (qcaOn || a2aOn) platformHost?.append(field("执行位置", kind), wide(readiness), qcaReload, remote, a2a, conversion);
  if (featureOn("a2a") || draft.a2aPublished === true) platformHost?.append(publishRow, publishHint);
  renderPublish();
  const instruction = el("textarea", "instructions-input"); instruction.id = "field-instructions"; instruction.name = "instructions"; instruction.value = draft.instructions; instruction.maxLength = 64000; instruction.required = initial.objectId !== null; instruction.rows = 12;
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
  G.instructions.append(field("Agent 指令", instruction, initial.objectId ? "编辑时指令不能为空。" : "创建时留空使用服务器默认指令。最多 64000 个字符。"));
  if (!operator) G.instructions.append(resetInstructions);
  const knowledge = el("textarea"); knowledge.id = "field-knowloomKbs"; knowledge.value = draft.knowloomKbs.join("\n"); knowledge.rows = 4;
  knowledge.addEventListener("input", () => change({ knowloomKbs: knowledge.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) }));
  const knowledgeHost = el("div", "va-kb"), knowledgeNote = note("", "hint warning");
  const refreshKbs = button("刷新知识库", () => { kbLoaded = false; void loadKbs(); }, "button small");
  let kbPicker: KbPicker | null = null, kbLoaded = false, kbCatalog: VisibleCatalog | null = null, kbLastRefreshSucceeded = false;
  if (actions.kbs && !operator) {
    kbPicker = createKbPicker([], draft.knowloomKbs, refs => change({ knowloomKbs: refs }), { stale: true, allowManual: false });
    knowledgeHost.append(el("h3", "", "知识库"), refreshKbs, kbPicker.node, knowledgeNote);
    knowledgeNote.textContent = "知识库目录尚未确认；已有绑定可取消，新增绑定须等待当前目录刷新成功。";
  } else knowledgeHost.append(el("h3", "", "知识库"), knowledge, knowledgeNote);
  function currentKnowledgeConfirmation(candidate: AgentDraft): AgentDraft["knowledgeConfirmation"] {
    if (!actions.kbs || operator) return undefined;
    const originalRefs = state.objectId ? state.original?.knowloomKbs ?? [] : [];
    if (!candidate.knowloomKbs.some(ref => !originalRefs.includes(ref))) return undefined;
    return {
      confirmed: kbLastRefreshSucceeded,
      freshRefs: kbCatalog?.kbs.filter(row => !row.stale).map(row => row.ref) ?? [],
    };
  }
  function syncKnowledgeConfirmation() {
    const proof = currentKnowledgeConfirmation(draft);
    if (JSON.stringify(draft.knowledgeConfirmation ?? null) === JSON.stringify(proof ?? null)) return;
    if (proof) draft.knowledgeConfirmation = proof; else delete draft.knowledgeConfirmation;
    // Catalog proof is metadata, not a user edit: preserve conflict/error feedback and let update() render it.
    actions.change(draft, { preserveFeedback: true });
  }
  // New drafts can arrive with refs already present; those are additions too.
  syncKnowledgeConfirmation();
  // MCP: 「MCP · 已挂载 K/N [去管理]」 plus one row per service with the status badge. Mount semantics (draft.mcpServers,
  // acknowledgement for new mounts on save) are unchanged.
  const mcpHost = el("div", "va-mcp"), mcpHead = el("p", "vs-eff-head"), mcpNote = note("", "hint warning"), mcpList = el("div", "check-grid");
  mcpHost.append(mcpHead, mcpNote, mcpList);
  mcpHost.hidden = !actions.mcp;
  let mcpRows: McpAvailable[] | null = null, mcpLoaded = false;
  const mcpStatus = new Map<string, McpServer>();
  const mcpBoxes = new Map<string, HTMLInputElement>();
  function mcpBadge(row: McpAvailable): HTMLElement {
    const known = mcpStatus.get(row.serverId);
    if (known) { const view = statusView(known); return statusBadge(view.kind, view.text); }
    const missing = row.credentialState === "missing" || row.credentialState === "partial" || (row.credentialState === undefined && !row.credentialConfigured);
    const kind: StatusKind = missing ? "warn" : "neutral";
    return statusBadge(kind, missing ? "缺凭据" : "未检查");
  }
  function renderMcp() {
    mcpList.replaceChildren(); mcpBoxes.clear(); mcpHead.replaceChildren();
    const selected = draft.mcpServers ?? [];
    if (mcpRows === null) { mcpHead.append(el("strong", "", "MCP · 读取中…")); return; }
    const rows: McpAvailable[] = [...mcpRows, ...selected.filter(id => !mcpRows!.some(r => r.serverId === id)).map(id => ({ serverId: id, label: id + "（已不可用）", readOnly: true, credentialConfigured: true }))];
    mcpHead.append(el("strong", "", `MCP · 已挂载 ${selected.length}/${rows.length}`), " ");
    if (actions.manageMcp) mcpHead.append(button("去管理", () => actions.manageMcp?.(), "button small"));
    if (!rows.length) { mcpList.append(note("暂无可用的 MCP 服务。可在「MCP」页添加。")); return; }
    for (const row of rows) {
      const item = check("field-mcp-" + row.serverId, row.label, selected.includes(row.serverId), on => {
        const next = new Set(draft.mcpServers ?? []);
        if (on) next.add(row.serverId); else next.delete(row.serverId);
        change({ mcpServers: [...next] });
      });
      const box = item.querySelector("input") as HTMLInputElement; box.disabled = fields.disabled; mcpBoxes.set(row.serverId, box);
      item.append(mcpBadge(row), el("span", "tag", row.readOnly ? "只读" : "可写"));
      mcpList.append(item);
    }
  }
  async function loadMcp() {
    const ctx = actions.mcp;
    if (!ctx || mcpLoaded || disposed || !node.isConnected) return;
    mcpLoaded = true; renderMcp();
    try {
      ctx.guard(); const payload = await ctx.request("/mcp/available"); ctx.guard();
      if (disposed || !ctx.isCurrent()) return;
      mcpRows = parseAvailable(payload); mcpNote.textContent = ""; renderMcp();
    } catch { if (!disposed && ctx.isCurrent()) { mcpLoaded = false; mcpNote.textContent = "MCP 服务列表读取失败；已有绑定已保留。"; } return; }
    // Status is an enhancement: without it the badge falls back to the credential state.
    try {
      ctx.guard(); const servers = parseServers(await ctx.request("/mcp/servers")); ctx.guard();
      if (disposed || !ctx.isCurrent()) return;
      mcpStatus.clear(); for (const server of servers) mcpStatus.set(server.serverId, server);
      renderMcp();
    } catch { /* keep credential-state badges */ }
  }
  async function loadKbs() {
    void loadMcp();
    const ctx = actions.kbs;
    if (!ctx || operator || kbLoaded || disposed || !node.isConnected) return;
    kbLoaded = true; refreshKbs.disabled = true;
    try {
      ctx.guard(); const payload = await ctx.request("/knowledge/visible"), parsed = parseVisibleCatalog(payload); ctx.guard();
      if (disposed || !ctx.isCurrent()) return;
      if (!parsed) throw new Error("invalid");
      kbCatalog = mergeVisibleCatalog(kbCatalog, parsed); kbLastRefreshSucceeded = true;
      const stale = kbCatalog.sources.some(source => source.stale);
      kbPicker?.setCatalog(kbCatalog.kbs); kbPicker?.setStale(stale); kbPicker?.setBusy(fields.disabled);
      knowledgeNote.textContent = stale ? "部分知识来源读取失败；失败来源保留历史快照，当前可用性与授权未确认。未选的 stale 项与手动新增已禁用。" : "";
      syncKnowledgeConfirmation();
    } catch {
      if (!disposed && ctx.isCurrent()) {
        kbLoaded = false; kbLastRefreshSucceeded = false;
        if (kbCatalog) kbCatalog = staleVisibleCatalog(kbCatalog);
        if (kbCatalog) kbPicker?.setCatalog(kbCatalog.kbs);
        kbPicker?.setStale(true);
        knowledgeNote.textContent = "知识库列表读取失败；已有绑定已保留为历史快照（stale），当前可用性与授权未确认。可取消绑定，未选项和手动新增已禁用，请点击刷新知识库重试。";
        syncKnowledgeConfirmation();
      }
    } finally {
      if (!disposed && ctx.isCurrent()) {
        refreshKbs.disabled = fields.disabled;
        save.disabled = state.status === "conflict" || fields.disabled || !!selectionError() || (state.objectId !== null && !state.dirty);
        if (state.status !== "conflict") showMessage(state.error || selectionError() || "");
      }
    }
  }
  const skills = el("div");
  let effective: SkillEffectiveView | null = null, loadedEffective: SkillEffectiveView | null = null, effectiveBusy = false;
  function disposeEffective() { effective?.dispose(); effective = null; loadedEffective = null; }
  function renderSkills() {
    disposeEffective(); skills.replaceChildren();
    if (draft.kind !== "local") {
      skills.append(note("远端 Agent 不使用本地 Skill，远端 Skill 由平台管理。"));
      if (draft.pendingSkills) skills.append(note("本地 Skill 草稿已保留；切回本地后可继续配置。保存 QCA 前须先处理该草稿。", "hint warning"));
      return;
    }
    if (!state.objectId || state.original?.kind !== "local") {
      const prompt = state.objectId ? "先保存切换为本地，再启用 Skill。" : "先保存创建，再启用 Skill。";
      skills.append(note(prompt + "保存后会留在这里继续配置，不会运行 Agent。"), button("保存并继续配置", () => { switchSection("capabilities"); requestSave(); }, "button primary")); return;
    }
    if (!actions.skills) {
      for (const skill of draft.skills) skills.append(note(skill.name, "mono"));
      return;
    }
    const ctx = actions.skills, objectId = state.objectId, revision = state.revision;
    const current = () => !disposed && node.isConnected && ctx.isCurrent() && state.objectId === objectId && state.revision === revision && draft.kind === "local";
    const baseline = state.original?.skills ?? [];
    const created: SkillEffectiveView = createSkillEffectiveView({
      request: path => ctx.request(path), guard: () => ctx.guard(), isCurrent: current, agentId: objectId,
      draft: () => draft.skills, baseline: () => baseline,
      onChange(refs, selection) {
        if (!current() || effective !== created || fields.disabled) return;
        const dirty = !sameRefs(refs, baseline);
        change({ skills: dirty ? refs : structuredClone(baseline), pendingSkills: dirty ? selection : undefined });
      },
      manage: () => actions.manageSkills?.(),
    });
    effective = created; effectiveBusy = fields.disabled; created.setBusy(effectiveBusy);
    skills.append(created.node);
  }
  async function loadSkills() {
    const target = effective;
    if (!target || disposed || !node.isConnected || fields.disabled || loadedEffective === target) return;
    loadedEffective = target;
    await target.load();
  }
  const advancedFold = operator ? null : foldSection({ title: "高级", summary: () => `已改 ${advancedChangedCount(operator ? draft : { ...draft, pzoneAccess: "off" })} 项` });
  const advGrid = el("div", "va-grid3");
  for (const key of limitKeys) {
    const control = input("field-" + key, draft.limits[key] === null ? "" : String(draft.limits[key]), "number"); control.min = "1"; control.step = "1";
    control.addEventListener("input", () => {
      const parsed = control.value === "" ? null : Number(control.value);
      // An incomplete native number (e.g. '-') has an empty value but is not an intentional blank limit.
      const value = control.validity.badInput || (parsed !== null && !Number.isFinite(parsed)) ? -1 : parsed;
      change({ limits: { ...draft.limits, [key]: value } });
    });
    advGrid.append(field(limitLabels[key], control));
  }
  const access = select("field-pzoneAccess", [["off", "仅自己可调用"], ["registered", "已登录用户可调用"], ["public", "匿名访客也可调用"]], draft.pzoneAccess);
  access.addEventListener("change", () => change({ pzoneAccess: access.value === "public" ? "public" : access.value === "registered" ? "registered" : "off" }));
  const dream = input("field-dreamTime", draft.dreamTime ?? "", "time"); dream.addEventListener("input", () => change({ dreamTime: dream.value || null }));
  // R13/M3: the dream time belongs to the memory features (`group-memory`, or `personal-memory` whose default is 03:30); the stored value is kept but not offered without them.
  const dreamOffered = featureOn("group-memory") || featureOn("personal-memory");
  if (dreamOffered) advGrid.append(field("经验整理默认时间", dream));
  if (operator && (featureOn("channel:pzone") || draft.pzoneAccess !== "off")) G.limits.append(field("聊天访问范围", access));
  // Read-only: where this Agent is used. Teams are edited on their own page, so these are plain hash links.
  const teamLine = el("div", "field"), teamCtx = actions.skills ?? actions.kbs;
  teamLine.append(el("span", "field-label", "所属团队"));
  const teamList = el("span", "hint", teamCtx && state.objectId ? "读取中…" : "保存后显示");
  teamLine.append(teamList); if (operator && featureOn("teams")) G.basic.append(teamLine);
  G.limits.append(advGrid);
  if (operator) G.limits.append(note("聊天访问范围：仅自己所有者仍可调用；已登录用户可创建并调用单聊；匿名访客无需登录。均消耗所有者的模型额度，共享单聊不提供文件、命令、项目或仓库、知识库、MCP 和后台任务能力，开放匿名调用须再次确认；QCA 不能接待会话。"));
  // The other (limit) notes stay for everyone.
  G.limits.append(note((dreamOffered ? "经验整理时间格式 HH:mm；个人记忆留空时默认每天 03:30，不是定时运行 Agent。" : "") + "单任务执行上限留空表示不设整轮时限。"));
  if (operator && featureOn("teams") && teamCtx && state.objectId) {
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
  const wsPath = input("field-workspace-path", ""); wsPath.placeholder = "绝对路径，例如 /srv/projects/repo"; wsPath.maxLength = 1024; wsPath.autocomplete = "off";
  let wsKey = "";
  const wsStatus = () => actions.workspaceStatus?.();
  function setDirectories(next: WorkspaceDirectory[]) { change({ workspaceDirectories: next }); }
  function renderWorkspaces(force = false) {
    const list = draft.workspaceDirectories ?? [], status = wsStatus();
    const key = JSON.stringify([list, status?.sandbox, status?.override]);
    if (!force && key === wsKey) return; wsKey = key;
    const focusId = (document.activeElement as HTMLElement | null)?.id ?? "";
    const head = el("tr"); for (const label of ["逻辑名", "访问", "默认", ""]) { const th = el("th", "", label); th.setAttribute("scope", "col"); head.append(th); }
    const thead = el("thead"); thead.append(head); const tbody = el("tbody");
    list.forEach((entry, index) => {
      const row = el("tr"), label = el("td", "", workspaceLabel(entry));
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
    wsHint.textContent = status ? sandboxHint(status) : ""; wsHint.hidden = !status;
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
  G.workspaces.append(note("每个 Agent 默认有一个自动创建的读写工作目录，可再添加其他目录并指定访问权限与默认目录；不存在的目录会自动创建。"), wsHost, wsHint, field("添加目录", wsPath, "绝对路径，不得包含 ..。"), wsError, button("添加目录", addWorkspace, "button small"));
  renderWorkspaces(true);
  G.skills.append(el("h3", "", "Skill"), skills); G.mcp.append(mcpHost); G.knowledge.append(knowledgeHost);
  G.knowledge.append(check("field-discloseKnowledgeSources", "展示知识来源", draft.discloseKnowledgeSources, value => change({ discloseKnowledgeSources: value })), note("允许引用文档名与行号；机器路径、帐号目录、知识库标识与快照编号始终隐藏。"));
  if (operator) G.knowledge.append(check("field-discloseCodePaths", "展示代码路径", draft.discloseCodePaths, value => change({ discloseCodePaths: value })), note("只允许显示本轮引用的静态或联邦知识正文中的路径，不披露机器、系统或私有根目录；Runtime、工具、工作区和动态记忆产生的路径仍隐藏。"));
  // 参与者端保持原有分区、折叠与锚点导航；operator 走单屏 studio 装配。
  if (!operator) {
    basic!.append(G.basic, G.model);
    if (draft.kind !== "local") basic!.append(el("h3", "", "平台选项"), note("以下选项仅平台操作者可见；个人 Agent 固定为本地 Agent。"), G.platform);
    sectionNodes.get("instructions")!.append(G.instructions);
    sectionNodes.get("capabilities")!.append(G.skills, G.mcp, G.knowledge);
    sectionNodes.get("workspaces")!.append(G.workspaces);
    if (introFold) { introFold.body.append(G.intro); sectionNodes.get("intro")!.append(introFold.el); }
    if (cardFold) { cardFold.body.append(G.card); sectionNodes.get("intro")!.append(cardFold.el); }
    if (advancedFold) { advancedFold.body.append(G.limits); advanced!.append(advancedFold.el); }
    sectionNodes.get("record")?.append(G.record);
    sectionNodes.get("attention")?.append(G.attention);
    fields.append(contents); layout.append(nav, form);
  } else {
    studio = createStudioLayout({ operator, record: false, attention: false, groups: G,
      headActions: { basic: [toggleButton], model: [reloadModelsButton], instructions: [resetInstructions] } });
    fields.append(studio.panelsHost); layout.append(studio.nav, form);
  }
  form.append(fields); node.append(header, notices, layout);
  renderRemote(); refreshModels(); renderSkills(); renderMcp(); switchSection(activeSection); refreshChrome();
  function paintHeader() {
    const saved = state.objectId !== null;
    title.textContent = saved ? (state.draft?.displayName || draft.displayName || "Agent") : "创建 Agent";
    revisionPill.textContent = saved ? "v" + state.revision : "新建";
    const enabled = actions.enabled?.() ?? null;
    stateHost.replaceChildren(...(saved && enabled !== null ? [statusBadge(enabled ? "ok" : "neutral", enabled ? "已启用" : "已停用")] : []));
    const label = draft.kind === "local" ? catalog.options.find(option => option.id === draft.modelId)?.label ?? draft.modelId : draft.kind === "qca" ? "QCA Agent" : "外部 A2A Agent";
    modelLine.textContent = label ? "· " + label : "";
    const count = actions.sessions?.count();
    sessionText.textContent = actions.sessions && saved ? `已用于 ${count === null || count === undefined ? "—" : count} 个会话 ` : "";
    sessionManage.hidden = !actions.sessions || !saved;
    schedulesLink.hidden = !actions.schedules || !saved;
    toggleButton.hidden = !actions.toggle || !saved || enabled === null; toggleButton.textContent = enabled ? "停用 Agent" : "启用 Agent";
    backButton.hidden = false;
    assistantButton.hidden = !actions.openAssistant || !saved;
    exportButton.hidden = !actions.exportToOperator || !saved;
    exportButton.title = "把当前保存的配置做成快照交给平台 operator（不含凭证）";
    const blocked = !actions.tryIt ? "此入口暂不支持试一试" : !saved ? "先保存配置后再试一试" : enabled === false ? "Agent 已停用，启用后可试一试" : "";
    tryButton.disabled = blocked !== ""; tryButton.title = blocked || "用已保存的配置到首页对话";
  }
  return {
    node,
    section: () => studio?.section() ?? activeSection,
    load: async () => { await Promise.all([loadSkills(), loadKbs(), loadRecord(), loadAttention()]); },
    dispose() { disposed = true; disposeEffective(); },
    updateModels(next: ModelChoices, message: string) {
      catalog = next; modelMessage = message;
      refreshModels(); renderRemote(); renderContinuous(); paintHeader();
      save.disabled = state.status === "conflict" || fields.disabled || !!selectionError() || (state.objectId !== null && !state.dirty);
      showMessage(state.error || selectionError() || "");
    },
    update(next: EditorView<AgentDraft>, busy = false) {
      if (disposed) return;
      const changedIdentity = state.objectId !== next.objectId || state.revision !== next.revision;
      state = next; externalBusy = busy;
      // Input events update chrome only: never replace a focused form control.
      if (next.draft) draft = structuredClone(next.draft);
      const saving = next.status === "saving" || busy;
      fields.disabled = saving;
      save.disabled = next.status === "conflict" || saving || !!selectionError() || (next.objectId !== null && !next.dirty); cancel.disabled = saving || !next.dirty; backButton.disabled = saving;
      assistantButton.disabled = saving; toggleButton.disabled = saving || next.dirty;
      if (changedIdentity) {
        const profile = draft.serviceProfile ?? emptyServiceProfile(); portrait.value = profile.portrait;
        for (const [key, control] of profileControls) control.value = profile[key]; for (const [control, read] of cardControls) control.value = read(profile); cardFold?.refresh(); renderPortrait();
        renderSkills(); void loadSkills(); void loadKbs();
      }
      renderContinuous(); renderWorkspaces();
      if (mcpRows !== null) { for (const [id, box] of mcpBoxes) { box.checked = (draft.mcpServers ?? []).includes(id); box.disabled = saving; } renderMcpHead(); }
      if (kbPicker) { if (JSON.stringify(kbPicker.selected()) !== JSON.stringify(draft.knowloomKbs)) kbPicker.setSelected(draft.knowloomKbs); kbPicker.setBusy(saving); }
      syncKnowledgeConfirmation();
      if (effective && effectiveBusy !== saving) { effectiveBusy = saving; effective.setBusy(saving); } else effective?.render();
      for (const control of navButtons.values()) control.disabled = false;
      const unsaved = studio ? changedAgentFields(draft, next.original).length : 0;
      saveState.textContent = saving ? "正在保存…" : next.dirty ? (unsaved ? `未保存 ${unsaved} 项` : "有未保存更改") : "配置已同步";
      refreshChrome(); paintHeader();
      const message = next.error || selectionError() || "";
      if (next.status === "conflict") {
        showDiff = showDiff && next.dirty;
        notices.replaceChildren(conflictBar({ onView: () => { showDiff = !showDiff; paintDiff(); }, onReload: () => actions.reload() }), note(CJK.test(message) ? message : "", "hint"), diffNote);
        paintDiff();
      } else {
        diffNote.hidden = true;
        notices.replaceChildren(...(message ? [errorBar({ message: CJK.test(message) ? message : describeError({ message }).message })] : []), diffNote);
      }
    },
  };
  function paintDiff() {
    const labels = changedFieldLabels(draft, state.original);
    diffNote.hidden = !showDiff;
    diffNote.textContent = labels.length ? "你的未保存修改：" + labels.join("、") + "。载入最新会放弃这些修改。" : "没有未保存的本地修改；载入最新即可同步。";
  }
  function renderMcpHead() {
    if (mcpRows === null) return;
    const total = mcpRows.length + (draft.mcpServers ?? []).filter(id => !mcpRows!.some(r => r.serverId === id)).length;
    const strong = mcpHead.querySelector("strong"); if (strong) strong.textContent = `MCP · 已挂载 ${(draft.mcpServers ?? []).length}/${total}`;
  }
}
