import type { ApiOptions } from "../../core/api.ts";
import { newCommandId } from "../../core/command-id.ts";
import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { BoundedPoller, SubmissionIntent, bool, columnFor, envelope, keepSnapshot, list, mergeEvents, number, parseAgents, parseBinding, parseBoard, parseComposer, parseDetail, parseTask, record, terminal, type Agent, type Binding, type Board, type Composer, type DetailEnvelope, type GrantChoice, type PollClock, type SubmitPayload, type TargetRef, type Task } from "./model.ts";
import { createLogPanel } from "./log-panel.ts";
import { createSubscriptionPanel } from "./subscriptions.ts";
import { resourceSnapshot, taskBoard, taskDetail } from "./view.ts";

export interface OpsPageEnvironment { clock?: PollClock; visible?: () => boolean }
const nativeClock: PollClock = { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: id => globalThis.clearTimeout(id) };
/** Owner board scope is independent of the legacy selected conversation. */
export function createOpsPage(ctx: FeatureContext, environment: OpsPageEnvironment = {}): FeaturePage {
  const clock = environment.clock ?? nativeClock;
  const visible = environment.visible ?? (() => document.visibilityState !== "hidden");
  const node = el("div", "ops-page"), message = status(), toolbar = el("div", "ops-toolbar"), composerHost = el("div"), boardHost = el("div"), detailHost = el("div"), grantHost = el("div"), subscriptionHost = el("div"), recovery = el("div", "ops-actions");
  let disposed = false, generation = 0, detailGeneration = 0, busy = false, dirty = false;
  let boardId = "", agentId = "", selectedTaskId = "", boards: Board[] = [], agents: Agent[] = [], bindings: Binding[] = [], tasks: Task[] = [];
  let composer: Composer | null = null, detail: DetailEnvelope | null = null, executionAvailable = false, stale = false, detailStale = false;
  let boardName = "", prompt = "", mode = "", minutes = "", selectedTargets: TargetRef[] = [], predecessorTaskId: string | undefined;
  let intent: SubmissionIntent | null = null, acceptanceUnknown = false, composerBlocked = false, composerReloaded = false;
  const blockedTasks = new Map<string, boolean>();
  const requests = new Set<AbortController>();
  let boardPoller: BoundedPoller, detailPoller: BoundedPoller | null = null;
  let boardSelect: HTMLSelectElement, agentSelect: HTMLSelectElement;
  const live = () => !disposed && ctx.isCurrent();
  const valid = (token: number) => live() && token === generation;
  const guard = (token = generation) => { if (!valid(token)) throw new DOMException("Stale Ops scope", "AbortError"); ctx.guard(); };
  const boardPath = () => `/ops/boards/${encodeURIComponent(boardId)}`;
  const taskPath = () => `${boardPath()}/tasks/${encodeURIComponent(selectedTaskId)}`;
  const canRead = () => live() && visible();
  function say(text: string) { if (live()) message.textContent = text; }
  function abortReads() { for (const controller of requests) controller.abort(); requests.clear(); }
  async function request(path: string, options: ApiOptions = {}, token = generation): Promise<unknown> {
    guard(token); const controller = new AbortController(); requests.add(controller);
    let timer: number | undefined;
    let cancel = () => {};
    try {
      // Timeout is uncertainty, never a retry. Abort also settles transports that ignore signals.
      const timeout = new Promise<never>((_, reject) => {
        cancel = () => reject(new DOMException("Ops request aborted", "AbortError"));
        controller.signal.addEventListener("abort", cancel, { once: true });
        timer = clock.setTimeout(() => { controller.abort(); }, 15000);
      });
      const value = await Promise.race([ctx.request(path, { ...options, signal: controller.signal }), timeout]); guard(token); return value;
    } finally { if (timer !== undefined) clock.clearTimeout(timer); controller.signal.removeEventListener("abort", cancel); requests.delete(controller); }
  }
  function syncDisabled() {
    if (!live()) return;
    const frozen = busy || intent !== null;
    boardSelect.disabled = frozen; agentSelect.disabled = frozen;
    for (const control of composerHost.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input,textarea,select")) control.disabled = frozen || control.dataset.unavailable === "true";
    const submit = composerHost.querySelector<HTMLButtonElement>("[data-ops-submit]");
    if (submit) submit.disabled = frozen || !composer || !executionAvailable || composerBlocked || !prompt.trim() || prompt.length > 32768 || !validChoice();
    for (const action of node.querySelectorAll<HTMLButtonElement>("button[data-ops-action]")) action.disabled = busy || action.dataset.unavailable === "true";
  }
  function action(label: string, run: () => void, disabled = false): HTMLButtonElement {
    const control = button(label, () => { if (live() && !busy && !disabled) run(); }); control.dataset.opsAction = "true"; control.dataset.unavailable = String(disabled); control.disabled = busy || disabled; return control;
  }
  function validChoice() { return mode === "" || (selectedTargets.length > 0 && ["read_only", "full_control"].includes(mode) && Number.isSafeInteger(Number(minutes)) && Number(minutes) > 0 && Number(minutes) <= 1440 && (mode !== "full_control" || selectedTargets.every(ref => composer?.targets.find(item => item.target.targetId === ref.targetId)?.target.enforcement === "supervised"))); }
  function grantChoice(): GrantChoice | undefined { return mode === "" ? undefined : { mode: mode as GrantChoice["mode"], durationMs: Number(minutes) * 60000 }; }
  function resetDraft() { prompt = ""; mode = ""; minutes = ""; selectedTargets = []; dirty = false; predecessorTaskId = undefined; }
  function renderRecovery() {
    if (!live()) return; recovery.replaceChildren();
    if (intent && acceptanceUnknown) {
      recovery.append(note(`接单尚未确认 · ${intent.payload.clientRequestId}。完整请求已冻结；不会生成新 ID 或自动重发。`, "ops-warning"), action("查询同一请求", () => { void lookup(); }));
    }
    if (composerBlocked) recovery.append(note("上下文已变化。草稿保留，重新读取后接受最新事实，再明确重试。", "ops-warning"), action("重新读取资源", () => { void reloadComposer(); }), action("接受最新资源", () => { composerBlocked = false; composerReloaded = false; selectedTargets = selectedTargets.flatMap(ref => { const current = composer?.targets.find(item => item.eligible && item.target.targetId === ref.targetId); return current ? [{ targetId: current.target.targetId, configVersion: current.target.configVersion }] : []; }); renderComposer(); renderRecovery(); }, !composerReloaded));
  }
  function renderToolbar() {
    if (!live()) return;
    toolbar.replaceChildren(); boardSelect = select("ops-board", [["", "选择看板"], ...boards.map(board => [board.boardId, board.displayName] as const)], boardId);
    agentSelect = select("ops-agent", [["", "选择本地 Agent"], ...agents.map(agent => [agent.agentId, agent.displayName] as const)], agentId);
    boardSelect.addEventListener("change", () => { const next = boardSelect.value; boardSelect.value = boardId; void changeScope(next, ""); });
    agentSelect.addEventListener("change", () => { const next = agentSelect.value; agentSelect.value = agentId; void changeScope(boardId, next); });
    const name = input("ops-board-name", boardName); name.maxLength = 120; name.addEventListener("input", () => { boardName = name.value; dirty = true; });
    toolbar.append(field("看板", boardSelect), field("Agent", agentSelect), field("新看板名称", name), action("创建看板", () => { void createBoard(); }));
    if (boardId && agentId) {
      const binding = bindings.find(item => item.agentId === agentId), active = binding?.enabled && binding.state === "active";
      toolbar.append(action(active ? "解除绑定" : "绑定 Agent", () => { void bind(!active); }, composerBlocked));
    }
    syncDisabled();
  }
  function renderComposer() {
    if (!live()) return;
    composerHost.replaceChildren();
    if (!composer) { composerHost.append(note("选择看板和已绑定的本地 Agent，查看资源后编写 Prompt。读取与选择不会自动绑定或授权。")); return; }
    const host = el("section", "ops-composer"), textarea = el("textarea"); textarea.id = "ops-prompt"; textarea.value = prompt; textarea.maxLength = 32768;
    textarea.addEventListener("input", () => { prompt = textarea.value; dirty = true; syncDisabled(); });
    host.append(el("h2", "", predecessorTaskId ? `新任务 · 前序 ${predecessorTaskId}` : "向 Agent 分派任务"), field("Prompt", textarea, "描述期望结果。Prompt 不会扩大机器权限。"), resourceSnapshot(composer.snapshot));
    const targets = el("fieldset", "ops-targets"); targets.append(el("legend", "", "选择已分配目标（不自动授权）"));
    for (const item of composer.targets) {
      const target = item.target;
      const row = check(`ops-target-${target.targetId}`, `${target.displayName} · ${target.user}@${target.host} · v${target.configVersion} · ${target.enforcement}${item.eligible ? "" : ` · ${item.reason}`}`, selectedTargets.some(ref => ref.targetId === target.targetId), checked => {
        if (!live() || busy || intent || !item.eligible) return;
        selectedTargets = selectedTargets.filter(ref => ref.targetId !== target.targetId); if (checked) selectedTargets.push({ targetId: target.targetId, configVersion: target.configVersion }); dirty = true; syncDisabled();
      });
      const control = row.querySelector<HTMLInputElement>("input")!; control.dataset.unavailable = String(!item.eligible); control.disabled = !item.eligible; targets.append(row);
    }
    if (!composer.targets.length) targets.append(note("尚无分配的机器。请先在目标管理中配置。", "ops-meta"));
    const choice = select("ops-grant-mode", [["", "暂不授权 · 需要真实待授权操作"], ["read_only", "只读授权"], ["full_control", "任务范围内完全控制"]], mode);
    choice.addEventListener("change", () => { mode = choice.value; dirty = true; syncDisabled(); });
    const duration = input("ops-grant-minutes", minutes, "number"); duration.min = "1"; duration.max = "1440"; duration.addEventListener("input", () => { minutes = duration.value; dirty = true; syncDisabled(); });
    host.append(targets, field("权限范围", choice), field("授权时长（分钟，1–1440）", duration, "明确选择有限时长；不预选权限或到期时间。"));
    host.append(note("完全控制受所选执行账号的 OS / 网络权限约束，不自动授予 root；共享账号可能影响其他工作。工作目录和命令名过滤不是沙箱。撤销只阻止新调用，不停止已发出的调用。", "ops-warning"));
    if (!executionAvailable) host.append(note("执行器尚不可用：暂不允许提交执行；已有排队任务不代表机器已经开始运行。", "ops-warning"));
    const submit = button("提交任务", () => { if (live() && !submit.disabled) void submitTask(); }, "button primary"); submit.dataset.opsSubmit = "true"; host.append(submit);
    composerHost.append(host); syncDisabled();
  }
  function renderBoard() { const token = generation; if (live()) boardHost.replaceChildren(taskBoard({ isCurrent: () => valid(token) }, tasks, task => { void openTask(task.taskId); }, stale).node); }
  /** Owner-scoped run log. It shares the page guard and the abortable read wrapper,
   * so a late page can never render into a disposed or switched-away detail. */
  const logPanel = createLogPanel({ request: (path, options) => request(path, options), isLive: live, notify: say });
  /** Owner-configured robot progress publication, scoped to the selected board+agent.
   * It shares the page guard, abortable read wrapper and confirm dialog, so a scope
   * change or disposal fences subscription reads and writes with everything else. */
  const subscriptionPanel = createSubscriptionPanel({
    request: (path, options) => request(path, options), isLive: live, notify: say,
    confirm: (title, warning, label) => confirm(title, warning, label, generation),
  });
  function syncSubscriptionScope() {
    if (!live()) return;
    const binding = bindings.find(item => item.agentId === agentId && item.enabled && item.state === "active");
    subscriptionPanel.bind(boardId, agentId, binding?.installationId ?? "",
      tasks.map(task => ({ taskId: task.taskId, prompt: task.prompt, status: task.status })));
  }
  function renderDetail() {
    if (!live()) return; detailHost.replaceChildren(); if (!detail) return;
    const rendered = taskDetail(ctx, detail, logPanel.node).node, task = detail.task, locked = blockedTasks.has(task.taskId) || detailStale || columnFor(task.status) === null;
    if (detailStale) rendered.append(note("详情数据已过期；保留最后执行事实。", "ops-warning"));
    const controls = el("div", "ops-actions");
    controls.append(action("重新读取任务", () => { void detailPoller?.refresh(); }), action("请求取消", () => { void taskMutation("cancel"); }, locked || !detail.actions.cancel || terminal(task) || task.status === "cancelling"));
    controls.append(action("新建重试任务", () => { void prepareRetry(); }, locked || !detail.actions.retry || !terminal(task)));
    if (blockedTasks.has(task.taskId)) controls.append(action("接受最新事实", () => { blockedTasks.delete(task.taskId); renderDetail(); }, !blockedTasks.get(task.taskId)));
    const grant = detail.grants.find(grant => grant.grantId === task.grantId);
    if (grant) controls.append(action("仅撤销授权", () => { void taskMutation("revoke_only"); }, locked || !detail.actions.revokeGrant || grant.revokedAt !== null), action("撤销并请求取消", () => { void taskMutation("revoke_and_cancel"); }, locked || !detail.actions.revokeGrant || grant.revokedAt !== null));
    if (detail.pendingAction?.kind === "grant" && detail.pendingAction.status === "pending") controls.append(action("处理待授权操作", () => { void issueGrant(); }, locked || !detail.actions.issueGrant || detail.pendingAction.expiresAt <= Date.now()));
    else if (grant && !terminal(task)) controls.append(action("重新签发授权", () => { void issueGrant(); }, locked || !detail.actions.issueGrant));
    if (grant && !terminal(task)) controls.append(action("收窄为只读", () => { void narrowGrant(); }, locked || !detail.actions.narrowGrant || grant.revokedAt !== null || grant.expiresAt <= Date.now() || grant.scope.sideEffectCeiling === "read_only"));
    if (detail.events.nextCursor !== null) controls.append(action("读取后续事件", () => { void readMoreEvents(); }));
    rendered.append(controls); detailHost.append(rendered); logPanel.bind(boardId, task.taskId); syncDisabled();
  }
  async function loadComposer(token: number) {
    if (!agentId || !bindings.some(binding => binding.agentId === agentId && binding.enabled && binding.state === "active")) { composer = null; return; }
    const next = parseComposer(await request(`${boardPath()}/agents/${encodeURIComponent(agentId)}/composer`, {}, token), boardId, agentId); guard(token);
    if (composer && dirty && (composer.binding.bindingEpoch !== next.binding.bindingEpoch || composer.agent.revision !== next.agent.revision || selectedTargets.some(ref => !next.targets.some(item => item.eligible && item.target.targetId === ref.targetId && item.target.configVersion === ref.configVersion)))) composerBlocked = true;
    composer = next; executionAvailable = next.executionAvailable;
  }
  async function readBoard() {
    const token = generation;
    try {
      const root = envelope(await request("/ops/boards", {}, token)); const nextBoards = list(root.boards, parseBoard, 10000);
      const nextAgents = parseAgents(await request("/agents", {}, token));
      let nextBindings: Binding[] = [], nextTasks = tasks;
      if (boardId) {
        const board = envelope(await request(boardPath(), {}, token)); if (parseBoard(board.board).boardId !== boardId) throw new Error("看板作用域不一致"); nextBindings = list(board.bindings, value => parseBinding(value, boardId), 10000);
        const page = envelope(await request(`${boardPath()}/tasks?limit=50`, {}, token));
        nextTasks = list(page.items, value => parseTask(value, boardId)).map(task => keepSnapshot(tasks.find(previous => previous.taskId === task.taskId), task));
        if (page.nextCursor !== null) say("仅显示首批 50 条任务；更多历史暂未加载。");
      }
      guard(token); boards = nextBoards; agents = nextAgents; bindings = nextBindings; tasks = nextTasks; executionAvailable = bool(root.executionAvailable); stale = false;
      renderToolbar(); renderBoard(); syncSubscriptionScope();
    } catch (error) { if (valid(token)) { stale = true; say("读取看板失败或数据契约异常，保留上次事实。请刷新核对。"); renderBoard(); } throw error; }
  }
  async function readDetail() {
    const token = generation, selection = detailGeneration, id = selectedTaskId;
    try {
      const next = parseDetail(await request(`${taskPath()}?limit=100`, {}, token), boardId, id);
      if (!valid(token) || selection !== detailGeneration) return;
      const current = detail?.task.taskId === id ? detail.task : tasks.find(task => task.taskId === id);
      const retained = keepSnapshot(current, next.task); if (retained !== next.task) return;
      next.events.items = mergeEvents([], next.events.items); detail = next; detailStale = false;
      tasks = tasks.map(task => task.taskId === id ? keepSnapshot(task, next.task) : task);
      if (blockedTasks.has(id)) blockedTasks.set(id, true);
      renderBoard(); renderDetail();
    } catch (error) { if (valid(token) && selection === detailGeneration) { detailStale = true; say("读取详情失败或投影不一致；操作已禁用，执行事实保留。"); renderDetail(); } throw error; }
  }
  function startBoardPoller() { boardPoller?.dispose(); boardPoller = new BoundedPoller(readBoard, canRead, 5000, clock); }
  function startDetailPoller() { detailPoller?.dispose(); detailPoller = new BoundedPoller(readDetail, () => canRead() && !!selectedTaskId, 2000, clock, () => !detail || !terminal(detail.task)); }
  async function openTask(id: string) {
    if (!live() || busy) return; detailGeneration++; selectedTaskId = id; detail = null; detailStale = false; renderDetail(); startDetailPoller(); await detailPoller!.refresh();
  }
  async function reloadComposer() {
    const token = generation;
    try { await boardPoller.refresh(); guard(token); await loadComposer(token); guard(token); composerReloaded = true; renderToolbar(); renderComposer(); renderRecovery(); }
    catch { if (valid(token)) say("资源读取失败，草稿已保留。"); }
  }
  async function changeScope(nextBoard: string, nextAgent: string) {
    if (!live() || busy || intent) return; const token = generation;
    if (dirty) {
      busy = true; syncDisabled(); const answer = await ctx.dialogs.ask("切换任务上下文", "切换将放弃未提交草稿，是否继续？", [["stay", "保留草稿"], ["discard", "放弃并切换"]], "stay");
      if (!valid(token)) return; busy = false; if (answer !== "discard") { syncDisabled(); return; }
    }
    generation++; detailGeneration++; abortReads(); boardPoller.dispose(); detailPoller?.dispose(); logPanel.reset(); subscriptionPanel.reset(); grantHost.replaceChildren(); boardId = nextBoard; agentId = nextAgent; selectedTaskId = ""; detail = null; composer = null; tasks = []; bindings = []; resetDraft(); composerBlocked = false; composerReloaded = false; stale = false;
    renderToolbar(); renderComposer(); renderBoard(); renderDetail(); renderRecovery(); startBoardPoller(); await boardPoller.refresh();
    const selected = generation;
    try { guard(selected); await loadComposer(selected); guard(selected); renderComposer(); } catch { if (valid(selected)) say("无法读取 Agent 资源，请先确认绑定。选择不会自动创建绑定。"); }
  }
  async function confirm(title: string, warning: string, label: string, token: number): Promise<boolean> {
    guard(token); const answer = await ctx.dialogs.ask(title, warning, [["back", "返回"], ["confirm", label]], "back"); guard(token); return answer === "confirm";
  }
  async function createBoard() {
    if (!live() || busy || !boardName.trim()) return; busy = true; syncDisabled(); const token = generation;
    try {
      if (!await confirm("创建看板", `创建独立的 board 通道：${boardName}。不会复用聊天上下文或授权。`, "确认创建", token)) return;
      const response = envelope(await request("/ops/boards", { method: "POST", body: { displayName: boardName.trim() } }, token)); parseBoard(response.board); boardName = ""; dirty = !!prompt; await boardPoller.refresh(); say("看板已创建，请明确选择。");
    } catch { if (valid(token)) say("创建结果未确认或请求被拒绝。请读取看板核对，不会自动重试；名称草稿保留。"); }
    finally { if (valid(token)) { busy = false; renderToolbar(); syncDisabled(); } }
  }
  async function bind(enable: boolean) {
    if (!live() || busy || composerBlocked) return; const token = generation, previous = bindings.find(binding => binding.agentId === agentId); busy = true; syncDisabled();
    try {
      if (!await confirm(enable ? "绑定 Agent" : "解除绑定", `这是显式配置变更。当前绑定修订 ${previous?.revision ?? "新槽位"}；不会修改已有任务历史。`, enable ? "确认绑定" : "确认解除", token)) return;
      const response = envelope(await request(`${boardPath()}/agents/${encodeURIComponent(agentId)}`, { method: enable ? "POST" : "DELETE", body: { expectedRevision: previous?.revision ?? null } }, token)); parseBinding(response.binding, boardId);
      await boardPoller.refresh(); await loadComposer(token); renderComposer();
    } catch { if (valid(token)) { composerBlocked = true; composerReloaded = false; say("绑定变更未确认或修订冲突。请重新读取并明确接受，禁止自动重试。"); } }
    finally { if (valid(token)) { busy = false; renderToolbar(); renderRecovery(); syncDisabled(); } }
  }
  function permissionWarning(choice: GrantChoice | undefined): string {
    const targets = selectedTargets.map(ref => { const target = composer?.targets.find(item => item.target.targetId === ref.targetId)?.target; return `${target?.user ?? "未知账号"}@${target?.host ?? ref.targetId} · ${ref.targetId} v${ref.configVersion}`; }).join("\n");
    return `${targets || "没有选定机器"}\n${choice ? `${choice.mode === "full_control" ? "任务范围内完全控制：exec / handle_read / handle_cancel；有共同路径时可 read / collect。副作用上限 mutating。" : "只读：read / collect / handle_read；不允许 exec。"} 时长 ${choice.durationMs / 60000} 分钟。` : "本次不授予机器权限；需要真实的待授权操作。"}\n共享账号受实际 OS / 网络权限限制，不自动提升为 root；工作目录和命令过滤不是沙箱。撤销仅阻止新调用，不会自动取消或回滚。不会授权广播或公开日志。`;
  }
  async function submitTask() {
    if (!live() || busy || intent || !composer || composerBlocked || !executionAvailable || !prompt.trim() || !validChoice()) return;
    const token = generation, choice = grantChoice(); busy = true; syncDisabled();
    try {
      await loadComposer(token); guard(token);
      if (composerBlocked || !composer || !composer.executionAvailable) { composerReloaded = true; renderRecovery(); return; }
      const current = composer;
      if (!await confirm("核对任务与授权", permissionWarning(choice) + (predecessorTaskId ? "\n这是关联前序的新任务，可能重复产生影响，原终态不会改写。" : ""), choice ? "确认授权并提交" : "确认提交", token)) return;
      const payload: Omit<SubmitPayload, "clientRequestId"> = { boardId, agentId, expectedBindingEpoch: current.binding.bindingEpoch, expectedAgentRevision: current.agent.revision, prompt, targets: selectedTargets, ...(choice ? { grant: choice } : {}), ...(predecessorTaskId ? { predecessorTaskId } : {}) };
      intent = new SubmissionIntent(payload, newCommandId());
      const { boardId: _boardId, predecessorTaskId: predecessor, ...body } = intent.payload;
      const response = envelope(await request(predecessor ? `${boardPath()}/tasks/${encodeURIComponent(predecessor)}/retry` : `${boardPath()}/tasks`, { method: "POST", body }, token));
      accept(parseTask(response.task, boardId));
    } catch (error) {
      if (valid(token) && intent) {
        const code = typeof error === "object" && error !== null ? (error as { status?: number }).status : undefined;
        if (code !== undefined && code >= 400 && code < 500 && code !== 408) { intent = null; acceptanceUnknown = false; if (code === 409) { composerBlocked = true; composerReloaded = false; await reloadComposer(); } say("提交被拒绝，Prompt 已保留。核对资源后明确重试。"); }
        else { acceptanceUnknown = true; say("接单尚未确认，请查询同一请求；不要创建替代请求。"); }
      }
    } finally { if (valid(token)) { busy = false; renderComposer(); renderRecovery(); syncDisabled(); } }
  }
  function accept(task: Task) {
    guard(); const payload = intent?.payload;
    if (!payload || task.clientRequestId !== payload.clientRequestId || task.prompt !== payload.prompt || task.scope.agentId !== payload.agentId || task.scope.bindingEpoch !== payload.expectedBindingEpoch || task.snapshot.agentRevision !== payload.expectedAgentRevision || task.retryOfTaskId !== (payload.predecessorTaskId ?? null) || [...task.explicitTargetIds].sort().join("\0") !== payload.targets.map(ref => ref.targetId).sort().join("\0") || payload.targets.some(ref => !task.snapshot.targets.some(target => target.targetId === ref.targetId && target.configVersion === ref.configVersion))) throw new Error("接单响应与完整请求不一致");
    intent = null; acceptanceUnknown = false; resetDraft(); tasks = [task, ...tasks.filter(previous => previous.taskId !== task.taskId)]; renderBoard(); say(`已接单 ${task.taskId} · ${task.status}。接单不代表执行已经开始。`);
  }
  async function lookup() {
    if (!live() || busy || !intent) return; const token = generation; busy = true; syncDisabled();
    try {
      const { boardId: _boardId, ...body } = intent.payload;
      const response = envelope(await request(`${boardPath()}/tasks/lookup`, { method: "POST", body }, token));
      if (response.task === null) say("尚未查到接单；不是未接单证明。保留相同请求，只可继续查询。"); else accept(parseTask(response.task, boardId));
    } catch { if (valid(token)) say("同一请求查询失败，原始请求仍保留。不会自动新建任务。"); }
    finally { if (valid(token)) { busy = false; renderComposer(); renderRecovery(); syncDisabled(); } }
  }
  async function taskMutation(kind: "cancel" | "revoke_only" | "revoke_and_cancel") {
    if (!live() || busy || !detail || blockedTasks.has(detail.task.taskId) || detailStale) return;
    const token = generation, selection = detailGeneration, original = detail, task = original.task; busy = true; syncDisabled();
    try {
      const grant = original.grants.find(grant => grant.grantId === task.grantId);
      if (columnFor(task.status) === null || (kind === "cancel" ? !original.actions.cancel || terminal(task) : !original.actions.revokeGrant || !grant)) return;
      const label = kind === "cancel" ? "确认取消" : kind === "revoke_only" ? "确认仅撤销" : "确认撤销并取消";
      if (!await confirm(label, `任务 r${task.revision}${grant ? ` / 授权 r${grant.revision}` : ""}。撤销阻止新调用，不停止在途执行。取消是请求，不保证终止或回滚；完成或未知结果会原样保留。`, label, token)) return;
      if (selection !== detailGeneration) return;
      const body = kind === "cancel" ? { expectedRevision: task.revision } : { expectedRevision: task.revision, grantId: grant!.grantId, expectedGrantRevision: grant!.revision, mode: kind };
      const response = envelope(await request(`${taskPath()}/${kind === "cancel" ? "cancel" : "grant/revoke"}`, { method: "POST", body }, token));
      if (selection !== detailGeneration) return;
      const next = keepSnapshot(detail?.task ?? task, parseTask(response.task, boardId)); detail = { ...original, task: next }; tasks = tasks.map(task => task.taskId === next.taskId ? keepSnapshot(task, next) : task);
      renderBoard(); say("操作已返回；以服务端状态为准，不推断终止或回滚。");
    } catch {
      if (valid(token) && selection === detailGeneration) { blockedTasks.set(task.taskId, false); say("操作未确认或修订冲突。已读取最新事实；接受后才可明确重试，不会自动重发。"); await readDetail().catch(() => {}); }
    } finally { if (valid(token)) { busy = false; renderDetail(); syncDisabled(); } }
  }
  async function prepareRetry() {
    if (!live() || busy || !detail || !detail.actions.retry || !terminal(detail.task)) return; const token = generation, task = detail.task; busy = true; syncDisabled();
    try {
      if (!await confirm("创建关联的新任务", "原执行事实保留。未知远程结果不能安全重放，新任务可能重复造成影响。必须重新核对当前 Agent、目标版本和授权。", "我理解，准备新任务", token)) return;
      agentId = task.scope.agentId; await loadComposer(token); guard(token); if (!composer) throw new Error("当前绑定不可用");
      resetDraft(); prompt = task.prompt; predecessorTaskId = task.taskId; dirty = true; selectedTargets = []; mode = ""; minutes = ""; renderToolbar(); renderComposer();
    } catch { if (valid(token)) say("无法准备重试，请核对当前绑定和资源。原任务未更改。"); }
    finally { if (valid(token)) { busy = false; syncDisabled(); } }
  }
  async function narrowGrant() {
    if (!live() || busy || !detail || !detail.actions.narrowGrant || blockedTasks.has(detail.task.taskId)) return;
    const token = generation, selection = detailGeneration, task = detail.task, grant = detail.grants.find(grant => grant.grantId === task.grantId);
    if (!grant || terminal(task) || grant.revokedAt !== null || grant.expiresAt <= Date.now()) return;
    busy = true; syncDisabled();
    try {
      if (!await confirm("收窄任务授权", `授权 ${grant.grantId} r${grant.revision}。移除 exec 和 handle_cancel，将副作用上限降为 read_only；目标版本和到期时间不变。不会停止已发出的调用。`, "确认收窄", token)) return;
      if (selection !== detailGeneration || detail?.grants.find(item => item.grantId === grant.grantId)?.revision !== grant.revision) throw new Error("授权已变化");
      const scope = { ...grant.scope, operationKinds: grant.scope.operationKinds.filter(kind => kind !== "exec" && kind !== "handle_cancel"), sideEffectCeiling: "read_only" };
      envelope(await request(`${taskPath()}/grant/narrow`, { method: "POST", body: { grantId: grant.grantId, expectedGrantRevision: grant.revision, restriction: { scope } } }, token));
      await detailPoller?.refresh(); say("授权收窄已返回；在途执行事实保留。");
    } catch { if (valid(token)) { blockedTasks.set(task.taskId, false); say("收窄结果未确认或修订冲突；读取核对后明确重试。"); await detailPoller?.refresh(); } }
    finally { if (valid(token)) { busy = false; renderDetail(); syncDisabled(); } }
  }
  async function issueGrant() {
    if (!live() || busy || !detail || !detail.actions.issueGrant || blockedTasks.has(detail.task.taskId) || terminal(detail.task)) return;
    const token = generation, selection = detailGeneration, initial = detail, task = initial.task; busy = true; syncDisabled();
    try {
      const context = parseComposer(await request(`${boardPath()}/agents/${encodeURIComponent(task.scope.agentId)}/composer`, {}, token), boardId, task.scope.agentId);
      if (selection !== detailGeneration) return;
      const targets = task.explicitTargetIds.map(id => context.targets.find(item => item.target.targetId === id));
      if (context.binding.bindingEpoch !== task.scope.bindingEpoch || context.agent.revision !== task.snapshot.agentRevision || targets.some(item => !item?.eligible || !task.snapshot.targets.some(ref => ref.targetId === item.target.targetId && ref.configVersion === item.target.configVersion))) throw new Error("授权资源已变化");
      const panel = el("section", "ops-composer"), choice = select("ops-detail-grant-mode", [["", "明确选择授权范围"], ["read_only", "只读授权"], ["full_control", "任务范围内完全控制"]], ""), duration = input("ops-detail-grant-minutes", "", "number"); duration.min = "1"; duration.max = "1440";
      const machineSummary = targets.map(item => `${item!.target.user}@${item!.target.host} · ${item!.target.targetId} v${item!.target.configVersion}`).join("\n");
      panel.append(el("h3", "", "有限任务授权"), note(machineSummary, "ops-text"), resourceSnapshot(task.snapshot), field("授权范围", choice), field("到期时长（分钟）", duration));
      const save = button("签发任务授权", () => { void issue(); }, "button primary");
      const update = () => { dirty = true; save.disabled = busy || !choice.value || !Number.isSafeInteger(Number(duration.value)) || Number(duration.value) < 1 || Number(duration.value) > 1440 || (choice.value === "full_control" && targets.some(item => item!.target.enforcement !== "supervised")); };
      choice.addEventListener("change", update); duration.addEventListener("input", update); save.disabled = true;
      panel.append(note("共享账号可能影响其他工作。完全控制不是 root，也不是沙箱。撤销只阻止新调用；在途调用需要另外请求取消。", "ops-warning"), save);
      grantHost.replaceChildren(panel);
      async function issue() {
        if (!valid(token) || busy || save.disabled || selection !== detailGeneration) return;
        busy = true; syncDisabled(); save.disabled = true;
        try {
          if (!detail || detail.task.revision !== task.revision || blockedTasks.has(task.taskId)) throw new Error("授权上下文已变化");
          const grant = initial.grants.find(grant => grant.grantId === task.grantId), pending = initial.pendingAction;
          const grantChoice: GrantChoice = { mode: choice.value as GrantChoice["mode"], durationMs: Number(duration.value) * 60000 };
          if (!await confirm("核对任务授权", `${machineSummary}\n${grantChoice.mode} · ${duration.value} 分钟后到期。完全控制允许 exec / handle_read / handle_cancel（共同路径内 read / collect），副作用上限 mutating；只读仅 read / collect / handle_read。共享账号受 OS / 网络权限限制，不自动授予 root，工作目录不是沙箱。撤销不停止在途工作。`, "确认签发授权", token)) return;
          if (selection !== detailGeneration || detail?.task.revision !== task.revision || (pending && pending.expiresAt <= Date.now())) throw new Error("授权锚点已变化");
          const body = { expectedRevision: task.revision, choice: grantChoice, ...(grant ? { supersedes: { grantId: grant.grantId, expectedRevision: grant.revision } } : {}), ...(pending ? { pendingAction: { actionId: pending.actionId, expectedRevision: pending.revision } } : {}) };
          const response = envelope(await request(`${taskPath()}/grant`, { method: "POST", body }, token));
          const next = keepSnapshot(detail?.task ?? task, parseTask(response.task, boardId)); detail = { ...initial, task: next }; grantHost.replaceChildren(); dirty = !!prompt || !!boardName; say("授权已签发；不代表执行已经开始。"); await readDetail().catch(() => {});
        } catch { if (valid(token)) { blockedTasks.set(task.taskId, false); say("授权未确认或修订冲突。授权草稿保留；重新读取并明确接受后再核对签发。"); await readDetail().catch(() => {}); } }
        finally { if (valid(token)) { busy = false; update(); renderDetail(); syncDisabled(); } }
      }
    } catch { if (valid(token)) say("无法核对当前机器账号、绑定或快照版本，不能签发授权。"); }
    finally { if (valid(token)) { busy = false; syncDisabled(); } }
  }
  async function readMoreEvents() {
    if (!live() || busy || !detail || detail.events.nextCursor === null) return; const token = generation, selection = detailGeneration, previous = detail; busy = true; syncDisabled();
    try {
      const next = parseDetail(await request(`${taskPath()}?limit=100&after=${previous.events.nextCursor}`, {}, token), boardId, selectedTaskId);
      if (selection !== detailGeneration) return; next.task = keepSnapshot(previous.task, next.task); next.events.items = mergeEvents(previous.events.items, next.events.items); detail = next; renderDetail();
    } catch { if (valid(token)) { say("事件缺口或读取失败，重新读取权威详情。"); await readDetail().catch(() => {}); } }
    finally { if (valid(token)) { busy = false; syncDisabled(); } }
  }
  function visibilityChanged() { if (!live()) { boardPoller.dispose(); detailPoller?.dispose(); return; } if (!visible()) { boardPoller.pause(); detailPoller?.pause(); abortReads(); } else { void boardPoller.refresh(); void detailPoller?.refresh(); } }
  const heading = el("div", "ops-heading"); heading.append(el("h1", "", "任务看板"), action("刷新看板", () => { void boardPoller.refresh(); }));
  subscriptionHost.append(subscriptionPanel.node);
  node.append(heading, note("Prompt → 明确授权 → 观察执行。看板按事实分组，不能拖动任务改变状态。", "ops-meta"), message, toolbar, composerHost, recovery, boardHost, detailHost, grantHost, subscriptionHost);
  renderToolbar(); renderComposer(); renderBoard(); startBoardPoller(); window.addEventListener("visibilitychange", visibilityChanged);
  return { node, isDirty: () => live() && (dirty || intent !== null), isBusy: () => live() && busy,
    async beforeLeave() { if (!live()) return true; if (busy || intent) { say("操作或接单仍未确认，请先查询当前请求。"); return false; } if (!dirty) return true; const token = generation; busy = true; syncDisabled(); try { return await confirm("离开任务看板", "未提交草稿将被放弃。", "放弃草稿并离开", token); } catch { return !live(); } finally { if (valid(token)) { busy = false; syncDisabled(); } } },
    refresh: () => boardPoller.refresh(),
    dispose() { if (disposed) return; disposed = true; generation++; detailGeneration++; boardPoller.dispose(); detailPoller?.dispose(); logPanel.dispose(); subscriptionPanel.dispose(); abortReads(); ctx.dialogs.reset(); window.removeEventListener("visibilitychange", visibilityChanged); node.replaceChildren(); },
  };
}
