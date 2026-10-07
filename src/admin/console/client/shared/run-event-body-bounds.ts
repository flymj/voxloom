/** UTF-16 code units (String.length), shared by production, wire validation and console replay. */
export const RUN_EVENT_BODY_MAX_CHARS = 1_048_576;
export const RUN_EVENT_RETAINED_BODY_MAX_CHARS = 4_194_304;
/** The parent may append one authoritative final result after the producer's retained projection. */
export const RUN_EVENT_REPLAY_BODY_MAX_CHARS = RUN_EVENT_RETAINED_BODY_MAX_CHARS + RUN_EVENT_BODY_MAX_CHARS;

/** Overflow never carries body text and must not be mistaken for a complete, truncated answer. */
export class RunEventBodyLimitError extends RangeError {
  readonly code = "run_event_body_limit";
  constructor() {
    super("run_event_body_limit");
    this.name = "RunEventBodyLimitError";
  }
}

export function assertRunEventBodyLength(length: number): void {
  if (length > RUN_EVENT_BODY_MAX_CHARS) throw new RunEventBodyLimitError();
}

export function assertRunEventRetainedBodyLength(length: number): void {
  if (length > RUN_EVENT_RETAINED_BODY_MAX_CHARS) throw new RunEventBodyLimitError();
}

export function assertRunEventReplayBodyLength(length: number): void {
  if (length > RUN_EVENT_REPLAY_BODY_MAX_CHARS) throw new RunEventBodyLimitError();
}
