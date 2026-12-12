import { AgentApiError } from "./errors.ts";
import type { RunEvent } from "./types.ts";

// The A2A 1.0 JSON-RPC wire as far as a client needs it: proto-JSON names (`TASK_STATE_*`, `ROLE_*`), parts as flat
// objects (`{text}`, `{data}`, `{url}`, `{raw}`), results wrapped as `{task}` / `{message}` / `{statusUpdate}` /
// `{artifactUpdate}`. Older spellings (`input-required`, `kind`) are tolerated on input. Nothing here imports a Node API.

export type Json = Record<string, unknown>;
export const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export interface A2aPart { text?: unknown; data?: unknown; [key: string]: unknown }
export interface A2aMessage { messageId?: string; role?: unknown; parts?: A2aPart[]; taskId?: string; contextId?: string; [key: string]: unknown }
export interface A2aArtifact { artifactId?: string; name?: string; parts?: A2aPart[]; [key: string]: unknown }
export interface A2aTask {
  id: string;
  contextId?: string;
  status?: { state?: unknown; message?: A2aMessage; timestamp?: string };
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  [key: string]: unknown;
}

/** `TASK_STATE_INPUT_REQUIRED`, whatever the spelling (`input-required`, `INPUT_REQUIRED`). */
export function stateName(raw: unknown): string {
  if (typeof raw !== "string" || raw === "") return "TASK_STATE_UNSPECIFIED";
  const upper = raw.toUpperCase().replace(/[-\s]/gu, "_");
  return upper.startsWith("TASK_STATE_") ? upper : `TASK_STATE_${upper}`;
}

export const TERMINAL_STATES = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
export const isTerminalState = (state: string): boolean => TERMINAL_STATES.has(state);

const STATUS_OF: Record<string, string> = {
  TASK_STATE_SUBMITTED: "queued", TASK_STATE_WORKING: "running", TASK_STATE_INPUT_REQUIRED: "waiting_for_input", TASK_STATE_AUTH_REQUIRED: "waiting_for_approval",
  TASK_STATE_COMPLETED: "completed", TASK_STATE_FAILED: "failed", TASK_STATE_CANCELED: "cancelled", TASK_STATE_REJECTED: "failed",
};
/** The neutral run status of an A2A state. A rejected task is a failed run (its terminal event says `not_started`). */
export const runStatusOf = (state: string): string => STATUS_OF[state] ?? "unknown";

export function textOfParts(parts: readonly A2aPart[] | undefined): string {
  return (parts ?? []).map(part => typeof part?.text === "string" ? part.text : "").filter(text => text !== "").join("\n");
}
/** A `{data: {...}}` part's object, merged: VoxLoom puts `{stage}` and `{reason}` there. */
function dataOfParts(parts: readonly A2aPart[] | undefined): Json {
  const out: Json = {};
  for (const part of parts ?? []) if (isRecord(part?.data)) Object.assign(out, part.data);
  return out;
}
const isAgentRole = (role: unknown): boolean => typeof role === "string" && /^(?:ROLE_)?AGENT$/iu.test(role);

// ---------------------------------------------------------------- errors

const RPC_CODES: Record<number, [string, number]> = {
  [-32700]: ["invalid_request", 400], [-32600]: ["invalid_request", 400], [-32602]: ["invalid_request", 400],
  [-32601]: ["unsupported", 501], [-32001]: ["not_found", 404], [-32002]: ["invalid_request", 409], [-32003]: ["unsupported", 501],
  [-32004]: ["unsupported", 501], [-32005]: ["unsupported_media_type", 415], [-32006]: ["internal_error", 502], [-32007]: ["unsupported", 501],
  [-32603]: ["internal_error", 500],
};
/**
 * A JSON-RPC error object as an AgentApiError. The status is the conventional HTTP one for the mapped code (the real
 * HTTP status was 200); the peer's message is kept, the numeric code is appended for diagnosis.
 */
export function errorFromRpc(error: unknown): AgentApiError {
  const record = isRecord(error) ? error : {};
  const numeric = typeof record.code === "number" ? record.code : -32603;
  const [code, status] = RPC_CODES[numeric] ?? ["internal_error", 500];
  const message = typeof record.message === "string" && record.message !== "" ? record.message : "The peer reported an error.";
  return new AgentApiError(code, `${message} (JSON-RPC ${numeric})`, status);
}
/** A non-2xx HTTP answer: 401 unauthorized, 403 not_granted, 404 not_found, 413/415 and 4xx invalid_request, 5xx and 429 unavailable. */
export function errorFromStatus(status: number): AgentApiError {
  const [code, text]: [string, string] =
    status === 401 ? ["unauthorized", "The peer refused the access key."]
    : status === 403 ? ["not_granted", "The access key is not granted for this Agent."]
    : status === 404 ? ["not_found", "The A2A endpoint was not found."]
    : status === 413 ? ["payload_too_large", "The message is too large for the peer."]
    : status === 415 ? ["unsupported_media_type", "The peer does not accept this content type."]
    : status === 429 || status >= 500 ? ["unavailable", `The peer answered ${status}.`]
    : ["invalid_request", `The peer answered ${status}.`];
  return new AgentApiError(code, text, status);
}

// ---------------------------------------------------------------- events

export interface ProjectedEvent { event: RunEvent }

/** One pending decision of an AUTH_REQUIRED status message, as the peer's owner must decide it. Never a confirmation code. */
export interface A2aPendingApproval { kind: "mcp_tool" | "personal_action"; tool: string; serverId: string; level: "write" | "high"; argsSummary: string; reason?: "destructive" | "external_send" }

/** The `approval_required` data part of an AUTH_REQUIRED message: the pending decisions, bounded and whitelisted. */
export function approvalsOfParts(parts: readonly A2aPart[] | undefined): A2aPendingApproval[] {
  const data = dataOfParts(parts);
  if (data.kind !== "approval_required" || !Array.isArray(data.approvals)) return [];
  const out: A2aPendingApproval[] = [];
  for (const raw of data.approvals.slice(0, 32)) {
    if (!isRecord(raw)) continue;
    const kind = raw.kind === "mcp_tool" || raw.kind === "personal_action" ? raw.kind : null;
    const tool = typeof raw.tool === "string" ? raw.tool.slice(0, 200) : "";
    const serverId = typeof raw.serverId === "string" ? raw.serverId.slice(0, 200) : "";
    if (kind === null || tool === "" || serverId === "") continue;
    const level = raw.level === "high" ? "high" : "write";
    const argsSummary = typeof raw.argsSummary === "string" ? raw.argsSummary.slice(0, 2_000) : "";
    const reason = raw.reason === "destructive" || raw.reason === "external_send" ? raw.reason : undefined;
    out.push({ kind, tool, serverId, level, argsSummary, ...(reason === undefined ? {} : { reason }) });
  }
  return out;
}

/**
 * Turns task snapshots and stream frames into neutral run events, de-duplicating against everything it has already
 * produced, so feeding it the same snapshot again (or a re-subscribed stream) adds nothing. Order within one feed:
 * status, committed bodies, terminal. Bodies are artifacts, a direct agent message, or (completed task without any
 * artifact) the status message or the last agent message of the history; the history is otherwise not read, because
 * peers (VoxLoom's SDK-based server included) also file stage and question messages there. Only committed bodies are produced (an `append` artifact chunk is held back until
 * its last chunk). `done` becomes true after the terminal event.
 */
export function createProjector() {
  let lastState: string | null = null;
  let done = false;
  let resultOutputId: string | undefined;
  const seenMessages = new Set<string>();
  const anonymous = new Set<string>(); // messages without an id: de-duplicated only while the state is unchanged
  const committed = new Map<string, string>();
  const pending = new Map<string, string>();

  const claim = (message: A2aMessage, state: string): boolean => {
    if (typeof message.messageId === "string" && message.messageId !== "") {
      if (seenMessages.has(message.messageId)) return false;
      seenMessages.add(message.messageId);
      return true;
    }
    const key = `${state}\u0000${textOfParts(message.parts)}`;
    if (anonymous.has(key)) return false;
    anonymous.add(key);
    return true;
  };
  const commit = (outputId: string, text: string, progress: boolean): RunEvent[] => {
    if (text.trim() === "" || committed.get(outputId) === text) return [];
    committed.set(outputId, text);
    if (!progress) resultOutputId = outputId;
    return [{ kind: "body.commit", outputId, text, ...(progress ? { purpose: "progress" } : {}) }];
  };

  function status(raw: A2aTask["status"]): RunEvent[] {
    if (done || raw === undefined) return [];
    const state = stateName(raw.state);
    if (state === "TASK_STATE_UNSPECIFIED") return [];
    const out: RunEvent[] = [];
    const changed = state !== lastState;
    if (changed) { anonymous.clear(); lastState = state; }
    const message = raw.message;
    if (!isTerminalState(state)) {
      if (changed) out.push({ kind: "status", code: runStatusOf(state) });
      if (message !== undefined && claim(message, state)) {
        const text = textOfParts(message.parts);
        const data = dataOfParts(message.parts);
        if (state === "TASK_STATE_INPUT_REQUIRED") { if (text !== "") out.push({ kind: "question", text }); }
        else if (state === "TASK_STATE_AUTH_REQUIRED") {
          const approvals = approvalsOfParts(message.parts);
          if (text !== "" || approvals.length > 0) out.push({ kind: "status", code: "waiting_for_approval", ...(text === "" ? {} : { text }), ...(approvals.length === 0 ? {} : { approvals }) });
        }
        else if (state === "TASK_STATE_WORKING" || state === "TASK_STATE_SUBMITTED") {
          if (typeof data.stage === "string") out.push({ kind: "stage", code: data.stage });
          else out.push(...commit(typeof message.messageId === "string" && message.messageId !== "" ? message.messageId : `progress-${seenMessages.size + anonymous.size}`, text, true));
        }
      }
      return out;
    }
    // Terminal: a completed task whose only answer is the status message still has an answer.
    const data = dataOfParts(message?.parts);
    if (state === "TASK_STATE_COMPLETED" && message !== undefined && resultOutputId === undefined && claim(message, state)) {
      out.push(...commit(typeof message.messageId === "string" && message.messageId !== "" ? message.messageId : "result", textOfParts(message.parts), false));
    }
    const code = state === "TASK_STATE_COMPLETED" ? "completed" : state === "TASK_STATE_CANCELED" ? "cancelled" : state === "TASK_STATE_REJECTED" ? "not_started" : "failed";
    const reason = typeof data.reason === "string" && data.reason !== "" ? data.reason : undefined;
    out.push({ kind: "terminal", code, ...(reason === undefined ? {} : { reasonCode: reason }), ...(code === "completed" && resultOutputId !== undefined ? { resultOutputId } : {}) });
    done = true;
    return out;
  }

  function artifact(item: A2aArtifact, options: { append?: boolean; lastChunk?: boolean } = {}): RunEvent[] {
    if (done) return [];
    const id = typeof item.artifactId === "string" && item.artifactId !== "" ? item.artifactId : `artifact-${committed.size + pending.size}`;
    const acc = (options.append === true ? (pending.get(id) ?? "") : "") + textOfParts(item.parts);
    if (options.lastChunk === false) { pending.set(id, acc); return []; }
    pending.delete(id);
    return commit(id, acc, false);
  }

  function message(item: A2aMessage): RunEvent[] {
    if (done || !isAgentRole(item.role) || !claim(item, "message")) return [];
    return commit(typeof item.messageId === "string" && item.messageId !== "" ? item.messageId : `message-${seenMessages.size + anonymous.size}`, textOfParts(item.parts), false);
  }

  function task(snapshot: A2aTask): RunEvent[] {
    if (done) return [];
    const state = stateName(snapshot.status?.state);
    const out: RunEvent[] = [];
    if (!isTerminalState(state)) out.push(...status(snapshot.status));
    for (const item of snapshot.artifacts ?? []) out.push(...artifact(item));
    if (state === "TASK_STATE_COMPLETED" && snapshot.status?.message === undefined && resultOutputId === undefined && out.every(event => event.kind !== "body.commit")) {
      // A peer that answers only in the history: its last agent message is the answer (never a stage or working progress note).
      const last = [...(snapshot.history ?? [])].reverse().find(item => {
        if (!isAgentRole(item.role) || textOfParts(item.parts) === "") return false;
        const data = dataOfParts(item.parts);
        return data.stage === undefined && data.kind !== "progress";
      });
      if (last !== undefined) out.push(...message(last));
    }
    if (isTerminalState(state)) out.push(...status(snapshot.status));
    return out;
  }

  /** One `result` of a stream (or a bare task / message). Unknown shapes produce nothing. */
  function frame(result: unknown): RunEvent[] {
    if (!isRecord(result)) return [];
    if (isRecord(result.statusUpdate)) return status(result.statusUpdate.status as A2aTask["status"]);
    if (isRecord(result.artifactUpdate)) {
      const update = result.artifactUpdate;
      return isRecord(update.artifact) ? artifact(update.artifact as A2aArtifact, { append: update.append === true, lastChunk: update.lastChunk === false ? false : true }) : [];
    }
    if (isRecord(result.task)) return task(result.task as unknown as A2aTask);
    if (isRecord(result.message)) return message(result.message as A2aMessage);
    if (typeof result.id === "string" && isRecord(result.status)) return task(result as unknown as A2aTask);
    return [];
  }

  return { task, frame, get done() { return done; } };
}
