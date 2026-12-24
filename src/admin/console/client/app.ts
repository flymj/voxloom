import { openA2aShare } from "./features/agents/a2a-share.ts";
import { createSessionController, type AuthMode, type SessionView } from "./core/session.ts";
import { createEditor, type EditorDocument } from "./core/editor.ts";
import { ApiError, staleScope } from "./core/errors.ts";
import { agentDraft, emptyAgentDraft, loadAgents, loadSessionCounts, loadModels, saveAgent, toggleAgent, validateAgentDraft, validateAgentSelection, type AgentDraft, type AgentRecord, type ModelChoices } from "./features/agents/model.ts";
import { createAgentEditor, createAgentList, type ListFilters } from "./features/agents/view.ts";
import { linkExistingIdOf, mountLinkExisting } from "./features/link-existing/index.ts";
import { openCreateAgentDrawer } from "./features/agents/create-drawer.ts";
import { createAgentAssistantPage } from "./features/agent-assistant/index.ts";
import { createAgentHistory } from "./features/agent-assistant/history.ts";
import { drawer, type Drawer } from "./ui/drawer.ts";
import { button, el, field, icon, input, note, status } from "./ui/dom.ts";
import { createDialogs } from "./ui/dialog.ts";
import { createContextualEditorHost, type ContextualEditorHost } from "./ui/contextual-editor.ts";
import type { FeatureContext, FeaturePage } from "./features/types.ts";
import { createConnectionsPage } from "./features/connections/index.ts";
import { createInstallationsPage } from "./features/installations/index.ts";
import { createRobotsPage } from "./features/robots/index.ts";
import { createPlatformKnowledgePage } from "./features/knowledge/platform.ts";
import { createManagedKnowledgePage } from "./features/managed-knowledge/index.ts";
import { createMcpPage } from "./features/mcp/index.ts";
import { createOpsPage } from "./features/ops/index.ts";
import { createExecutionTargetsPage } from "./features/execution-targets/index.ts";
import { createSettingsPage } from "./features/settings/index.ts";
import { createTeamsPage } from "./features/teams/index.ts";
import { createProvisionsPage } from "./features/provisions/index.ts";
import { createAccessPage } from "./features/access/index.ts";
import { createHealthPage } from "./features/health/index.ts";
import { createLogMonitor } from "./features/health/logs.ts";
import { createRoomsPage } from "./features/rooms/index.ts";
import { createHomePage } from "./features/home/index.ts";
import { createPersonalTasksPage } from "./features/personal-tasks/index.ts";
import { createPlatformTaskTracePage } from "./features/platform-task-trace.ts";
import { createSkillsPage } from "./features/skills/index.ts";
import { createPersonalMemoryPage } from "./features/personal-memory/index.ts";
import { createCapabilitySharesPage } from "./features/capability-shares/index.ts";
import { createAgentImportsPage } from "./features/agent-imports/index.ts";
import { createAgentExportPanel } from "./features/agents/export-panel.ts";
import { createPersonalResourcesPage } from "./features/personal-account/resources.ts";
import { createDigitalTwinsPage } from "./features/personal-account/twin-instances.ts";
import { createPersonalAccountPage } from "./features/personal-account/index.ts";
import { parseRoute, canonicalHash, agentListHash as listHash, agentEditHash as editHash, sessionsForAgentHash, agentAssistantHash as assistantHash, workspaceRoutes, operatorRoutes, type Audience, type FeatureRoute, type Route } from "./core/routes.ts";
import { createWorkspaceNavigation } from "./ui/feature-workspace.ts";

const features = {
  home: { label: "首页", create: createHomePage, operatorOnly: false },
  personalTasks: { label: "任务", create: createPersonalTasksPage, operatorOnly: false },
  personalSchedules: { label: "定时任务", create: (ctx: FeatureContext) => createPersonalTasksPage(ctx, undefined, undefined, "schedules"), operatorOnly: false },
  connections: { label: "入站连接", create: createConnectionsPage, operatorOnly: true },
  installations: { label: "会话", create: createInstallationsPage, operatorOnly: false },
  robots: { label: "推送机器人", create: createRobotsPage, operatorOnly: true },
  library: { label: "知识库", create: createManagedKnowledgePage, operatorOnly: false },
  platformKnowledge: { label: "知识库", create: createPlatformKnowledgePage, operatorOnly: true },
  skillLibrary: { label: "Skill", create: createSkillsPage, operatorOnly: false },
  personalMemory: { label: "记忆", create: createPersonalMemoryPage, operatorOnly: false },
  personalMcp: { label: "MCP", create: createMcpPage, operatorOnly: false },
  platformMcp: { label: "MCP 服务", create: createMcpPage, operatorOnly: true },
  healthBoards: { label: "任务看板", create: createOpsPage, operatorOnly: true },
  targets: { label: "执行机器", create: createExecutionTargetsPage, operatorOnly: true },
  settings: { label: "设置", create: createSettingsPage, operatorOnly: false },
  digitalTwins: { label: "数字分身", create: createDigitalTwinsPage, operatorOnly: false },
  workAccounts: { label: "工作帐号", create: createPersonalResourcesPage, operatorOnly: false },
  capabilityShares: { label: "共享给群", create: createCapabilitySharesPage, operatorOnly: false },
  teams: { label: "协作团队", create: createTeamsPage, operatorOnly: true },
  account: { label: "我的账号", create: createPersonalAccountPage, operatorOnly: false },
  provisions: { label: "平台供给", create: createProvisionsPage, operatorOnly: true },
  accessAccounts: { label: "帐号", create: (ctx: FeatureContext) => createAccessPage(ctx, "accounts"), operatorOnly: true },
  accessGroups: { label: "用户组", create: (ctx: FeatureContext) => createAccessPage(ctx, "groups"), operatorOnly: true },
  agentImports: { label: "Agent 导入", create: createAgentImportsPage, operatorOnly: true },
  accessAgents: { label: "Agent 目录", create: (ctx: FeatureContext) => createAccessPage(ctx, "agents"), operatorOnly: true },
  rooms: { label: "群接入", create: createRoomsPage, operatorOnly: true },
  healthExceptions: { label: "需要处理", create: (ctx: FeatureContext) => createHealthPage(ctx, "exceptions"), operatorOnly: true },
  healthRuns: { label: "运行记录", create: (ctx: FeatureContext) => createHealthPage(ctx, "runs"), operatorOnly: true },
  healthDiagnostics: { label: "诊断", create: (ctx: FeatureContext) => createHealthPage(ctx, "diagnostics"), operatorOnly: true },
  healthLogs: { label: "日志监控", create: createLogMonitor, operatorOnly: true },
  healthSchedules: { label: "定时任务", create: (ctx: FeatureContext) => createHealthPage(ctx, "schedules"), operatorOnly: true },
  healthAnnouncements: { label: "主动广播", create: (ctx: FeatureContext) => createHealthPage(ctx, "announcements"), operatorOnly: true },
} satisfies Record<string, { label: string; operatorOnly: boolean; create(context: FeatureContext): FeaturePage }>;
/** Home mounts through renderFeature for context, guards and dispose, but is not part of the workspace route table. */
type HomeRoute = { page: "feature"; root: "home"; key: "home" };
type Editor = ReturnType<typeof createEditor<AgentDraft>>;
function errorMessage(error: unknown): string { return error instanceof ApiError ? error.message : "操作未完成，请检查网络后重试。"; }
function isFeaturePage(value: unknown): value is FeaturePage {
  if (!value || typeof value !== "object") return false;
  const page = value as Partial<FeaturePage>, node = page.node;
  return Boolean(node && typeof node.tagName === "string" && typeof node.setAttribute === "function" && typeof node.replaceChildren === "function"
    && (["isDirty", "isBusy", "beforeLeave", "refresh", "dispose"] as const).every(key => typeof page[key] === "function"));
}
interface HistoryEntry { position: number; hash: string }
const historyKey = "voxloomConsolePosition";
function historyPosition(state: unknown): number | null {
  const value = state && typeof state === "object" ? (state as Record<string, unknown>)[historyKey] : null;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
const sameEntry = (a: HistoryEntry, b: HistoryEntry) => a.position === b.position && a.hash === b.hash;
/** The fragment credential of the printed open URL, or null for any other hash. */
function fragmentTokenOf(hash: string): string | null {
  if (!hash.startsWith("#token=")) return null;
  const token = new URLSearchParams(hash.slice(1)).get("token");
  return token !== null && token.length >= 16 ? token : null;
}
// Bounded wait for a history traversal event that may never arrive.
const HISTORY_MOVE_WATCHDOG_MS = 1500;

/** Route group for a feature root: participants' workspace roots or the operator's own. */
const groupOf = (root: string): { label: string; views: ReadonlyArray<{ view: string; key: string; label: string }> } | null =>
  root in operatorRoutes ? operatorRoutes[root as keyof typeof operatorRoutes] : root in workspaceRoutes ? workspaceRoutes[root as keyof typeof workspaceRoutes] : null;

export function startConsole(root: HTMLElement, fragmentToken?: string) {
  // R4: the landing of a `link_existing` login link is its own tiny screen; the normal session controller never starts.
  const linkId = linkExistingIdOf(window.location.hash);
  if (linkId !== null) return mountLinkExisting(root, linkId, { fetch: (path, init) => window.fetch(path, init), navigate: url => window.location.replace(url) });
  let generation = 0, loadEpoch = 0, modelEpoch = 0, navEpoch = 0, actionEpoch = 0, editorViewEpoch = 0;
  let disposed = false, initialRestore = true, ready = false;
  let records: AgentRecord[] = [], models: ModelChoices = { options: [], efforts: {} };
  let loaded = false, loading = false, listMessage = "", modelMessage = "", actionBusy = false;
  // `pending` until the session says who this is; shell() then settles the hash.
  let audience: Audience = "pending";
  const route = (hash: string) => parseRoute(hash, audience);
  const canonical = (hash: string) => canonicalHash(hash, audience);
  // True while currentHash is only the default landing, not something the person chose.
  let landingPending = window.location.hash === "" || window.location.hash === "#";
  let attentionBadge: HTMLElement | null = null, attentionEpoch = 0, roomsBadge: HTMLElement | null = null;
  // Keep the incoming route until session restoration determines its audience.
  // Pending parsing cannot recognise the operator's own navigation roots.
  let currentHash = window.location.hash, returnHash = "#agents", listScroll = 0;
  let filters: ListFilters = { search: "", kind: "all", enabled: "all" };
  let editor: Editor | null = null, offEditor: (() => void) | null = null;
  let editorUI: ReturnType<typeof createAgentEditor> | null = null;
  let listUI: ReturnType<typeof createAgentList> | null = null;
  let pageHost: HTMLElement | null = null, shellMessage: HTMLElement | null = null;
  let workspaceNavigation: HTMLElement | null = null;
  let activeFeature: FeaturePage | null = null, activeFeatureRoute: string | null = null, featureEpoch = 0;
  let contextualEditor: ContextualEditorHost | null = null;
  let featureLeave: { pending: number } | null = null;
  let breadcrumb: HTMLElement | null = null, breadcrumbRoot: HTMLElement | null = null, breadcrumbPage: HTMLElement | null = null;
  let countHook: (() => void) | null = null;
  const navigationButtons = new Map<string, HTMLButtonElement>();
  let editorReloading = false;
  let sessionCounts: Map<string, number> | null = null, assistantRequested = false;
  let createUI: { close(): void; refreshModels(): void } | null = null;
  let a2aShareUI: Drawer | null = null;
  let assistantUI: { panel: Drawer; close(): void } | null = null;
  let historyUI: ReturnType<typeof createAgentHistory> | null = null;
  const dialogs = createDialogs(root);
  function resetFeature() {
    featureEpoch++;
    const old = activeFeature, overlay = contextualEditor;
    activeFeature = null; contextualEditor = null; featureLeave = null; activeFeatureRoute = null; workspaceNavigation = null;
    overlay?.dispose(); old?.dispose();
  }
  function beginFeatureLeave() {
    // Capture this feature's counter: an obsolete navigation must never unlock
    // a replacement feature, or another overlapping leave of the same feature.
    const transaction = featureLeave;
    if (transaction) transaction.pending++;
    return () => { if (transaction) transaction.pending--; };
  }
  const dirty = () => Boolean(editor?.view().dirty || activeFeature?.isDirty() || contextualEditor?.isDirty());
  const saving = () => editor?.view().status === "saving" || Boolean(activeFeature?.isBusy() || contextualEditor?.isBusy());
  let position = historyPosition(window.history.state) ?? 0;
  let observed: HistoryEntry = { position, hash: window.location.hash };
  let historyNavigation: number | null = null;
  let historyMove: { entry: HistoryEntry; generation: number; promise: Promise<boolean>; finish(value: boolean): void } | null = null;
  const pendingHistoryMove = () => historyMove;
  function historyState(at: number) {
    const state: unknown = window.history.state;
    return { ...(state && typeof state === "object" ? state : {}), [historyKey]: at };
  }
  function replaceHash(hash: string) {
    window.history.replaceState(historyState(position), "", window.location.pathname + window.location.search + hash);
    observed = { position, hash };
  }
  function pushHash(hash: string) {
    position++;
    window.history.pushState(historyState(position), "", window.location.pathname + window.location.search + hash);
    observed = { position, hash };
  }
  // Positions carry no account data and survive reload. Manual hash entries
  // receive their position when first observed; their destination is not edited.
  replaceHash(currentHash);
  async function moveHistory(entry: HistoryEntry, valid: () => boolean): Promise<boolean> {
    if (historyMove) await historyMove.promise;
    if (!valid()) return false;
    if (sameEntry(observed, entry)) return true;
    if (observed.position === entry.position) return false;
    let finish!: (value: boolean) => void;
    const promise = new Promise<boolean>(resolve => { finish = resolve; });
    historyMove = { entry, generation, promise, finish };
    window.history.go(entry.position - observed.position);
    // history.go() fires no event at all for an out-of-range target. Without a
    // watchdog every navigation waiter (and the editor's save) would hang until
    // a page reload, so re-anchor to the browser's real entry and give up.
    const watchdog = setTimeout(() => {
      if (historyMove === null || historyMove.finish !== finish) return;
      historyMove = null;
      // The browser stayed on the entry it was already at. Adopt that position
      // and rewrite its hash to the route on screen: adopting the destination
      // instead would drop a dirty editor without asking, while leaving the URL
      // there would make every later navigation disagree with what is rendered.
      // A traversal abandoned after its page was already left is re-rendered so
      // the operator is never looking at a disposed husk.
      position = historyPosition(window.history.state) ?? observed.position;
      replaceHash(currentHash);
      renderRoute();
      finish(false);
    }, HISTORY_MOVE_WATCHDOG_MS);
    const settled = await promise;
    clearTimeout(watchdog);
    return settled && valid();
  }
  function current(epoch: number) { return !disposed && epoch === generation && session.view().status === "ready"; }
  function resetEditor() { closeAssistant(); historyUI?.dispose(); historyUI = null; if (editor) { contextualEditor?.dispose(); contextualEditor = null; } offEditor?.(); offEditor = null; editorUI?.dispose(); editor?.reset(); editor = null; editorUI = null; editorReloading = false; }
  function reset() {
    generation++; loadEpoch++; modelEpoch++; navEpoch++; actionEpoch++;
    historyNavigation = null;
    // A reset anchors to the browser's actual entry, not an abandoned pending
    // destination/source. A queued go is reconciled by its own matching event.
    position = historyPosition(window.history.state) ?? observed.position;
    ready = false; dialogs.reset(); resetEditor(); resetFeature(); navigationButtons.clear(); breadcrumb = null; breadcrumbRoot = null; breadcrumbPage = null; countHook = null;
    audience = "pending"; attentionBadge = null; attentionEpoch++;
    // Clear input values before detaching nodes, including temporary credentials.
    for (const control of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")) control.value = "";
    root.replaceChildren(); root.setAttribute("aria-busy", "true");
    records = []; models = { options: [], efforts: {} }; loaded = false; loading = false;
    listMessage = ""; modelMessage = ""; actionBusy = false;
    filters = { search: "", kind: "all", enabled: "all" }; listScroll = 0; returnHash = "#agents";
    listUI = null; pageHost = null; shellMessage = null; sessionCounts = null; assistantRequested = false; closeCreate(); a2aShareUI?.close();
    if (!initialRestore) { currentHash = "#agents"; landingPending = true; replaceHash(currentHash); }
  }
  const session = createSessionController({
    fetch: (path, init) => window.fetch(path, init),
    storage: { getItem: key => window.localStorage.getItem(key), setItem: (key, value) => window.localStorage.setItem(key, value), removeItem: key => window.localStorage.removeItem(key) },
    onReset: reset,
  });
  const request = session.request;

  function auth(view: SessionView) {
    root.replaceChildren(); root.setAttribute("aria-busy", String(view.busy));
    const epoch = generation;
    const screen = el("section", "auth-screen"), panel = el("div", "auth-panel panel");
    panel.append(el("div", "brand", "VoxLoom"));
    if (view.status === "logging_out") {
      panel.append(el("h1", "", "正在退出登录"), note(view.message || "正在清理当前会话。"));
      screen.append(panel); root.append(screen); return;
    }
    if (view.canRetryLogout) {
      panel.append(note("上次退出尚未确认。可以重试退出，或明确选择登录方式开始新登录；新登录会使旧重试失效。", "message warning"),
        button("重试退出", () => { if (epoch === generation && !session.view().busy) void session.retryLogout(); }, "button"));
    }
    panel.append(el("h1", "", "进入控制台"), note("管理 Agent 的模型、指令与能力。"));
    const modes = el("nav", "auth-modes"); modes.setAttribute("aria-label", "登录方式");
    for (const [mode, label] of [["login", "帐号登录"], ["register", "注册帐号"], ["operator", "操作者令牌"]] as const) {
      const control = button(label, () => { if (epoch === generation && !session.view().busy) session.setMode(mode); }, mode === view.mode ? "active" : "");
      control.disabled = view.busy; control.setAttribute("aria-pressed", String(mode === view.mode)); modes.append(control);
    }
    const form = el("form"); form.id = "auth-form"; const fields = el("fieldset"); fields.disabled = view.busy;
    const username = input("auth-username", ""); username.autocomplete = "username"; username.required = true;
    const password = input("auth-password", "", "password"); password.required = true; password.autocomplete = view.mode === "register" ? "new-password" : "current-password";
    password.minLength = view.mode === "register" ? 10 : 1;
    const displayName = input("auth-displayName", ""); displayName.setAttribute("autocomplete", "nickname");
    const token = input("auth-token", "", "password"); token.autocomplete = "off"; token.required = true;
    if (view.mode === "operator") fields.append(field("操作者令牌", token, "仅在你明确选择此方式时使用操作者身份。"));
    else {
      fields.append(field("用户名", username), field("密码", password, view.mode === "register" ? "至少 10 个字符。" : ""));
      if (view.mode === "register") fields.append(field("显示名称（可选）", displayName));
    }
    const submit = el("button", "button primary", view.busy ? "正在确认登录…" : view.mode === "register" ? "注册并登录" : "登录"); submit.type = "submit";
    fields.append(submit);
    if (view.mode === "operator" && view.canUseSavedOperator) fields.append(button("使用本机已保存令牌", () => {
      if (epoch !== generation || session.view().busy) return;
      token.value = ""; void session.login({ mode: "operator", useSavedToken: true });
    }));
    if (view.mode === "login" && view.canUseSavedOperator) fields.append(button("免密登录个人账号", () => {
      if (epoch !== generation || session.view().busy) return;
      void session.switchToPersonal().then(url => { window.location.assign(url); }, error => { message.textContent = errorMessage(error); message.hidden = false; });
    }));
    form.addEventListener("submit", event => {
      event.preventDefault(); if (epoch !== generation || session.view().busy) return;
      const mode: AuthMode = view.mode;
      const values = mode === "operator" ? { mode, token: token.value } : mode === "register"
        ? { mode, username: username.value, password: password.value, displayName: displayName.value }
        : { mode, username: username.value, password: password.value };
      password.value = ""; token.value = "";
      void session.login(values);
    });
    const message = status(); message.textContent = view.message || (view.status === "restoring" ? "正在恢复登录…" : ""); message.hidden = !message.textContent;
    form.append(fields); panel.append(modes, form, message);
    // R4: the other way in, for people who work through the DingTalk robot.
    if (view.mode !== "operator") panel.append(note("用钉钉机器人登录：私聊机器人发送「登录」即可收到一次性链接"));
    if (view.warning) panel.append(note(view.warning, "message warning"));
    screen.append(panel); root.append(screen);
  }
  function updateList() { listUI?.update(records, route(currentHash).page === "list" ? (route(currentHash) as { selected: string | null }).selected : null, loading, listMessage, actionBusy, loaded); }
  function notice(message: string) { if (shellMessage) { shellMessage.textContent = message; shellMessage.hidden = !message; } }
  function upsert(saved: AgentRecord) { records = records.some(item => item.agentId === saved.agentId) ? records.map(item => item.agentId === saved.agentId ? saved : item) : [...records, saved]; }
  async function reloadList() {
    if (!ready || actionBusy) return;
    const epoch = generation, load = ++loadEpoch;
    loading = true; listMessage = ""; updateList();
    try {
      const result = await loadAgents(request);
      if (!current(epoch) || load !== loadEpoch) return;
      records = result; loaded = true;
      if (audience === "participant") void loadCounts();
    } catch (error) { if (current(epoch) && load === loadEpoch) listMessage = errorMessage(error); }
    finally {
      if (current(epoch) && load === loadEpoch) {
        loading = false; updateList(); countHook?.();
        if (!editor && (route(currentHash).page === "edit" || (route(currentHash).page === "feature" && (route(currentHash) as { key?: string }).key === "agentAssistant"))) renderRoute();
      }
    }
  }
  /** Session counts are an enhancement: when /installations cannot be read the list shows a dash. */
  async function loadCounts() {
    const epoch = generation;
    try { const counts = await loadSessionCounts(request); if (!current(epoch)) return; sessionCounts = counts; }
    catch { if (!current(epoch)) return; sessionCounts = null; }
    updateList(); if (editor) editorUI?.update(editor.view(), editorReloading);
  }
  async function reloadModels() {
    if (!ready) return;
    const epoch = generation, load = ++modelEpoch;
    const apply = (next: ModelChoices) => {
      if (!current(epoch) || load !== modelEpoch) return;
      models = next; modelMessage = next.modelMessage ?? "";
      editorUI?.updateModels(models, modelMessage); createUI?.refreshModels();
    };
    try {
      apply(await loadModels(request, apply));
    } catch (error) { if (current(epoch) && load === modelEpoch) modelMessage = errorMessage(error); }
    // Catalog is account-scoped, not document-scoped. Update only live model
    // controls; a late catalog must not rebuild the focused name/instruction.
    if (current(epoch) && load === modelEpoch) editorUI?.updateModels(models, modelMessage);
  }
  async function toggle(target: AgentRecord) {
    if (!ready || actionBusy) return;
    const epoch = generation, action = ++actionEpoch;
    const enabled = !target.enabled;
    const confirmed = await dialogs.ask("确认" + (enabled ? "启用" : "停用") + " Agent", `${target.displayName} · ${target.agentId} · v${target.revision}。此操作只修改启用状态，不运行 Agent 或发送消息。`, [["cancel", "取消"], ["confirm", enabled ? "确认启用" : "确认停用"]], "cancel");
    if (confirmed !== "confirm" || !current(epoch) || action !== actionEpoch) return;
    actionBusy = true; loadEpoch++; loading = false; updateList(); if (editor) editorUI?.update(editor.view(), true);
    try {
      const saved = await toggleAgent(request, target, enabled);
      if (!current(epoch) || action !== actionEpoch) return;
      upsert(saved); listMessage = "已保存启用状态。";
    } catch (error) { if (current(epoch) && action === actionEpoch) listMessage = errorMessage(error) + " 请重新加载确认当前状态。"; }
    // The outcome is reported in the list, so a navigation-refusal notice set
    // while this action was in flight must not outlive it.
    finally { if (current(epoch) && action === actionEpoch) { actionBusy = false; notice(""); updateList(); if (editor) editorUI?.update(editor.view()); } }
  }
  async function removeAgent(target: AgentRecord) {
    if (!ready || actionBusy || target.enabled) return;
    const epoch = generation, action = ++actionEpoch;
    const confirmed = await dialogs.ask("删除 Agent", `删除 ${target.displayName}？历史执行记录和工作目录会保留；仍有关联时会拒绝删除。`, [["cancel", "取消"], ["confirm", "确认删除"]], "cancel");
    if (confirmed !== "confirm" || !current(epoch) || action !== actionEpoch) return;
    actionBusy = true; updateList();
    try {
      await request("/agents/" + encodeURIComponent(target.agentId), { method: "DELETE", body: { expectedRevision: target.revision } });
      if (!current(epoch) || action !== actionEpoch) return;
      records = records.filter(agent => agent.agentId !== target.agentId);
      currentHash = canonical(listHash(null)); replaceHash(currentHash); listMessage = "Agent 已删除。";
    } catch (error) { if (current(epoch) && action === actionEpoch) listMessage = errorMessage(error) + " 请重新加载确认状态。"; }
    finally { if (current(epoch) && action === actionEpoch) { actionBusy = false; updateList(); } }
  }
  function dirtyQuestion() { return dialogs.ask("有未保存的更改", "所有配置分类共用一份草稿。请选择继续编辑、放弃草稿，或保存后离开。", [["stay", "继续编辑"], ["discard", "放弃并离开"], ["save", "保存并离开"]] as const, "stay"); }
  function rememberList(next: string) {
    if (route(currentHash).page === "list" && route(next).page !== "list") { returnHash = currentHash; listScroll = window.scrollY; }
  }
  function hasWorkspaceNavigationFocus() {
    const navigation = workspaceNavigation;
    return Boolean(navigation?.isConnected && Array.from(navigation.querySelectorAll("button")).some(control => control === document.activeElement));
  }
  function focusNavigationDestination() {
    const navigation = workspaceNavigation;
    const selected = Array.from(navigation?.querySelectorAll("button") ?? []).find(control => control.getAttribute("aria-current") === "page" || control.getAttribute("aria-selected") === "true");
    const target = selected ?? pageHost?.querySelector("h1");
    if (!target?.isConnected) return;
    if (!selected) target.tabIndex = -1;
    target.focus();
  }
  async function navigate(hash: string, logout = false, toPersonal = false) {
    const next = canonical(hash), epoch = generation;
    if (!ready || actionBusy || editorReloading || contextualEditor?.isBusy() || activeFeature?.isBusy() || historyNavigation !== null || historyMove) {
      // A refused navigation must say why; a silent return reads as a dead console.
      if (!ready) return;
      if (actionBusy || editorReloading) notice("当前有操作正在进行，请等待完成后再切换。");
      else if (contextualEditor?.isBusy()) notice("当前编辑器有进行中的操作，请先暂停或等待完成后再切换。");
      else if (activeFeature?.isBusy()) notice("当前页面有进行中的操作，请先暂停或等待完成后再切换。");
      else notice("正在等待浏览器历史归位，请重试。");
      return;
    }
    if (!logout && next === currentHash) return;
    // Capture before a leave dialog changes focus. Only the successful,
    // same-account navigation may replace this soon-to-be-detached control.
    const restoreNavigationFocus = hasWorkspaceNavigationFocus();
    const navigation = ++navEpoch, finishLeave = beginFeatureLeave();
    try {
      if (editor) {
        const target = editor;
        if (!await target.leave(dirtyQuestion) || !current(epoch) || navigation !== navEpoch || editor !== target) return;
        resetEditor();
      }
      if (activeFeature) {
        const target = activeFeature, sourcePosition = position;
        const overlayAllowed = await contextualEditor?.beforeLeave() ?? true;
        if (!current(epoch) || navigation !== navEpoch || activeFeature !== target) return;
        if (!overlayAllowed) { notice("当前编辑器有未处理的操作或草稿，请先处理后再切换。"); return; }
        const allowed = await target.beforeLeave();
        if (!current(epoch) || navigation !== navEpoch || activeFeature !== target) return;
        if (!allowed) {
          // A detached page holds nothing it can protect; refusing there would
          // strand navigation and logout with no recovery short of a reload.
          if (!target.node.isConnected) resetFeature();
          else { notice("当前页面有未处理的操作或草稿，请先处理后再切换。"); return; }
        }
        // A Back during save may still be restoring the source pointer. Pushing
        // now would truncate that entry and strand the queued history movement.
        if (historyPosition(window.history.state) !== sourcePosition) locationChanged();
        for (let movement = pendingHistoryMove(); movement; movement = pendingHistoryMove()) {
          await movement.promise;
          if (!current(epoch) || navigation !== navEpoch || activeFeature !== target) return;
        }
        // Something else moved the browser's pointer while this navigation was
        // awaiting (a traversal, or the watchdog re-anchoring). That path owns the
        // outcome and has already re-rendered, so this one just stops.
        if (position !== sourcePosition || historyPosition(window.history.state) !== sourcePosition) return;
        resetFeature();
      }
      if (!current(epoch) || navigation !== navEpoch) return;
      dialogs.reset();
      if (logout) { void session.logout().then(() => { if (toPersonal && !disposed && session.view().status === "signed_out" && session.view().mode !== "login") session.setMode("login"); }); return; }
      rememberList(next); currentHash = next; pushHash(next); renderRoute();
      if (restoreNavigationFocus) focusNavigationDestination();
    } finally { finishLeave(); }
  }
  async function traverse(destination: HistoryEntry) {
    const epoch = generation, source = { position, hash: currentHash };
    const restoreNavigationFocus = hasWorkspaceNavigationFocus();
    // Back/Forward during any save (including a button's Save-and-leave) must
    // not cancel editor.leave(). Restore the pointer, not the transaction.
    if (saving()) {
      await moveHistory(source, () => current(epoch)); return;
    }
    const navigation = ++navEpoch;
    if (historyNavigation !== null) dialogs.reset();
    historyNavigation = navigation;
    const valid = () => current(epoch) && navigation === navEpoch;
    const finishLeave = beginFeatureLeave();
    try {
      if (!ready) { position = destination.position; currentHash = "#agents"; landingPending = true; replaceHash(currentHash); return; }
      const blocked = actionBusy || editorReloading || saving();
      const guarded = blocked || dirty() || Boolean(contextualEditor?.isOpen());
      // First restore the source cursor. This keeps the destination untouched
      // on Stay and ensures Save updates the source entry (new -> saved id).
      // Even a clean overlay may refuse its awaited leave hook.
      if (guarded && !await moveHistory(source, valid)) {
        // The valid() guard is belt and braces: moveHistory already returns false
        // for an invalid waiter, and a reset nulls shellMessage, so no reachable
        // interleaving writes this notice onto another account's shell.
        if (valid()) notice("浏览器历史未归位，本次返回已取消；请重试。");
        return;
      }
      if (!valid()) return;
      if (blocked) { notice("当前有操作正在进行，请等待完成后再返回。"); return; }
      if (editor) {
        const target = editor;
        if (!await target.leave(dirtyQuestion) || !valid() || editor !== target) return;
        resetEditor();
      }
      if (activeFeature) {
        const target = activeFeature;
        const overlayAllowed = await contextualEditor?.beforeLeave() ?? true;
        if (!valid() || activeFeature !== target) return;
        if (!overlayAllowed) { notice("当前编辑器有未处理的操作或草稿，请先处理后再返回。"); return; }
        const allowed = await target.beforeLeave();
        if (!valid() || activeFeature !== target) return;
        if (!allowed) {
          if (target.node.isConnected) {
            // Every refusal implies a fence or a draft, so this traversal was
            // guarded and the source cursor is already restored above; only the
            // reason is missing. A silent return reads as a dead console.
            notice("当前页面有未处理的操作或草稿，请先处理后再返回。");
            return;
          }
          resetFeature();
        } else resetFeature();
      }
      if (!valid()) return;
      dialogs.reset();
      if (guarded && !await moveHistory(destination, valid)) {
        if (valid()) notice("浏览器历史未归位，本次切换已取消；请重试。");
        return;
      }
      if (!valid()) return;
      const next = canonical(destination.hash);
      rememberList(next); position = destination.position; currentHash = next;
      replaceHash(next); renderRoute();
      if (restoreNavigationFocus) focusNavigationDestination();
    } finally { finishLeave(); if (historyNavigation === navigation) historyNavigation = null; }
  }
  function locationChanged() {
    let at = historyPosition(window.history.state);
    if (at === null) {
      // A direct location.hash edit appends an entry and truncates Forward.
      at = observed.position + 1;
      window.history.replaceState(historyState(at), "", window.location.pathname + window.location.search + window.location.hash);
    }
    // The open URL carries the operator credential in the fragment. When the
    // console document is already live at this origin (the normal state after
    // an explicit login and logout), the arrival is a same-document navigation:
    // entry.ts never re-runs, so the credential must be consumed here instead of
    // being rewritten away by the not-ready route below.
    const incoming = fragmentTokenOf(window.location.hash);
    if (incoming !== null) {
      // The arrival appended a real entry, so adopt its position before
      // rewriting it: stamping the old one leaves two entries with the same
      // label and the next Back press matches `observed` and does nothing.
      position = at;
      observed = { position: at, hash: window.location.hash };
      replaceHash(currentHash);
      void session.restore(incoming);
      return;
    }
    // Scrub unrecognized fragments before a leave question can preserve them in
    // a forward entry. Never retain arbitrary input (including URL secrets).
    if (route(window.location.hash).page === "not-found") {
      window.history.replaceState(historyState(at), "", window.location.pathname + window.location.search + "#not-found");
    }
    const actual = { position: at, hash: window.location.hash };
    const movement = historyMove;
    if (movement && (sameEntry(actual, movement.entry) || (movement.generation !== generation && actual.position === movement.entry.position))) {
      observed = actual; historyMove = null;
      const live = movement.generation === generation;
      movement.finish(live);
      if (!live) {
        const epoch = generation;
        void moveHistory({ position, hash: currentHash }, () => !disposed && generation === epoch);
      }
      return;
    }
    if (sameEntry(observed, actual)) return; // paired popstate + hashchange
    observed = actual;
    if (movement) { historyMove = null; movement.finish(false); }
    void traverse(actual);
  }
  function shell(view: SessionView) {
    root.replaceChildren(); root.setAttribute("aria-busy", "false");
    const participant = !view.operator;
    audience = participant ? "participant" : "operator";
    // Settle the hash for who this is: a default landing becomes Home, and
    // participant-only spellings (#tasks/mine) or operator-only ones (#home) are normalised.
    const settled = landingPending ? (participant ? "#home" : "#health") : canonical(currentHash);
    landingPending = false;
    if (settled !== currentHash) { currentHash = settled; replaceHash(currentHash); }
    const epoch = generation, app = el("div", participant ? "app participant-shell" : "app"), sidebar = el("aside", "sidebar");
    if (participant) sidebar.setAttribute("aria-label", "参与者导航");
    const brand = el("div", "brand"), symbol = el("span", "brand-symbol");
    symbol.setAttribute("aria-hidden", "true");
    symbol.append(el("i"), el("i"), el("i"));
    brand.append(symbol, document.createTextNode("VoxLoom"));
    sidebar.append(brand, note(view.operator ? "平台操作" : "参与者工作台", "workspace-label"));
    const nav = el("nav", "nav"); nav.setAttribute("aria-label", "主要导航");
    navigationButtons.clear();
    let agentsCount: HTMLElement | null = null;
    roomsBadge = null;
    const entries = participant
      ? [["home", "首页", "agents"], ["tasks", "我的任务", "board"], ["agents", "Agents", "model"], ["personal", "个人资源", "tool"], ["channels", workspaceRoutes.channels.label, "chat"], ["digital-twins", "数字分身", "model"], ["shares", "共享给群", "link"]] as const
      : [["access", operatorRoutes.access.label, "user"], ["supply", operatorRoutes.supply.label, "library"], ["rooms", operatorRoutes.rooms.label, "board"], ["health", operatorRoutes.health.label, "tool"], ["config", operatorRoutes.config.label, "settings"], ["logs", operatorRoutes.logs.label, "pulse"]] as const;
    for (const [key, label, symbol] of entries) {
      const control = button(label, () => { if (current(epoch)) void navigate("#" + key); });
      control.prepend(icon(symbol));
      if (key === "rooms") { roomsBadge = el("span", "nav-count"); roomsBadge.hidden = true; roomsBadge.setAttribute("title", "待分配的群"); control.append(roomsBadge); }
      if (participant && key === "tasks") {
        attentionBadge = el("span", "nav-count"); attentionBadge.hidden = true; attentionBadge.setAttribute("title", "待处理任务");
        control.append(attentionBadge);
      }
      navigationButtons.set(key, control); nav.append(control);
    }
    sidebar.append(nav);
    if (participant) {
      const help = el("p", "rail-help");
      help.append(el("span", "", "选择服务，开始对话。"), el("span", "", "个人定制只对自己生效。"));
      const bottom = el("div", "rail-bottom");
      // The user block is a menu: 我的账号 (identity and keys) and 退出登录.
      const name = view.user?.displayName || view.user?.username || "", person = el("div", "rail-person"), who = el("div");
      who.append(el("strong", "", name), el("small", "", "参与者"));
      const trigger = el("button", "rail-person-trigger"); trigger.type = "button"; trigger.setAttribute("aria-haspopup", "menu"); trigger.setAttribute("aria-expanded", "false");
      trigger.append(el("span", "avatar", (name || "?").slice(0, 1)), who);
      const menu = el("div", "rail-menu"); menu.setAttribute("role", "menu"); menu.hidden = true;
      trigger.setAttribute("aria-label", "账号菜单 · " + name);
      menu.setAttribute("aria-label", "账号");
      const setMenu = (open: boolean) => {
        menu.hidden = !open;
        trigger.setAttribute("aria-expanded", String(open));
        if (open) accountItem.focus();
      };
      trigger.addEventListener("click", () => setMenu(menu.hidden));
      const accountItem = button("我的账号", () => { setMenu(false); if (current(epoch)) void navigate("#account"); }, "rail-menu-item");
      accountItem.dataset.base = "rail-menu-item"; accountItem.setAttribute("role", "menuitem"); navigationButtons.set("account", accountItem);
      // R9: 设置 (模型 / 联网搜索 key / 密码) lives under the account menu, not in the sidebar.
      const settingsItem = button("设置", () => { setMenu(false); if (current(epoch)) void navigate("#settings"); }, "rail-menu-item");
      settingsItem.dataset.base = "rail-menu-item"; settingsItem.setAttribute("role", "menuitem"); navigationButtons.set("settings", settingsItem);
      const logoutItem = button("退出登录", () => { setMenu(false); if (current(epoch)) void navigate(currentHash, true); }, "rail-menu-item"); logoutItem.setAttribute("role", "menuitem");
      const items = [accountItem, settingsItem, logoutItem];
      for (const item of items) item.tabIndex = -1;
      menu.append(...items); person.append(trigger, menu);
      person.addEventListener("keydown", event => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const index = items.indexOf(event.target as HTMLButtonElement);
        const last = items.length - 1;
        const next = event.key === "Home" ? 0 : event.key === "End" ? last
          : event.key === "ArrowDown" ? (index + 1) % items.length : index <= 0 ? last : index - 1;
        if (menu.hidden) setMenu(true);
        items[next]!.focus();
      });
      person.addEventListener("focusout", event => {
        if (!person.contains(event.relatedTarget as Node | null)) setMenu(false);
      });
      app.addEventListener("click", (event: Event) => { let node = event.target as Node | null; while (node && node !== person) node = node.parentNode; if (!node) setMenu(false); });
      app.addEventListener("keydown", (event: KeyboardEvent) => { if (event.key === "Escape" && !menu.hidden) { setMenu(false); trigger.focus(); } });
      bottom.append(person); sidebar.append(help, bottom);
    }
    const main = el("div", "shell"), topbar = el("header", "topbar");
    const identity = view.operator ? "平台操作者" : view.user?.displayName || view.user?.username || "";
    breadcrumb = el("span", "breadcrumbs");
    breadcrumbRoot = el("span", "", participant ? "个人工作空间" : "平台管理");
    const breadcrumbSlash = el("span", "slash", "/");
    breadcrumbPage = el("b");
    breadcrumb.append(breadcrumbRoot, breadcrumbSlash, breadcrumbPage);
    if (!participant) breadcrumb.append(el("span", "compact-path"));
    const actions = el("span", "top-actions");
    const who = el("span", "identity");
    who.append(el("span", "avatar", (identity || "?").slice(0, 1)), document.createTextNode(identity));
    const logout = button("退出登录", () => { if (current(epoch)) void navigate(currentHash, true); });
    if (!participant) {
      const personal = button("切换到个人账号", () => { if (current(epoch)) void navigate(currentHash, true, true); });
      actions.append(who, personal, logout);
    }
    topbar.append(breadcrumb, actions);
    shellMessage = status(); shellMessage.className = "shell-message"; shellMessage.hidden = true;
    pageHost = el("div", "shell-body");
    main.append(topbar);
    if (view.warning) main.append(note(view.warning, "message warning"));
    main.append(shellMessage, pageHost); app.append(sidebar, main); root.append(app);
    updateAgentsCount();
    renderRoute();
    function updateAgentsCount() { if (agentsCount) agentsCount.textContent = loaded ? String(records.length) : ""; }
    countHook = updateAgentsCount;
  }
  const personalTasksBase = "/api/auth/v1/personal-tasks";
  /** Operator badge on 群接入: rooms.pending from the platform health read, hidden at 0 or whenever the count cannot be read. */
  function showRooms(count: number) {
    const badge = roomsBadge; if (!badge) return;
    badge.replaceChildren();
    if (count > 0) badge.append(String(count), el("span", "visually-hidden", "，" + count + " 个群待分配"));
    badge.hidden = count <= 0;
  }
  const roomsPending = (value: unknown): number => { const count = (value as { rooms?: { pending?: unknown } } | null)?.rooms?.pending; return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0; };
  let roomsEpoch = 0;
  async function refreshRooms() {
    if (!ready || audience !== "operator" || !roomsBadge) return;
    const epoch = generation, sequence = ++roomsEpoch;
    try {
      const value = await request("/platform/health");
      if (current(epoch) && sequence === roomsEpoch) showRooms(roomsPending(value));
    } catch { if (current(epoch) && sequence === roomsEpoch) showRooms(0); }
  }
  /** Participant badge: summary.attention, hidden at 0 or whenever the count cannot be read. */
  function showAttention(count: number) {
    const badge = attentionBadge; if (!badge) return;
    badge.replaceChildren();
    if (count > 0) { badge.append(String(count), el("span", "visually-hidden", "，" + count + " 件待处理")); }
    badge.hidden = count <= 0;
  }
  const attentionCount = (value: unknown): number => { const count = (value as { attention?: unknown } | null)?.attention; return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0; };
  /** My tasks reads the summary itself on every render and action; the shell then reuses that answer instead of asking again. */
  const tasksPageActive = () => { const value = route(currentHash); return value.page === "task" || (value.page === "feature" && value.key === "personalTasks"); };
  async function refreshAttention() {
    if (!ready || audience !== "participant" || !attentionBadge) return;
    const epoch = generation, sequence = ++attentionEpoch;
    try {
      const value = await request(personalTasksBase + "/summary");
      if (!current(epoch) || sequence !== attentionEpoch) return;
      showAttention(attentionCount(value));
    } catch { if (current(epoch) && sequence === attentionEpoch) showAttention(0); }
  }
  function fallbackTarget(): readonly [string, string] { return audience === "participant" ? ["返回首页", "#home"] : ["返回运行与健康", "#health"]; }
  /** Participant sidebar highlight: one entry per top-level group; Agent list, editor and teams belong to Agents. */
  function participantNavKey(value: Route): string | null {
    if (value.page === "home") return "home";
    if (value.page === "task") return "tasks";
    if (value.page === "not-found") return null;
    if (value.page !== "feature") return "agents";
    if (value.root === "teams" || value.root === "agents") return "agents";
    return value.root;
  }
  function participantPageName(value: Route): string {
    switch (value.page) {
      case "home": return "首页";
      case "task": return "我的任务 / 任务详情";
      case "not-found": return "未找到页面";
      case "feature": {
        if (value.root === "account") return "我的账号";
        if (value.root === "agents") return "Agents / 配置助手";
        if (value.root === "shares") return "共享给群";
        if (value.root === "settings") return "设置";
        const group = groupOf(value.root);
        return group ? group.views.length > 1 ? group.label + " / " + (group.views.find(child => child.key === value.key)?.label ?? features[value.key].label) : group.label : features[value.key].label;
      }
      default: return "Agents / 助手";
    }
  }
  function renderFeature(value: FeatureRoute | HomeRoute, taskId?: string, taskTab?: "collab" | "telemetry") {
    if (!pageHost) return;
    const key = value.key;
    if (key !== "agentAssistant" && features[key].operatorOnly && !session.view().operator) {
      resetFeature();
      const denied = el("section", "page"), epoch = generation, [back, backHash] = fallbackTarget();
      denied.append(el("h1", "", "无权访问"), note("此页面仅供平台操作者使用。个人帐号不能读取或更改平台管理数据。"),
        button(back, () => { if (current(epoch)) void navigate(backHash); }));
      pageHost.replaceChildren(denied); return;
    }
    // A rendered route includes its root AND subview. navigate/traverse must
    // finish the old child's beforeLeave before arriving here with a new route.
    if (activeFeature && activeFeatureRoute === currentHash) return;
    resetFeature();
    const epoch = generation, instance = ++featureEpoch;
    const live = () => current(epoch) && instance === featureEpoch;
    const guard = () => { if (!live()) throw staleScope(); };
    const leave = { pending: 0 };
    featureLeave = leave;
    const context: FeatureContext = {
      session: session.view(), isCurrent: live, guard,
      request: async (path, options) => {
        guard();
        try {
          const value = await request(path, options); guard();
          if (path === "/platform/health" && audience === "operator" && (!options?.method || options.method === "GET")) { roomsEpoch++; showRooms(roomsPending(value)); }
          // The rooms page's own list is the same definition as health's rooms.pending: while it is open, it feeds the badge.
          if (path === "/platform/rooms" && audience === "operator" && (!options?.method || options.method === "GET")) { roomsEpoch++; showRooms(Array.isArray((value as { pending?: unknown } | null)?.pending) ? (value as { pending: unknown[] }).pending.length : 0); }
          if (path === personalTasksBase + "/summary" && (!options?.method || options.method === "GET")) { attentionEpoch++; showAttention(attentionCount(value)); }
          // A personal-task command changes what needs attention; the badge must not wait for navigation.
          // On My tasks the page re-reads the summary right after the command, which updates the badge.
          else if (options?.method && options.method !== "GET" && path.startsWith(personalTasksBase) && !tasksPageActive()) void refreshAttention();
          return value;
        }
        catch (error) { guard(); if (path === personalTasksBase + "/summary") { attentionEpoch++; showAttention(0); } if ((path === "/platform/health" || path === "/platform/rooms") && audience === "operator") { roomsEpoch++; showRooms(0); } throw error; }
      },
      notify: message => { guard(); notice(message); },
      navigate: hash => { guard(); void navigate(hash); },
      replaceSubviewHash: hash => {
        guard();
        const allowed = value.key === "personalTasks" ? /^#tasks\/[a-f0-9-]{36}(\/(?:collab|telemetry))?$/.test(hash) : value.key === "workAccounts" ? /^#personal\/accounts(?:\/marketplace|\/plugins\/[a-z][a-z0-9-]{0,63})?$/.test(hash) : value.key === "teams" && /^#teams\/[^/?#]+$/.test(hash);
        if (!allowed) return;
        currentHash = hash; activeFeatureRoute = hash; replaceHash(hash);
      },
      openEditor: async options => {
        guard();
        if (leave.pending) throw new Error("当前页面正在切换，请等待完成后再打开编辑器。");
        try { const result = await overlay.open(options); guard(); return result; }
        catch (error) { guard(); throw error; }
      },
      dialogs: {
        reset() { if (live()) dialogs.reset(); },
        async ask<T extends string>(title: string, description: string, choices: ReadonlyArray<readonly [T, string]>, fallback: T): Promise<T> {
          guard(); const answer = await dialogs.ask(title, description, choices, fallback); guard(); return answer;
        },
      },
    };
    // This host belongs to a FeatureContext, not to its overlay's frozen workflow
    // context. The shell-owned Agent editor needs its own captured scope later.
    const overlay = createContextualEditorHost(context, root);
    contextualEditor = overlay;
    let candidate: unknown, installed = false;
    try {
      candidate = value.root === "config" && value.key === "settings"
        ? createSettingsPage(context, value.view === "runtime" ? "settings" : value.view === "web" ? "web" : "models")
        : value.key === "personalTasks" && audience === "operator" && taskId !== undefined ? createPlatformTaskTracePage(context, taskId)
        : value.key === "digitalTwins" ? createDigitalTwinsPage(context,{...("twinId" in value&&value.twinId?{twinId:value.twinId}:{}),...("tab" in value&&value.tab?{tab:value.tab}:{}),...("legacy" in value&&value.legacy?{legacy:true as const}:{})}) : value.key === "workAccounts" ? createPersonalResourcesPage(context, {view: "pluginView" in value ? value.pluginView : "installed", ...("pluginId" in value && value.pluginId ? {pluginId: value.pluginId} : {})}) : value.key === "agentAssistant" ? createAgentAssistantPage(context, value.id) : value.key === "personalTasks" ? createPersonalTasksPage(context, taskId, taskTab) : value.key === "teams" ? createTeamsPage(context, "id" in value ? value.id : undefined) : features[value.key].create(context);
      guard();
      if (!isFeaturePage(candidate)) throw new Error("Invalid feature page");
      const page = candidate;
      activeFeature = page; activeFeatureRoute = currentHash; installed = true;
      page.node.setAttribute("data-feature", key);
      // Participants get one tab row per group (spec §2): Agents, 我的任务, 个人资源, 会话与渠道. Hidden task views
      // (deep links only), a routed task, Home, 共享给群, 设置 and 我的账号 have none.
      const operatorRoot = value.root in operatorRoutes, view = (value as { view?: string }).view;
      if (audience === "participant") {
        workspaceNavigation = value.root === "tasks" ? (taskId === undefined && (view === "mine" || view === "schedules") ? createWorkspaceNavigation("tasks", view, hash => { if (live()) void navigate(hash); }) : null)
          : value.root === "personal" ? createWorkspaceNavigation(value.root, view ?? null, hash => { if (live()) void navigate(hash); }) : null;
      } else {
        // 协作团队 keeps its own root (it navigates by `#teams/<id>`) but shows the 用户与授权 tab row.
        const subnav = taskId !== undefined || value.root === "account" || value.root === "home" || value.root === "agents" || (operatorRoot && operatorRoutes[value.root as keyof typeof operatorRoutes].views.length < 2);
        workspaceNavigation = value.root === "teams" ? createWorkspaceNavigation("access", "teams", hash => { if (live()) void navigate(hash); })
          : subnav ? null : createWorkspaceNavigation(value.root as never, view as string, hash => { if (live()) void navigate(hash); });
      }
      pageHost.replaceChildren(...(workspaceNavigation ? [workspaceNavigation] : []), page.node);
      void page.refresh().catch(error => { if (live()) notice(errorMessage(error)); });
    } catch {
      const owned = live();
      // A factory can open an overlay before returning any usable page. Fence
      // that context FIRST; cleanup must not depend on activeFeature existing.
      if (owned) { try { resetFeature(); } catch { /* A broken page cannot prevent recovery. */ } }
      if (!installed) {
        try {
          const partial = candidate as Partial<FeaturePage> | null | undefined;
          if (typeof partial?.dispose === "function") partial.dispose();
        } catch { /* Malformed factories may also return broken cleanup. */ }
      }
      if (!owned || !current(epoch)) return;
      dialogs.reset();
      const failed = el("section", "page"), failedEpoch = featureEpoch, source = currentHash;
      const retryCurrent = () => current(epoch) && featureEpoch === failedEpoch && currentHash === source && failed.isConnected;
      const [back, backHash] = fallbackTarget();
      failed.append(el("h1", "", "页面未能加载"), note("请重试，或从导航选择其他页面。"),
        button("重试", () => { if (retryCurrent()) renderRoute(); }),
        button(back, () => { if (retryCurrent()) void navigate(backHash); }));
      pageHost.replaceChildren(failed);
    }
  }
  function renderRoute() {
    a2aShareUI?.close();
    if (!ready || !pageHost) return;
    // Refusal copy belongs to the navigation that was declined. Once a route is
    // on screen, leaving that copy up reads as a complaint about the new page.
    notice("");
    const value = route(currentHash), epoch = generation, participant = audience === "participant";
    const selectedKey = participant ? participantNavKey(value)
      : value.page === "feature" ? (value.root === "teams" ? "access" : value.root) : value.page === "task" ? "health" : value.page === "not-found" ? null : value.page === "home" ? null : audience === "operator" ? "access" : "agents";
    for (const [key, control] of navigationButtons) {
      const active = key === selectedKey;
      control.className = ((control.dataset.base ?? "") + (active ? " active" : "")).trim();
      control.setAttribute("aria-current", active ? "page" : "false");
    }
    const platformAgent = audience === "operator" && (value.page === "list" || value.page === "new" || value.page === "edit");
    const group = platformAgent ? operatorRoutes.access
      : value.page === "feature" && value.root !== "account" && value.root !== "agents" && (value.root !== "teams" || !participant) ? groupOf(value.root === "teams" ? "access" : value.root) : null;
    if (participant) {
      if (breadcrumbPage) breadcrumbPage.textContent = participantPageName(value);
    } else {
      if (breadcrumbRoot) {
        breadcrumbRoot.textContent = "平台管理";
        const compact = breadcrumb?.querySelector(".compact-path");
        if (compact) compact.textContent = group?.label ?? "平台管理";
      }
      if (breadcrumbPage) breadcrumbPage.textContent = platformAgent ? operatorRoutes.access.label + " / 平台 Agent" : value.page === "feature"
        ? group && group.views.length > 1 ? group.label + " / " + (group.views.find(child => value.root === "config" ? child.view === value.view : child.key === value.key)?.label ?? "") : group?.label ?? (value.key === "agentAssistant" ? "Agents" : features[value.key].label)
        : value.page === "task" ? "运行与健康 / 任务执行过程" : value.page === "not-found" ? "未找到页面" : "平台管理";
    }
    // Home and My tasks both read the summary themselves (Home for the rehearsal banner), and that read feeds the badge.
    if (!tasksPageActive() && value.page !== "home") void refreshAttention();
    if (!participant && !(value.page === "feature" && (value.key === "healthExceptions" || value.key === "rooms"))) void refreshRooms();
    if (value.page === "feature" && value.key !== "agentAssistant") { listUI = null; closeCreate(); renderFeature(value); return; }
    if (value.page === "task") { listUI = null; renderFeature({ page: "feature", root: "tasks", view: "mine", key: "personalTasks" }, value.id, value.tab); return; }
    if (value.page === "home") { listUI = null; renderFeature({ page: "feature", root: "home", key: "home" }); return; }
    if (activeFeature) resetFeature();
    workspaceNavigation = null;
    if (value.page !== "list" && value.page !== "new") closeCreate();
    if (value.page === "not-found") {
      listUI = null;
      const page = el("section", "page"), source = currentHash, [back, backHash] = fallbackTarget();
      const live = () => current(epoch) && currentHash === source && page.isConnected;
      page.append(el("h1", "", "未找到页面"), note("链接无效或页面不存在。请从导航重新选择。"),
        button(back, () => { if (live()) void navigate(backHash); }));
      pageHost.replaceChildren(page); return;
    }
    if (value.page === "list" || value.page === "new") {
      editorUI?.dispose(); editorUI = null; closeAssistant();
      const activeList = () => current(epoch) && listUI === list && (route(currentHash).page === "list" || route(currentHash).page === "new");
      const list = createAgentList(filters, {
        ...(audience === "operator" ? { title: "平台 Agent", remove: (target: AgentRecord) => { if (activeList()) void removeAgent(target); } } : { sessionCount: (id: string) => sessionCounts?.get(id) ?? (sessionCounts ? 0 : null) }),
        create: () => { if (activeList()) openCreate(); },
        reload: () => { if (activeList()) void reloadList(); },
        select: id => { if (activeList() && route(currentHash).page === "list") { currentHash = canonical(listHash(id)); replaceHash(currentHash); updateList(); } },
        edit: id => { if (activeList()) void navigate(editHash(id)); },
        toggle: target => { if (activeList()) void toggle(target); },
        assistant: id => { if (activeList()) void navigate(assistantHash(id)); },
        ...(participant ? { share: (agent: AgentRecord) => {
          if (!activeList() || a2aShareUI) return;
          a2aShareUI = openA2aShare(agent, async () => {
            try {
              return await request("/api/auth/v1/a2a-invites", { method: "POST", body: {
                agentId: agent.agentId, expectedRevision: agent.revision,
              } });
            } finally {
              if (activeList()) void reloadList();
            }
          }, () => { a2aShareUI = null; });
        } } : {}),

      });
      listUI = list;
      mountAgentPage(list.node); updateList();
      if (value.page === "new") openCreate(true);
      return;
    }
    listUI = null; closeCreate();
    const editId = value.page === "edit" ? value.id : value.page === "feature" && value.key === "agentAssistant" ? value.id : null;
    if (value.page === "feature") assistantRequested = true;
    if (editor) { renderEditor(editor); return; }
    const record = editId === null ? undefined : records.find(item => item.agentId === editId);
    if (record) { openEditor(record); return; }
    const pending = el("section", "page"); pending.append(el("h1", "", "Agent 配置"), note(loading ? "正在读取配置…" : listMessage || (loaded ? "未找到这个 Agent，请重新加载或返回列表。" : "正在等待配置数据…")), button("返回列表", () => { void navigate("#agents"); }), button("重新加载", () => { void reloadList(); })); mountAgentPage(pending);
  }
  function mountAgentPage(node: HTMLElement) {
    workspaceNavigation = audience === "operator" ? createWorkspaceNavigation("access", "agents", hash => {
      if (node.isConnected && node.parentNode === pageHost) void navigate(hash);
    }) : null;
    pageHost?.replaceChildren(...(workspaceNavigation ? [workspaceNavigation] : []), node);
  }
  /** The Agent create drawer. `deepLink` is the #agents/new route: closing it settles on the plain list. */
  function openCreate(deepLink = false) {
    if (createUI || !pageHost) return;
    const epoch = generation, listInstance = listUI;
    const live = () => current(epoch) && listUI === listInstance && createUI !== null;
    createUI = openCreateAgentDrawer({
      catalog: () => models, modelMessage: () => modelMessage,
      loadKbs: () => request("/knowledge/visible"),
      requireKnowledgeConfirmation: audience === "participant",
      async create(draft) {
        if (!live()) throw staleScope();
        const saved = await saveAgent(request, null, draft, { requireKnowledgeConfirmation: audience === "participant" });
        if (!live()) return;
        upsert(saved); listMessage = "";
        const handle = createUI; createUI = null; handle?.close();
        void navigate(editHash(saved.agentId));
      },
      onClose() {
        const wasOpen = createUI !== null; createUI = null;
        if (wasOpen && current(epoch) && deepLink && currentHash === "#agents/new") { currentHash = "#agents"; replaceHash(currentHash); renderRoute(); }
      },
    });
  }
  function closeCreate() { const handle = createUI; createUI = null; handle?.close(); }
  function closeAssistant() { const handle = assistantUI; assistantUI = null; handle?.close(); }
  /** Opens the 配置助手 drawer over the current editor. Closing it from the #agents/:id/assistant route settles on the editor route. */
  function openAssistant(agentId: string) {
    if (assistantUI || !ready) return;
    const epoch = generation;
    // Tied to the drawer, not to one editor revision: the editor is rebuilt after every apply while the drawer stays open.
    let open = true;
    const live = () => open && current(epoch);
    const ctx: FeatureContext = {
      session: session.view(), isCurrent: live, guard: () => { if (!live()) throw staleScope(); },
      request: async (path, options) => { if (!live()) throw staleScope(); const result = await request(path, options); if (!live()) throw staleScope(); return result; },
      notify: message => { if (live()) notice(message); }, navigate: hash => { if (live()) void navigate(hash); },
      dialogs: { ask: async (title, description, choices, fallback) => { if (!live()) return fallback; return dialogs.ask(title, description, choices, fallback); }, reset() {} } as FeatureContext["dialogs"],
    };
    const page = createAgentAssistantPage(ctx, agentId, {}, { onAgentChanged: agentChanged });
    const panel = drawer({
      title: "配置助手", width: 1040,
      confirmClose: async () => await page.beforeLeave(),
      onClose: () => {
        open = false; if (assistantUI?.panel === panel) assistantUI = null;
        page.dispose();
        if (current(epoch) && route(currentHash).page === "feature" && currentHash === assistantHash(agentId)) { currentHash = editHash(agentId); replaceHash(currentHash); }
      },
    });
    assistantUI = { panel, close: () => panel.close() };
    panel.body.append(page.node); void page.refresh();
  }
  /** Opens the 导出给 operator drawer over the saved Agent. It reads the saved definition; unsaved edits are not exported. */
  function openAgentExport(agentId: string) {
    if (!ready) return;
    const epoch = generation;
    let open = true;
    const live = () => open && current(epoch);
    const ctx: FeatureContext = {
      session: session.view(), isCurrent: live, guard: () => { if (!live()) throw staleScope(); },
      request: async (path, options) => { if (!live()) throw staleScope(); const result = await request(path, options); if (!live()) throw staleScope(); return result; },
      notify: message => { if (live()) notice(message); }, navigate: hash => { if (live()) void navigate(hash); },
      dialogs: { ask: async (title, description, choices, fallback) => { if (!live()) return fallback; return dialogs.ask(title, description, choices, fallback); }, reset() {} } as FeatureContext["dialogs"],
    };
    const page = createAgentExportPanel(ctx, agentId);
    const panel = drawer({
      title: "导出给 operator", width: 720,
      confirmClose: async () => !page.isDirty() || (await dialogs.ask("放弃导出？", "已勾选的知识库和说明还没有提交。", [["stay", "继续编辑"], ["leave", "放弃"]], "stay")) === "leave",
      onClose: () => { open = false; page.dispose(); },
    });
    panel.body.append(page.node); void page.load();
  }
  /** The assistant (or a restore) wrote a new revision: bring records, list and a clean editor up to date. */
  function agentChanged(saved: AgentRecord, extra = "") {
    if (disposed) return;
    upsert(saved); updateList();
    if (!editor || editor.view().objectId !== saved.agentId) return;
    if (!editor.view().dirty && editor.view().status !== "saving") {
      const keep = assistantUI; assistantUI = null; resetEditor(); assistantUI = keep;
      openEditor(saved); notice("配置已更新到 v" + saved.revision + "。" + extra);
    } else notice("服务器版本已更新到 v" + saved.revision + "；你的未保存修改基于旧版本，保存时会提示冲突，可再载入最新。" + extra);
  }
  function openEditor(record: AgentRecord | null) {
    const epoch = generation;
    let original = record ? structuredClone(record) : null;
    const instance = createEditor<AgentDraft>({
      validate: value => validateAgentDraft(value, original === null) ?? validateAgentSelection(value, models, original),
      async save(input: EditorDocument<AgentDraft>) {
        const sourcePosition = position;
        const assert = () => {
          const view = instance.view();
          if (!current(epoch) || editor !== instance || view.objectId !== input.objectId || view.revision !== input.revision) throw staleScope();
        };
        assert();
        if (input.value.pzoneAccess === "public" && original?.pzoneAccess !== "public") {
          const decision = await dialogs.ask("允许匿名访客调用 Agent？", `${input.value.displayName} 将允许匿名访客无需登录即可创建单聊并调用，消耗所有者的模型额度。共享单聊不提供文件、命令、项目或仓库、知识库、MCP 和后台任务能力。请确认这一调用权限与消耗范围；此操作不会自动运行 Agent。`, [["cancel", "继续编辑"], ["confirm", "确认公开并保存"]], "cancel");
          assert();
          if (decision !== "confirm") throw new ApiError(0, "cancelled", "已取消公开保存，草稿已保留。");
        }
        assert(); loadEpoch++; loading = false;
        const saved = await saveAgent(request, original, input.value, {
          requireKnowledgeConfirmation: audience === "participant",
          guard: assert,
          async confirmMcp(ids) {
            assert();
            const decision = await dialogs.ask("添加 MCP 服务？", `该助手将可调用这些 MCP 服务的工具：${ids.join("、")}。写操作仍需你在钉钉里确认。`, [["cancel", "保留草稿"], ["confirm", "确认添加并保存"]], "cancel");
            assert(); return decision === "confirm";
          },
          async confirmReplacement(names) {
            assert();
            const decision = await dialogs.ask("替换已安装技能？", `以下同名技能的已安装内容将被替换：${names.join("、")}。已有固定快照仍保留；仅本次顶部保存会安装并应用新选择，不会运行 Agent。`, [["cancel", "保留草稿"], ["confirm", "确认替换并保存"]], "cancel");
            assert(); return decision === "confirm";
          },
        });
        assert();
        // A blocked Back may already be at the list while its restoring go()
        // is still queued. Wait for the actual source entry, not just our
        // logical position. Keeping this inside save also fences Save-and-leave.
        if (historyPosition(window.history.state) !== sourcePosition) locationChanged();
        while (historyMove) { await historyMove.promise; assert(); }
        if (position !== sourcePosition || historyPosition(window.history.state) !== sourcePosition) throw staleScope();
        currentHash = editHash(saved.agentId); replaceHash(currentHash);
        upsert(saved); original = saved; notice("已保存配置。未运行 Agent 或发送消息。");
        return { objectId: saved.agentId, revision: saved.revision, value: agentDraft(saved) };
      },
    });
    editor = instance; instance.open({ objectId: record?.agentId ?? null, revision: record?.revision ?? null, value: record ? agentDraft(record) : emptyAgentDraft() });
    renderEditor(instance);
    let priorStatus = instance.view().status;
    offEditor = instance.subscribe(view => {
      if (!current(epoch) || editor !== instance || view.status === "closed") return;
      const saved = priorStatus === "saving" && view.status === "editing" && !view.dirty;
      priorStatus = view.status;
      if (saved && view.objectId) renderEditor(instance);
      editorUI?.update(view, editorReloading);
    });
  }
  function renderEditor(instance: Editor) {
    if (!pageHost || editor !== instance || !instance.view().draft) return;
    const epoch = generation, viewEpoch = ++editorViewEpoch, snapshot = instance.view();
    const section = editorUI?.section() ?? "basic";
    contextualEditor?.dispose(); contextualEditor = null;
    editorUI?.dispose(); historyUI?.dispose(); historyUI = null;
    const live = () => current(epoch) && editor === instance && viewEpoch === editorViewEpoch
      && instance.view().objectId === snapshot.objectId && instance.view().revision === snapshot.revision;
    const valid = () => live() && !editorReloading && !actionBusy;
    const guard = () => { if (!live()) throw staleScope(); };
    const participant = audience === "participant";
    const agentId = snapshot.objectId;
    const scope = () => ({ isCurrent: live, guard, request: async (path: string, options?: Parameters<typeof request>[1]) => { guard(); const result = await request(path, options); guard(); return result; } });
    const savedRecord = () => records.find(item => item.agentId === agentId);
    // 历史 sits in the header; it needs its own feature-style context because it opens a drawer and a confirmation.
    let historyNode: HTMLElement | undefined;
    if (agentId) {
      const historyCtx: FeatureContext = { session: session.view(), isCurrent: live, guard, request: scope().request, notify: message => { if (live()) notice(message); }, navigate: hash => { if (live()) void navigate(hash); },
        dialogs: { ask: async (title: string, description: string, choices: ReadonlyArray<readonly [string, string]>, fallback: string) => live() ? dialogs.ask(title, description, choices as ReadonlyArray<readonly [never, string]>, fallback as never) : fallback, reset() {} } as unknown as FeatureContext["dialogs"] };
      historyUI = createAgentHistory(historyCtx, agentId, { current: savedRecord, onAgentChanged: agentChanged });
      historyNode = historyUI.node;
    }
    editorUI = createAgentEditor(snapshot, models, modelMessage, {
      workspaceStatus: () => savedRecord()?.workspaceStatus,
      skills: scope(), kbs: scope(), mcp: scope(), operator: !participant,
      manageSkills: () => { if (valid()) void navigate("#personal/skills"); },
      ...(participant ? {
        manageMcp: () => { if (valid()) void navigate("#personal/mcp"); },
        sessions: { count: () => (agentId && sessionCounts ? sessionCounts.get(agentId) ?? 0 : null), manage: () => { if (valid() && agentId) void navigate(sessionsForAgentHash(agentId)); } },
        schedules: () => { if (valid()) void navigate("#tasks/schedules"); },
        tryIt: () => {
          if (!valid() || !agentId) return;
          const owner = session.view().user?.userId;
          // Home remembers its chosen Agent per user in localStorage (key = owner NUL agent); a blocked store only loses the preselection.
          try { if (owner) window.localStorage.setItem("voxloom.console.home-agent:" + owner, owner + "\u0000" + agentId); } catch { /* preselection is best effort */ }
          void navigate("#home");
        },
      } : {}),
      ...(agentId ? { openAssistant: () => { if (valid()) openAssistant(agentId); } } : {}),
      ...(agentId && participant ? { record: { ...scope(), openTask: (taskId: string) => { if (valid()) void navigate("#tasks/" + encodeURIComponent(taskId) + "/collab"); } } } : {}),
      ...(agentId && participant ? { attention: scope() } : {}),
      ...(agentId && participant ? { exportToOperator: () => { if (valid()) openAgentExport(agentId); } } : {}),
      ...(agentId && participant ? { shareA2a: () => {
        const target = savedRecord();
        if (!valid() || !target || !target.enabled || target.kind !== "local" || a2aShareUI) return;
        a2aShareUI = openA2aShare(target, async () => {
          try {
            return await request("/api/auth/v1/a2a-invites", { method: "POST", body: {
              agentId: target.agentId, expectedRevision: target.revision,
            } });
          } finally {
            if (current(epoch)) void reloadList();
          }
        }, () => { a2aShareUI = null; });
      } } : {}),
      ...(historyNode ? { history: historyNode } : {}),
      ...(agentId ? { enabled: () => savedRecord()?.enabled ?? null, toggle: () => {
        const target = savedRecord();
        if (!target) return;
        if (!valid() || instance.view().dirty) { notice("请先保存或取消当前修改，再更改启用状态。"); return; }
        void toggle(target).then(() => {
          if (!live()) return;
          const latest = records.find(item => item.agentId === target.agentId);
          if (latest && latest.revision !== snapshot.revision) { resetEditor(); openEditor(latest); }
          else notice(listMessage);
        });
      } } : {}),
      change: (draft, options) => { if (valid()) { instance.change(draft, options?.preserveFeedback === true); if (options?.preserveFeedback !== true) notice(""); } },
      save: () => { if (valid()) void instance.save(); },
      back: () => { if (valid()) void navigate(returnHash); },
      reload: () => { if (valid() && !contextualEditor?.isOpen()) void reloadEditor(instance); },
      reloadModels: () => { if (valid()) void reloadModels(); },
      async confirmInstructionReset() {
        if (!valid()) return false;
        const decision = await dialogs.ask("恢复内置指令？", "这会替换当前指令草稿，不会自动保存或运行 Agent。", [["cancel", "保留当前指令"], ["confirm", "确认替换指令"]], "cancel");
        return valid() && decision === "confirm";
      },
    }, section);
    // The editor fills the page: only its own right column scrolls.
    mountAgentPage(editorUI.node);
    editorUI.update(instance.view(), editorReloading);
    void editorUI.load();
    if (agentId && participant && sessionCounts === null) void loadCounts();
    if (assistantRequested && agentId) { assistantRequested = false; openAssistant(agentId); }
  }
  async function reloadEditor(instance: Editor) {
    const epoch = generation, initial = instance.view(), navigation = ++navEpoch;
    if (!initial.objectId || initial.status === "saving") return;
    const answer = await dialogs.ask("重新读取最新配置？", "这会放弃所有分类中的本地草稿。读取失败时仍会保留当前草稿，不会覆盖服务器修订。", [["stay", "继续编辑"], ["discard", "放弃草稿并重新读取"]], "stay");
    if (answer !== "discard" || !current(epoch) || editor !== instance || navigation !== navEpoch) return;
    editorReloading = true; editorUI?.update(instance.view(), true);
    const load = ++loadEpoch;
    try {
      const result = await loadAgents(request);
      if (!current(epoch) || editor !== instance || load !== loadEpoch || navigation !== navEpoch) return;
      const latest = result.find(item => item.agentId === initial.objectId);
      if (!latest) throw new ApiError(404, "not_found", "Agent 已不存在，草稿仍保留。请返回列表确认。");
      records = result; resetEditor(); openEditor(latest); notice("已重新读取最新配置。");
    } catch (error) { if (current(epoch) && editor === instance && load === loadEpoch) notice(errorMessage(error)); }
    finally { if (current(epoch) && editor === instance) { editorReloading = false; editorUI?.update(instance.view()); } }
  }
  const offSession = session.subscribe(view => {
    if (view.status !== "ready") { ready = false; auth(view); return; }
    if (!ready) { ready = true; shell(view); void reloadList(); void reloadModels(); }
  });
  const storage = (event: StorageEvent) => session.handleStorageChange(event.key);
  const beforeunload = (event: BeforeUnloadEvent) => { if (dirty() || saving()) { event.preventDefault(); event.returnValue = ""; } };
  window.addEventListener("storage", storage); window.addEventListener("popstate", locationChanged); window.addEventListener("hashchange", locationChanged); window.addEventListener("beforeunload", beforeunload);
  // The fragment token must not outlive the restore that consumes it: the
  // window listeners below retain this closure for the document's lifetime.
  const consumedToken = fragmentToken;
  fragmentToken = undefined;
  void session.restore(consumedToken); initialRestore = false;
  return {
    dispose() { disposed = true; offSession(); session.dispose(); reset(); historyMove?.finish(false); historyMove = null; window.removeEventListener("storage", storage); window.removeEventListener("popstate", locationChanged); window.removeEventListener("hashchange", locationChanged); window.removeEventListener("beforeunload", beforeunload); },
  };
}
