import { button, el, field, note, select, status, tableScroll } from "../../ui/dom.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { attemptAction, taskState, taskStates, type TaskDetail, type TaskSummary } from "./model.ts";
import { taskDetails } from "./view.ts";

export function createRunsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), heading = el("header", "page-head"), message = status();
  node.dataset.design = "v2";
  const summary = el("div", "panel"), toolbar = el("div", "table-toolbar"), list = el("div", "panel"), detailHost = el("div", "detail");
  let disposed = false, epoch = 0, detailEpoch = 0, busy = false, conflict = false;
  let installationId = "", state = "", selectedId = "", detail: TaskDetail | null = null;
  let installations: Array<{ installationId: string; displayName?: string; conversationId?: string }> = [], tasks: TaskSummary[] = [];
  let conflictRead = false, pendingDialog: HTMLDialogElement | null = null;
  // Rows belong to the scope that loaded them: switching scope starts from
  // "not read yet", while a failed refresh keeps the previous scope's rows
  // next to the failure instead of claiming the scope is empty.
  let listLoaded = false, loadedScope = "";
  // A reload or another selection is not acceptance of a conflicted revision.
  const pendingAcceptance = new Set<string>();
  function ask<T extends string>(title: string, description: string, choices: ReadonlyArray<readonly [T, string]>, fallback: T): Promise<T> {
    guard(); const promise = ctx.dialogs.ask(title, description, choices, fallback);
    const owned = Array.from(document.querySelectorAll("dialog")).at(-1) ?? null; pendingDialog = owned;
    return promise.finally(() => { if (pendingDialog === owned) pendingDialog = null; });
  }
  function current() { try { ctx.guard(); return !disposed && ctx.isCurrent(); } catch { return false; } }
  function guard(e = epoch) { ctx.guard(); if (disposed || !ctx.isCurrent() || e !== epoch) throw new DOMException("Stale page", "AbortError"); }
  function action(label: string, fn: () => void | Promise<unknown>, disabled = false) {
    const control = button(label, () => { if (current() && control.isConnected && !busy && !control.disabled) void fn(); }); control.disabled = disabled || busy; return control;
  }
  function showError(error: unknown) { if (current()) message.textContent = error instanceof Error ? error.message : "读取或操作失败，请重新核对；不会自动重试。"; }
  function renderToolbar() {
    toolbar.replaceChildren(); const scope = select("runs-installation", [["", "选择会话实例"], ...installations.map(i => [i.installationId, i.displayName || i.conversationId || i.installationId] as const)], installationId);
    const filter = select("runs-state", [["", "全部状态"], ...taskStates.map(s => [s, taskState(s)] as const)], state);
    scope.disabled = filter.disabled = busy;
    scope.addEventListener("change", () => { if (!current() || busy || !scope.isConnected) return; installationId = scope.value; state = ""; void loadTasks(); });
    filter.addEventListener("change", () => { if (!current() || busy || !filter.isConnected) return; state = filter.value; void loadTasks(); });
    toolbar.append(field("会话范围", scope, "总览只有数量；私密任务只在明确选择的实例内读取。"), field("任务状态", filter), action("刷新记录", refresh));
  }
  function renderList() {
    list.replaceChildren(); if (!installationId) { list.append(note("请选择会话实例查看任务。")); return; }
    if (!tasks.length) { list.append(note(listLoaded ? "此范围暂无任务。" : "尚未读取该范围任务，请点击刷新重试。")); return; }
    const table = el("table", "agents-table fluid"), head = el("tr"), body = el("tbody");
    for (const label of ["任务", "执行状态", "尝试", "请求摘要", "集成", "通知", "已知时间"]) head.append(el("th", "", label));
    const thead = el("thead"); thead.append(head); table.append(thead, body);
    for (const task of tasks) {
      const row = el("tr"), name = el("td"); name.append(action("查看任务 " + task.taskId, () => readDetail(task.taskId))); row.append(name);
      for (const value of [taskState(task.status), String(task.attemptCount), task.requestDigest, task.integrationState, taskState(task.notificationState), `接收 ${time(task.admittedAt)} / 开始 ${time(task.startedAt)} / 完成 ${time(task.completedAt)} / 更新 ${time(task.updatedAt)}`]) row.append(el("td", "", value));
      body.append(row);
    }
    list.append(tableScroll(table));
  }
  function renderDetail() {
    detailHost.replaceChildren(); if (!detail) return;
    detailHost.append(taskDetails(detail)); const actions = el("div", "buttons"), cas = attemptAction(detail);
    if (conflict) detailHost.append(note("任务已变化。请核对最新详情，明确接受后再操作；没有自动重发。", "message"), action("使用最新修订继续", () => { if (!conflictRead || detail?.task.taskId !== selectedId) return; pendingAcceptance.delete(selectedId); conflict = false; renderDetail(); }, !conflictRead));
    actions.append(action("重新读取任务", () => readDetail(selectedId)), action("取消任务", () => mutate("cancel"), conflict || !cas || !["queued", "running"].includes(detail.task.status)), action("重试任务", () => mutate("retry"), conflict || !cas || detail.task.status !== "failed")); detailHost.append(actions);
  }
  function render() { if (!current()) return; renderToolbar(); renderList(); renderDetail(); }
  function time(value: number | null | undefined) { return value == null ? "—" : new Date(value).toISOString(); }
  async function loadTasks() {
    const e = ++epoch; ++detailEpoch; detail = null; selectedId = ""; conflict = false; message.textContent = "";
    const scope = installationId + "|" + state;
    if (loadedScope !== scope) { tasks = []; listLoaded = false; loadedScope = scope; }
    render(); if (!installationId || !current()) return;
    try { guard(e); const payload = await ctx.request("/tasks?installationId=" + encodeURIComponent(installationId) + (state ? "&state=" + encodeURIComponent(state) : "")) as { installationId: string; tasks: TaskSummary[] }; guard(e); if (payload.installationId !== installationId || !Array.isArray(payload.tasks)) throw new Error("任务范围响应不匹配。"); tasks = payload.tasks; listLoaded = true; renderList(); } catch (error) { if (e === epoch) showError(error); }
  }
  async function readDetail(id: string) {
    if (!current() || busy || !installationId) return;
    const e = epoch, d = ++detailEpoch; selectedId = id; detail = null; conflict = pendingAcceptance.has(id); conflictRead = false; renderDetail(); message.textContent = "正在读取任务…";
    try { guard(e); const payload = await ctx.request("/tasks/" + encodeURIComponent(id)) as TaskDetail; guard(e); if (d !== detailEpoch) return; if (payload.task.installationId !== installationId || payload.task.taskId !== id) throw new Error("任务详情不属于当前范围。"); detail = payload; conflictRead = pendingAcceptance.has(id); message.textContent = ""; renderDetail(); } catch (error) { if (d === detailEpoch && e === epoch) showError(error); }
  }
  async function mutate(command: "cancel" | "retry") {
    if (!current() || busy || conflict || !detail) return;
    if (command === "retry" ? detail.task.status !== "failed" : !["queued", "running"].includes(detail.task.status)) return;
    const body = attemptAction(detail); if (!body) return;
    const e = epoch, d = detailEpoch, id = detail.task.taskId;
    busy = true; render();
    try {
      guard(e); const yes = await ask("确认任务操作", command === "retry" ? `任务 ${id}（摘要 ${detail.task.requestDigest}）将创建一次新尝试，可能再次产生执行与投递效果。确认重试？` : `仅请求取消任务 ${id}（摘要 ${detail.task.requestDigest}），不代表已经停止。`, [["no", "返回核对"], ["yes", command === "retry" ? "确认重试" : "确认取消"]], "no"); guard(e); if (d !== detailEpoch || yes !== "yes") return;
      await ctx.request("/tasks/" + encodeURIComponent(id) + "/" + command, { method: "POST", body }); guard(e); if (d !== detailEpoch) return;
      ctx.notify(command === "retry" ? "已提交重试请求，请读取最新进度。" : "已提交取消请求，请读取最新状态。"); busy = false; await readDetail(id);
    } catch (error) {
      if (current() && e === epoch && d === detailEpoch) {
        pendingAcceptance.add(id); conflict = true; conflictRead = false; busy = false;
        if ((error as { status?: number })?.status === 409) { await readDetail(id); }
        else { showError(error); message.textContent += " 操作结果未确认，请重新读取任务并接受最新修订；不会自动重发。"; }
      }
    } finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function refresh() {
    if (!current() || busy) return;
    // Keep the previous rows while reloading: a failed refresh must not present
    // itself as an empty scope (loadTasks owns per-scope clearing).
    const e = ++epoch; ++detailEpoch; detail = null; selectedId = ""; render(); message.textContent = "正在读取总览…";
    try {
      guard(e); const [scopes, aggregate] = await Promise.all([ctx.request("/installations"), ctx.request("/tasks")]); guard(e);
      installations = scopes as typeof installations; const counts = aggregate as { total: number; states: Record<string, number> };
      const summaryTitle = el("div", "panel-title"); summaryTitle.append(el("h2", "", "任务总览"), el("span", "", "合计 " + counts.total)); summary.replaceChildren(summaryTitle); for (const [key, count] of Object.entries(counts.states)) summary.append(note(`${taskState(key)}：${count}`));
      if (!installations.some(i => i.installationId === installationId)) {
        // Rows belong to the scope that loaded them; a scope that disappeared
        // must not leave its rows behind for the next render.
        installationId = ""; tasks = []; listLoaded = false; loadedScope = "";
      }
      message.textContent = ""; render(); if (installationId) await loadTasks();
    } catch (error) { if (e === epoch) showError(error); }
  }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "运行记录"));
  titleWrap.append(titleLine, note("编程任务的执行、归属、仓库授权与投递分别核对。"));
  heading.append(titleWrap); node.append(heading, message, summary, toolbar, list, detailHost); render();
  return { node, isDirty: () => false, isBusy: () => busy, beforeLeave: async () => { if (!current()) return true; return !busy; }, refresh,
    dispose() { disposed = true; epoch++; detailEpoch++; if (pendingDialog?.isConnected) ctx.dialogs.reset(); pendingDialog = null; pendingAcceptance.clear(); busy = false; detail = null; tasks = []; installations = []; selectedId = installationId = ""; listLoaded = false; loadedScope = ""; node.replaceChildren(); } };
}
