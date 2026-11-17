/**
 * Run activity (`capabilities.activity`): what a run did, for the person who owns it. A projection of two owner-only
 * records the host already keeps: the step trace (the model's thinking, its tool calls and their outcomes) and the
 * collaboration store (the calls the run made to other Agents).
 *
 * Pure and bounded. Only the kinds listed here leave; every other trace step (host bookkeeping, dispatch, usage) is
 * dropped, and no step's `detail` is passed through as it is. Text was masked when the trace was written.
 */
import type { PersonalCollaborationDetail, PersonalMessagePart } from "../../accounts/personal-tools/http-contract.ts";
import type { TraceStep } from "../../trace/run-trace.ts";
import { AGENT_API_ACTIVITY } from "./contract.ts";

export type ActivityToolPhase = typeof AGENT_API_ACTIVITY.toolPhases[number];
export type ActivityNoticeCode = typeof AGENT_API_ACTIVITY.noticeCodes[number];
export type ActivityItem =
  | { seq: number; at: number; kind: "thinking"; text: string }
  | { seq: number; at: number; kind: "tool"; phase: ActivityToolPhase; name: string; callId?: string; input?: string; summary?: string; output?: string; errorCode?: string }
  | { seq: number; at: number; kind: "notice"; code: ActivityNoticeCode };

export interface ActivityAgentCall {
  callId: string;
  agent: { ownerAccountId: string; agentId: string; name: string | null };
  /** The callee is a remote (A2A) Agent; it has no run on this server. */
  remote: boolean;
  state: string;
  detached: boolean;
  /** The callee's own run, readable with the same routes when it belongs to the caller; null for a remote Agent or before it started. */
  childRunId: string | null;
  createdAt: number;
  updatedAt: number;
  reason: string | null;
  /** What the run asked the other Agent, what it answered and what it asked back, as text. */
  request: string;
  result: string | null;
  question: string | null;
}

const { textMaxChars, previewMaxChars, summaryMaxChars, nameMaxChars } = AGENT_API_ACTIVITY;

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}
const str = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;
/** A value as one bounded line of text: strings as they are, anything else as JSON. */
function preview(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") return cut(value, previewMaxChars);
  try {
    const text = JSON.stringify(value);
    return text === undefined || text === "{}" || text === "[]" ? undefined : cut(text, previewMaxChars);
  } catch { return undefined; }
}
/** The model's tool call id is the last segment of the Runtime's request id (`native:<run>:<turn>:<index>:<call id>`). */
function callIdOf(detail: Record<string, unknown>): string | undefined {
  const own = str(detail.call_id);
  if (own !== undefined) return cut(own, nameMaxChars);
  const request = str(detail.request_id);
  if (request === undefined) return undefined;
  const last = request.slice(request.lastIndexOf(":") + 1);
  return last === "" ? undefined : cut(last, nameMaxChars);
}
const toolName = (detail: Record<string, unknown>): string => cut(str(detail.projected_tool_name) ?? str(detail.tool_id) ?? str(detail.name) ?? "tool", nameMaxChars);

const TOOL_PHASES: Record<string, ActivityToolPhase> = {
  "tool.completed": "completed", "tool.failed": "failed", "tool.cancelled": "cancelled", "tool.waiting_approval": "waiting_approval",
};

/** One trace step as an activity item, or null for a step that is not part of what the person sees. */
export function activityItemOf(step: TraceStep): ActivityItem | null {
  const detail = (step.detail ?? {}) as Record<string, unknown>;
  const base = { seq: step.seq, at: step.at };
  if (step.kind === "model.reasoning") {
    const text = str(detail.text)?.trim();
    return text === undefined || text === "" ? null : { ...base, kind: "thinking", text: cut(text, textMaxChars) };
  }
  if (step.kind === "model.tool.request.completed") {
    const callId = callIdOf(detail), input = preview(detail.arguments);
    return { ...base, kind: "tool", phase: "called", name: toolName({ name: detail.name }), ...(callId === undefined ? {} : { callId }), ...(input === undefined ? {} : { input }) };
  }
  const phase = TOOL_PHASES[step.kind];
  if (phase !== undefined) {
    const callId = callIdOf(detail), summary = str(detail.summary), output = preview(detail.output), errorCode = str(detail.error_code);
    return {
      ...base, kind: "tool", phase, name: toolName(detail), ...(callId === undefined ? {} : { callId }),
      ...(summary === undefined ? {} : { summary: cut(summary, summaryMaxChars) }), ...(output === undefined ? {} : { output }),
      ...(errorCode === undefined ? {} : { errorCode: cut(errorCode, nameMaxChars) }),
    };
  }
  if (step.kind === "model.failover") return { ...base, kind: "notice", code: "model_failover" };
  if (step.kind === "model.request.attempt.failed") return { ...base, kind: "notice", code: "model_retry" };
  return null;
}

export function activityItems(steps: readonly TraceStep[]): ActivityItem[] {
  return steps.flatMap(step => { const item = activityItemOf(step); return item === null ? [] : [item]; });
}

const textOf = (parts: readonly PersonalMessagePart[]): string => parts.flatMap(part => part.kind === "text" ? [part.text] : []).join("\n").trim();

/** The calls this run made to other Agents, oldest first, at most `agentCallsMax`. Calls that reached this run from its own caller are not listed. */
export function activityAgentCalls(detail: Pick<PersonalCollaborationDetail, "calls" | "messages">, nameOf: (ref: { ownerAccountId: string; agentId: string }) => string | null): ActivityAgentCall[] {
  return detail.calls.filter(call => call.direction === "child").sort((a, b) => a.createdAt - b.createdAt).slice(0, AGENT_API_ACTIVITY.agentCallsMax).map(call => {
    const messages = detail.messages.filter(message => message.callId === call.callId);
    const request = messages.find(message => message.direction === "to_child" && message.purpose === "request");
    const last = (purpose: string): string | undefined => { const found = messages.filter(message => message.direction === "from_child" && message.purpose === purpose).at(-1); return found === undefined ? undefined : textOf(found.parts); };
    const result = last("result"), question = call.state === "input_required" ? last("question") : undefined;
    const agent = { ownerAccountId: call.targetOwnerAccountId, agentId: call.targetAgentId };
    const name = nameOf(agent);
    return {
      callId: call.callId, agent: { ...agent, name: name === null ? null : cut(name, nameMaxChars) }, remote: call.childKind === "a2a", state: call.state, detached: call.detached === true,
      childRunId: call.childKind === "personal" ? call.counterpartRequestId : null, createdAt: call.createdAt, updatedAt: call.updatedAt,
      reason: call.reason === null ? null : cut(call.reason, summaryMaxChars),
      request: cut(request === undefined ? "" : textOf(request.parts), previewMaxChars),
      result: result === undefined || result === "" ? null : cut(result, previewMaxChars),
      question: question === undefined || question === "" ? null : cut(question, previewMaxChars),
    };
  });
}
