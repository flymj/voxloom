import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { newCommandId } from "../../core/command-id.ts";
import { ApiError } from "../../core/errors.ts";
import { scrub, uuid } from "../personal-account/metadata.ts";
import { agentKey, homeAgents } from "../home/model.ts";
import { TASK_LIST_MAX, taskCounts, taskList, taskRehearsalMode, taskView, type TaskCounts, type TaskView } from "./model.ts";
import { rehearsalBanner } from "./rehearsal.ts";
import { liveStates, taskDetail, type DetailTab, type TaskActions } from "./detail.ts";
import type { PublishInput } from "./publish.ts";
import { TRACE_PAGE_LIMIT, tracePage } from "./trace.ts";
import { EVENT_PAGE_LIMIT, eventPage } from "./event-stream.ts";
import { scheduleList, scheduleRuns, scheduleSection, type ScheduleItem, type ScheduleRun } from "./schedules.ts";
import { attentionNotice, listEmpty, matchesQuery, taskRow, taskToolbar, type TaskFilter } from "./view.ts";

const pageSize = 20;
const base = "/api/auth/v1/personal-tasks", agentsPath = "/api/auth/v1/agents", schedulesPath = "/api/auth/v1/personal-schedules";
/** Filter and search survive the remount that every row selection causes; they are per signed-in user. */
const memory: { owner: string | undefined; filter: TaskFilter; query: string; limit: number; source: string; agent: string; initiator: string; collab: string } = { owner: undefined, filter: "all", query: "", limit: pageSize, source: "", agent: "", initiator: "", collab: "" };
const settle = <T>(promise: Promise<T>) => promise.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

/** `view` picks the 我的任务 tab: the task workspace, or the 定时任务 list (the personal-schedules API, same data as before). */
export function createPersonalTasksPage(ctx: FeatureContext, taskId?: string, initialTab?: "collab", view: "tasks" | "schedules" = "tasks"): FeaturePage {
  const node = el("section", "page personal-tasks-page participant-tasks"), header = el("header", "page-head"), heading = el("div"), content = el("div", "personal-tasks-content"), message = status(), mode = el("div", "rehearsal-slot");
  node.dataset.design = "v2";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  if (memory.owner !== owner) { memory.owner = owner; memory.filter = "all"; memory.query = ""; memory.limit = pageSize; memory.source = memory.agent = memory.initiator = memory.collab = ""; }
  let disposed = false, loading = false, acting = false, selecting = false, epoch = 0, renderEpoch = 0;
  let list: TaskView[] | null = null, listFailed = false, detail: TaskView | null = null, counts: TaskCounts | null = null, chosen: string | null = taskId ?? null, tab: DetailTab = initialTab ?? "result";
  let names = new Map<string, string>(), namesLoaded = false;
  let schedules: ScheduleItem[] | null = null, schedulesFailed = false, openSchedule: { id: string | null; runs: ScheduleRun[] | null } = { id: null, runs: null };
  let rowsBox: HTMLElement | null = null, foot: HTMLElement | null = null, detailBox: HTMLElement | null = null, shownDetail: string | null = null;
  // A task whose event log reached its terminal event is reloaded once per request revision: the key carries the revision, so a later round of the same task is a new key. The two deletes (non-live render, live re-entry) re-arm it; the set stops a refresh loop if the server still calls it live.
  const terminalTasks = new Set<string>(), lastLive = new Map<string, boolean>();
  function dispose() { if (disposed) return; disposed = true; epoch++; renderEpoch++; loading = false; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  const onlySchedules = view === "schedules";
  const retry = button(onlySchedules ? "重新读取定时任务" : "重新读取我的任务", () => { if (current()) void refresh(); }, "button small"); retry.hidden = true;
  const start = button(onlySchedules ? "到首页对话" : "开始新任务", () => { if (current() && !loading) ctx.navigate("#home"); }, "button primary");
  heading.append(el("h1", "", onlySchedules ? "定时任务" : "我的任务"), note(onlySchedules ? "按计划自动运行的助手任务；执行结果会保存在「我的任务」。" : "网页、Aerie 和钉钉发起的工作，统一归到本人。"));
  const tools = el("div", "buttons"); tools.append(retry, ...(onlySchedules ? [] : [start])); header.append(heading, tools);
  const scheduleSlot = el("div", "schedules-slot");
  node.append(header, mode, scheduleSlot, message, content);
  if (!onlySchedules) scheduleSlot.remove();
  if (operator) { retry.remove(); start.remove(); message.textContent = "平台模式不能读取个人任务，请使用个人账号登录。"; }
  /** Keep the empty state visible so the first schedule can be discovered through ordinary conversation. */
  function renderSchedules() {
    scrub(scheduleSlot); scheduleSlot.replaceChildren();
    if (operator) return;
    if (schedulesFailed) { const line = el("section", "panel schedules-section"); line.append(note("定时任务暂时无法读取，请重新读取。")); scheduleSlot.append(line); return; }
    if (schedules === null) return;
    if (!schedules.length) {
      const empty = el("section", "panel schedules-section"); empty.setAttribute("aria-label", "定时任务");
      empty.append(el("h2", "section-title", "定时任务"), note("暂无定时任务。选择一个助手，告诉它「每天 9 点帮我……」，确认时间后即可设置。执行结果会保存在「我的任务」。"),
        button("到首页对话", () => { if (current() && !acting && !loading) ctx.navigate("#home"); }, "button small"));
      scheduleSlot.append(empty); return;
    }
    scheduleSlot.append(scheduleSection(schedules, openSchedule, {
      pause: item => { void scheduleAct(item, "pause"); }, resume: item => { void scheduleAct(item, "resume"); },
      remove: item => { void scheduleRemove(item); }, runs: item => { void scheduleHistory(item); },
    }));
  }
  function applySchedules(read: { ok: true; value: unknown } | { ok: false; error: unknown }) {
    schedules = null; schedulesFailed = false;
    if (read.ok) { try { schedules = scheduleList(read.value); } catch { schedulesFailed = true; } } else schedulesFailed = true;
    if (openSchedule.id !== null && !(schedules ?? []).some(item => item.id === openSchedule.id)) openSchedule = { id: null, runs: null };
    renderSchedules();
  }
  async function loadSchedules(): Promise<void> {
    if (operator || !current()) return;
    const read = await settle(ctx.request(schedulesPath));
    if (current()) applySchedules(read);
  }
  async function scheduleAct(item: ScheduleItem, action: "pause" | "resume" | "delete") {
    if (!current() || acting || loading) return;
    acting = true; lock(true); message.textContent = "正在提交…";
    try {
      await ctx.request(schedulesPath + "/" + item.id + "/" + action, { method: "POST", body: { expectedRevision: item.revision } });
      acting = false; if (current()) { await loadSchedules(); message.textContent = action === "delete" ? "定时任务已删除。" : action === "pause" ? "定时任务已暂停。" : "定时任务已恢复。"; }
    } catch (error) {
      if (!current()) return;
      acting = false;
      if (error instanceof ApiError && error.status === 409) { await loadSchedules(); message.textContent = "定时任务已变化，已刷新。"; }
      else if (error instanceof ApiError && error.status === 404) { await loadSchedules(); message.textContent = "未找到此定时任务或无法访问。"; }
      else message.textContent = "操作未完成，请重新读取并核对状态。";
    } finally { acting = false; if (current()) lock(false); }
  }
  async function scheduleRemove(item: ScheduleItem) {
    if (!current() || acting || loading) return;
    if (await ctx.dialogs.ask("确认删除定时任务", "删除后不再自动运行：" + item.summary + "。已创建的任务不受影响。", [["cancel", "返回"], ["yes", "确认删除"]] as const, "cancel") !== "yes") return;
    await scheduleAct(item, "delete");
  }
  async function scheduleHistory(item: ScheduleItem) {
    if (!current()) return;
    if (openSchedule.id === item.id) { openSchedule = { id: null, runs: null }; renderSchedules(); return; }
    openSchedule = { id: item.id, runs: null };
    try {
      const runs = scheduleRuns(await ctx.request(schedulesPath + "/" + item.id + "/runs?limit=5"));
      if (!current() || openSchedule.id !== item.id) return;
      openSchedule = { id: item.id, runs };
    } catch { if (!current()) return; openSchedule = { id: null, runs: null }; message.textContent = "运行记录读取失败，请重新读取。"; }
    renderSchedules();
  }
  function lock(value: boolean) { for (const control of content.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>("button, textarea")) control.disabled = value; }
  /** The task the right-hand detail shows: the routed one, else the chosen / first visible row. */
  function selected(): TaskView | null {
    if (taskId !== undefined) return detail;
    const visible = (list ?? []).filter(matchesFilters);
    const task = visible.find(item => item.id === chosen) ?? visible[0] ?? null; chosen = task?.id ?? null; return task;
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
      else message.textContent = error instanceof ApiError && error.status === 404 ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 400 ? "提交内容无效，请检查后重试。" : "操作未完成，请重新读取并核对状态。";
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
  const caller = ctx.session.user?.displayName || ctx.session.user?.username || "本人";
  const matchesFilters = (task: TaskView) => matchesQuery(task, memory.query) && (!memory.source || task.source === memory.source) && (!memory.agent || agentKey(task.agent) === memory.agent) && (!memory.initiator || task.owner === owner) && (!memory.collab || task.collaborating);
  async function chooseTask(item: TaskView) {
    if (!current() || loading || acting) return;
    if (!ctx.replaceSubviewHash) { ctx.navigate("#tasks/" + item.id); return; }
    taskId = chosen = item.id; detail = item; selecting = true; renderEpoch++; tab = "result";
    ctx.replaceSubviewHash("#tasks/" + item.id); renderRegion(true);
    const selectionEpoch = renderEpoch;
    try {
      const full = taskView(await ctx.request(base + "/" + item.id), owner!, item.id);
      if (!current() || selectionEpoch !== renderEpoch || chosen !== item.id) return;
      detail = full; selecting = false; renderEpoch++; renderRegion(true);
    } catch { if (current() && selectionEpoch === renderEpoch) { selecting = false; renderEpoch++; renderRegion(true); message.textContent = "任务详情读取失败，请重新读取。"; } }
  }
  const agentName = (task: TaskView) => names.get(agentKey(task.agent));
  /** Tells the truth about what is loaded: a recent window, searched locally, extendable up to the server's cap. */
  function renderFoot(shown: number) {
    if (!foot) return;
    scrub(foot); foot.replaceChildren();
    if (listFailed || list === null) return;
    const total = counts ? counts[memory.filter] : null, more = memory.limit < TASK_LIST_MAX && list.length >= memory.limit && (total === null || list.length < total);
    const searching = memory.query.trim() !== "";
    let text = searching ? "在已加载的任务中搜索：" + shown + " / " + list.length + " 件匹配" : shown + " 件任务";
    if (total !== null && list.length < total) text = searching ? text + "；显示最近 " + list.length + " 件" : "显示最近 " + list.length + " 件，共 " + total + " 件";
    else if (!searching && more) text = "显示最近 " + list.length + " 件";
    foot.append(text);
    if (more) foot.append(button("加载更多", () => { if (current() && !loading && !acting && memory.limit < TASK_LIST_MAX) { memory.limit = Math.min(TASK_LIST_MAX, memory.limit + pageSize); void refresh(); } }, "text-btn"));
  }
  function renderRegion(forceDetail: boolean) {
    if (!rowsBox || !foot || !detailBox) return;
    const visible = (list ?? []).filter(matchesFilters), task = selected(), viewEpoch = renderEpoch;
    const scrollTop = rowsBox.scrollTop;
    if (task !== null && !liveStates.includes(task.state)) terminalTasks.delete(task.id + "@" + task.revision);
    scrub(rowsBox); rowsBox.replaceChildren();
    if (listFailed) rowsBox.append(listEmpty("任务列表暂时无法读取", "请点击右上角“重新读取我的任务”。"));
    else if (!visible.length) rowsBox.append(listEmpty("没有匹配的任务", "换个关键词，或切换任务筛选。"));
    for (const item of visible) rowsBox.append(taskRow(item, agentName(item), item.id === task?.id, () => { if (current() && !loading && viewEpoch === renderEpoch) void chooseTask(item); }, caller));
    rowsBox.scrollTop = scrollTop;
    renderFoot(visible.length);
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
    detailBox.append(...taskDetail(task, { caller: ctx.session.user?.displayName || ctx.session.user?.username || "当前账号", agentName: agentName(task), tab, onTab: next => { tab = next; ctx.replaceSubviewHash?.("#tasks/" + traceId + (next === "collab" ? "/collab" : "")); }, actions, interactive: !selecting, trace, events, publish, collaboration }));
  }
  function render() {
    scrub(content); content.replaceChildren(); rowsBox = foot = detailBox = null; shownDetail = null;
    if (!listFailed && list !== null && !list.length && memory.filter === "all" && taskId === undefined) {
      const empty = el("div", "first-use");
      empty.append(el("h3", "", "还没有任务"), note("选一个助手，写下要做的事。进度和结果都会保存在这里，需要你处理时也会提醒。"), button("去首页开始", () => { if (current() && !loading) ctx.navigate("#home"); }, "button primary"));
      content.append(empty); return;
    }
    if (counts && counts.attention > 0) content.append(attentionNotice(counts.attention, () => pick("attention")));
    const toolbar = taskToolbar({ facets: { source: memory.source, agent: memory.agent, initiator: memory.initiator, collab: memory.collab, caller, agents: [...names.entries()], change: (key, value) => { if (!current()) return; memory[key] = value; renderRegion(false); } }, filter: memory.filter, counts, query: memory.query, pick, search: query => { if (!current()) return; memory.query = query; renderRegion(false); } });
    const workspace = el("section", "task-workspace"), left = el("div", "task-list"), head = el("div", "table-head");
    head.setAttribute("aria-hidden", "true"); for (const label of ["任务", "来源", "发起者", "Agent", "状态", "更新"]) head.append(el("span", "", label));
    rowsBox = el("div", "task-rows"); foot = el("div", "list-foot"); detailBox = el("article", "detail"); detailBox.setAttribute("aria-label", "任务详情");
    left.append(toolbar, head, rowsBox, foot); workspace.append(left, detailBox); content.append(workspace);
    renderRegion(true);

  }
  function pick(filter: TaskFilter) { if (!current() || loading || acting || memory.filter === filter) return; memory.filter = filter; memory.limit = pageSize; void refresh(); }
  /** The 定时任务 tab: only the schedules are read; the task list and summary belong to the 任务 tab. */
  async function refreshSchedules(notice = "") {
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; retry.disabled = true; retry.hidden = true; message.textContent = "正在读取定时任务…";
    try {
      const read = await settle(ctx.request(schedulesPath));
      if (!current() || ticket !== epoch) return;
      applySchedules(read); retry.hidden = !schedulesFailed; message.textContent = notice || (schedulesFailed ? "定时任务暂时无法读取，请重新读取。" : "");
    } finally { if (current() && ticket === epoch) { loading = false; retry.disabled = false; } }
  }
  async function refresh(notice = ""): Promise<void> {
    if (onlySchedules) return refreshSchedules(notice);
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; retry.disabled = true; retry.hidden = true; renderEpoch++; scrub(content); message.textContent = "正在读取个人任务…";
    try {
      uuid(owner); if (taskId !== undefined) uuid(taskId);
      const query = memory.filter === "all" ? "" : "&filter=" + memory.filter;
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
      render(); retry.hidden = !listFailed;
      message.textContent = notice || (listFailed ? "任务列表暂时无法读取，请重新读取。" : "");
    } catch (error) {
      if (current() && ticket === epoch) {
        scrub(content); retry.hidden = false;
        message.textContent = error instanceof ApiError && (error.status === 404 || error.status === 403) ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 503 ? "个人任务服务暂不可用，请稍后明确重新读取。" : "个人任务读取失败，请重新读取。";
      }
    } finally { if (current() && ticket === epoch) { loading = false; retry.disabled = false; } }
  }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && (loading || acting), beforeLeave: async () => !current() || !(loading || acting) };
}
