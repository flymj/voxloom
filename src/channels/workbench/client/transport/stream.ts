import type { WorkbenchPushEvent } from "../../model.ts";
import type { Dispatch, WorkbenchState } from "../state/store.ts";
import { isAbortError, type WorkbenchApi, WorkbenchApiError } from "./api.ts";
import type { MessagesPayload } from "./types.ts";

/** Wait before asking again after a failed or finished request, and between polls. */
export const RETRY_MS = 800;

export interface LiveContext {
  dispatch: Dispatch;
  getState: () => WorkbenchState;
  api: WorkbenchApi;
}

/**
 * `events`: the conversation's SSE stream (an `agent:` conversation). `poll`: `/messages` every RETRY_MS, for rooms
 * and shared Agents, which have no stream.
 */
export type LiveMode = "events" | "poll";

export interface LiveController {
  /** Starts live updates for one conversation, ending any earlier ones. */
  start(context: LiveContext, conversationId: string, mode: LiveMode, onGone?: () => void): void;
  stop(): void;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** The `data:` payload of one SSE frame, or null for a comment or heartbeat. */
export function frameData(frame: string): string | null {
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("data:")) return line.slice(line[5] === " " ? 6 : 5);
  }
  return null;
}

async function run(context: LiveContext, conversationId: string, mode: LiveMode, abort: AbortController, onGone: (() => void) | undefined): Promise<void> {
  const { dispatch, getState, api } = context;
  const { signal } = abort;
  const { generation, selection } = getState();
  const current = () => !signal.aborted && getState().generation === generation && getState().selection === selection;
  const path = `/conversations/${encodeURIComponent(conversationId)}`;

  async function sync(): Promise<void> {
    const payload = await api.request<MessagesPayload>(`${path}/messages`, { signal });
    if (!current()) return;
    dispatch({ type: "conversation/snapshot", conversationId, payload, now: Date.now() });
  }

  async function readEvents(): Promise<void> {
    const response = await api.stream(`${path}/events`, { signal });
    if (!response.body) throw new Error("sse");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (current()) {
      const chunk = await reader.read();
      if (!current()) {
        await reader.cancel().catch(() => {});
        return;
      }
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const data = frameData(frame);
        if (data === null) continue;
        dispatch({ type: "conversation/event", conversationId, event: JSON.parse(data) as WorkbenchPushEvent, now: Date.now() });
      }
    }
    await reader.cancel().catch(() => {});
  }

  while (current()) {
    try {
      await sync();
      if (!current()) return;
      if (mode === "events") await readEvents();
    } catch (error) {
      if (!current() || isAbortError(error)) return;
      if (error instanceof WorkbenchApiError && error.status === 401) return;
      if (error instanceof WorkbenchApiError && error.status === 404 && mode === "poll") {
        onGone?.();
        return;
      }
    }
    await sleep(RETRY_MS, signal);
  }
}

export function createLiveController(): LiveController {
  let abort: AbortController | null = null;
  const stop = () => {
    abort?.abort();
    abort = null;
  };
  return {
    start(context, conversationId, mode, onGone) {
      stop();
      const mine = new AbortController();
      abort = mine;
      void run(context, conversationId, mode, mine, onGone).catch(() => {});
    },
    stop,
  };
}
