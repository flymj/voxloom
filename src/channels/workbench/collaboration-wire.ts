/**
 * Wire shapes of the Workbench's collaboration surface: peer cards where a person chooses whom to talk to, the activity a
 * lead's helper calls leave in a conversation, and a room's default addressee. Type-only; the browser client imports them.
 */
import type { AgentCallState } from "../../accounts/personal-tools/agent-call-protocol.ts";
import type { AgentGrantRef } from "../../accounts/store.ts";

/** What a list or menu shows of an Agent: owner-written profile text and, when there is one, the observed record line. */
export interface WorkbenchCardCompact {
  specialty: string;
  tagline: string;
  strengths: string[];
  whenToCall: string;
  notFor: string;
  /** The same one-liner a lead sees in agent_call.list; absent when the Agent has no recent delegated work. */
  record?: string;
}

/** `GET /agents/:ref/card`. Never contains instructions, URLs, tokens or paths. */
export interface WorkbenchCardFull {
  agentId: string;
  name: string;
  ownerDisplayName: string;
  /** The viewer owns this Agent (the card may then point to the Console Agent page). */
  isOwner: boolean;
  /** False when the owner wrote none of the profile text: the dialog says so instead of showing empty fields. */
  profileFilled: boolean;
  specialty: string;
  tagline: string;
  intro: string;
  strengths: string[];
  whenToCall: string;
  notFor: string;
  examples: string[];
  skills: string[];
  knowledge: string[];
  tools: string[];
  maxTaskRuntimeSeconds: number | null;
  record?: { windowDays: 30; handled: number; completed: number; failed: number; medianSeconds: number | null; lastActiveAt: string | null };
  recordLine?: string;
}

/** Room entries carry the compact card of each Agent member, keyed by the member's actor id (`<owner>:<encoded agentId>`). */
export type WorkbenchRoomCards = Record<string, WorkbenchCardCompact>;

export type WorkbenchDefaultAgentRef = AgentGrantRef | null;

/** One helper call a lead made on behalf of the viewer, as `GET /conversations/:cid/activity` lists it. */
export interface WorkbenchActivityCall {
  callId: string;
  /** The lead's task (request id): the same id stored messages carry as `requestId`. */
  taskId: string;
  targetName: string;
  /** Set only when the helper belongs to another account than the viewer. */
  targetOwnerName: string | null;
  /** The helper is one of the viewer's own Agents, consulted by a shared Agent with the viewer's consent. */
  own?: true;
  state: AgentCallState;
  /** At most 200 characters of the message the lead sent. */
  brief: string;
  /** At most 300 characters; only when the call completed. */
  result?: string;
  detached: boolean;
  startedAt: number;
  settledAt: number | null;
  canCancel: boolean;
}

export interface WorkbenchActivity {
  calls: WorkbenchActivityCall[];
}

export const ACTIVITY_LIMITS = { calls: 50, brief: 200, result: 300 } as const;
