import { assertRunEventBodyLength, assertRunEventReplayBodyLength, RUN_EVENT_BODY_MAX_CHARS } from "../../shared/run-event-body-bounds.ts";

export type StreamEventView =
  | { kind: "status"; code: string }
  | { kind: "stage"; code: string }
  | { kind: "body.start"; outputId: string }
  | { kind: "body.delta"; outputId: string; delta: string }
  | { kind: "body.reset"; outputId: string; reasonCode: string }
  | { kind: "body.commit"; outputId: string; text: string }
  | { kind: "question"; text: string }
  /** A known event this view does not draw (another Agent's direct reply, a steer): it only advances the cursor. */
  | { kind: "other" }
  | { kind: "terminal"; code: string; reasonCode?: string; resultOutputId?: string; modelFailureLine?: string };

export interface LoggedEventView { readSeq: number; at: number; event: StreamEventView }
export type EventLoader = (after: number) => Promise<{ events: LoggedEventView[]; next: number | null }>;

/** Client-side copy of the server stage whitelist wording; unknown codes show raw. */
export const STAGE_LABELS: Readonly<Record<string, string>> = {
  run_started: "已开始处理",
  tool_batch: "正在执行步骤",
  tool_batch_done: "步骤已返回",
  reply_started: "正在生成回复",
};

export interface StreamViewState {
  status: string | null;
  stageText: string | null;
  committed: readonly string[];
  committedOutputIds: readonly string[];
  committedById: Readonly<Record<string, string>>;
  candidate: string | null;
  candidateId: string | null;
  question: string | null;
  terminal: { code: string; reasonCode?: string; modelFailureLine?: string; resultText: string | null } | null;
  cursor: number;
}

export function initialStreamState(): StreamViewState {
  return { status: null, stageText: null, committed: [], committedOutputIds: [], committedById: {}, candidate: null, candidateId: null, question: null, terminal: null, cursor: 0 };
}

export function foldEvent(state: StreamViewState, logged: LoggedEventView): StreamViewState {
  if (logged.readSeq <= state.cursor) return state;
  const committed: string[] = [...state.committed];
  const committedOutputIds: string[] = [...state.committedOutputIds];
  const committedById: Record<string, string> = { ...state.committedById };
  const next: StreamViewState = { ...state, committed, committedOutputIds, committedById, cursor: logged.readSeq };
  const event = logged.event;
  switch (event.kind) {
    case "status": next.status = event.code; break;
    case "stage": next.stageText = STAGE_LABELS[event.code] ?? event.code; break;
    case "body.start": next.candidateId = event.outputId; next.candidate = ""; break;
    case "body.delta":
      assertRunEventBodyLength(event.delta.length);
      if (event.outputId === next.candidateId) {
        assertRunEventBodyLength((next.candidate?.length ?? 0) + event.delta.length);
        next.candidate = (next.candidate ?? "") + event.delta;
      }
      break;
    case "body.reset":
      if (event.outputId === next.candidateId) { next.candidate = null; next.candidateId = null; }
      break;
    case "body.commit": {
      assertRunEventBodyLength(event.text.length);
      const existing = committedOutputIds.indexOf(event.outputId);
      if (existing < 0) {
        committedOutputIds.push(event.outputId);
        committed.push(event.text);
      } else committed[existing] = event.text;
      committedById[event.outputId] = event.text;
      if (event.outputId === next.candidateId) { next.candidate = null; next.candidateId = null; }
      break;
    }
    case "question": next.question = event.text; break;
    case "terminal":
      next.terminal = { code: event.code, ...(event.reasonCode === undefined ? {} : { reasonCode: event.reasonCode }), ...(event.modelFailureLine === undefined ? {} : { modelFailureLine: event.modelFailureLine }), resultText: event.resultOutputId ? next.committedById[event.resultOutputId] ?? null : null };
      break;
  }
  assertRunEventReplayBodyLength(next.committed.reduce((length, text) => length + text.length, 0) + (next.candidate?.length ?? 0));
  return next;
}

export function foldPage(state: StreamViewState, events: readonly LoggedEventView[]): StreamViewState {
  let folded = state;
  for (const logged of events) folded = foldEvent(folded, logged);
  return folded;
}

export type StreamPageError = "forbidden" | "expired" | "failed";
export interface StreamFollowOptions {
  state?: StreamViewState;
  alive(): boolean;
  onState(state: StreamViewState): void;
  followMs?: number;
  onPageError?(kind: StreamPageError): void;
}
export interface StreamFollow { stop(): void }

const MAX_PAGES_PER_REFRESH = 12;

function pageErrorKind(error: unknown): StreamPageError {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 403) return "forbidden";
  if (status === 410) return "expired";
  return "failed";
}

/** Pages the task event log from the state cursor on, stopping at the terminal event. */
export function followEventStream(load: EventLoader, options: StreamFollowOptions): StreamFollow {
  let state = options.state ?? initialStreamState();
  let stopped = false;
  let following = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = (): void => {
    stopped = true;
    following = false;
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };
  async function refresh(): Promise<void> {
    if (stopped || !options.alive()) return;
    try {
      for (let pages = 0; ; pages++) {
        const after = state.cursor;
        const page = await load(after);
        if (stopped || !options.alive()) return;
        // A next cursor that does not advance past this request would re-page the same events forever: a protocol violation, fail closed.
        if (page.next !== null && page.next <= after) throw new Error("Invalid events");
        if (page.events.length && page.events[0]!.readSeq <= after) throw new Error("Invalid events");
        if (page.events.length) {
          state = foldPage(state, page.events);
          options.onState(state);
        }
        if (state.terminal) { following = false; return; }
        if (page.next === null || !page.events.length || pages + 1 >= MAX_PAGES_PER_REFRESH) break;
      }
    } catch (error) {
      if (stopped || !options.alive()) return;
      following = false;
      options.onPageError?.(pageErrorKind(error));
      return;
    }
    if (following && !stopped && options.alive()) {
      timer = setTimeout(() => { timer = null; void refresh(); }, options.followMs ?? 2_500);
    }
  }
  void refresh();
  return { stop };
}

export const EVENT_PAGE_LIMIT = 200;
const CODE_MAX = 64, OUTPUT_ID_MAX = 128, QUESTION_MAX = 6_000;
const EVENT_KINDS = ["status", "stage", "body.start", "body.delta", "body.reset", "body.commit", "question", "terminal"] as const;

/** This module stays DOM-free so pure tests can import it under the server tsconfig; the validators are local on purpose. */
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function int(value: unknown, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error("Invalid events");
  return value;
}
function str(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid events");
  return value;
}

function streamEvent(value: unknown): StreamEventView {
  if (!isRecord(value)) throw new Error("Invalid events");
  const kind = str(value.kind, 32);
  if (kind === "peer.reply" || kind === "user.steer") return { kind: "other" };
  if (!(EVENT_KINDS as readonly string[]).includes(kind)) throw new Error("Invalid events");
  switch (kind as typeof EVENT_KINDS[number]) {
    case "status": return { kind: "status", code: str(value.code, CODE_MAX) };
    case "stage": return { kind: "stage", code: str(value.code, CODE_MAX) };
    case "body.start": return { kind: "body.start", outputId: str(value.outputId, OUTPUT_ID_MAX) };
    case "body.delta": return { kind: "body.delta", outputId: str(value.outputId, OUTPUT_ID_MAX), delta: str(value.delta, RUN_EVENT_BODY_MAX_CHARS) };
    case "body.reset": return { kind: "body.reset", outputId: str(value.outputId, OUTPUT_ID_MAX), reasonCode: str(value.reasonCode, CODE_MAX) };
    case "body.commit": return { kind: "body.commit", outputId: str(value.outputId, OUTPUT_ID_MAX), text: str(value.text, RUN_EVENT_BODY_MAX_CHARS), ...(value.purpose === "progress" ? {purpose: "progress" as const} : {}) };
    case "question": return { kind: "question", text: str(value.text, QUESTION_MAX) };
    case "terminal": return { kind: "terminal", code: str(value.code, CODE_MAX), ...(value.reasonCode === undefined ? {} : { reasonCode: str(value.reasonCode, CODE_MAX) }), ...(typeof value.modelFailureLine === "string" ? { modelFailureLine: str(value.modelFailureLine, 200) } : {}), ...(value.resultOutputId === undefined ? {} : { resultOutputId: str(value.resultOutputId, OUTPUT_ID_MAX) }) };
  }
}

/** Strict read of GET /personal-tasks/:id/events. A malformed answer is an error, never a guess. */
export function eventPage(value: unknown): { events: LoggedEventView[]; next: number | null } {
  if (!isRecord(value) || !Array.isArray(value.events) || value.events.length > EVENT_PAGE_LIMIT) throw new Error("Invalid events");
  let previous = 0;
  const events = value.events.map(item => {
    if (!isRecord(item)) throw new Error("Invalid events");
    const readSeq = int(item.readSeq, 1);
    if (readSeq <= previous) throw new Error("Invalid events");
    previous = readSeq;
    return { readSeq, at: int(item.at, 0), event: streamEvent(item.event) };
  });
  const next = value.next === null ? null : int(value.next, 1);
  if (next !== null && (events.length === 0 || next < previous)) throw new Error("Invalid events");
  return { events, next };
}
