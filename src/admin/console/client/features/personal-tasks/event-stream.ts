export type StreamEventView =
  | { kind: "status"; code: string }
  | { kind: "stage"; code: string }
  | { kind: "body.start"; outputId: string }
  | { kind: "body.delta"; outputId: string; delta: string }
  | { kind: "body.reset"; outputId: string; reasonCode: string }
  | { kind: "body.commit"; outputId: string; text: string }
  | { kind: "question"; text: string }
  | { kind: "terminal"; code: string; resultOutputId?: string };

export interface LoggedEventView { readSeq: number; at: number; event: StreamEventView }
export type EventLoader = (after: number) => Promise<{ events: LoggedEventView[]; next: number | null }>;

/** Client-side copy of the server stage whitelist wording; unknown codes show raw. */
export const STAGE_LABELS: Readonly<Record<string, string>> = {
  run_started: "已开始执行",
  tool_batch: "正在调用工具",
  tool_batch_done: "工具调用完成",
  reply_started: "正在整理回答",
};

export interface StreamViewState {
  status: string | null;
  stageText: string | null;
  committed: readonly string[];
  committedById: Readonly<Record<string, string>>;
  candidate: string | null;
  candidateId: string | null;
  question: string | null;
  terminal: { code: string; resultText: string | null } | null;
  cursor: number;
}

export function initialStreamState(): StreamViewState {
  return { status: null, stageText: null, committed: [], committedById: {}, candidate: null, candidateId: null, question: null, terminal: null, cursor: 0 };
}

export function foldEvent(state: StreamViewState, logged: LoggedEventView): StreamViewState {
  if (logged.readSeq <= state.cursor) return state;
  const committed: string[] = [...state.committed];
  const committedById: Record<string, string> = { ...state.committedById };
  const next: StreamViewState = { ...state, committed, committedById, cursor: logged.readSeq };
  const event = logged.event;
  switch (event.kind) {
    case "status": next.status = event.code; break;
    case "stage": next.stageText = STAGE_LABELS[event.code] ?? event.code; break;
    case "body.start": next.candidateId = event.outputId; next.candidate = ""; break;
    case "body.delta":
      if (event.outputId === next.candidateId) next.candidate = (next.candidate ?? "") + event.delta;
      break;
    case "body.reset":
      if (event.outputId === next.candidateId) { next.candidate = null; next.candidateId = null; }
      break;
    case "body.commit":
      committed.push(event.text);
      committedById[event.outputId] = event.text;
      if (event.outputId === next.candidateId) { next.candidate = null; next.candidateId = null; }
      break;
    case "question": next.question = event.text; break;
    case "terminal":
      next.terminal = { code: event.code, resultText: event.resultOutputId ? next.committedById[event.resultOutputId] ?? null : null };
      break;
  }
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
        const page = await load(state.cursor);
        if (stopped || !options.alive()) return;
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
