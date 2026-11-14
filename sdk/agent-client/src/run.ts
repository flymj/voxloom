import { API_MAJOR } from "./constants.ts";
import type { AgentBackend, LoggedRunEvent, Meta, RunView, StartRunInput } from "./types.ts";

export interface RunHandle {
  run: RunView;
  /** Each iteration opens a fresh stream that replays the run's log from its first event. */
  events: AsyncIterable<LoggedRunEvent>;
  /** Drains the events and returns the final answer text. */
  text(): Promise<string>;
}

/** Starts a run, generating an idempotency key when the input has none. */
export async function run(backend: AgentBackend, input: StartRunInput, options: { signal?: AbortSignal } = {}): Promise<RunHandle> {
  const started = await backend.startRun({ ...input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID() });
  const open = (): AsyncIterable<LoggedRunEvent> => backend.events(started.taskId, options.signal === undefined ? {} : { signal: options.signal });
  return {
    run: started,
    events: { [Symbol.asyncIterator]: () => open()[Symbol.asyncIterator]() },
    async text() {
      const committed = new Map<string, { text: string; progress: boolean }>();
      let resultOutputId: string | undefined;
      for await (const { event } of open()) {
        if (event.kind === "body.commit") committed.set(String(event.outputId), { text: String(event.text), progress: event.purpose === "progress" });
        else if (event.kind === "terminal" && typeof event.resultOutputId === "string") resultOutputId = event.resultOutputId;
      }
      const named = resultOutputId === undefined ? undefined : committed.get(resultOutputId);
      if (named !== undefined) return named.text;
      const last = [...committed.values()].reverse().find(body => !body.progress);
      if (last !== undefined) return last.text;
      return (await backend.getRun(started.taskId)).result?.text ?? "";
    },
  };
}

/** Major must match; the server's revision may be higher or lower, so read `meta.api.agent.revision` before using newer features. */
export function checkCompatible(meta: Meta): { ok: true } | { ok: false; reason: string } {
  const major = meta?.api?.agent?.major;
  if (typeof major !== "number") return { ok: false, reason: "The server does not report an Agent API version." };
  if (major !== API_MAJOR) return { ok: false, reason: `The server speaks Agent API v${major}; this client speaks v${API_MAJOR}.` };
  return { ok: true };
}
