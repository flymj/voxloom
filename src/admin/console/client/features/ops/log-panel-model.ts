import { safeDiagnostic } from "../../core/redact.ts";
import { envelope, list, number, record, text } from "./model.ts";

/** DOM-free projections of the owner-scoped run-log read API. The archive identity is
 * derived server-side from the durable task row, so nothing here ever sends an
 * identity, a filesystem path or an account hint: only an opaque cursor and a
 * bounded limit. Kept separate from log-panel.ts so server-side tests can import the
 * contract without dragging browser types into the server program. */
export type RunLogStatusKey = "pending" | "not_started" | "recording" | "complete" | "incomplete" | "unknown";
export const logStatusLabels: Readonly<Record<RunLogStatusKey, string>> = {
  pending: "尚未读取", not_started: "尚未开始", recording: "记录中",
  complete: "完整", incomplete: "不完整", unknown: "未知日志状态",
};
export const logGapReasons: Readonly<Record<string, string>> = {
  explicit: "已显式标记不完整", interrupted: "写入被中断", run_limit: "单次运行配额用尽",
  account_limit: "账号配额用尽", write_failed: "写入失败",
};
export interface RunLogGap { reason: string; afterSequence: number; bytes: number; unknown: boolean }
export interface RunLogManifest {
  status: string; sealedAt: number | null; inputBytes: number;
  retainedContentBytes: number; eventCount: number; gaps: RunLogGap[];
}
export interface RunLogEvent {
  index: number; part: number; stream: string; timestamp: number;
  source: string; callId: string | null; content: string;
}
export interface RunLogPage { status: string; manifest: RunLogManifest | null; events: RunLogEvent[]; nextCursor: string | null }
export interface RunLogDownload { filename: string; contentType: string; content: string; bytes: number }

export const LOG_PAGE_SIZE = 20;
export const LOG_MAX_EVENTS = 200;
export const LOG_MAX_CHARS = 4096;
export const LOG_EXPORT_CONTENT_TYPE = "text/plain; charset=utf-8";
const cursorPattern = /^[A-Za-z0-9_-]{1,256}$/u;

export function logStatusKey(status: string): RunLogStatusKey {
  switch (status) {
    case "": return "pending";
    case "not_started": case "recording": case "complete": case "incomplete": return status;
    default: return "unknown";
  }
}
export function logPath(boardId: string, taskId: string): string {
  return `/ops/boards/${encodeURIComponent(boardId)}/tasks/${encodeURIComponent(taskId)}/log`;
}
export function logExportPath(boardId: string, taskId: string): string { return `${logPath(boardId, taskId)}/export`; }
function nullableNumber(value: unknown): number | null { return value === null ? null : number(value); }
function nullableText(value: unknown): string | null { return value === null ? null : text(value); }

export function parseRunLogPage(value: unknown): RunLogPage {
  const v = envelope(value), manifest = v.manifest === null ? null : record(v.manifest);
  const status = text(v.status);
  const events = list(v.events, item => {
    const e = record(item);
    return {
      index: number(e.index), part: number(e.part), stream: text(e.stream), timestamp: number(e.timestamp),
      source: text(e.source), callId: nullableText(e.callId), content: text(e.content),
    };
  }, 1000);
  const nextCursor = v.nextCursor === null ? null : text(v.nextCursor);
  if (nextCursor !== null && !cursorPattern.test(nextCursor)) throw new Error("数据契约异常：无效日志游标");
  if (status === "not_started") {
    // An unstarted run has no archive; a body carrying content would be invented.
    if (manifest !== null || events.length > 0 || nextCursor !== null) throw new Error("数据契约异常：未开始的日志不能带内容");
    return { status, manifest: null, events: [], nextCursor: null };
  }
  if (manifest === null) throw new Error("数据契约异常：缺少日志清单");
  return {
    status, events, nextCursor,
    manifest: {
      status: text(manifest.status), sealedAt: nullableNumber(manifest.sealedAt), inputBytes: number(manifest.inputBytes),
      retainedContentBytes: number(manifest.retainedContentBytes), eventCount: number(manifest.eventCount),
      gaps: list(manifest.gaps, item => {
        const gap = record(item);
        return { reason: text(gap.reason), afterSequence: number(gap.afterSequence), bytes: number(gap.bytes), unknown: gap.unknown === true };
      }, 256),
    },
  };
}
export function parseRunLogDownload(value: unknown): RunLogDownload {
  const v = envelope(value);
  if (text(v.status) !== "complete") throw new Error("数据契约异常：导出不是完整日志");
  const content = text(v.content), bytes = number(v.bytes);
  const filename = text(v.filename);
  // The server sanitizes the name; refuse anything that could escape a download dir.
  if (filename === "" || filename.length > 128 || /[\\/\u0000-\u001f\u007f]/u.test(filename)) throw new Error("数据契约异常：无效下载文件名");
  if (text(v.contentType) !== LOG_EXPORT_CONTENT_TYPE) throw new Error("数据契约异常：无效下载类型");
  return { filename, contentType: LOG_EXPORT_CONTENT_TYPE, content, bytes };
}
/** Fragment indexes are strictly ordered inside one archive. A repeat or a jump means
 * the cursor round trip is not what the archive says, so refuse to invent continuity
 * instead of silently re-rendering or dropping retained bytes. */
export function mergeFragments(previous: RunLogEvent[], incoming: RunLogEvent[], maxEvents = LOG_MAX_EVENTS): { events: RunLogEvent[]; trimmed: boolean } {
  const result = [...previous];
  for (const event of incoming) {
    const last = result.at(-1);
    if (last !== undefined && event.index <= last.index) throw new Error("日志片段顺序不一致，请重新读取");
    result.push(event);
  }
  const trimmed = result.length > maxEvents;
  return { events: trimmed ? result.slice(result.length - maxEvents) : result, trimmed };
}
/** Never split a surrogate pair when clipping a fragment for on-screen display. The
 * clip is presentational only; the exported file always carries the whole archive. */
export function clipForDisplay(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const cut = content.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
/** Static server codes and statuses only. Server message text is never rendered, so a
 * storage detail cannot reach the DOM even if a future body carried one. */
export function describeFailure(error: unknown): string {
  const shape = typeof error === "object" && error !== null ? error as { name?: unknown; status?: unknown; code?: unknown; message?: unknown } : {};
  if (shape.name === "AbortError") return "读取已取消，或任务上下文已切换。";
  if (shape.status === undefined) return safeDiagnostic(typeof shape.message === "string" ? shape.message : "运行日志数据契约异常，已拒绝渲染。", 160);
  if (shape.code === "invalid_cursor") return "日志位置已失效，请从头重新读取。";
  if (shape.code === "log_incomplete" || shape.status === 409) return "运行日志不完整，不能导出为完整文件。";
  if (shape.code === "log_unavailable" || shape.status === 404) return "该任务没有可读取的运行日志；这不代表执行失败。";
  if (shape.status === 400) return "日志读取参数无效，请重新读取。";
  return "运行日志读取失败；读取失败不代表执行失败。";
}
