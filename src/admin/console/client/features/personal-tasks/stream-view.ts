import { el, note } from "../../ui/dom.ts";
import { followEventStream, initialStreamState, type EventLoader, type StreamFollow, type StreamFollowOptions, type StreamPageError, type StreamViewState } from "./event-stream.ts";

/** Client-side wording for the server status codes; unknown codes show raw. */
export const STATUS_LABELS: Readonly<Record<string, string>> = {
  received: "已接收", running: "执行中", waiting_input: "等待你的回复", waiting_approval: "等待你确认操作", waiting_account: "等待工作账号连接",
};
/** Client-side wording for the server terminal codes; unknown codes show raw. */
export const TERMINAL_LABELS: Readonly<Record<string, string>> = {
  completed: "本轮运行已结束", failed: "执行失败", cancelled: "已取消", not_started: "未开始执行", stream_lost: "实时连接中断", partial: "部分完成",
};
const PAGE_ERROR_TEXT: Record<StreamPageError, string> = {
  forbidden: "无权读取此任务的实时事件。",
  expired: "实时事件已过期，已停止自动刷新，请读取任务结果与执行轨迹。",
  failed: "实时事件读取失败，已停止自动刷新。",
};
const PREVIEW_MAX = 20_000;
const clip = (value: string): string => value.length > PREVIEW_MAX ? value.slice(0, PREVIEW_MAX) + "…" : value;

export interface StreamPanel { node: HTMLElement; /** Starts the follow once; later calls are no-ops. */ start(): void }

/** The live progress panel: stage wording, the answer draft while it streams, committed answers, the open question and the end state. */
export function streamPanel(load: EventLoader, options: { alive(): boolean; followMs?: number; onTerminal?(): void; showQuestion?: boolean; initial?: string }): StreamPanel {
  const node = el("section", "process-section stream-panel");
  const status = el("span", "stream-status", "尚未读取");
  if (options.initial !== undefined) status.textContent = options.initial;
  const errLine = el("p", "stream-error"); errLine.hidden = true;
  const stage = el("p", "stream-stage"); stage.hidden = true;
  const draft = el("p", "stream-candidate"); draft.setAttribute("aria-live", "polite"); draft.hidden = true;
  const committed = el("div", "stream-committed-list");
  const question = el("div", "stream-question"); question.hidden = true;
  const terminalBox = el("div", "stream-terminal"); terminalBox.hidden = true;
  node.append(el("h3", "", "实时进度"), note("执行中的阶段与回答草稿，仅本人可见。"), status, errLine, stage, draft, committed, question, terminalBox);
  let started = false, stoppedFollowing = false, terminalFired = false, committedCount = 0;
  let pageError: StreamPageError | null = null;
  let last: StreamViewState = initialStreamState();
  let follow: StreamFollow | null = null;
  function render(state: StreamViewState) {
    last = state;
    status.textContent = state.terminal ? "已结束 · " + (TERMINAL_LABELS[state.terminal.code] ?? state.terminal.code)
      : pageError !== null ? "已停止自动刷新"
      : (state.status === null ? "正在读取…" : STATUS_LABELS[state.status] ?? state.status) + (stoppedFollowing ? "" : " · 自动刷新中");
    if (pageError !== null && state.terminal === null) { errLine.hidden = false; errLine.textContent = PAGE_ERROR_TEXT[pageError]; } else { errLine.hidden = true; errLine.textContent = ""; }
    if (state.stageText !== null) { stage.hidden = false; stage.textContent = "阶段：" + state.stageText; }
    if (state.candidate !== null) { draft.hidden = false; draft.textContent = clip(state.candidate) + "（生成中）"; } else { draft.hidden = true; draft.textContent = ""; }
    if (state.committed.length !== committedCount) {
      committedCount = state.committed.length;
      committed.replaceChildren(...state.committed.map(body => el("p", "stream-committed", clip(body))));
    }
    if (options.showQuestion !== false && state.question !== null) { question.hidden = false; question.replaceChildren(note("助手在等你回复：" + state.question)); }
    if (state.terminal !== null) {
      terminalBox.hidden = false;
      // The committed list already carries the result body; the end state adds only its wording.
      terminalBox.replaceChildren(el("p", "stream-terminal-text", TERMINAL_LABELS[state.terminal.code] ?? state.terminal.code));
      if (state.terminal.reasonCode) terminalBox.append(el("p", "stream-terminal-reason", "具体原因：" + state.terminal.reasonCode + "。请查看执行轨迹，重试前核对已完成的操作。"));
      if (state.terminal.modelFailureLine) terminalBox.append(el("p", "stream-terminal-reason", state.terminal.modelFailureLine));
      if (!terminalFired) { terminalFired = true; options.onTerminal?.(); }
    }
  }
  return {
    node,
    start() {
      if (started) return;
      started = true;
      const followOptions: StreamFollowOptions = {
        alive: options.alive,
        onState: render,
        onPageError: kind => { stoppedFollowing = true; pageError = kind; render(last); follow?.stop(); },
      };
      if (options.followMs !== undefined) followOptions.followMs = options.followMs;
      follow = followEventStream(load, followOptions);
    },
  };
}
