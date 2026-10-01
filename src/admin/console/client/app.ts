import { createSessionController, type AuthMode, type SessionView } from "./core/session.ts";
import { createEditor, type EditorDocument } from "./core/editor.ts";
import { ApiError, staleScope } from "./core/errors.ts";
import { agentDraft, emptyAgentDraft, loadAgents, loadModels, saveAgent, toggleAgent, validateAgentDraft, validateAgentSelection, type AgentDraft, type AgentRecord, type ModelChoices } from "./features/agents/model.ts";
import { createAgentEditor, createAgentList, type ListFilters } from "./features/agents/view.ts";
import { button, el, field, icon, input, note, status } from "./ui/dom.ts";
import { createDialogs } from "./ui/dialog.ts";
import type { FeatureContext, FeaturePage } from "./features/types.ts";
import { createRoutinesPage } from "./features/routines/index.ts";
import { createRunsPage } from "./features/runs/index.ts";
import { createTelemetryPage } from "./features/telemetry/index.ts";
import { createAnnouncementsPage } from "./features/announcements/index.ts";
import { createConnectionsPage } from "./features/connections/index.ts";
import { createInstallationsPage } from "./features/installations/index.ts";
import { createRobotsPage } from "./features/robots/index.ts";
import { createKnowledgePage } from "./features/knowledge/index.ts";
import { createManagedKnowledgePage } from "./features/managed-knowledge/index.ts";
import { createWorkspacesPage } from "./features/workspaces/index.ts";
import { createExtensionsPage } from "./features/extensions/index.ts";
import { createOpsPage } from "./features/ops/index.ts";
import { createExecutionTargetsPage } from "./features/execution-targets/index.ts";
import { createSettingsPage } from "./features/settings/index.ts";
import { createAccountsPage } from "./features/accounts/index.ts";
import { createProvisionsPage } from "./features/provisions/index.ts";
import { createOverviewPage } from "./features/overview/index.ts";

const features = {
  overview: { label: "运行概览", create: createOverviewPage, operatorOnly: false },
  connections: { label: "连接", create: createConnectionsPage, operatorOnly: false },
  installations: { label: "会话", create: createInstallationsPage, operatorOnly: false },
  robots: { label: "推送机器人", create: createRobotsPage, operatorOnly: false },
  routines: { label: "定时任务", create: createRoutinesPage, operatorOnly: false },
  runs: { label: "运行记录", create: createRunsPage, operatorOnly: false },
  telemetry: { label: "遥测", create: createTelemetryPage, operatorOnly: false },
  announcements: { label: "主动广播", create: createAnnouncementsPage, operatorOnly: false },
  library: { label: "个人知识库", create: createManagedKnowledgePage, operatorOnly: false },
  knowledge: { label: "知识与经验", create: createKnowledgePage, operatorOnly: false },
  workspaces: { label: "工作区", create: createWorkspacesPage, operatorOnly: false },
  extensions: { label: "技能", create: createExtensionsPage, operatorOnly: false },
  ops: { label: "任务看板", create: createOpsPage, operatorOnly: false },
  targets: { label: "执行机器", create: createExecutionTargetsPage, operatorOnly: false },
  settings: { label: "设置", create: createSettingsPage, operatorOnly: false },
  accounts: { label: "帐号管理", create: createAccountsPage, operatorOnly: true },
  provisions: { label: "平台供给", create: createProvisionsPage, operatorOnly: true },
} satisfies Record<string, { label: string; operatorOnly: boolean; create(context: FeatureContext): FeaturePage }>;
type FeatureKey = keyof typeof features;
/* Sidebar order and grouping. Every feature key must appear exactly once;
   "agents" is the shell-owned list page, not a feature. */
const navLayout: ReadonlyArray<{ section: string | null; items: ReadonlyArray<{ key: FeatureKey | "agents"; icon: string }> }> = [
  { section: null, items: [{ key: "agents", icon: "agents" }] },
  { section: "运行", items: [{ key: "overview", icon: "pulse" }, { key: "ops", icon: "board" }, { key: "installations", icon: "chat" }, { key: "runs", icon: "runs" }, { key: "telemetry", icon: "chart" }] },
  { section: "自动化", items: [{ key: "routines", icon: "clock" }, { key: "announcements", icon: "megaphone" }, { key: "robots", icon: "send" }] },
  { section: "资源", items: [{ key: "connections", icon: "link" }, { key: "library", icon: "library" }, { key: "knowledge", icon: "book" }, { key: "targets", icon: "server" }, { key: "workspaces", icon: "folder" }, { key: "extensions", icon: "tool" }] },
  { section: null, items: [{ key: "settings", icon: "settings" }] },
  { section: "平台", items: [{ key: "accounts", icon: "user" }, { key: "provisions", icon: "model" }] },
];
type Editor = ReturnType<typeof createEditor<AgentDraft>>;
type Route = { page: "list"; selected: string | null } | { page: "new" } | { page: "edit"; id: string } | { page: "feature"; key: FeatureKey };
function route(hash: string): Route {
  const feature = hash.slice(1);
  if (Object.hasOwn(features, feature)) return { page: "feature", key: feature as FeatureKey };
  if (hash === "#agents/new") return { page: "new" };
  const match = /^#agents\/([^/?]+)\/edit$/.exec(hash);
  if (match) { try { return { page: "edit", id: decodeURIComponent(match[1]!) }; } catch { return { page: "list", selected: null }; } }
  return { page: "list", selected: hash.startsWith("#agents?") ? new URLSearchParams(hash.slice(hash.indexOf("?") + 1)).get("selected") : null };
}
const listHash = (id: string | null) => "#agents" + (id ? "?selected=" + encodeURIComponent(id) : "");
const editHash = (id: string) => "#agents/" + encodeURIComponent(id) + "/edit";
function canonical(hash: string): string { const value = route(hash); return value.page === "feature" ? "#" + value.key : value.page === "new" ? "#agents/new" : value.page === "edit" ? editHash(value.id) : listHash(value.selected); }
function errorMessage(error: unknown): string { return error instanceof ApiError ? error.message : "操作未完成，请检查网络后重试。"; }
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

export function startConsole(root: HTMLElement, fragmentToken?: string) {
  let generation = 0, loadEpoch = 0, modelEpoch = 0, navEpoch = 0, actionEpoch = 0, editorViewEpoch = 0;
  let disposed = false, initialRestore = true, ready = false;
  let records: AgentRecord[] = [], models: ModelChoices = { options: [], efforts: {} };
  let loaded = false, loading = false, listMessage = "", modelMessage = "", actionBusy = false;
  let currentHash = canonical(window.location.hash), returnHash = "#agents", listScroll = 0;
  let filters: ListFilters = { search: "", kind: "all", enabled: "all" };
  let editor: Editor | null = null, offEditor: (() => void) | null = null;
  let editorUI: ReturnType<typeof createAgentEditor> | null = null;
  let listUI: ReturnType<typeof createAgentList> | null = null;
  let pageHost: HTMLElement | null = null, shellMessage: HTMLElement | null = null;
  let activeFeature: FeaturePage | null = null, activeFeatureKey: FeatureKey | null = null, featureEpoch = 0;
  let breadcrumb: HTMLElement | null = null, breadcrumbPage: HTMLElement | null = null;
  let countHook: (() => void) | null = null;
  const navigationButtons = new Map<string, HTMLButtonElement>();
  let editorReloading = false;
  const dialogs = createDialogs(root);
  function resetFeature() { featureEpoch++; const old = activeFeature; activeFeature = null; activeFeatureKey = null; old?.dispose(); }
  const dirty = () => Boolean(editor?.view().dirty || activeFeature?.isDirty());
  const saving = () => editor?.view().status === "saving" || Boolean(activeFeature?.isBusy());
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
  function resetEditor() { offEditor?.(); offEditor = null; editorUI?.dispose(); editor?.reset(); editor = null; editorUI = null; editorReloading = false; }
  function reset() {
    generation++; loadEpoch++; modelEpoch++; navEpoch++; actionEpoch++;
    historyNavigation = null;
    // A reset anchors to the browser's actual entry, not an abandoned pending
    // destination/source. A queued go is reconciled by its own matching event.
    position = historyPosition(window.history.state) ?? observed.position;
    ready = false; dialogs.reset(); resetEditor(); resetFeature(); navigationButtons.clear(); breadcrumb = null; breadcrumbPage = null; countHook = null;
    // Clear input values before detaching nodes, including temporary credentials.
    for (const control of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")) control.value = "";
    root.replaceChildren(); root.setAttribute("aria-busy", "true");
    records = []; models = { options: [], efforts: {} }; loaded = false; loading = false;
    listMessage = ""; modelMessage = ""; actionBusy = false;
    filters = { search: "", kind: "all", enabled: "all" }; listScroll = 0; returnHash = "#agents";
    listUI = null; pageHost = null; shellMessage = null;
    if (!initialRestore) { currentHash = "#agents"; replaceHash(currentHash); }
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
    const invitation = input("auth-invitation", ""); invitation.required = true; invitation.autocomplete = "off";
    const displayName = input("auth-displayName", ""); displayName.setAttribute("autocomplete", "nickname");
    const token = input("auth-token", "", "password"); token.autocomplete = "off"; token.required = true;
    if (view.mode === "operator") fields.append(field("操作者令牌", token, "仅在你明确选择此方式时使用操作者身份。"));
    else {
      fields.append(field("用户名", username), field("密码", password, view.mode === "register" ? "至少 10 个字符。" : ""));
      if (view.mode === "register") fields.append(field("邀请码", invitation), field("显示名称（可选）", displayName));
    }
    const submit = el("button", "button primary", view.busy ? "正在确认登录…" : view.mode === "register" ? "注册并登录" : "登录"); submit.type = "submit";
    fields.append(submit);
    if (view.mode === "operator" && view.canUseSavedOperator) fields.append(button("使用本机已保存令牌", () => {
      if (epoch !== generation || session.view().busy) return;
      token.value = ""; void session.login({ mode: "operator", useSavedToken: true });
    }));
    form.addEventListener("submit", event => {
      event.preventDefault(); if (epoch !== generation || session.view().busy) return;
      const mode: AuthMode = view.mode;
      const values = mode === "operator" ? { mode, token: token.value } : mode === "register"
        ? { mode, username: username.value, password: password.value, invitationCode: invitation.value, displayName: displayName.value }
        : { mode, username: username.value, password: password.value };
      password.value = ""; token.value = ""; invitation.value = "";
      void session.login(values);
    });
    const message = status(); message.textContent = view.message || (view.status === "restoring" ? "正在恢复登录…" : ""); message.hidden = !message.textContent;
    form.append(fields); panel.append(modes, form, message);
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
    } catch (error) { if (current(epoch) && load === loadEpoch) listMessage = errorMessage(error); }
    finally {
      if (current(epoch) && load === loadEpoch) {
        loading = false; updateList(); countHook?.();
        if (route(currentHash).page === "edit" && !editor) renderRoute();
      }
    }
  }
  async function reloadModels() {
    if (!ready) return;
    const epoch = generation, load = ++modelEpoch;
    const apply = (next: ModelChoices) => {
      if (!current(epoch) || load !== modelEpoch) return;
      models = next; modelMessage = next.modelMessage ?? "";
      editorUI?.updateModels(models, modelMessage);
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
    actionBusy = true; loadEpoch++; loading = false; updateList();
    try {
      const saved = await toggleAgent(request, target, enabled);
      if (!current(epoch) || action !== actionEpoch) return;
      upsert(saved); listMessage = "已保存启用状态。";
    } catch (error) { if (current(epoch) && action === actionEpoch) listMessage = errorMessage(error) + " 请重新加载确认当前状态。"; }
    // The outcome is reported in the list, so a navigation-refusal notice set
    // while this action was in flight must not outlive it.
    finally { if (current(epoch) && action === actionEpoch) { actionBusy = false; notice(""); updateList(); } }
  }
  function dirtyQuestion() { return dialogs.ask("有未保存的更改", "所有配置分类共用一份草稿。请选择继续编辑、放弃草稿，或保存后离开。", [["stay", "继续编辑"], ["discard", "放弃并离开"], ["save", "保存并离开"]] as const, "stay"); }
  function rememberList(next: string) {
    if (route(currentHash).page === "list" && route(next).page !== "list") { returnHash = currentHash; listScroll = window.scrollY; }
  }
  async function navigate(hash: string, logout = false) {
    const next = canonical(hash), epoch = generation;
    if (!ready || actionBusy || editorReloading || activeFeature?.isBusy() || historyNavigation !== null || historyMove) {
      // A refused navigation must say why; a silent return reads as a dead console.
      if (!ready) return;
      if (actionBusy || editorReloading) notice("当前有操作正在进行，请等待完成后再切换。");
      else if (activeFeature?.isBusy()) notice("当前页面有进行中的操作，请先暂停或等待完成后再切换。");
      else notice("正在等待浏览器历史归位，请重试。");
      return;
    }
    if (!logout && next === currentHash) return;
    const navigation = ++navEpoch;
    if (editor) {
      const target = editor;
      if (!await target.leave(dirtyQuestion) || !current(epoch) || navigation !== navEpoch || editor !== target) return;
      resetEditor();
    }
    if (activeFeature) {
      const target = activeFeature, sourcePosition = position;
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
    if (logout) { void session.logout(); return; }
    rememberList(next); currentHash = next; pushHash(next); renderRoute();
  }
  async function traverse(destination: HistoryEntry) {
    const epoch = generation, source = { position, hash: currentHash };
    // Back/Forward during any save (including a button's Save-and-leave) must
    // not cancel editor.leave(). Restore the pointer, not the transaction.
    if (saving()) {
      await moveHistory(source, () => current(epoch)); return;
    }
    const navigation = ++navEpoch;
    if (historyNavigation !== null) dialogs.reset();
    historyNavigation = navigation;
    const valid = () => current(epoch) && navigation === navEpoch;
    try {
      if (!ready) { position = destination.position; currentHash = "#agents"; replaceHash(currentHash); return; }
      const blocked = actionBusy || editorReloading || saving();
      const guarded = blocked || dirty();
      // First restore the source cursor. This keeps the destination untouched
      // on Stay and ensures Save updates the source entry (new -> saved id).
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
    } finally { if (historyNavigation === navigation) historyNavigation = null; }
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
    const epoch = generation, app = el("div", "app"), sidebar = el("aside", "sidebar");
    const brand = el("div", "brand"), symbol = el("span", "brand-symbol");
    symbol.setAttribute("aria-hidden", "true");
    symbol.append(el("i"), el("i"), el("i"));
    brand.append(symbol, document.createTextNode("VoxLoom"));
    sidebar.append(brand, note(view.operator ? "平台操作" : "个人工作空间", "workspace-label"));
    const nav = el("nav", "nav"); nav.setAttribute("aria-label", "主要导航");
    navigationButtons.clear();
    let agentsCount: HTMLElement | null = null;
    let firstGroup = true;
    for (const group of navLayout) {
      const items = group.items.filter(item => item.key === "agents" || !features[item.key].operatorOnly || view.operator);
      if (!items.length) continue;
      if (!firstGroup) nav.append(el("hr"));
      firstGroup = false;
      if (group.section) nav.append(el("div", "nav-section", group.section));
      for (const item of items) {
        const label = item.key === "agents" ? "Agents" : features[item.key].label;
        const hash = item.key === "agents" ? "#agents" : "#" + item.key;
        const control = button(label, () => { if (current(epoch)) void navigate(hash); });
        control.prepend(icon(item.icon));
        if (item.key === "agents") { agentsCount = el("span", "nav-count"); control.append(agentsCount); }
        navigationButtons.set(item.key, control); nav.append(control);
      }
    }
    sidebar.append(nav, note("Agent 定义与会话授权相互独立。", "sidebar-foot"));
    const main = el("div", "shell"), topbar = el("header", "topbar");
    const identity = view.operator ? "平台操作者" : view.user?.displayName || view.user?.username || "";
    breadcrumb = el("span", "breadcrumbs");
    const breadcrumbRoot = el("span", "", "工作空间"), breadcrumbSlash = el("span", "slash", "/");
    breadcrumbPage = el("b");
    breadcrumb.append(breadcrumbRoot, breadcrumbSlash, breadcrumbPage);
    const actions = el("span", "top-actions");
    const who = el("span", "identity");
    who.append(el("span", "avatar", (identity || "?").slice(0, 1)), document.createTextNode(identity));
    actions.append(who, button("退出登录", () => { if (current(epoch)) void navigate(currentHash, true); }));
    topbar.append(breadcrumb, actions);
    shellMessage = status(); shellMessage.className = "shell-message"; shellMessage.hidden = true;
    pageHost = el("div");
    main.append(topbar);
    if (view.warning) main.append(note(view.warning, "message warning"));
    main.append(shellMessage, pageHost); app.append(sidebar, main); root.append(app);
    updateAgentsCount();
    renderRoute();
    function updateAgentsCount() { if (agentsCount) agentsCount.textContent = loaded ? String(records.length) : ""; }
    countHook = updateAgentsCount;
  }
  function renderFeature(key: FeatureKey) {
    if (!pageHost) return;
    if (features[key].operatorOnly && !session.view().operator) {
      resetFeature();
      const denied = el("section", "page");
      denied.append(el("h1", "", "无权访问"), note("此页面仅供平台操作者使用。个人帐号不能读取或更改平台管理数据。"));
      pageHost.replaceChildren(denied); return;
    }
    if (activeFeature && activeFeatureKey === key) return;
    resetFeature();
    const epoch = generation, instance = ++featureEpoch;
    const live = () => current(epoch) && instance === featureEpoch;
    const guard = () => { if (!live()) throw staleScope(); };
    const context: FeatureContext = {
      session: session.view(), isCurrent: live, guard,
      request: async (path, options) => {
        guard();
        try { const value = await request(path, options); guard(); return value; }
        catch (error) { guard(); throw error; }
      },
      notify: message => { guard(); notice(message); },
      navigate: hash => { guard(); void navigate(hash); },
      dialogs: {
        reset() { if (live()) dialogs.reset(); },
        async ask<T extends string>(title: string, description: string, choices: ReadonlyArray<readonly [T, string]>, fallback: T): Promise<T> {
          guard(); const answer = await dialogs.ask(title, description, choices, fallback); guard(); return answer;
        },
      },
    };
    const page = features[key].create(context);
    page.node.setAttribute("data-feature", key);
    activeFeature = page; activeFeatureKey = key; pageHost.replaceChildren(page.node);
    void page.refresh().catch(error => { if (live()) notice(errorMessage(error)); });
  }
  function renderRoute() {
    if (!ready || !pageHost) return;
    // Refusal copy belongs to the navigation that was declined. Once a route is
    // on screen, leaving that copy up reads as a complaint about the new page.
    notice("");
    const value = route(currentHash), epoch = generation;
    const selectedKey = value.page === "feature" ? value.key : "agents";
    for (const [key, control] of navigationButtons) { control.className = key === selectedKey ? "active" : ""; control.setAttribute("aria-current", key === selectedKey ? "page" : "false"); }
    if (breadcrumbPage) breadcrumbPage.textContent = value.page === "feature" ? features[value.key].label : "Agents";
    if (value.page === "feature") { listUI = null; renderFeature(value.key); return; }
    if (activeFeature) resetFeature();
    if (value.page === "list") {
      editorUI?.dispose(); editorUI = null;
      const activeList = () => current(epoch) && listUI === list && route(currentHash).page === "list";
      const list = createAgentList(filters, {
        create: () => { if (activeList()) void navigate("#agents/new"); },
        reload: () => { if (activeList()) void reloadList(); },
        select: id => { if (activeList()) { currentHash = listHash(id); replaceHash(currentHash); updateList(); } },
        edit: id => { if (activeList()) void navigate(editHash(id)); },
        toggle: target => { if (activeList()) void toggle(target); },
      });
      listUI = list;
      pageHost.replaceChildren(list.node); updateList(); window.scrollTo(0, listScroll); return;
    }
    listUI = null;
    if (editor) { renderEditor(editor); return; }
    if (value.page === "new") { openEditor(null); return; }
    const record = records.find(item => item.agentId === value.id);
    if (record) { openEditor(record); return; }
    const pending = el("section", "page"); pending.append(el("h1", "", "Agent 配置"), note(loading ? "正在读取配置…" : listMessage || (loaded ? "未找到这个 Agent，请重新加载或返回列表。" : "正在等待配置数据…")), button("返回列表", () => { void navigate("#agents"); }), button("重新加载", () => { void reloadList(); })); pageHost.replaceChildren(pending);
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
          guard: assert,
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
    editorUI?.dispose();
    const live = () => current(epoch) && editor === instance && viewEpoch === editorViewEpoch
      && instance.view().objectId === snapshot.objectId && instance.view().revision === snapshot.revision;
    const valid = () => live() && !editorReloading;
    const guard = () => { if (!live()) throw staleScope(); };
    editorUI = createAgentEditor(snapshot, models, modelMessage, {
      skills: { isCurrent: live, guard, request: async (path, options) => {
        guard(); const result = await request(path, options); guard(); return result;
      } },
      change: draft => { if (valid()) { instance.change(draft); notice(""); } },
      save: () => { if (valid()) void instance.save(); },
      back: () => { if (valid()) void navigate(returnHash); },
      reload: () => { if (valid()) void reloadEditor(instance); },
      reloadModels: () => { if (valid()) void reloadModels(); },
      async confirmInstructionReset() {
        if (!valid()) return false;
        const decision = await dialogs.ask("恢复内置指令？", "这会替换当前指令草稿，不会自动保存或运行 Agent。", [["cancel", "保留当前指令"], ["confirm", "确认替换指令"]], "cancel");
        return valid() && decision === "confirm";
      },
    }, section);
    pageHost.replaceChildren(editorUI.node); editorUI.update(instance.view(), editorReloading);
    void editorUI.load();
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
