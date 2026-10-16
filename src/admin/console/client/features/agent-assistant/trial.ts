import type { FeatureContext } from "../types.ts";
import { button, el, field } from "../../ui/dom.ts";
import { foldSection } from "../../ui/index.ts";
import { newCommandId } from "../../core/command-id.ts";
import type { AgentRecord } from "../agents/model.ts";
import { taskView, type TaskView } from "../personal-tasks/model.ts";
import { failureOf } from "./model.ts";

/** 试运行对比: the same questions run as personal tasks against a "before" and an "after" saved revision. */
export interface TrialOptions {
  pollIntervalMs?: number; tickMs?: number; marginMs?: number;
  now?: () => number;
  /** Test seam: replaces the real timer between two polls. */
  sleep?: (ms: number) => Promise<void>;
}
export type CellOutcome = "creating" | "running" | "completed" | "failed" | "cancelled" | "attention" | "unknown" | "timeout" | "error";
export interface TrialCell { question: string; input: string; outcome: CellOutcome; taskId: string | null; answer: string | null; reason: string; startedAt: number; endedAt: number | null }
export interface TrialRun { revision: number; cells: TrialCell[]; expectation: string }

export const TRIAL_MAX_QUESTIONS = 3, TRIAL_QUESTION_MAX = 4000, POLL_FAILURES_MAX = 3;
const tasksPath = "/api/auth/v1/personal-tasks";
export const UNAVAILABLE_TEXT = "仅本地、已启用并包含 assistant 能力的 Agent 支持试运行。";
export const OPERATOR_TEXT = "平台操作者会话不能创建个人任务，请以参与者帐号登录后再试运行。";

/** null means the Agent can be trial-run; otherwise the reason to show. */
export function trialUnavailable(agent: AgentRecord | undefined, operator: boolean): string | null {
  if (operator) return OPERATOR_TEXT;
  if (!agent || agent.kind !== "local" || !agent.enabled || !agent.capabilityPacks.includes("assistant")) return UNAVAILABLE_TEXT;
  return null;
}
const stateLabels: Record<CellOutcome, string> = { creating: "正在创建任务", running: "运行中", completed: "已完成", failed: "执行失败", cancelled: "已取消", attention: "需要处理", unknown: "状态未知", timeout: "仍在运行", error: "未能运行" };
export const outcomeLabel = (outcome: CellOutcome): string => stateLabels[outcome];
/** The personal-task state mapped to a settled cell, or null while the task is still queued or running. */
export function settle(task: TaskView): Pick<TrialCell, "outcome" | "answer" | "reason"> | null {
  switch (task.state) {
    case "queued": case "running": return null;
    case "completed": return { outcome: "completed", answer: task.result?.text ?? null, reason: task.result ? "" : "回答文本未保留在服务器上，请打开任务查看。" };
    case "failed": return { outcome: "failed", answer: null, reason: "任务执行失败，原因见任务详情。" };
    case "cancelled": return { outcome: "cancelled", answer: null, reason: "任务已取消。" };
    case "waiting_for_account": case "waiting_for_approval": case "waiting_for_input": return { outcome: "attention", answer: null, reason: "任务正在等待授权、确认或回复，试运行不会代为处理，请打开任务继续。" };
    default: return { outcome: "unknown", answer: null, reason: "暂时无法确认任务状态，请打开任务查看。" };
  }
}
export const elapsedText = (cell: TrialCell, now: number): string => `${Math.max(0, Math.round(((cell.endedAt ?? now) - cell.startedAt) / 1000))} 秒`;
const running = (cell: TrialCell) => cell.outcome === "creating" || cell.outcome === "running";

export interface TrialPanel { node: HTMLElement; setAgent(agent: AgentRecord | undefined): void; dispose(): void }

export function createTrialPanel(ctx: FeatureContext, options: TrialOptions, lastUserMessage: () => string): TrialPanel {
  const pollMs = options.pollIntervalMs ?? 2000, tickMs = options.tickMs ?? 1000, margin = options.marginMs ?? 60_000, now = options.now ?? Date.now;
  let before: TrialRun | null = null, after: TrialRun | null = null;
  const fold = foldSection({ title: "试运行对比", summary: () => (before ? (after ? "已记录改前与改后" : "已记录改前回答") : "") });
  const node = fold.el; node.setAttribute("aria-label", "试运行对比");
  const reasonHost = el("div"), controls = el("div"), compare = el("div"), message = el("p", "message");
  message.setAttribute("role", "status"); message.setAttribute("aria-live", "polite");
  fold.body.append(el("p", "hint", "用同样的示例问题在修改前后各运行一次（个人任务，基于已保存的 revision，不会运行未保存的草稿），并排比较最终回答。任务同样会出现在「我的任务」。"), reasonHost, controls, message, compare);

  node.hidden = true;
  let disposed = false, agent: AgentRecord | undefined, key = "", timer: ReturnType<typeof setInterval> | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>(), elapsedNodes = new Map<TrialCell, HTMLElement>();
  const live = () => !disposed && ctx.isCurrent();
  const ownerId = ctx.session.operator ? "" : ctx.session.user?.userId ?? "";

  const questionInputs = Array.from({ length: TRIAL_MAX_QUESTIONS }, (_, index) => {
    const box = el("textarea"); box.id = `trial-question-${index + 1}`; box.name = box.id; box.rows = 2; box.maxLength = TRIAL_QUESTION_MAX;
    box.setAttribute("aria-label", `示例问题 ${index + 1}`); box.placeholder = index === 0 ? "例如：客户问退货流程怎么办？" : "可选";
    return box;
  });
  const beforeButton = button("记录改前回答", () => { void start("before"); }, "button primary");
  const afterButton = button("运行改后回答", () => { void start("after"); }, "button primary");
  const fill = button("填入最近的对话内容", () => { const text = lastUserMessage().trim().slice(0, TRIAL_QUESTION_MAX); if (text) questionInputs[0]!.value = text; }, "button small");
  const questionRow = el("div", "assistant-trial-questions");
  questionInputs.forEach((box, index) => questionRow.append(field(index === 0 ? "示例问题" : `示例问题 ${index + 1}（可选）`, box)));
  const expectation = el("textarea"); expectation.id = "trial-expectation"; expectation.name = expectation.id; expectation.rows = 2; expectation.maxLength = TRIAL_QUESTION_MAX;
  expectation.placeholder = "例如：要提到退货期限和运费规则";
  const context = el("textarea"); context.id = "trial-context"; context.name = context.id; context.rows = 2; context.maxLength = TRIAL_QUESTION_MAX;
  context.placeholder = "每个问题前都会附上这段背景（可选）";
  const bar = el("div", "buttons"); bar.append(beforeButton, afterButton, fill);
  controls.append(questionRow, field("期望要点", expectation, "只在对比结果中展示，供你核对，不会发送给 Agent。"), field("补充上下文", context, "会附在每个示例问题前一起发送。"), bar);

  function refreshButtons() {
    fold.refresh();
    beforeButton.disabled = !!before?.cells.some(running);
    const baseline = before !== null;
    afterButton.disabled = !baseline || !!after?.cells.some(running);
    afterButton.title = baseline ? "" : "请先记录改前回答";
  }
  function setAgent(next: AgentRecord | undefined) {
    if (disposed) return;
    node.hidden = next === undefined;
    if (!next) { agent = undefined; return; }
    const reason = trialUnavailable(next, ctx.session.operator);
    const nextKey = [reason ?? "ok", next?.agentId, next?.revision, next?.limits.maxTaskRuntimeSeconds].join("|");
    agent = next;
    if (nextKey === key) return;
    key = nextKey;
    reasonHost.replaceChildren(); if (reason) reasonHost.append(el("p", "message", reason));
    controls.hidden = reason !== null; compare.hidden = reason !== null;
    if (reason === null) renderCompare();
    refreshButtons();
  }

  // ---------------------------------------------------------------- running
  const sleep = (ms: number) => options.sleep ? options.sleep(ms) : new Promise<void>(done => { const t = setTimeout(() => { timers.delete(t); done(); }, ms); timers.add(t); });
  const currentRun = (kind: "before" | "after", run: TrialRun) => (kind === "before" ? before : after) === run && live();
  async function start(kind: "before" | "after") {
    if (!live() || !agent || trialUnavailable(agent, ctx.session.operator) !== null) return;
    const existing = kind === "before" ? before : after;
    if (existing?.cells.some(running)) return;
    const questions = kind === "before" ? questionInputs.map(box => box.value.trim()).filter(Boolean) : (before?.cells.map(cell => cell.question) ?? []);
    const extra = kind === "before" ? context.value.trim() : "";
    const inputs = kind === "before" ? questions.map(question => (extra ? extra + "\n\n" + question : question)) : (before?.cells.map(cell => cell.input) ?? []);
    if (questions.length === 0) { message.textContent = kind === "before" ? "请至少填写一条示例问题。" : "请先记录改前回答。"; return; }
    message.textContent = "";
    const startedAt = now(), run: TrialRun = { revision: agent.revision, expectation: kind === "before" ? expectation.value.trim() : before?.expectation ?? "", cells: questions.map((question, index) => ({ question, input: inputs[index]!, outcome: "creating", taskId: null, answer: null, reason: "", startedAt, endedAt: null })) };
    if (kind === "before") { before = run; after = null; } else after = run;
    const limit = agent.limits.maxTaskRuntimeSeconds === null ? null : agent.limits.maxTaskRuntimeSeconds * 1000 + margin;
    const ref = { ownerAccountId: ownerId, agentId: agent.agentId, revision: agent.revision };
    renderCompare(); refreshButtons(); ensureTicker();
    await Promise.all(run.cells.map(cell => track(kind, run, cell, ref, limit)));
    if (live()) refreshButtons();
  }
  function finish(kind: "before" | "after", run: TrialRun, cell: TrialCell, result: Partial<TrialCell> & { outcome: CellOutcome }) {
    if (!currentRun(kind, run)) return;
    Object.assign(cell, result, { endedAt: now() });
    renderCompare(); refreshButtons();
  }
  async function track(kind: "before" | "after", run: TrialRun, cell: TrialCell, ref: { ownerAccountId: string; agentId: string; revision: number }, limit: number | null) {
    let id: string;
    try {
      const created = await ctx.request(tasksPath, { method: "POST", body: { agent: ref, input: cell.input, idempotencyKey: newCommandId() } });
      const value = (created as { request?: { requestId?: unknown } } | null)?.request?.requestId;
      if (typeof value !== "string" || !value) throw Object.assign(new Error("invalid"), { code: "invalid_response", message: "任务创建结果格式异常，请到「我的任务」核对。" });
      id = value;
    } catch (error) { if (currentRun(kind, run)) finish(kind, run, cell, { outcome: "error", reason: "未能创建任务：" + failureOf(error).text }); return; }
    if (!currentRun(kind, run)) return;
    cell.taskId = id; cell.outcome = "running"; renderCompare();
    let failures = 0;
    while (currentRun(kind, run)) {
      try {
        const task = taskView(await ctx.request(tasksPath + "/" + encodeURIComponent(id)), ownerId, id);
        failures = 0;
        const done = settle(task);
        if (done) { finish(kind, run, cell, done); return; }
      } catch (error) {
        if (!currentRun(kind, run)) return;
        if (++failures >= POLL_FAILURES_MAX) { finish(kind, run, cell, { outcome: "error", reason: "读取任务状态失败：" + failureOf(error).text + " 可在「我的任务」中查看。" }); return; }
      }
      if (limit !== null && now() - cell.startedAt >= limit) { finish(kind, run, cell, { outcome: "timeout", reason: "仍在运行，可在我的任务中查看。" }); return; }
      await sleep(pollMs);
    }
  }
  function ensureTicker() {
    if (timer !== null || tickMs <= 0) return;
    timer = setInterval(() => {
      const cells = [...(before?.cells ?? []), ...(after?.cells ?? [])];
      if (!live() || !cells.some(running)) { if (timer !== null) clearInterval(timer); timer = null; return; }
      for (const cell of cells) { const label = elapsedNodes.get(cell); if (label && running(cell)) label.textContent = elapsedText(cell, now()); }
    }, tickMs);
  }

  // ---------------------------------------------------------------- comparison view
  function cellNode(cell: TrialCell): HTMLElement {
    const box = el("div", "assistant-trial-cell"), head = el("div", "assistant-item-head");
    head.append(el("span", "tag" + (cell.outcome === "completed" ? " scope" : ""), outcomeLabel(cell.outcome)));
    const time = el("span", "hint", elapsedText(cell, now())); head.append(time);
    if (running(cell)) elapsedNodes.set(cell, time);
    box.append(head);
    if (cell.answer !== null) { const answer = el("div", "assistant-trial-answer", cell.answer); answer.setAttribute("tabindex", "0"); answer.setAttribute("aria-label", "最终回答"); box.append(answer); }
    if (cell.reason) box.append(el("p", cell.outcome === "completed" || cell.outcome === "timeout" ? "hint" : "message", cell.reason));
    if (cell.taskId) { const a = el("a", "", "查看任务"); a.setAttribute("href", "#tasks/" + cell.taskId); a.addEventListener("click", event => { event.preventDefault(); if (live()) ctx.navigate("#tasks/" + cell.taskId); }); box.append(a); }
    return box;
  }
  function renderCompare() {
    compare.replaceChildren(); elapsedNodes.clear();
    if (!before) { compare.append(el("p", "hint", "先填写示例问题并「记录改前回答」；应用修改（或恢复版本）后点「运行改后回答」。")); return; }
    const head = (title: string, run: TrialRun | null) => el("h3", "", run ? `${title}（revision ${run.revision}）` : `${title}（尚未运行）`);
    const heading = el("div", "assistant-trial-grid"); heading.append(head("改前", before), head("改后", after));
    compare.append(heading);
    if (after && agent && after.revision === before.revision) compare.append(el("p", "hint", "改后回答使用的版本与改前相同，尚无可比较的差异。"));
    else if (!after && agent && agent.revision === before.revision) compare.append(el("p", "hint", "当前版本仍是改前版本；应用修改或恢复版本后再运行改后回答。"));
    const baseline = before;
    baseline.cells.forEach((cell, index) => {
      const row = el("div", "assistant-trial-row"), grid = el("div", "assistant-trial-grid");
      const other = after?.cells[index];
      row.append(el("p", "assistant-trial-question", `问题 ${index + 1}：${cell.question}`));
      if (baseline.expectation) row.append(el("p", "hint", `期望要点：${baseline.expectation}`));
      grid.append(cellNode(cell), other ? cellNode(other) : el("p", "hint", "尚未运行改后回答。"));
      row.append(grid); compare.append(row);
    });
  }
  renderCompare();
  return { node, setAgent, dispose() { disposed = true; for (const t of timers) clearTimeout(t); timers.clear(); if (timer !== null) clearInterval(timer); timer = null; elapsedNodes.clear(); node.replaceChildren(); } };
}
