import { scheduleCreateForm } from "./schedule-create.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { dataTable, describeError, emptyState, errorBar, masterDetail, pageShell, relativeTime } from "../../ui/index.ts";
import { newCommandId } from "../../core/command-id.ts";
import { ApiError } from "../../core/errors.ts";
import { createAttentionPanel, type AttentionPanel } from "../agents/attention.ts";
import { scrub, uuid } from "../personal-account/metadata.ts";
import { agentKey, homeAgents } from "../home/model.ts";
import { TASK_LIST_MAX, taskCounts, taskList, taskRehearsalMode, taskView, type TaskCounts, type TaskView } from "./model.ts";
import { rehearsalBadge, rehearsalBanner } from "./rehearsal.ts";
import { liveStates, taskDetail, type DetailTab, type TaskActions } from "./detail.ts";
import type { PublishInput } from "./publish.ts";
import { TRACE_PAGE_LIMIT, tracePage } from "./trace.ts";
import { EVENT_PAGE_LIMIT, eventPage } from "./event-stream.ts";
import { nextRunCell, planCell, scheduleDetail, scheduleRecord, scheduleList, scheduleRuns, scheduleStatus, type ScheduleItem, type ScheduleRun } from "./schedules.ts";
import { taskStatusBadge } from "./badge-view.ts";
import { listEmpty, matchesQuery, serverFilter, sources, statusOptions, taskLink, type TaskStatusFilter } from "./view.ts";

const pageSize = 20;
const base = "/api/auth/v1/personal-tasks", agentsPath = "/api/auth/v1/agents", schedulesPath = "/api/auth/v1/personal-schedules";
/** Filters and search survive the remount that a row selection may cause; they are per signed-in user. */
const memory: { owner: string | undefined; status: TaskStatusFilter; query: string; limit: number; source: string; agent: string } = { owner: undefined, status: "all", query: "", limit: pageSize, source: "", agent: "" };
const settle = <T>(promise: Promise<T>) => promise.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const generic = describeError(null).message;
/** Known server codes read in Chinese; anything unrecognised keeps the caller's own wording. */
const failText = (error: unknown, fallback: string) => { const described = describeError(error).message; return described === generic ? fallback : described; };

/** `view` picks the 我的任务 tab: the task table with its detail pane, or the 定时任务 table (the personal-schedules API). */
export function createPersonalTasksPage(ctx: FeatureContext, taskId?: string, initialTab?: "collab" | "telemetry", view: "tasks" | "schedules" = "tasks"): FeaturePage {
  const onlySchedules = view === "schedules";
  const node = el("section", "feature-page vl-page personal-tasks-page participant-tasks"), message = status(), mode = el("div", "rehearsal-slot"), errorHost = el("div", "vt-errors");
  node.dataset.feature = onlySchedules ? "personal-schedules" : "personal-tasks";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  if (memory.owner !== owner) { memory.owner = owner; memory.status = "all"; memory.query = ""; memory.limit = pageSize; memory.source = memory.agent = ""; }
  let disposed = false, loading = false, acting = false, selecting = false, epoch = 0, renderEpoch = 0, updatedAt: number | null = null;
  let list: TaskView[] | null = null, listFailed = false, detail: TaskView | null = null, counts: TaskCounts | null = null, chosen: string | null = taskId ?? null, tab: DetailTab = initialTab ?? "result";
  let names = new Map<string, string>(), namesLoaded = false, shownAgents = 0;
  let schedules: ScheduleItem[] | null = null, schedulesFailed = false, openSchedule: { id: string | null; runs: ScheduleRun[] | null } = { id: null, runs: null };
  let shownDetail: string | null = null;
  let scheduleRecordValue: ScheduleItem | null = null, scheduleLoading = false, scheduleError = "", scheduleEpoch = 0;
  let creator: ReturnType<typeof scheduleCreateForm> | null = null;
  let editing = false, draft = "", conflict = false;
  const dirtySchedule = () => creator?.isDirty() || (editing && draft !== scheduleRecordValue?.message);
  async function discardSchedule(): Promise<boolean> {
    if (!current()) return true;
    if (acting || selecting || creator?.isBusy()) return false;
    if (!dirtySchedule()) return true;
    selecting = true;
    try { return await ctx.dialogs.ask("放弃未保存的提示词？", "当前修改尚未保存。", [["stay", "继续编辑"], ["discard", "放弃修改"]] as const, "stay") === "discard" && current(); }
    finally { selecting = false; }
  }
  // A task whose event log reached its terminal event is reloaded once per request revision: the key carries the revision, so a later round of the same task is a new key. The two deletes (non-live render, live re-entry) re-arm it; the set stops a refresh loop if the server still calls it live.
  const terminalTasks = new Set<string>(), lastLive = new Map<string, boolean>();
  function dispose() { if (disposed) return; disposed = true; epoch++; renderEpoch++; scheduleEpoch++; editing = false; draft = ""; scheduleRecordValue = null; loading = false; shell.dispose(); md.dispose(); scrub(detailBox); scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }

  const shell = pageShell({
    title: onlySchedules ? "定时任务" : "我的任务",
    subtitle: onlySchedules ? "按计划自动运行的助手任务；执行结果会保存在「我的任务」。" : "网页、Aerie 和钉钉发起的工作，统一归到本人。",
    primary: { label: onlySchedules ? "新建定时任务" : "开始新任务", onClick: () => { if (onlySchedules) void startSchedule(); else if (current() && !loading) ctx.navigate("#home"); } },
    refresh: { onClick: () => { if (current()) void refresh(); }, updatedAt: () => updatedAt },
  });
  const emptyBox = el("div"), emptyPage = el("div", "vt-empty-page"), listBox = el("div", "vt-list"), foot = el("div", "list-foot"), detailBox = el("article", "detail vt-detail");
  detailBox.setAttribute("aria-label", onlySchedules ? "定时任务详情" : "任务详情");
  emptyPage.hidden = true;
  const caller = ctx.session.user?.displayName || ctx.session.user?.username || "本人";
  const agentName = (task: TaskView) => names.get(agentKey(task.agent));
  const matchesFilters = (task: TaskView) => matchesQuery(task, memory.query) && (!memory.source || task.source === memory.source) && (!memory.agent || agentKey(task.agent) === memory.agent) && (memory.status !== "failed" || task.state === "failed");

  const taskTable = onlySchedules ? null : dataTable<TaskView>({
    columns: [
      { key: "title", label: "任务", render: task => {
        const box = el("div", "vt-task-cell"), title = el("strong", "", task.title || "（未命名任务）");
        // A real link, so the task can open in a new tab; a plain click is the row's own selection.
        const link = taskLink("#tasks/" + task.id, () => {}); link.append(title);
        link.addEventListener("click", (event: MouseEvent) => { if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) event.stopPropagation(); }); box.append(link);
        if (task.rehearsal) box.append(rehearsalBadge());
        if (task.collaborating) box.append(el("span", "badge collab-badge", "协作中"));
        return box;
      } },
      { key: "agent", label: "Agent", render: task => agentName(task) ?? "助手" },
      { key: "state", label: "状态", render: task => taskStatusBadge(task) },
      { key: "source", label: "来源", render: task => sources[task.source] },
      { key: "time", label: "更新时间", render: task => relativeTime(task.createdAt) },
    ],
    rows: [], rowId: task => task.id, empty: emptyBox,
    onSelect: (_id, task) => { void chooseTask(task); },
    filterBar: {
      search: { placeholder: "搜索任务标题或内容", onChange: query => { if (!current()) return; memory.query = query; paintList(); } },
      filters: [
        { key: "status", label: "状态", options: statusOptions.map(item => ({ value: item.value, label: item.label })), onChange: value => { if (current()) pickStatus(value as TaskStatusFilter); } },
        { key: "source", label: "来源", options: [{ value: "", label: "全部来源" }, ...Object.entries(sources).map(([value, label]) => ({ value, label }))], onChange: value => { if (!current()) return; memory.source = value; paintList(); } },
        { key: "agent", label: "Agent", options: [{ value: "", label: "全部 Agent" }], onChange: value => { if (!current()) return; memory.agent = value; paintList(); } },
      ],
      counts: "",
    },
  });
  const scheduleTable = !onlySchedules ? null : dataTable<ScheduleItem>({
    columns: [
      { key: "plan", label: "计划", render: planCell },
      { key: "agent", label: "Agent", render: item => item.agentName ?? "助手" },
      { key: "next", label: "下次运行", render: item => nextRunCell(item) },
      { key: "state", label: "状态", render: scheduleStatus },
    ],
    rows: [], rowId: item => item.id, empty: emptyBox,
    onSelect: (_id, item) => { void scheduleHistory(item); },
    rowMenu: item => [
      item.enabled ? { label: "暂停", onClick: () => { void scheduleAct(item, "pause"); } } : { label: "恢复", onClick: () => { void scheduleAct(item, "resume"); } },
      { label: "删除", onClick: () => { void scheduleRemove(item); }, danger: true },
    ],
    filterBar: { counts: "" },
  });
  const table = (taskTable ?? scheduleTable)!;
  listBox.append(table.el, foot);
  const md = masterDetail({ list: listBox, detail: detailBox, minListWidth: 480, drawerTitle: onlySchedules ? "定时任务详情" : "任务详情", confirmClose: onlySchedules ? async () => { if (!await discardSchedule()) return false; editing = false; creator = null; return true; } : undefined });
  md.onSelect(id => { if (id !== null) return; chosen = null; if (!onlySchedules) { taskId = undefined; detail = null; ctx.replaceSubviewHash?.("#tasks"); } else { void (async () => {
      const old = openSchedule.id;
      if (!await discardSchedule()) { if (current() && old) { md.select(old); table.select(old); } return; }
      if (!current()) return;
      scheduleEpoch++; creator = null; editing = false; scheduleRecordValue = null; openSchedule = { id: null, runs: null }; paintSchedules();
    })(); return; } table.select(null); });
  node.append(shell.el, mode, errorHost, message, md.el, emptyPage);
  if (operator) { md.el.hidden = true; message.textContent = "平台模式不能读取个人任务，请使用个人账号登录。"; }
  // The initial values of the filter controls come from the remembered state.
  function setControl(key: string, value: string) { const control = table.el.querySelector("select[data-filter=" + key + "]") as HTMLSelectElement | null; if (control) control.value = value; }
  if (taskTable) {
    setControl("status", memory.status); setControl("source", memory.source);
    const search = table.el.querySelector("input") as HTMLInputElement | null; if (search) search.value = memory.query;
  }
  function showPage(content: HTMLElement | null) { emptyPage.replaceChildren(...(content ? [content] : [])); emptyPage.hidden = content === null; md.el.hidden = content !== null || !!operator; }
  function showError(text: string) { errorHost.replaceChildren(errorBar({ message: text, retry: () => { if (current()) void refresh(); } })); }

  // --- 定时任务 --------------------------------------------------------------------------------------------------
  async function startSchedule() {
    if (!current() || operator || loading || acting || selecting || creator?.isBusy()) return;
    if (!await discardSchedule() || !current()) return;
    loading = true; message.textContent = "正在读取助手…";
    try {
      const directory = homeAgents(await ctx.request(agentsPath));
      if (!current()) return;
      if (!directory.length) { message.textContent = "暂无可用助手，请先配置一个助手。"; return; }
      editing = false; openSchedule = {id:null,runs:null}; scheduleRecordValue = null; scheduleEpoch++;
      creator = scheduleCreateForm(ctx, directory, { current, saved: async item => {
        if (!current()) return;
        creator = null; loading = false;
        await refreshSchedules("定时任务已创建。");
        if (current()) { md.select(item.id); await readSchedule(item.id); }
      }, cancel: () => { void (async () => { if (await discardSchedule() && current()) { creator = null; md.select(null); paintSchedules(); } })(); } });
      message.textContent = ""; md.select("new-schedule"); paintSchedules();
    } catch { if (current()) message.textContent = "助手列表暂时无法读取，请重试。"; }
    finally { loading = false; }
  }
  function paintSchedules() {
    if (operator || !scheduleTable) return;
    scrub(emptyPage);
    const rows = schedules ?? [];
    if (!rows.length && !schedulesFailed && schedules !== null && !editing && !creator) {
      showPage(emptyState({ message: "暂无定时任务。创建一个计划，让助手按时执行；结果保存在「我的任务」。", action: { label: "新建定时任务", onClick: () => { void startSchedule(); } } }));
      return;
    }
    showPage(null);
    emptyBox.replaceChildren(schedulesFailed ? listEmpty("定时任务暂时无法读取", "请点击右上角刷新图标重新读取。") : listEmpty(schedules === null ? "正在读取定时任务…" : "暂无定时任务", ""));
    scheduleTable.setRows(rows); scheduleTable.select(openSchedule.id); scheduleTable.setCounts(rows.length + " 个" + (rows.some(item => !item.enabled) ? " · " + rows.filter(item => !item.enabled).length + " 已暂停" : ""));
    paintScheduleDetail();
  }
  function paintScheduleDetail() {
    if (creator) { detailBox.replaceChildren(creator.node); return; }
    if (editing && detailBox.querySelector("textarea")) return;
    if (!openSchedule.id) { detailBox.replaceChildren(listEmpty("选择一个定时任务", "在这里查看计划、完整提示词和最近的运行记录。")); return; }
    if (!scheduleRecordValue) {
      detailBox.replaceChildren(note(scheduleLoading ? "正在读取完整提示词…" : scheduleError || "完整提示词暂时无法读取。"));
      if (!scheduleLoading) detailBox.append(button("重新读取详情", () => { void readSchedule(openSchedule.id!); }));
      return;
    }
    const box = scheduleDetail(scheduleRecordValue, openSchedule.runs);
    // 通知节奏 of this schedule: built once per schedule (its form state survives repaints) and loaded when first shown.
    let panel = attentionPanels.get(openSchedule.id);
    if (panel === undefined) {
      panel = createAttentionPanel({ request: (path, options) => ctx.request(path, options as never), guard: () => { if (!current()) throw new Error("view closed"); }, isCurrent: current }, schedulesPath + "/" + openSchedule.id + "/attention", "schedule");
      attentionPanels.set(openSchedule.id, panel); void panel.load();
    }
    const pace = el("div", "vt-schedule-pace"); pace.append(el("h3", "", "通知节奏"), panel.node); box.append(pace);
    const prompt = box.querySelector("pre")!, promptHost = prompt.parentNode as HTMLElement;
    if (editing) {
      const input = el("textarea", "vt-schedule-editor"); input.value = draft; input.setAttribute("aria-label", "完整提示词"); input.rows = 16;
      const save = button("保存提示词", () => { void saveSchedule(); });
      save.disabled = conflict || !dirtySchedule();
      input.addEventListener("input", () => { if (!current() || acting) return; draft = input.value; save.disabled = conflict || !dirtySchedule(); });
      const editor = el("div", "vt-schedule-edit");
      editor.append(input, note("最多 8192 个字符；仅修改提示词，时间和结果去向保持原配置。保存后用于后续运行，已开始的任务不受影响。"), save,
        button("取消编辑", () => { void (async () => { if (await discardSchedule() && current()) { editing = false; conflict = false; paintScheduleDetail(); } })(); }));
      if (conflict) editor.append(note("定时任务已变化，草稿仍保留。请重新读取最新内容后再编辑。"), button("重新读取最新内容", () => { void (async () => { if (await discardSchedule() && current()) await readSchedule(openSchedule.id!); })(); }));
      promptHost.replaceChildren(el("h3", "", "完整提示词"), editor);
    } else promptHost.replaceChildren(el("h3", "", "完整提示词"), button("编辑提示词", () => { if (!current() || acting || loading || scheduleLoading) return; editing = true; conflict = false; draft = scheduleRecordValue!.message; paintScheduleDetail(); }), prompt);
    detailBox.replaceChildren(box); if (acting) lock(true);
  }
  function applySchedules(read: { ok: true; value: unknown } | { ok: false; error: unknown }) {
    schedules = null; schedulesFailed = false;
    if (read.ok) { try { schedules = scheduleList(read.value); } catch { schedulesFailed = true; } } else schedulesFailed = true;
    if (!editing && !schedulesFailed && openSchedule.id !== null && !(schedules ?? []).some(item => item.id === openSchedule.id)) { scheduleEpoch++; scheduleRecordValue = null; openSchedule = { id: null, runs: null }; }
    updatedAt = Date.now(); shell.tick();
    paintSchedules();
  }
  async function loadSchedules(): Promise<void> {
    if (operator || !current()) return;
    const read = await settle(ctx.request(schedulesPath));
    if (current()) { applySchedules(read); if (openSchedule.id && !editing) await readSchedule(openSchedule.id); }
  }
  async function scheduleAct(item: ScheduleItem, action: "pause" | "resume" | "delete") {
    if (!current() || acting || loading || !await discardSchedule()) return;
    editing = false;
    acting = true; lock(true); message.textContent = "正在提交…";
    try {
      await ctx.request(schedulesPath + "/" + item.id + "/" + action, { method: "POST", body: { expectedRevision: item.revision } });
      acting = false; if (current()) { await loadSchedules(); message.textContent = action === "delete" ? "定时任务已删除。" : action === "pause" ? "定时任务已暂停。" : "定时任务已恢复。"; }
    } catch (error) {
      if (!current()) return;
      acting = false;
      if (error instanceof ApiError && error.status === 409) { await loadSchedules(); message.textContent = "定时任务已变化，已刷新。"; }
      else if (error instanceof ApiError && error.status === 404) { await loadSchedules(); message.textContent = "未找到此定时任务或无法访问。"; }
      else message.textContent = failText(error, "操作未完成，请重新读取并核对状态。");
    } finally { acting = false; if (current()) lock(false); }
  }
  async function scheduleRemove(item: ScheduleItem) {
    if (!current() || acting || loading) return;
    if (await ctx.dialogs.ask("确认删除定时任务", "删除后不再自动运行：" + item.summary + "。已创建的任务不受影响。", [["cancel", "返回"], ["yes", "确认删除"]] as const, "cancel") !== "yes") return;
    await scheduleAct(item, "delete");
  }
  const attentionPanels = new Map<string, AttentionPanel>();
  async function scheduleHistory(item: ScheduleItem) {
    if (!current() || acting || loading || selecting || openSchedule.id === item.id) return;
    if (!await discardSchedule() || !current()) { scheduleTable?.select(openSchedule.id); return; }
    md.select(item.id); await readSchedule(item.id);
  }
  async function readSchedule(id: string) {
    if (!current() || acting) return;
    const ticket = ++scheduleEpoch;
    creator = null; editing = false; conflict = false; scheduleRecordValue = null; scheduleLoading = true; scheduleError = "";
    openSchedule = { id, runs: null }; paintSchedules();
    const [one, history] = await Promise.all([settle(ctx.request(schedulesPath + "/" + id)), settle(ctx.request(schedulesPath + "/" + id + "/runs?limit=5"))]);
    if (!current() || ticket !== scheduleEpoch || openSchedule.id !== id) return;
    scheduleLoading = false;
    if (one.ok) { try { scheduleRecordValue = scheduleRecord(one.value, id); } catch { scheduleError = "完整提示词格式无效，请重新读取。"; } }
    else scheduleError = failText(one.error, "完整提示词读取失败，请重新读取。");
    try { openSchedule.runs = history.ok ? scheduleRuns(history.value) : []; } catch { openSchedule.runs = []; }
    if (!history.ok) message.textContent = "运行记录读取失败，请重新读取。";
    paintSchedules();
  }
  async function saveSchedule() {
    const item = scheduleRecordValue;
    if (!current() || acting || loading || !editing || !item || conflict || !dirtySchedule()) return;
    if (!draft.trim() || !draft.isWellFormed() || draft.length > 8192 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(draft)) { message.textContent = "请输入有效提示词，最多 8192 个字符。"; return; }
    acting = true; lock(true); message.textContent = "正在保存提示词…";
    try {
      const saved = scheduleRecord(await ctx.request(schedulesPath + "/" + item.id, { method: "PATCH", body: { expectedRevision: item.revision, message: draft } }), item.id);
      if (!current()) return;
      scheduleRecordValue = saved; editing = false; conflict = false;
      schedules = schedules?.map(row => row.id === saved.id ? { ...saved, message: saved.message.replace(/\s+/g, " ").slice(0, 120) } : row) ?? null;
      message.textContent = "提示词已保存。";
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 409) { conflict = true; message.textContent = "定时任务已变化，草稿仍保留。请重新读取最新内容。"; }
      else message.textContent = failText(error, "保存未确认，草稿仍保留；请核对后重试。");
    } finally {
      acting = false;
      if (current()) { detailBox.replaceChildren(); paintSchedules(); }
    }
  }
  function lock(value: boolean) { for (const host of [md.el, detailBox]) for (const control of host.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>("button, textarea")) control.disabled = value; }

  // --- 任务 -----------------------------------------------------------------------------------------------------
  const splitMode = () => md.el.dataset.mode !== "drawer";
  /** The task the detail pane shows: the routed one, else the chosen row, else (wide screens only) the first visible row. */
  function selected(): TaskView | null {
    if (taskId !== undefined) return detail;
    const visible = (list ?? []).filter(matchesFilters);
    const task = visible.find(item => item.id === chosen) ?? (splitMode() ? visible[0] : undefined) ?? null; chosen = task?.id ?? null; return task;
  }
  function target() { return selected()?.id ?? null; }
  /** One command at a time. A 409 means the view was stale: reload it and say so. */
  async function command(path: string, body: unknown, validate?: () => string | null, confirmText?: string) {
    const id = target();
    if (!current() || acting || loading || selecting || !id) return;
    const invalid = validate?.() ?? null; if (invalid) { message.textContent = invalid; return; }
    acting = true; lock(true); message.textContent = "正在提交…";
    const ticket = epoch;
    try {
      if (confirmText && await ctx.dialogs.ask("确认取消任务", confirmText, [["cancel", "返回"], ["yes", "确认取消"]] as const, "cancel") !== "yes") { if (current()) message.textContent = ""; return; }
      if (!current() || ticket !== epoch) return;
      await ctx.request(base + "/" + id + path, { method: "POST", body });
      acting = false; if (current()) await refresh("已提交，已刷新。");
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 409) { acting = false; await refresh("状态已变化，已刷新。"); }
      else message.textContent = error instanceof ApiError && error.status === 404 ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 400 ? "提交内容无效，请检查后重试。" : failText(error, "操作未完成，请重新读取并核对状态。");
    } finally { acting = false; if (current()) lock(false); }
  }
  const revision = () => selected()?.revision ?? 0;
  // Keep the key after an uncertain response: the same submit cannot create two tasks.
  let retryDraft: { signature: string; key: string } | null = null;
  async function restart(messageText: string) {
    const task = selected(), input = messageText.trim();
    if (!current() || acting || loading || selecting || !task || task.state !== "failed" || task.revokedAt !== null || !owner || operator) return;
    if (!input || new TextEncoder().encode(input).length > 65536) { message.textContent = "请输入任务内容，最多 65536 字节。"; return; }
    acting = true; lock(true);
    message.textContent = "正在检查助手并提交新任务…";
    const ticket = epoch;
    try {
      const agents = homeAgents(await ctx.request(agentsPath));
      if (!current() || ticket !== epoch) return;
      const agent = agents.find(item => item.key === agentKey(task.agent));
      if (!agent) { message.textContent = "原助手已不可用，请回首页选择其他助手。"; return; }
      const ref = { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId, revision: agent.revision };
      const signature = JSON.stringify([task.id, ref, input]);
      if (retryDraft?.signature !== signature) retryDraft = { signature, key: newCommandId() };
      const value = await ctx.request(base, { method: "POST", body: { agent: ref, input, idempotencyKey: retryDraft.key } });
      if (!current() || ticket !== epoch) return;
      const created = taskView(value, owner);
      ctx.navigate("#tasks/" + created.id);
    } catch {
      if (current()) message.textContent = "新任务提交未确认，请先查看任务列表；再次提交相同内容会使用同一个请求标识。";
    } finally { acting = false; if (current()) lock(false); }
  }
  const actions: TaskActions = {
    retry: text => { void restart(text); },
    decide: (approvalId, expected, decision) => { void command("/approvals/" + approvalId, { expectedRevision: expected, decision }); },
    resume: () => { void command("/resume", { expectedRevision: revision() }); },
    reply: text => { const answer = text.trim(); void command("/reply", { expectedRevision: revision(), message: answer }, () => !answer ? "请输入回复内容。" : Array.from(answer).length > 4000 ? "回复不能超过 4000 个字符。" : null); },
    cancel: () => { void command("/cancel", {}, undefined, "取消后任务不再继续，已进行的操作不会自动撤回。确认取消？"); },
    go: hash => { if (current() && !loading) ctx.navigate(hash); },
  };
  async function chooseTask(item: TaskView) {
    if (!current() || loading || acting) return;
    if (!ctx.replaceSubviewHash) { ctx.navigate("#tasks/" + item.id); return; }
    taskId = chosen = item.id; detail = item; selecting = true; renderEpoch++; tab = "result";
    ctx.replaceSubviewHash("#tasks/" + item.id); table.select(item.id); md.select(item.id); paintDetail(true);
    const selectionEpoch = renderEpoch;
    try {
      const full = taskView(await ctx.request(base + "/" + item.id), owner!, item.id);
      if (!current() || selectionEpoch !== renderEpoch || chosen !== item.id) return;
      detail = full; selecting = false; renderEpoch++; paintDetail(true);
    } catch (error) { if (current() && selectionEpoch === renderEpoch) { selecting = false; renderEpoch++; paintDetail(true); message.textContent = failText(error, "任务详情读取失败，请重新读取。"); } }
  }
  /** Tells the truth about what is loaded: a recent window, searched locally, extendable up to the server's cap. */
  function renderFoot(shown: number) {
    scrub(foot); foot.replaceChildren();
    if (listFailed || list === null) return;
    const total = counts && memory.status !== "failed" ? counts[serverFilter(memory.status)] : null, more = memory.limit < TASK_LIST_MAX && list.length >= memory.limit && (total === null || list.length < total);
    const narrowed = memory.query.trim() !== "" || memory.source !== "" || memory.agent !== "" || memory.status === "failed";
    let text = narrowed ? "在已加载的任务中筛选：" + shown + " / " + list.length + " 件匹配" : shown + " 件任务";
    if (total !== null && list.length < total) text = narrowed ? text + "；显示最近 " + list.length + " 件" : "显示最近 " + list.length + " 件，共 " + total + " 件";
    else if (!narrowed && more) text = "显示最近 " + list.length + " 件";
    foot.append(text);
    if (more) foot.append(button("加载更多", () => { if (current() && !loading && !acting && memory.limit < TASK_LIST_MAX) { memory.limit = Math.min(TASK_LIST_MAX, memory.limit + pageSize); void refresh(); } }, "text-btn"));
  }
  /** The agent filter learns its options once the directory is read. */
  function syncAgentOptions() {
    const control = table.el.querySelector("select[data-filter=agent]") as HTMLSelectElement | null;
    if (!control || shownAgents === names.size) { if (control) control.value = memory.agent; return; }
    shownAgents = names.size;
    for (const old of Array.from(control.options).slice(1)) old.remove();
    for (const [key, label] of names) { const option = el("option", "", label); option.value = key; control.append(option); }
    control.value = memory.agent;
  }
  function paintList() {
    if (!taskTable) return;
    const visible = (list ?? []).filter(matchesFilters), task = selected();
    if (task !== null && !liveStates.includes(task.state)) terminalTasks.delete(task.id + "@" + task.revision);
    emptyBox.replaceChildren(listFailed ? listEmpty("任务列表暂时无法读取", "请点击右上角刷新图标重新读取。") : list === null ? listEmpty("正在读取个人任务…", "") : listEmpty("没有匹配的任务", "换个关键词，或切换筛选条件。"));
    taskTable.setRows(visible); taskTable.select(task?.id ?? null);
    const waiting = counts?.attention ?? 0;
    taskTable.setCounts(visible.length + " 个" + (waiting ? " · " + waiting + " 等待我" : ""));
    renderFoot(visible.length);
  }
  function paintDetail(forceDetail: boolean) {
    if (!taskTable) return;
    const task = selected(), viewEpoch = renderEpoch;
    if (!forceDetail && (task?.id ?? null) === shownDetail) return;
    scrub(detailBox); detailBox.replaceChildren(); shownDetail = task?.id ?? null;
    if (!task) { detailBox.append(listEmpty("选择一件任务", "在这里查看进度、处理授权和阅读结果。")); return; }
    // The trace reads belong to this rendering of this task: a newer render or a disposed page ends them.
    const traceId = task.id, alive = () => !disposed && viewEpoch === renderEpoch && shownDetail === traceId;
    const liveNow = liveStates.includes(task.state);
    if (liveNow && lastLive.get(traceId) === false) terminalTasks.delete(traceId + "@" + task.revision);
    lastLive.set(traceId, liveNow);
    const trace = { alive, load: async (after: number) => {
      if (!current() || !alive()) throw new Error("Trace view closed");
      const value = await ctx.request(base + "/" + traceId + "/trace?after=" + after + "&limit=" + TRACE_PAGE_LIMIT);
      if (!current() || !alive()) throw new Error("Trace view closed");
      return tracePage(value, traceId);
    } };
    const publish: PublishInput = {
      alive,
      load: async () => { if (!current() || !alive()) throw new Error("Publish view closed"); return await ctx.request(base + "/" + traceId + "/publish"); },
      confirm: async (target, text) => await ctx.dialogs.ask("确认发布结果", "发布到：" + (target === "robot" ? "机器人" : "群") + "\n\n将发送的原文（一字不改）：\n" + text, [["cancel", "返回"], ["yes", "确认发布"]] as const, "cancel") === "yes",
      send: async (target, digest) => { if (!current() || !alive()) throw new Error("Publish view closed"); return await ctx.request(base + "/" + traceId + "/publish", { method: "POST", body: { target, digest } }); },
    };
    const events = { alive, load: async (after: number) => {
      if (!current() || !alive()) throw new Error("Stream view closed");
      const value = await ctx.request(base + "/" + traceId + "/events?after=" + after + "&limit=" + EVENT_PAGE_LIMIT);
      if (!current() || !alive()) throw new Error("Stream view closed");
      return eventPage(value);
    }, onTerminal: () => { const key = traceId + "@" + task.revision; if (terminalTasks.has(key)) return; terminalTasks.add(key); void refresh("任务已结束，已刷新。"); } };
    const collaboration = { alive, load: async () => {
      if (!current() || !alive()) throw new Error("Collaboration view closed");
      return await ctx.request(base + "/" + traceId + "/collaboration");
    }, loadTask: async (id: string) => {
      if (!current() || !alive()) throw new Error("Collaboration view closed");
      return await ctx.request(base + "/" + uuid(id) + "/collaboration");
    }, agentName: (ownerAccountId: string, agentId: string) => names.get(agentKey({ ownerAccountId, agentId })),
      // A plain cookie-authenticated GET: the server answers with Content-Disposition: attachment.
      downloadHref: (revisionId: string) => base + "/" + traceId + "/artifacts/" + uuid(revisionId),
      go: (hash: string) => { if (current() && !loading) ctx.navigate(hash); },
      // Child actions address the CHILD task id; the root id is never used for them.
      childRequest: async (childId: string, suffix: string, init?: { method: "POST"; body: unknown }) => {
        if (!current() || !alive()) throw new Error("Collaboration view closed");
        const path = base + "/" + uuid(childId) + suffix;
        return init ? await ctx.request(path, init) : await ctx.request(path);
      },
      confirm: async (title: string, text: string) => await ctx.dialogs.ask(title, text, [["cancel", "返回"], ["yes", "确认取消"]] as const, "cancel") === "yes",
      onChanged: () => { if (current() && alive()) void refresh("已提交，已刷新。"); },
      attentionSource: task.attentionSource };
    detailBox.append(...taskDetail(task, { caller: ctx.session.user?.displayName || ctx.session.user?.username || "当前账号", agentName: agentName(task), tab, onTab: next => { tab = next; ctx.replaceSubviewHash?.("#tasks/" + traceId + (next === "collab" || next === "telemetry" ? "/"+next : "")); }, actions, interactive: !selecting, trace, events, publish, collaboration }));
  }
  function pickStatus(value: TaskStatusFilter) {
    if (!current() || memory.status === value) return;
    if (loading || acting) { setControl("status", memory.status); return; }
    const refetch = serverFilter(value) !== serverFilter(memory.status);
    memory.status = value; memory.limit = pageSize;
    if (refetch) void refresh(); else paintList();
  }
  function render() {
    const nothing = !listFailed && list !== null && !list.length && memory.status === "all" && taskId === undefined;
    syncAgentOptions();
    if (nothing) { showPage(emptyState({ message: "还没有任务。选一个助手，写下要做的事，进度和结果都会保存在这里，需要你处理时也会提醒。", action: { label: "去首页开始", onClick: () => { if (current() && !loading) ctx.navigate("#home"); } } })); return; }
    showPage(null); paintList(); paintDetail(true);
    // Narrow screens keep the detail in a drawer: a routed task opens it.
    if (taskId !== undefined && !splitMode() && md.selected() !== taskId) md.select(taskId);
  }
  /** The 定时任务 tab: only the schedules are read; the task list and summary belong to the 任务 tab. */
  async function refreshSchedules(notice = "") {
    if (!current() || operator || !owner || loading || acting || selecting) return;
    const ticket = ++epoch; loading = true; errorHost.replaceChildren(); message.textContent = "正在读取定时任务…";
    try {
      const read = await settle(ctx.request(schedulesPath));
      if (!current() || ticket !== epoch) return;
      applySchedules(read);
      if (openSchedule.id && !editing && !schedulesFailed) await readSchedule(openSchedule.id);
      if (schedulesFailed) showError("定时任务暂时无法读取，请重新读取。");
      message.textContent = notice;
    } finally { if (current() && ticket === epoch) loading = false; }
  }
  async function refresh(notice = ""): Promise<void> {
    if (onlySchedules) return refreshSchedules(notice);
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; renderEpoch++; errorHost.replaceChildren(); message.textContent = "正在读取个人任务…";
    try {
      uuid(owner); if (taskId !== undefined) uuid(taskId);
      const query = serverFilter(memory.status) === "all" ? "" : "&filter=" + serverFilter(memory.status);
      const [one, many, summary, directory] = await Promise.all([
        taskId === undefined ? Promise.resolve(null) : settle(ctx.request(base + "/" + taskId)),
        settle(ctx.request(base + "?limit=" + memory.limit + query)),
        settle(ctx.request(base + "/summary")),
        namesLoaded ? Promise.resolve(null) : settle(ctx.request(agentsPath)),
      ]);
      if (!current() || ticket !== epoch) return;
      renderEpoch++;
      let failure: unknown = null;
      detail = null; list = null; listFailed = false;
      if (one) { if (!one.ok) failure = one.error; else try { detail = taskView(one.value, owner, taskId); } catch (error) { failure = error; } }
      if (failure === null) { if (!many.ok) listFailed = true; else try { list = taskList(many.value, owner); } catch { listFailed = true; } }
      if (failure === null && taskId === undefined && listFailed) failure = many.ok ? new Error("Invalid task") : many.error;
      if (failure !== null) throw failure;
      counts = null; if (summary.ok) try { counts = taskCounts(summary.value); } catch { counts = null; }
      scrub(mode); mode.replaceChildren(); if (summary.ok) try { if (taskRehearsalMode(summary.value)) mode.append(rehearsalBanner()); } catch { /* The mode is decoration here; tasks carry their own mark. */ }
      if (directory?.ok) try { names = new Map(homeAgents(directory.value).map(item => [item.key, item.name])); namesLoaded = true; } catch { /* Names are decoration; ids stay hidden. */ }
      updatedAt = Date.now(); shell.tick();
      render();
      if (listFailed) showError("任务列表暂时无法读取，请重新读取。");
      message.textContent = notice;
    } catch (error) {
      if (current() && ticket === epoch) {
        scrub(detailBox); showPage(null); md.el.hidden = true;
        showError(error instanceof ApiError && (error.status === 404 || error.status === 403) ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 503 ? "个人任务服务暂不可用，请稍后明确重新读取。" : failText(error, "个人任务读取失败，请重新读取。"));
        message.textContent = "";
      }
    } finally { if (current() && ticket === epoch) loading = false; }
  }
  return { node, refresh, dispose, isDirty: dirtySchedule, isBusy: () => current() && (loading || acting || selecting || !!creator?.isBusy()), beforeLeave: async () => !current() || (!(loading || acting || creator?.isBusy()) && await discardSchedule()) };
}
