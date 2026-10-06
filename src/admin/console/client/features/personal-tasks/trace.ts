import { button, el, note } from "../../ui/dom.ts";
import { integer, oneOf, record, text, uuid } from "../personal-account/metadata.ts";

/** One recorded step of a task: what the host, the executor or the Runtime did. Owner-only, read from the server's trace file. */
export interface TraceStepView {
  seq: number; at: number; origin: "host" | "executor" | "runtime"; kind: string;
  level: "info" | "warn" | "error"; title: string; detail: Record<string, unknown> | null;
}
export interface TracePageView { steps: TraceStepView[]; nextAfter: number; hasMore: boolean; total: number }
export const TRACE_PAGE_LIMIT = 500;
const DETAIL_JSON_MAX = 70_000;

/** Strict read of GET /personal-tasks/:id/trace. A malformed answer is an error, never a guess. */
export function tracePage(value: unknown, taskId: string): TracePageView {
  const dto = record(value);
  if (uuid(dto.taskId) !== taskId || !Array.isArray(dto.steps) || dto.steps.length > TRACE_PAGE_LIMIT || typeof dto.hasMore !== "boolean") throw new Error("Invalid trace");
  let previous = 0;
  const steps = dto.steps.map(item => {
    const row = record(item), seq = integer(row.seq, 1);
    if (seq <= previous) throw new Error("Invalid trace");
    previous = seq;
    const kind = text(row.kind, 96);
    if (!/^[a-z][a-z0-9_.]*$/.test(kind)) throw new Error("Invalid trace");
    const detail = row.detail === undefined || row.detail === null ? null : record(row.detail);
    if (detail !== null && JSON.stringify(detail).length > DETAIL_JSON_MAX) throw new Error("Invalid trace");
    return { seq, at: integer(row.at), origin: oneOf(row.origin, ["host", "executor", "runtime"] as const), kind,
      level: oneOf(row.level, ["info", "warn", "error"] as const), title: text(row.title, 400), detail };
  });
  return { steps, nextAfter: integer(dto.nextAfter), hasMore: dto.hasMore, total: integer(dto.total) };
}

/** Reads one page of this task's trace after the given step sequence. Rejects when the page is gone or the read failed. */
export type TraceLoader = (after: number) => Promise<TracePageView>;
/** Every page from `after` on, bounded so a runaway answer cannot loop forever. */
export async function loadTrace(load: TraceLoader, after = 0): Promise<TraceStepView[]> {
  const steps: TraceStepView[] = [];
  for (let page = 0, cursor = after; page < 12; page++) {
    const result = await load(cursor);
    steps.push(...result.steps);
    if (!result.hasMore || result.nextAfter <= cursor) break;
    cursor = result.nextAfter;
  }
  return steps;
}

const origins: Record<TraceStepView["origin"], string> = { host: "控制台", executor: "执行服务", runtime: "Agent" };
const clock = (at: number): string => { const d = new Date(at), two = (n: number) => String(n).padStart(2, "0"); return two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds()); };
const TEXT_MAX = 4_000;
function pretty(value: unknown): string {
  const json = JSON.stringify(value, null, 2) ?? "null";
  return json.length > TEXT_MAX ? json.slice(0, TEXT_MAX) + "\n…（已截断）" : json;
}
/** One step row: level dot, title, time, where it came from, and its detail folded away. */
export function traceStepNode(step: TraceStepView): HTMLElement {
  const item = el("li", "trace-step " + step.level), head = el("div", "timeline-head");
  head.append(el("span", "", step.title), el("time", "", clock(step.at)));
  item.append(el("span", step.level === "error" ? "event-dot fail" : step.level === "warn" ? "event-dot wait" : "event-dot"), head);
  item.append(el("div", "trace-meta", "#" + step.seq + " · " + origins[step.origin] + " · " + step.kind));
  if (step.detail !== null) {
    // Prose (what the model said, what the owner wrote, an error message) is shown as text; the rest stays folded.
    const prose = [step.detail.text, step.detail.message, step.detail.error].find((value): value is string => typeof value === "string" && value.trim() !== "");
    if (prose !== undefined) item.append(el("p", "trace-text", prose.length > TEXT_MAX ? prose.slice(0, TEXT_MAX) + "…" : prose));
    const box = el("details", "operation-json"); box.append(el("summary", "", "详情"), el("pre", "", pretty(step.detail))); item.append(box);
  }
  return item;
}

export interface TracePanel { node: HTMLElement; /** Loads the trace once; later calls are no-ops. */ start(): void }
/**
 * 执行轨迹: the full step list of one task. Loads on `start` (when its tab is first shown), then only fetches steps it
 * has not seen. While the task is live and the panel is still the current one, it follows along by itself.
 */
export function tracePanel(load: TraceLoader, options: { live: boolean; alive(): boolean; followMs?: number }): TracePanel {
  const node = el("section", "process-section trace-panel"), bar = el("div", "trace-bar"), status = el("span", "trace-status", "尚未读取"), list = el("ol", "trace-steps");
  let started = false, busy = false, cursor = 0, count = 0, onlyIssues = false, follow = options.live;
  const steps: TraceStepView[] = [];
  const render = () => {
    list.replaceChildren(...steps.filter(step => !onlyIssues || step.level !== "info").map(traceStepNode));
    status.textContent = count === 0 ? "还没有记录到步骤" : "共 " + count + " 步" + (onlyIssues ? "，仅显示异常" : "") + (follow ? " · 自动刷新中" : "");
  };
  async function refresh() {
    if (busy || !options.alive()) return;
    busy = true;
    try {
      const fresh = await loadTrace(load, cursor);
      if (!options.alive()) return;
      for (const step of fresh) if (step.seq > cursor) { steps.push(step); cursor = step.seq; }
      count = steps.length;
      // A terminal step ends the follow: nothing more will be recorded.
      if (steps.some(step => step.kind === "task.finished")) follow = false;
      render();
    } catch { if (options.alive()) { status.textContent = "轨迹读取失败，请重试。"; follow = false; } }
    finally { busy = false; }
    if (follow && options.alive()) setTimeout(() => { if (follow && options.alive()) void refresh(); }, options.followMs ?? 2_500);
  }
  const filter = button("只看异常", () => { onlyIssues = !onlyIssues; filter.setAttribute("aria-pressed", String(onlyIssues)); render(); }, "text-btn");
  filter.setAttribute("aria-pressed", "false");
  bar.append(status, button("刷新轨迹", () => { void refresh(); }, "text-btn"), filter);
  node.append(el("h3", "", "执行轨迹"), note("按时间记录控制台、执行服务和 Agent 的每一步：模型请求、工具调用、操作确认和失败原因。仅本人可见。"), bar, list);
  return { node, start() { if (started) return; started = true; status.textContent = "正在读取轨迹…"; void refresh(); } };
}

/** For a task that stopped: the steps that explain why (warnings and errors, newest last). */
export function traceReasons(steps: readonly TraceStepView[], maximum = 4): TraceStepView[] {
  const errors = steps.filter(step => step.level === "error");
  return (errors.length ? errors : steps.filter(step => step.level === "warn")).slice(-maximum);
}
