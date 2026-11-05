import type { LoggedEvent } from "../run-events/model.ts";
import type { TraceStep } from "../../../trace/run-trace.ts";
import { redactSensitiveText } from "../../../secrets/credential-store.ts";

export interface TwinCardProjectionInput {
  events: readonly LoggedEvent[];
  lastSeq: number;
  finalText: string | null;
  failed: boolean;
}

export interface TwinCardSnapshot {
  title: string;
  content: string;
  flowStatus: 1 | 2 | 3 | 4 | 5;
  lastSeq: number;
}

const MAX_TRACE_LINES = 8;
const MAX_BYTES = 6 * 1024;
const MAX_LINE_CHARS = 240;

/** Markdown list items keep one step per line; a single newline would be a soft wrap in the card. */
function renderTrace(header: string, lines: readonly string[]): string {
  const body = lines.map(line => `- ${line}`).join("\n");
  return body === "" ? header : `${header}\n\n${body}`;
}

/** Pure projection from public run events to one DWS streaming-card value. */
export function projectTwinCard(input: TwinCardProjectionInput): TwinCardSnapshot {
  const fresh = input.events.filter(event => event.readSeq > input.lastSeq);
  const lastSeq = fresh.reduce((max, event) => Math.max(max, event.readSeq), input.lastSeq);
  if (input.failed) {
    return { title: "任务未完成", content: "本次任务未完成，详情可在 Console 查看。", flowStatus: 5, lastSeq };
  }
  if (input.finalText !== null) {
    return { title: "任务已完成", content: input.finalText, flowStatus: 3, lastSeq };
  }
  const trace: string[] = ["已收到，正在处理…"];
  let flowStatus: 1 | 2 = 1;
  for (const logged of fresh) {
    const event = logged.event;
    if (event.kind === "stage") {
      if (event.code === "tool_batch") {
        trace.push("正在执行下一步…");
        flowStatus = 2;
      } else if (event.code === "reply_started") {
        trace.push("正在生成回复…");
        flowStatus = 2;
      }
    } else if (event.kind === "body.commit" && event.purpose === "progress") {
      const line = redactSensitiveText(event.text, [])
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, MAX_LINE_CHARS);
      if (line !== "") {
        trace.push(line);
        flowStatus = 2;
      }
    }
  }
  const head = trace[0] ?? TRACE_HEADER;
  let content = renderTrace(head, trace.slice(1).slice(-(MAX_TRACE_LINES - 1)));
  while (Buffer.byteLength(content, "utf8") > MAX_BYTES) content = content.slice(0, -1);
  return { title: "思考中", content, flowStatus, lastSeq };
}

const MAX_TRACE_TITLE = 40;
const TRACE_HEADER = "已收到，正在处理…";
const TRACE_STEPS: Record<string, string> = {
  "task.admitted": "已收到任务，准备处理",
  "run.prepared": "运行环境已就绪",
  "mcp.attached": "已接入外部工具",
  "run.started": "开始执行",
  "run.completed": "正在整理最终答案",
  "run.failed": "执行遇到问题，正在收尾",
};
const READ_TOOLS = new Set(["read", "readfile", "view", "openfile"]);
const WRITE_TOOLS = new Set(["write", "writefile", "edit", "editfile", "applypatch"]);
const SHELL_TOOLS = new Set(["bash", "shell", "exec", "runcommand"]);

function detailOf(step: TraceStep): Record<string, unknown> | null {
  const value = step.detail;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = redactSensitiveText(value, []).replace(/\s+/gu, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
function toolKey(name: string): string {
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
  return tail.replace(/_[0-9a-f]{6,}$/u, "").toLowerCase().replace(/[^a-z0-9]+/gu, "");
}
function toolLabel(name: string): string {
  const tail = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
  return tail.replace(/_[0-9a-f]{6,}$/u, "").replace(/[_-]+/gu, " ").trim().slice(0, MAX_TRACE_TITLE);
}
function hostOf(value: unknown): string {
  if (typeof value !== "string") return "";
  try { return new URL(value).host.slice(0, MAX_TRACE_TITLE); } catch { return ""; }
}
function baseName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
  return clean(name, MAX_TRACE_TITLE);
}
/** One human line for a tool request, or null when the step carries no usable tool name. */
function toolLine(step: TraceStep): string | null {
  const detail = detailOf(step); if (!detail) return null;
  const name = typeof detail.projected_tool_name === "string" ? detail.projected_tool_name : typeof detail.name === "string" ? detail.name : "";
  if (name === "") return null;
  const args = detail.arguments !== null && typeof detail.arguments === "object" && !Array.isArray(detail.arguments) ? detail.arguments as Record<string, unknown> : null;
  const key = toolKey(name);
  if (key === "websearch") { const query = clean(args?.query, MAX_TRACE_TITLE); return query === "" ? "正在搜索资料" : `正在搜索：${query}`; }
  if (key === "webfetch") { const host = hostOf(args?.url); return host === "" ? "正在阅读网页" : `正在阅读：${host}`; }
  if (key === "readartifact") return "正在读取工具返回的内容";
  if (SHELL_TOOLS.has(key)) return "正在执行命令";
  if (READ_TOOLS.has(key)) { const file = baseName(args?.path ?? args?.file_path); return file === "" ? "正在查看文件" : `正在查看文件：${file}`; }
  if (WRITE_TOOLS.has(key)) { const file = baseName(args?.path ?? args?.file_path); return file === "" ? "正在修改文件" : `正在修改文件：${file}`; }
  const label = toolLabel(name);
  return label === "" ? null : `正在使用工具：${label}`;
}

/** Project the host task trace into a short, human-readable list of key steps. */
export function projectTwinTrace(input: { steps: readonly TraceStep[]; lastSeq: number }): TwinCardSnapshot {
  const fresh = input.steps.filter(step => step.seq > input.lastSeq);
  const lastSeq = fresh.reduce((max, step) => Math.max(max, step.seq), input.lastSeq);
  const lines: string[] = [];
  let flowStatus: 1 | 2 = 1;
  for (const step of fresh) {
    const line = step.kind === "model.tool.request.completed" ? toolLine(step) : TRACE_STEPS[step.kind] ?? null;
    if (line === null || line === "") continue;
    if (lines.at(-1) === line) continue;
    lines.push(line);
    flowStatus = 2;
  }
  let content = renderTrace(TRACE_HEADER, lines.slice(-(MAX_TRACE_LINES - 1)));
  while (Buffer.byteLength(content, "utf8") > MAX_BYTES) content = content.slice(0, -1);
  return { title: "思考中", content, flowStatus, lastSeq };
}
