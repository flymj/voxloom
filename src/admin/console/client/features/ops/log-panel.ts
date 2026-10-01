import type { ApiOptions } from "../../core/api.ts";
import { button, el, note } from "../../ui/dom.ts";
import type { FeatureContext } from "../types.ts";
import {
  LOG_MAX_CHARS, LOG_MAX_EVENTS, LOG_PAGE_SIZE, clipForDisplay, describeFailure, logExportPath,
  logGapReasons, logPath, logStatusKey, logStatusLabels, mergeFragments, parseRunLogDownload,
  parseRunLogPage, type RunLogDownload, type RunLogEvent, type RunLogManifest,
} from "./log-panel-model.ts";

export type * from "./log-panel-model.ts";
export {
  LOG_MAX_CHARS, LOG_MAX_EVENTS, LOG_PAGE_SIZE, clipForDisplay, describeFailure, logExportPath,
  logGapReasons, logPath, logStatusKey, logStatusLabels, mergeFragments, parseRunLogDownload,
  parseRunLogPage,
} from "./log-panel-model.ts";

export interface LogPanelDeps {
  request(path: string, options?: ApiOptions): Promise<unknown>;
  /** Page-level scope/disposal guard: a late response must not render afterwards. */
  isLive(): boolean;
  notify?(message: string): void;
  save?(file: RunLogDownload): void;
  pageSize?: number;
  maxEvents?: number;
  maxChars?: number;
}
export interface LogPanel {
  readonly node: HTMLElement;
  /** Idempotent for the same task: re-binding never refetches an already read log. */
  bind(boardId: string, taskId: string): void;
  reset(): void;
  dispose(): void;
}
function bounded(value: number, min: number, max: number): number {
  return Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : min;
}
export function saveRunLogFile(file: RunLogDownload): void {
  const url = URL.createObjectURL(new Blob([file.content], { type: file.contentType }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = file.filename; anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/** Collapsible owner-facing run log: bounded cursor paging, truthful completeness,
 * explicit gaps and a download of the verified archive. It never polls, never
 * fetches the whole archive, and never infers log completeness from task state. */
export function createLogPanel(deps: LogPanelDeps): LogPanel {
  const pageSize = bounded(deps.pageSize ?? LOG_PAGE_SIZE, 1, 200);
  const maxEvents = bounded(deps.maxEvents ?? LOG_MAX_EVENTS, 1, 5000);
  const maxChars = bounded(deps.maxChars ?? LOG_MAX_CHARS, 64, 65_536);
  const save = deps.save ?? saveRunLogFile;
  const details = el("details", "ops-log");
  const summary = el("summary", "ops-log-summary");
  const body = el("div", "ops-log-body");
  details.append(summary, body);
  let disposed = false, generation = 0, boardId = "", taskId = "";
  let logStatus = "", manifest: RunLogManifest | null = null, events: RunLogEvent[] = [];
  let nextCursor: string | null = null, trimmed = false, loading = false, downloading = false;
  let message = "", failure = "";
  const live = () => !disposed && deps.isLive();
  const current = (token: number) => live() && token === generation;
  const base = () => logPath(boardId, taskId);

  function badge(): HTMLElement {
    const key = logStatusKey(logStatus);
    const node = el("span", `ops-log-badge ops-log-badge-${key}`, logStatusLabels[key]);
    node.dataset.opsLogStatus = key;
    return node;
  }
  function counts(): HTMLElement {
    const facts = manifest === null
      ? "尚无清单"
      : `输入 ${manifest.inputBytes} 字节 · 保留 ${manifest.retainedContentBytes} 字节 · 事件 ${manifest.eventCount} · 已加载片段 ${events.length}`;
    const sealed = manifest?.sealedAt ?? null;
    return el("p", "ops-log-meta", `${facts}${sealed === null ? " · 尚未封存" : ` · 封存于 ${new Date(sealed).toLocaleString()}`}`);
  }
  function fragment(event: RunLogEvent): HTMLElement {
    const entry = el("li", "ops-log-event");
    entry.append(el("p", "ops-log-meta", `片段 ${event.index}.${event.part} · ${event.stream} · ${new Date(event.timestamp).toLocaleString()} · ${event.source}${event.callId === null ? "" : ` · ${event.callId}`}`));
    const shown = clipForDisplay(event.content, maxChars);
    entry.append(el("pre", "ops-log-content", shown));
    if (shown !== event.content) {
      entry.append(el("p", "ops-log-meta", `该片段共 ${event.content.length} 字符，此处仅显示前 ${shown.length} 字符；完整内容请下载导出。`));
    }
    return entry;
  }
  function controls(): HTMLElement {
    const row = el("div", "ops-log-actions"), busy = loading || downloading;
    const more = button("加载更多", () => { void load(generation, nextCursor); }, "button ops-log-more");
    more.hidden = nextCursor === null; more.disabled = busy || nextCursor === null;
    const reload = button("刷新日志", () => { reloadFromStart(); }, "button ops-log-reload");
    reload.disabled = busy || !taskId || logStatusKey(logStatus) === "not_started";
    const download = button("下载日志", () => { void downloadArchive(generation); }, "button ops-log-download");
    // Only a sealed, gap-free archive is offered: the server refuses anything else,
    // and a disabled button states that instead of promising a partial file.
    download.disabled = busy || logStatusKey(logStatus) !== "complete";
    row.append(more, reload, download);
    return row;
  }
  function render(): void {
    if (disposed) return;
    summary.replaceChildren(el("span", "ops-log-title", "运行日志"), badge());
    body.replaceChildren();
    if (!taskId) return;
    if (failure) body.append(note(failure, "ops-log-warning"));
    const key = logStatusKey(logStatus);
    if (key === "pending") body.append(note(loading ? "正在读取运行日志…" : "尚未读取运行日志。", "ops-log-meta"));
    else if (key === "not_started") body.append(note("任务尚未绑定运行，没有运行日志。这不代表执行失败或成功。", "ops-log-meta"));
    else {
      body.append(counts());
      if (key === "recording") body.append(note("日志仍在记录中：当前内容不是最终结果，导出尚不可用。", "ops-log-meta"));
      if (key === "incomplete") body.append(note("日志不完整：已保留的字节可读，但不会作为完整文件导出。", "ops-log-warning"));
      if (key === "unknown") body.append(note("服务端返回了未知日志状态；已禁用导出，请重新读取核对。", "ops-log-warning"));
      for (const gap of manifest?.gaps ?? []) {
        body.append(note(`日志缺口：${logGapReasons[gap.reason] ?? gap.reason} · 位置 ${gap.afterSequence} 之后 · ${gap.bytes} 字节未保留${gap.unknown ? " · 后续内容未知" : ""}`, "ops-log-warning"));
      }
      if ((manifest?.gaps.length ?? 0) > 0) body.append(note("缺口不会自动填补；已保留内容按原样显示，不推测缺失部分。", "ops-log-meta"));
      if (events.length > 0) {
        const timeline = el("ol", "ops-log-events");
        for (const event of events) timeline.append(fragment(event));
        body.append(timeline);
      } else if (!loading) body.append(note("归档中没有已保留的片段。", "ops-log-meta"));
      if (trimmed) body.append(note(`浏览器仅保留最近 ${maxEvents} 个片段；更早的片段仍在归档中，请下载导出查看完整日志。`, "ops-log-meta"));
      if (nextCursor !== null) body.append(note("仅按游标分页读取，未在浏览器中拉取整个归档。", "ops-log-meta"));
    }
    if (message) body.append(note(message, "ops-log-meta"));
    body.append(controls());
  }
  async function load(token: number, cursor: string | null): Promise<void> {
    if (!live() || loading || downloading || !taskId) return;
    loading = true; failure = ""; message = ""; render();
    const path = cursor === null ? `${base()}?limit=${pageSize}` : `${base()}?cursor=${encodeURIComponent(cursor)}&limit=${pageSize}`;
    try {
      const page = parseRunLogPage(await deps.request(path));
      if (!current(token)) return;
      if (page.status === "not_started") {
        logStatus = page.status; manifest = null; events = []; nextCursor = null; trimmed = false;
      } else {
        logStatus = page.status; manifest = page.manifest; nextCursor = page.nextCursor;
        const merged = mergeFragments(events, page.events, maxEvents);
        events = merged.events; trimmed = trimmed || merged.trimmed;
      }
    } catch (error) {
      if (current(token)) { failure = describeFailure(error); deps.notify?.(failure); }
    } finally {
      if (current(token)) { loading = false; render(); }
    }
  }
  async function downloadArchive(token: number): Promise<void> {
    if (!live() || loading || downloading || !taskId || logStatusKey(logStatus) !== "complete") return;
    downloading = true; failure = ""; message = ""; render();
    try {
      const file = parseRunLogDownload(await deps.request(logExportPath(boardId, taskId)));
      if (!current(token)) return;
      save(file);
      message = `已导出 ${file.filename} · ${file.bytes} 字节。`;
    } catch (error) {
      if (current(token)) { failure = describeFailure(error); deps.notify?.(failure); }
    } finally {
      if (current(token)) { downloading = false; render(); }
    }
  }
  function reloadFromStart(): void {
    if (!live() || loading || downloading || !taskId) return;
    logStatus = ""; manifest = null; events = []; nextCursor = null; trimmed = false;
    void load(generation, null);
  }
  function clear(): void {
    logStatus = ""; manifest = null; events = []; nextCursor = null; trimmed = false;
    loading = false; downloading = false; message = ""; failure = "";
  }
  render();
  return {
    node: details,
    bind(nextBoardId: string, nextTaskId: string): void {
      if (disposed) return;
      // The detail re-renders on every poll: re-binding the same task must not
      // refetch or discard pages the owner already read.
      if (nextBoardId === boardId && nextTaskId === taskId) return;
      boardId = nextBoardId; taskId = nextTaskId; generation++; clear(); details.open = false;
      render();
      void load(generation, null);
    },
    reset(): void { if (disposed) return; generation++; boardId = ""; taskId = ""; clear(); render(); },
    dispose(): void { if (disposed) return; disposed = true; generation++; boardId = ""; taskId = ""; clear(); details.replaceChildren(); },
  };
}

export interface LogPanelEnvironment {
  save?(file: RunLogDownload): void;
  pageSize?: number;
  maxEvents?: number;
  maxChars?: number;
}
/** Standalone feature entry: the same panel driven straight by a FeatureContext.
 * The board page instead injects its own guarded, abortable read wrapper so a scope
 * change or disposal fences the log reads together with every other read. */
export function createOpsLogPanel(
  ctx: Pick<FeatureContext, "request" | "isCurrent" | "notify">,
  environment: LogPanelEnvironment = {},
): LogPanel {
  return createLogPanel({
    request: (path, options) => ctx.request(path, options),
    isLive: () => ctx.isCurrent(),
    notify: (message) => ctx.notify(message),
    ...(environment.save === undefined ? {} : { save: environment.save }),
    ...(environment.pageSize === undefined ? {} : { pageSize: environment.pageSize }),
    ...(environment.maxEvents === undefined ? {} : { maxEvents: environment.maxEvents }),
    ...(environment.maxChars === undefined ? {} : { maxChars: environment.maxChars }),
  });
}
