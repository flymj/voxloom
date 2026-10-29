import { button, el, note } from "../../ui/dom.ts";
import { integer, oneOf, record, text, uuid } from "../personal-account/metadata.ts";

/** One recorded step of a task: what the host, the executor or the Runtime did. Owner-only, read from the server's trace file. */
export interface TraceStepView {
  seq: number; at: number; origin: "host" | "executor" | "runtime"; kind: string;
  level: "info" | "warn" | "error"; title: string; detail: Record<string, unknown> | null; runtimeSequence?: number;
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
      level: oneOf(row.level, ["info", "warn", "error"] as const), title: text(row.title, 400), detail, ...(row.runtimeSequence === undefined ? {} : { runtimeSequence: integer(row.runtimeSequence, 1) }) };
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

const levels: Record<TraceStepView["level"], string> = { info: "记录", warn: "提醒", error: "异常" };
const detailLabels: Record<string, string> = {
  code: "错误代码", error_code: "错误代码", error: "错误信息", message: "说明", text: "内容", input: "任务请求",
  name: "工具", arguments: "调用参数", result: "返回结果", reason: "结束原因", final: "任务状态", status: "运行状态",
  run_id: "运行 ID", output_id: "输出 ID", model: "模型", tool_name: "工具", path: "路径", replies: "回复次数",
};
function detailFields(value: unknown, depth = 0): HTMLElement {
  if (value === null || typeof value !== "object" || depth >= 6) return el("p", "telemetry-value", value === null ? "—" : typeof value === "object" ? "嵌套内容请查看事件 JSON。" : String(value));
  const fields = el("dl", "telemetry-fields");
  for (const [key, item] of Object.entries(value)) {
    const body = el("dd"); body.append(detailFields(item, depth + 1));
    fields.append(el("dt", "", Array.isArray(value) ? "第 " + (Number(key) + 1) + " 项" : detailLabels[key] ?? key), body);
  }
  return fields;
}
function stage(step: TraceStepView): string {
  const prefix = step.kind.split(".")[0];
  return ({ model: "模型", tool: "工具", operation: "个人操作", approval: "操作确认", task: "任务", executor: "执行服务", run: "运行" } as Record<string, string>)[prefix!] ?? origins[step.origin];
}
export interface TracePanel { node: HTMLElement; /** Loads the trace once; later calls are no-ops. */ start(): void }
/** Task telemetry: bounded event table, owner-only details, and the complete recorded trace. */
export function tracePanel(load: TraceLoader, options: { live: boolean; alive(): boolean; followMs?: number; taskId?: string; audience?: "operator" }): TracePanel {
  const node = el("section", "process-section trace-panel"), bar = el("div", "trace-bar"), status = el("span", "trace-status", "尚未读取");
  const scroll = el("div", "telemetry-scroll"), table = el("table", "telemetry-table"), head = el("thead"), header = el("tr"), list = el("tbody");
  for (const label of ["序号", "时间", "阶段", "事件", "摘要", "状态"]) { const cell = el("th", "", label); cell.setAttribute("scope", "col"); header.append(cell); }
  head.append(header); table.append(head, list); scroll.append(table);
  scroll.setAttribute("tabindex", "0"); scroll.setAttribute("aria-label", "任务事件表，可滚动");
  let started = false, busy = false, cursor = 0, count = 0, onlyIssues = false, follow = options.live;
  let opened: HTMLDialogElement | null = null;
  const steps: TraceStepView[] = [];
  function modal(title: string, content: HTMLElement, focus?: HTMLElement) {
    if (!options.alive()) return;
    if (opened) { opened.close(); opened.remove(); }
    const dialog = el("dialog", "confirm-dialog telemetry-dialog"), heading = el("h2", "", title), body = el("div", "dialog-content"), actions = el("div", "dialog-actions");
    heading.id = "telemetry-dialog-title"; dialog.setAttribute("aria-labelledby", heading.id);
    const close = () => { if (dialog.open) dialog.close(); dialog.remove(); if (opened === dialog) opened = null; if (focus?.isConnected) focus.focus(); };
    dialog.addEventListener("cancel", event => { event.preventDefault(); close(); }); dialog.addEventListener("close", close);
    body.append(heading, content); actions.append(button("关闭", close)); dialog.append(body, actions); node.append(dialog); opened = dialog; dialog.showModal();
  }
  const row = (step: TraceStepView) => {
    const item = el("tr", "telemetry-row " + step.level);
    item.setAttribute("tabindex", "0"); item.setAttribute("aria-label", "查看事件 " + step.seq + "：" + step.title);
    const summary = el("td", "telemetry-summary", step.title); summary.title = step.title;
    item.append(el("td", "mono", String(step.seq)), el("td", "mono", clock(step.at)), el("td", "", stage(step)), el("td", "telemetry-kind", step.kind), summary, el("td", "telemetry-level " + step.level, levels[step.level]));
    const show = () => {
      const content = el("div", "telemetry-event");
      content.append(note(clock(step.at) + " · " + origins[step.origin] + " · " + step.kind), el("p", "telemetry-value", step.title));
      if (step.detail) content.append(detailFields(step.detail)); else content.append(note("此事件没有附加详情。"));
      const raw = el("div");
      content.append(button("事件 JSON", () => { raw.replaceChildren(el("pre", "telemetry-raw", JSON.stringify(step, null, 2))); }, "text-btn"), raw);
      modal("事件 #" + step.seq, content, item);
    };
    item.addEventListener("click", show); item.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); show(); } });
    return item;
  };
  const render = () => {
    list.replaceChildren(...steps.filter(step => !onlyIssues || step.level !== "info").map(row));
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
      if (steps.some(step => step.kind === "task.finished")) follow = false;
      render();
    } catch { if (options.alive()) { status.textContent = "轨迹读取失败，请重试。"; follow = false; } }
    finally { busy = false; }
    if (follow && options.alive()) setTimeout(() => { if (follow && options.alive()) void refresh(); }, options.followMs ?? 2_500);
  }
  const filter = button("只看异常", () => { onlyIssues = !onlyIssues; filter.setAttribute("aria-pressed", String(onlyIssues)); render(); }, "text-btn");
  filter.setAttribute("aria-pressed", "false");
  const complete = button("完整 trace", () => {
    const content = el("div");
    content.append(note("已记录的全部 " + steps.length + " 个事件，不受表格筛选影响。"), el("pre", "telemetry-raw", steps.map(step => JSON.stringify(step)).join("\n")));
    modal("完整 trace", content, complete);
  }, "text-btn");
  bar.append(status, button("刷新轨迹", () => { if (!busy) { follow = options.live; void refresh(); } }, "text-btn"), filter, complete);
  const visibility = options.audience === "operator" ? "平台操作者只读" : "仅本人可见";
  node.append(el("h3", "", "任务 Telemetry"), note((options.taskId ? "任务 " + options.taskId + " · " : "") + visibility), note("一行一个事件，点击查看详情。运行中的任务自动刷新。"), bar, scroll);
  return { node, start() { if (started) return; started = true; status.textContent = "正在读取轨迹…"; void refresh(); } };
}

/** For a task that stopped: the steps that explain why (warnings and errors, newest last). */
export function traceReasons(steps: readonly TraceStepView[], maximum = 4): TraceStepView[] {
  const errors = steps.filter(step => step.level === "error");
  return (errors.length ? errors : steps.filter(step => step.level === "warn")).slice(-maximum);
}
