/**
 * Parent-side coordinator of agent_call: resolves targets inside the caller's permitted set, enforces the call-graph
 * limits (depth, fan-out, chain size, no cycles), de-duplicates by the model's tool call id, starts the child as an
 * ordinary personal task of the same initiator and turns the child's question / final state into the calling tool's
 * result. Durable state lives in the collaboration store; only the wake-up of blocked waits is in memory.
 * Every thrown error is an AgentCallError with a fixed code: no ids or causes ever reach the model.
 */
import { featureEnabled } from "../../config/features.ts";
import { randomUUID } from "node:crypto";
import { DEFAULT_AGENT_CALL_LIMITS, effectiveCallLimits } from "./agent-call-limits.ts";
import { AGENT_ARTIFACT_LIMITS } from "./agent-artifact-protocol.ts";
import {
  AGENT_CALL_FIND_LIMIT_DEFAULT, AGENT_CALL_LIMITS, AGENT_CALL_LIST_BUDGET_BYTES, AgentCallError, agentCallArgsSchemas, agentCallDescribeResultSchema,
  agentCallFindResultSchema, agentCallListResultSchema, agentCallStatusSchema, isTerminalCallState,
  type AgentCallErrorCode, type AgentCallExecutionPort, type AgentCallOperation, type AgentCallState, type AgentCallStatus,
} from "./agent-call-protocol.ts";
import type { ArtifactGrantSource, ArtifactRecord } from "./artifact-store.ts";
import type { TeamRole, TeamSnapshot } from "./team-snapshot.ts";
import { memberOf } from "./team-snapshot.ts";
import type { ChildDelegation, DelegatedSurface } from "./delegated-surface.ts";
import { peerCardOf, type AgentPeerCard } from "../agent-capability.ts";
import { AgentRecordReader, agentRecordLine } from "./agent-record.ts";
import { rankPeers } from "../agent-peer-rank.ts";
import { PersonalCollaborationError, type AgentCallRecord, type MessagePart, type PersonalCollaborationStore } from "./collaboration-store.ts";

export interface CallableAgent {
  ownerAccountId: string; agentId: string; revision: number; name: string; summary: string;
  /** Target's single-run time limit; null means unlimited. */
  maxTaskRuntimeSeconds: number | null;
  /** Absent means "local" (a personal Agent run as a child task). */
  kind?: "local" | "a2a"; a2aCardUrl?: string | null; a2aAuth?: "none" | "bearer";
  /** Team role view (design 2026-10-08 §2.2): present only for a coordinator's team members; shown by agent_call.list. */
  role?: string; whenToCall?: string; expectedOutputs?: string; suggestedWaitSeconds?: number | null;
  /** The peer card as this caller may see it, built on demand (it can read the Agent's definition); absent: a card from the directory row alone. */
  card?: () => AgentPeerCard;
  /** Set only on a delegated surface, for a peer that must run under its owner's shared account; absent means the initiator's own personal task. */
  delegation?: ChildDelegation;
}
/** Outbound side for remote (A2A) Agents. Implementations record every state change in the store and call back through `wake`. */
export interface RemoteAgentCalls {
  start(input: { userId: string; callId: string; target: { ownerAccountId: string; agentId: string; cardUrl: string; auth: "none" | "bearer" }; message: string; deadlineAt: number | null;
    attachments?: RemoteAttachment[] }): Promise<void>;
  sendInput(callId: string, message: string, attachments?: RemoteAttachment[]): Promise<void>;
  cancel(callId: string): Promise<void>;
}
/** Revisions forwarded to a remote Agent as message parts: text/json inline, a file as a download link or (no public origin) inline bytes. */
export type RemoteAttachment = { kind: "text"; name: string; text: string } | { kind: "json"; name: string; data: Record<string, unknown> }
  | { kind: "url"; name: string; mediaType: string; url: string } | { kind: "file"; name: string; mediaType: string; bytes: Uint8Array };
/** How long a download link handed to a remote peer stays valid. */
const OUTBOUND_LINK_TTL_MS = 3_600_000;
/** Upper bound of the content forwarded to one remote Agent per message (each revision is already <= 64 KiB). */
const ATTACHMENT_MAX_BYTES = 512 * 1024;
type AgentKey = { ownerAccountId: string; agentId: string };
const keyOf = (agent: AgentKey): string => `${agent.ownerAccountId}/${agent.agentId}`;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** Margin kept between the end of a blocking wait and the parent's own deadline. */
const DEADLINE_MARGIN_MS = 5_000;
/** How long cancel waits for the child to confirm before the cancellation is recorded as authoritative. */
const CANCEL_CONFIRM_MS = 2_000;
const EARLY_EVENTS_MAX = 64;
const CHILD_REPLY_MAX_CHARS = 4_000;

/** The artifact store as the coordinator needs it: read permission, names for the child's input, grants, and what a child published. */
export interface AgentCallArtifacts {
  describe(requestId: string, revisionId: string): ArtifactRecord | null;
  grant(revisionId: string, granteeRequestId: string, source: ArtifactGrantSource, callId: string | null, now: number): void;
  listByProducer(requestId: string): ArtifactRecord[];
  revokeGrant(revisionId: string, granteeRequestId: string, now: number): number;
  listHandedTo(granteeRequestId: string, callId: string): ArtifactRecord[];
  canRead(requestId: string, revisionId: string): boolean;
  readText(requestId: string, revisionId: string): { record: ArtifactRecord; text: string };
  readJson(requestId: string, revisionId: string): { record: ArtifactRecord; data: Record<string, unknown> };
  readBytes(requestId: string, revisionId: string): { record: ArtifactRecord; bytes: Uint8Array };
}
/** Where files for remote Agents come from: a public origin serves download links; without one the bytes travel inline. */
export interface AgentCallOutboundFiles {
  publicOrigin: string | null;
  /** Issues a one-revision download token bound to this call. */
  issueLink(revisionId: string, callId: string, now: number): string;
}

export interface AgentCallCoordinatorOptions {
  store: PersonalCollaborationStore;
  /** `parent` carries the calling Agent plus the task's frozen team and role, so the team can narrow the set; a function that ignores them is fine. */
  callableAgents: (userId: string, parent: AgentCallParentIdentity) => CallableAgent[];
  /** The administrator's global limits (settings `agentCallLimits`), read on every call so a settings change applies at once. Absent: the defaults. */
  globalLimits?: () => { maxChildrenPerTask: number; maxDepth: number };
  startChild(input: { userId: string; parent: AgentCallParentIdentity & { requestId: string; deadlineAt: number | null }; callId: string; target: AgentKey; message: string;
    /** Pre-assigned id the child task must be admitted under (so input grants exist before it runs). */ requestId: string }): Promise<{ childRequestId: string }>;
  replyChild(userId: string, childRequestId: string, message: string): Promise<void>;
  cancelChild(userId: string, childRequestId: string): Promise<void>;
  remote?: RemoteAgentCalls;
  artifacts?: AgentCallArtifacts;
  outboundFiles?: AgentCallOutboundFiles;
  now?: () => number;
}
/**
 * Who is calling and under which team: the identity every directory decision is made from. `role` is null exactly when `team` is.
 * `surface` is set when the caller runs under a delegation (a room or a group-shared Agent): the directory then narrows to what the
 * initiator could reach on that surface and the caller's team never applies.
 */
export interface AgentCallParentIdentity { agent: AgentKey; team: TeamSnapshot | null; role: TeamRole | null; surface?: DelegatedSurface }
export interface AgentCallParent extends AgentCallParentIdentity {
  /** A restricted ingress cannot be delegated to a peer that cannot attest the same policy. */
  allowRemote?: boolean;
  /** The initiating account: the requester behind a delegated run, otherwise the task's own account. Records and the directory are keyed by it. */
  userId: string; requestId: string;
  deadlineAt: () => number | null; runRound: () => number; isLive: () => boolean;
}
/** The member entry of the frozen team that this directory row stands for, when the row's current revision no longer matches it. */
function changedMember(team: TeamSnapshot | null, agent: CallableAgent): boolean {
  const member = team === null ? undefined : memberOf(team, agent);
  return member !== undefined && member.agentRevision !== agent.revision;
}
type EarlyEvent = { kind: "question"; question: string } | { kind: "final"; final: "completed" | "failed" | "cancelled"; resultText: string | null; reason: string | null };

/** The child's input is plain text: structured data is rendered as one fenced JSON block after the message. */
function renderInput(message: string, data: Record<string, unknown> | undefined): string {
  return data === undefined ? message : `${message}\n\n结构化数据（JSON）：\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

const clip = (text: string, max: number): string => { const points = Array.from(text); return points.length <= max ? text : points.slice(0, max).join(""); };
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const fail = (code: AgentCallErrorCode): never => { throw new AgentCallError(code); };
// "unknown" is settled too: the outcome of that submission will not change by waiting, and it is never resent.
const settled = (state: AgentCallState): boolean => isTerminalCallState(state) || state === "input_required" || state === "auth_required" || state === "unknown";

export class AgentCallCoordinator {
  readonly #o: AgentCallCoordinatorOptions;
  readonly #now: () => number;
  readonly #records: AgentRecordReader;
  readonly #wakers = new Map<string, Set<() => void>>();
  /** Child events that arrived before their call row was bound to the child (a child that ends within its own admission). */
  readonly #early = new Map<string, EarlyEvent>();
  #starting = 0;

  constructor(options: AgentCallCoordinatorOptions) {
    this.#o = options; this.#now = options.now ?? Date.now;
    this.#records = new AgentRecordReader({ targetOutcomes: (targets, since) => options.store.targetOutcomes(targets, since) }, { now: this.#now });
  }

  port(parent: AgentCallParent): AgentCallExecutionPort {
    return {
      invoke: async (operation, args, context) => {
        try { return await this.#invoke(parent, operation, args, context) as Record<string, unknown>; }
        catch (error) {
          if (error instanceof AgentCallError) throw error;
          throw new AgentCallError("agent_call_failed");
        }
      },
    };
  }

  async #invoke(parent: AgentCallParent, operation: AgentCallOperation, rawArgs: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null }): Promise<unknown> {
    if (context.signal.aborted) fail("agent_call_cancelled");
    const schema = agentCallArgsSchemas[operation];
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) return fail("agent_call_invalid_input");
    const args = parsed.data as Record<string, any>;
    switch (operation) {
      case "list": return this.#list(parent);
      case "find": return this.#find(parent, args.query, args.limit ?? AGENT_CALL_FIND_LIMIT_DEFAULT);
      case "describe": return this.#describe(parent, args.target);
      case "call": case "submit": {
        if (!parent.isLive()) fail("agent_call_unavailable");
        const record = await this.#create(parent, args.target, args.message, context.toolCallId, args.data, args.artifacts);
        if (operation === "submit" || isTerminalCallState(record.state)) return this.#status(record);
        return await this.#wait(parent, record, args.wait_seconds, context.signal);
      }
      case "wait": return await this.#wait(parent, this.#own(parent, args.call_id), args.wait_seconds, context.signal);
      case "get": return this.#status(this.#own(parent, args.call_id));
      case "send_input": {
        if (!parent.isLive()) fail("agent_call_unavailable");
        const record = this.#own(parent, args.call_id);
        const remote = record.childKind === "a2a";
        if (remote && parent.allowRemote === false) fail("agent_call_not_permitted");
        if (record.state !== "input_required" || (remote ? record.remoteTaskId === null : record.childRequestId === null)) fail("agent_call_not_waiting");
        const revisions = this.#handOver(parent, args.artifacts, remote);
        const text = renderInput(args.message, args.data) + (remote ? "" : this.#artifactLines(parent, revisions));
        const attachments = remote ? this.#attachments(parent, revisions, record.callId) : [];
        // A task accepts at most this many characters per answer; refuse before the call changes state.
        if (Array.from(text).length > CHILD_REPLY_MAX_CHARS) fail("agent_call_invalid_input");
        const now = this.#now();
        this.#guard(() => {
          this.#o.store.appendMessage({ callId: record.callId, userId: parent.userId, direction: "to_child", purpose: "reply", text: text + this.#outboundLines(revisions, attachments), parts: this.#outboundParts(parent, args.message, args.data, revisions), now });
          this.#o.store.transition(record.callId, "running", { now });
        });
        try {
          // The child is already bound, so its grants exist before the answer is delivered.
          this.#grantInput(revisions, record.childRequestId, record.callId);
          if (remote) await (this.#o.remote ?? fail("agent_call_target_unavailable")).sendInput(record.callId, text, attachments);
          else await this.#o.replyChild(parent.userId, record.childRequestId!, text);
        }
        catch {
          // The child cannot take the answer (it ended or was revoked meanwhile): the call is over rather than silently stuck.
          this.#finishCall(record.callId, "failed", null, "child_reply_failed");
          return this.#status(this.#own(parent, args.call_id));
        }
        return await this.#wait(parent, this.#own(parent, args.call_id), args.wait_seconds, context.signal);
      }
      case "cancel": return await this.#cancel(parent, this.#own(parent, args.call_id));
    }
  }

  // ------------------------------------------------------------------ discovery

  /** Targets the caller may call, minus itself and members whose configuration changed since the task started (the call itself says why). */
  #listable(parent: AgentCallParent): CallableAgent[] {
    const self = keyOf(parent.agent);
    return this.#callable(parent).filter(agent => keyOf(agent) !== self && !changedMember(parent.team, agent));
  }

  /** The cards of `agents`, each with its observed record when it is a local Agent that handled delegated work recently. */
  #cardsOf(agents: readonly CallableAgent[]): AgentPeerCard[] {
    const cards = agents.map(agent => this.#profileCardOf(agent));
    const local = cards.flatMap((card, index) => card.kind === "local" ? [index] : []);
    const records = this.#records.recordsOf(local.map(index => ({ ownerAccountId: cards[index]!.ownerAccountId, agentId: cards[index]!.agentId })));
    local.forEach((index, at) => { const record = records[at]; if (record !== null && record !== undefined) cards[index] = { ...cards[index]!, record }; });
    return cards;
  }
  #cardOf(agent: CallableAgent): AgentPeerCard { return this.#cardsOf([agent])[0]!; }

  #profileCardOf(agent: CallableAgent): AgentPeerCard {
    try { const card = agent.card?.(); if (card !== undefined) return card; } catch { /* the directory row below still describes it */ }
    return peerCardOf({ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId, name: agent.name, kind: agent.kind ?? "local", serviceProfile: { intro: agent.summary },
      maxTaskRuntimeSeconds: agent.maxTaskRuntimeSeconds }, { ownerDisplayName: "", viewer: "other" });
  }

  #teamFields(agent: CallableAgent) {
    return { ...(agent.role === undefined ? {} : { role: agent.role.slice(0, 60) }), ...(agent.expectedOutputs ? { expected_outputs: agent.expectedOutputs.slice(0, 1000) } : {}),
      ...(agent.suggestedWaitSeconds ? { suggested_wait_seconds: agent.suggestedWaitSeconds } : {}) };
  }
  #plainView(agent: CallableAgent) {
    return { agent_id: agent.agentId, owner_account_id: agent.ownerAccountId, name: agent.name.slice(0, 400), summary: agent.summary.slice(0, 400), max_task_runtime_seconds: agent.maxTaskRuntimeSeconds,
      ...(agent.role === undefined ? {} : { role: agent.role.slice(0, 60) }), ...(agent.whenToCall ? { when_to_call: agent.whenToCall.slice(0, 1000) } : {}),
      ...(agent.expectedOutputs ? { expected_outputs: agent.expectedOutputs.slice(0, 1000) } : {}), ...(agent.suggestedWaitSeconds ? { suggested_wait_seconds: agent.suggestedWaitSeconds } : {}) };
  }
  /** The plain view plus the owner-written card fields; a team's own `when_to_call` for the member stays in place of the owner's. */
  #richView(agent: CallableAgent, card: AgentPeerCard, withRecord = true) {
    const whenToCall = agent.whenToCall ? undefined : clip(card.whenToCall, 200);
    return { ...this.#plainView(agent), ...(card.strengths.length === 0 ? {} : { strengths: card.strengths }),
      ...(whenToCall ? { when_to_call: whenToCall } : {}), ...(card.notFor === "" ? {} : { not_for: clip(card.notFor, 200) }),
      ...(withRecord && card.record !== undefined ? { record: agentRecordLine(card.record) } : {}) };
  }

  /**
   * Every callable target, with the card fields when they fit. A result must stay under what the Runtime accepts, so an
   * oversized list first drops the record lines, then falls back to the plain rows, and then drops trailing targets (reported as
   * `omitted`; find reaches them).
   */
  #list(parent: AgentCallParent): unknown {
    const agents = this.#listable(parent);
    const cards = this.#cardsOf(agents);
    // Room for the wrapper and the `omitted` counter.
    const budget = AGENT_CALL_LIST_BUDGET_BYTES - 64;
    let targets: unknown[] = agents.map((agent, index) => this.#richView(agent, cards[index]!));
    if (jsonBytes(targets) > budget) targets = agents.map((agent, index) => this.#richView(agent, cards[index]!, false));
    if (jsonBytes(targets) > budget) targets = agents.map(agent => this.#plainView(agent));
    let omitted = 0;
    if (jsonBytes(targets) > budget) {
      let used = 0, kept = 0;
      for (const item of targets) {
        used += jsonBytes(item) + 1;
        if (used > budget) break;
        kept += 1;
      }
      omitted = targets.length - kept;
      targets = targets.slice(0, kept);
    }
    const result = agentCallListResultSchema.safeParse({ targets, ...(omitted === 0 ? {} : { omitted }) });
    return result.success ? result.data : fail("agent_call_failed");
  }

  /** Lexical ranking over the same set `list` shows; deterministic, no model call. */
  #find(parent: AgentCallParent, query: string, limit: number): unknown {
    const listable = this.#listable(parent);
    const cards = this.#cardsOf(listable).map((card, index) => ({ ...card, agent: listable[index]! }));
    const matches = rankPeers(query, cards, limit);
    const view = (withRecord: boolean) => matches.map(match => ({ ...this.#richView(match.card.agent, match.card, withRecord), score: match.score, matched: match.matched }));
    // At most eight rows, so the plain rows always fit.
    const budget = AGENT_CALL_LIST_BUDGET_BYTES - 64;
    let targets = view(true);
    if (jsonBytes(targets) > budget) targets = view(false);
    if (jsonBytes(targets) > budget) targets = matches.map(match => ({ ...this.#plainView(match.card.agent), score: match.score, matched: match.matched }));
    const result = agentCallFindResultSchema.safeParse({ targets });
    return result.success ? result.data : fail("agent_call_failed");
  }

  /** The full card of one target the caller could call; anything else fails exactly as `call` would. */
  #describe(parent: AgentCallParent, targetArg: { agent_id: string; owner_account_id?: string }): unknown {
    const agent = this.#resolveTarget(parent, targetArg);
    const card = this.#cardOf(agent);
    const result = agentCallDescribeResultSchema.safeParse({
      agent_id: agent.agentId, owner_account_id: agent.ownerAccountId, name: agent.name.slice(0, 400), owner_name: card.ownerDisplayName.slice(0, 400), kind: card.kind,
      specialty: card.specialty, tagline: card.tagline, intro: card.intro, strengths: card.strengths, when_to_call: card.whenToCall, not_for: card.notFor, examples: card.examples,
      skills: card.skills, knowledge: card.knowledge, tools: card.tools, max_task_runtime_seconds: agent.maxTaskRuntimeSeconds,
      ...(card.record === undefined ? {} : { record: card.record }),
      ...this.#teamFields(agent), ...(agent.whenToCall ? { team_when_to_call: agent.whenToCall.slice(0, 1000) } : {}),
    });
    return result.success ? result.data : fail("agent_call_failed");
  }

  // ------------------------------------------------------------------ call / dedup / limits

  async #create(parent: AgentCallParent, targetArg: { agent_id: string; owner_account_id?: string }, rawMessage: string, toolCallId: string,
    data: Record<string, unknown> | undefined, artifactArgs: string[] | undefined): Promise<AgentCallRecord> {
    const agent = this.#resolveTarget(parent, targetArg);
    // Handing over is checked before any state is created. External Agents get text/json revisions as message parts and
    // files as a link or inline bytes; links are issued only once the call exists (they are bound to its id).
    const revisions = this.#handOver(parent, artifactArgs, agent.kind === "a2a");
    const message = renderInput(rawMessage, data) + (agent.kind === "a2a" ? "" : this.#artifactLines(parent, revisions));
    if (agent.kind === "a2a") this.#attachments(parent, revisions, null);
    let attachments: RemoteAttachment[] = [];
    const target: AgentKey = { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId };
    const remote = agent.kind === "a2a";
    if (remote && (this.#o.remote === undefined || !agent.a2aCardUrl)) fail("agent_call_target_unavailable");
    const store = this.#o.store;
    const existing = this.#guard(() => store.listByParent(parent.userId, parent.requestId)).find(record => record.parentToolCallId === toolCallId);
    const parentKey = keyOf(parent.agent), targetKey = keyOf(target);
    let created: { record: AgentCallRecord; created: boolean };
    if (existing !== undefined) {
      // A replay must never start a second child, whatever the budget says now.
      created = this.#guard(() => store.createCall(this.#callInput(parent, target, existing.chainId, existing.depth, existing.path, existing.deadlineAt, toolCallId, remote)));
    } else {
      const own = this.#guard(() => store.findByChild(parent.requestId));
      const chainId = own?.chainId ?? parent.requestId;
      const depth = (own?.depth ?? 0) + 1;
      const path = own !== null ? [...own.path, targetKey] : [parentKey, targetKey];
      const limits = effectiveCallLimits(this.#o.globalLimits?.() ?? DEFAULT_AGENT_CALL_LIMITS, parent.team?.policy ?? null);
      if (depth > limits.maxDepth) fail("agent_call_depth_exceeded");
      if (this.#guard(() => store.childCount(parent.requestId)) >= limits.maxChildrenPerTask) fail("agent_call_budget_exceeded");
      if (this.#guard(() => store.chainSize(chainId)) >= AGENT_CALL_LIMITS.maxChainTasks) fail("agent_call_budget_exceeded");
      if ((own?.path ?? [parentKey]).includes(targetKey)) fail("agent_call_cycle");
      created = this.#guard(() => store.createCall(this.#callInput(parent, target, chainId, depth, path, own?.deadlineAt ?? parent.deadlineAt(), toolCallId, remote)));
    }
    const record = created.record;
    if (!created.created) return record;
    const deadlineAt = record.deadlineAt;
    this.#starting += 1;
    let grantedFor: string | null = null;
    try {
      attachments = remote ? this.#attachments(parent, revisions, record.callId) : [];
      this.#guard(() => store.appendMessage({ callId: record.callId, userId: parent.userId, direction: "to_child", purpose: "request", text: message + this.#outboundLines(revisions, attachments),
        parts: this.#outboundParts(parent, rawMessage, data, revisions), now: this.#now() }));
      if (remote) {
        // Persist where the call goes before anything is sent, so a restarted parent can rebuild its client (a failure here sends nothing).
        store.recordRemoteTarget(record.callId, { cardUrl: agent.a2aCardUrl!, auth: agent.a2aAuth ?? "none" }, this.#now());
        // The remote task id arrives with its first event; the adapter records every transition itself (and never resends).
        try {
          await this.#o.remote!.start({ userId: parent.userId, callId: record.callId, message, deadlineAt, ...(attachments.length === 0 ? {} : { attachments }),
            target: { ...target, cardUrl: agent.a2aCardUrl!, auth: agent.a2aAuth ?? "none" } });
        } catch { this.#markUnknown(record.callId); }
        return this.#guard(() => store.get(parent.userId, record.callId)) ?? fail("agent_call_failed");
      }
      // The child's id is chosen here and the input grants are written BEFORE it is admitted: a child's first model turn can
      // then never see "not found" for a revision it was handed. bindChild is still the moment the call row learns the id.
      const childRequestId = randomUUID();
      grantedFor = childRequestId;
      this.#grantInput(revisions, childRequestId, record.callId);
      const child = await this.#o.startChild({ userId: parent.userId, parent: { requestId: parent.requestId, agent: parent.agent, team: parent.team, role: parent.role, deadlineAt, ...(parent.surface === undefined ? {} : { surface: parent.surface }) }, callId: record.callId, target, message, requestId: childRequestId });
      if (child.childRequestId !== childRequestId) throw new Error("child_request_id_mismatch");
      this.#guard(() => { store.bindChild(record.callId, child.childRequestId, this.#now()); store.transition(record.callId, "running", { now: this.#now() }); });
      this.#replayEarly(record.callId, child.childRequestId);
    } catch {
      // The child never started (or is not the task the grants name): withdraw what was granted ahead of it.
      if (grantedFor !== null) this.#revokeInput(revisions, grantedFor);
      this.#finishCall(record.callId, "failed", null, "child_start_failed");
    } finally { this.#starting -= 1; }
    return this.#guard(() => store.get(parent.userId, record.callId)) ?? fail("agent_call_failed");
  }

  /** Distinct revisions the parent may read; anything else is refused before the call is created. */
  #handOver(parent: AgentCallParent, requested: string[] | undefined, remote: boolean): string[] {
    const revisions = [...new Set(requested ?? [])];
    if (revisions.length === 0) return revisions;
    // A delegated caller and its peers can sit in different accounts' artifact stores; nothing is handed over across that line.
    if (parent.surface !== undefined) return fail("agent_call_not_permitted");
    const artifacts = this.#o.artifacts;
    if (artifacts === undefined) return fail("agent_call_not_permitted");
    for (const id of revisions) {
      if (!this.#guard(() => artifacts.canRead(parent.requestId, id))) fail("agent_call_not_permitted");
      // Content imported from another peer is not forwarded onward (the inbound side applies the same rule).
      if (remote && Object.hasOwn(this.#guard(() => artifacts.describe(parent.requestId, id))?.source ?? {}, "remote")) fail("agent_call_not_permitted");
    }
    return revisions;
  }
  /**
   * Readable revisions as message parts for a remote Agent. `callId` null only validates (limits, permissions) without
   * issuing links or reading bytes; the real pass runs once the call exists.
   */
  #attachments(parent: AgentCallParent, revisions: string[], callId: string | null): RemoteAttachment[] {
    const artifacts = this.#o.artifacts;
    if (revisions.length === 0 || artifacts === undefined) return [];
    let total = 0, rawTotal = 0;
    return revisions.map((id): RemoteAttachment => {
      const found = this.#guard(() => artifacts.describe(parent.requestId, id)) ?? fail("agent_call_not_permitted");
      if (found.kind === "file") {
        const files = this.#o.outboundFiles;
        const mediaType = found.mediaType;
        if (files?.publicOrigin) {
          const token = callId === null ? "" : this.#guard(() => files.issueLink(id, callId, this.#now()));
          return { kind: "url", name: found.name, mediaType, url: `${files.publicOrigin}/a2a/artifacts/${token}` };
        }
        // Without a public origin the bytes travel inline, bounded per message; larger files are refused, never chunked.
        rawTotal += found.sizeBytes;
        if (found.sizeBytes > AGENT_ARTIFACT_LIMITS.fileMaxBytes || rawTotal > AGENT_ARTIFACT_LIMITS.fileMaxBytes) fail("agent_call_artifact_too_large");
        return { kind: "file", name: found.name, mediaType, bytes: callId === null ? new Uint8Array() : this.#guard(() => artifacts.readBytes(parent.requestId, id)).bytes };
      }
      total += found.sizeBytes;
      if (total > ATTACHMENT_MAX_BYTES) fail("agent_call_invalid_input");
      return found.kind === "json" ? { kind: "json", name: found.name, data: this.#guard(() => artifacts.readJson(parent.requestId, id)).data }
        : { kind: "text", name: found.name, text: this.#guard(() => artifacts.readText(parent.requestId, id)).text };
    });
  }
  /** The attachments as the collaboration log records them (names and revision ids, never links or contents). */
  #outboundLines(revisions: string[], attachments: RemoteAttachment[]): string {
    return attachments.map((item, i) => `\n附件：${item.name} revision_id=${revisions[i]}（${item.kind === "file" ? "raw" : item.kind}）`).join("");
  }
  /** Structured parts of an outbound message: the original text, `data` as data, handed-over revisions as references (the rendered `text` stays the model input). */
  #outboundParts(parent: AgentCallParent, rawMessage: string, data: Record<string, unknown> | undefined, revisions: string[]): MessagePart[] {
    const parts: MessagePart[] = [{ kind: "text", text: rawMessage }];
    if (data !== undefined) parts.push({ kind: "data", data });
    const artifacts = this.#o.artifacts;
    for (const id of revisions) {
      const found = artifacts === undefined ? null : this.#guard(() => artifacts.describe(parent.requestId, id));
      parts.push(found === null ? { kind: "artifact_ref", revision_id: id }
        : { kind: "artifact_ref", revision_id: id, artifact_id: found.artifactId, name: found.name, artifact_kind: found.kind });
    }
    return parts;
  }
  #artifactLines(parent: AgentCallParent, revisions: string[]): string {
    const artifacts = this.#o.artifacts;
    if (artifacts === undefined) return "";
    return revisions.map(id => {
      const found = this.#guard(() => artifacts.describe(parent.requestId, id));
      return found === null ? "" : `\n可读取的产物：${found.name} revision_id=${id}（用 agent_artifacts.read 读取）`;
    }).join("");
  }
  #grantInput(revisions: string[], childRequestId: string | null, callId: string): void {
    if (revisions.length === 0 || childRequestId === null || this.#o.artifacts === undefined) return;
    const artifacts = this.#o.artifacts, now = this.#now();
    for (const id of revisions) this.#guard(() => artifacts.grant(id, childRequestId, "call_input", callId, now));
  }
  #revokeInput(revisions: string[], childRequestId: string): void {
    const artifacts = this.#o.artifacts;
    if (revisions.length === 0 || artifacts === undefined) return;
    const now = this.#now();
    for (const id of revisions) { try { artifacts.revokeGrant(id, childRequestId, now); } catch { /* the grantee never exists; a leftover grant reads nothing */ } }
  }
  /** Revisions the child published become readable by the caller once the child answers, asks or ends. */
  #grantResults(record: AgentCallRecord): void {
    const artifacts = this.#o.artifacts;
    if (artifacts === undefined || record.childKind !== "personal" || record.childRequestId === null) return;
    try {
      const now = this.#now();
      for (const found of artifacts.listByProducer(record.childRequestId)) {
        if (!artifacts.canRead(record.parentRequestId, found.revisionId)) artifacts.grant(found.revisionId, record.parentRequestId, "call_result", record.callId, now);
      }
    } catch { /* the call result stays as recorded; artifacts are then simply not listed */ }
  }

  #callInput(parent: AgentCallParent, target: AgentKey, chainId: string, depth: number, path: string[], deadlineAt: number | null, toolCallId: string, remote = false) {
    return { userId: parent.userId, parentRequestId: parent.requestId, parentToolCallId: toolCallId, callerOwnerAccountId: parent.agent.ownerAccountId,
      callerAgentId: parent.agent.agentId, target, chainId, depth, path, deadlineAt, now: this.#now(), ...(remote ? { childKind: "a2a" as const } : {}) };
  }

  /** The set this parent may call right now. A member without member-to-member permission and a temporary collaborator get none: the roster in their instructions is not a grant. */
  #callable(parent: AgentCallParent): CallableAgent[] {
    if (parent.role === "collaborator" || (parent.role === "member" && parent.team?.policy.allowMemberToMember === false)) return [];
    return this.#o.callableAgents(parent.userId, { agent: parent.agent, team: parent.team, role: parent.role, ...(parent.surface === undefined ? {} : { surface: parent.surface }) }).filter(agent => parent.allowRemote !== false || agent.kind !== "a2a");
  }

  #resolveTarget(parent: AgentCallParent, target: { agent_id: string; owner_account_id?: string }): CallableAgent {
    const userId = parent.userId;
    const matches = this.#callable(parent).filter(agent => agent.agentId === target.agent_id
      && (target.owner_account_id === undefined || agent.ownerAccountId === target.owner_account_id));
    if (matches.length === 0) return fail("agent_call_not_permitted");
    let found: CallableAgent;
    if (matches.length > 1) {
      const mine = matches.filter(agent => agent.ownerAccountId === userId);
      if (mine.length !== 1) return fail("agent_call_invalid_input");
      found = mine[0]!;
    } else found = matches[0]!;
    if (found.kind === "a2a" && !featureEnabled("a2a")) return fail("feature_disabled");
    if (changedMember(parent.team, found)) return fail("agent_call_target_changed");
    return found;
  }

  // ------------------------------------------------------------------ wait / cancel

  async #wait(parent: AgentCallParent, first: AgentCallRecord, waitSeconds: number | undefined, signal: AbortSignal): Promise<AgentCallStatus> {
    let record = first;
    if (settled(record.state)) return this.#status(record);
    const requested = Math.min(waitSeconds ?? AGENT_CALL_LIMITS.defaultWaitSeconds, AGENT_CALL_LIMITS.maxWaitSeconds) * 1000;
    // The parent's own clock wins: a wait never outlives the task that is blocked on it.
    const bound = Math.min(requested, Math.max(0, (parent.deadlineAt() ?? Infinity) - this.#now() - DEADLINE_MARGIN_MS));
    if (bound <= 0) return this.#status(record, true);
    const started = this.#now();
    const waiter = this.#guard(() => this.#o.store.createWaiter({ callId: record.callId, parentRequestId: parent.requestId, parentRunRound: parent.runRound(),
      toolCallId: record.parentToolCallId, deadlineAt: started + bound, now: started }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let wakeUp: (() => void) | undefined;
    try {
      await new Promise<void>(resolve => {
        const wake = wakeUp = () => resolve();
        const set = this.#wakers.get(record.callId) ?? this.#wakers.set(record.callId, new Set()).get(record.callId)!;
        set.add(wake);
        timer = setTimeout(wake, bound);
        onAbort = wake; signal.addEventListener("abort", wake, { once: true });
        // A change that landed between the read above and registering the waker.
        const current = this.#o.store.get(parent.userId, record.callId);
        if (current === null || settled(current.state)) wake();
      });
      if (signal.aborted) fail("agent_call_cancelled");
      record = this.#own(parent, record.callId);
      if (settled(record.state)) { this.#o.store.consumeWaiter(waiter.waiterId, this.#now()); return this.#status(record); }
      this.#o.store.expireWaiters(this.#now());
      return this.#status(record, true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      if (wakeUp !== undefined) this.#wakers.get(record.callId)?.delete(wakeUp);
    }
  }

  async #cancel(parent: AgentCallParent, record: AgentCallRecord): Promise<AgentCallStatus> {
    if (isTerminalCallState(record.state)) return this.#status(record);
    this.#appendCancel(record);
    const remote = record.childKind === "a2a";
    if (remote ? record.remoteTaskId === null : record.childRequestId === null) { this.#finishCall(record.callId, "cancelled", null, "caller_cancelled"); return this.#status(this.#own(parent, record.callId)); }
    try { await this.#cancelOne(parent.userId, record); } catch { /* the revocation below stays authoritative */ }
    let current = this.#own(parent, record.callId);
    if (!isTerminalCallState(current.state)) {
      // Give the child a moment to confirm; the caller asked for cancellation, so it is final either way.
      await new Promise<void>(resolve => {
        const set = this.#wakers.get(record.callId) ?? this.#wakers.set(record.callId, new Set()).get(record.callId)!;
        const done = () => { clearTimeout(timer); set.delete(done); resolve(); };
        const timer = setTimeout(done, CANCEL_CONFIRM_MS);
        set.add(done);
      });
      current = this.#own(parent, record.callId);
      if (!isTerminalCallState(current.state)) { this.#finishCall(record.callId, "cancelled", null, "caller_cancelled"); current = this.#own(parent, record.callId); }
    }
    return this.#status(current);
  }

  // ------------------------------------------------------------------ child events (called by the service)

  onChildQuestion(childRequestId: string, question: string): void {
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null) { this.#stash(childRequestId, { kind: "question", question }); return; }
    this.#applyQuestion(record, question);
  }

  /**
   * A local child is parked on a user-only step (connecting an account, approving an operation). The calling model sees it as
   * `auth_required` with a short reason instead of an endless `running`; `onChildResumed` puts it back. Only live, unsettled
   * calls move: a question, a terminal state or an unbound child is left alone.
   */
  onChildHold(childRequestId: string, kind: "waiting_for_account" | "waiting_for_approval"): void {
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null || record.childKind === "a2a" || (record.state !== "running" && record.state !== "submitted")) return;
    try { this.#o.store.transition(record.callId, "auth_required", { now: this.#now(), reason: kind === "waiting_for_approval" ? "等待用户批准" : "等待用户连接账号" }); }
    catch (error) { if (!(error instanceof PersonalCollaborationError)) throw error; }
    this.#wake(record.callId);
  }

  onChildResumed(childRequestId: string): void {
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null || record.childKind === "a2a" || record.state !== "auth_required") return;
    try { this.#o.store.transition(record.callId, "running", { now: this.#now() }); }
    catch (error) { if (!(error instanceof PersonalCollaborationError)) throw error; }
    this.#wake(record.callId);
  }

  onChildFinal(childRequestId: string, final: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null) { this.#stash(childRequestId, { kind: "final", final, resultText, reason }); return; }
    this.#applyFinal(record, final, resultText, reason);
  }

  /** The parent ended: its blocked waits unwind, its waiter rows are void, and children still running get a cancel request. */
  async onParentFinished(userId: string, parentRequestId: string): Promise<void> {
    try { this.#o.store.invalidateWaiters(parentRequestId, this.#now()); } catch { /* best effort */ }
    await this.cancelChildrenOf(userId, parentRequestId);
  }

  async cancelChildrenOf(userId: string, parentRequestId: string): Promise<void> {
    let records: AgentCallRecord[];
    try { records = this.#o.store.activeChildren(parentRequestId).filter(record => record.userId === userId); } catch { return; }
    await Promise.all(records.map(async record => {
      this.#appendCancel(record);
      try { await this.#cancelOne(userId, record); } catch { /* best effort */ }
      this.#wake(record.callId);
    }));
  }

  // ------------------------------------------------------------------ helpers

  #applyQuestion(record: AgentCallRecord, question: string): void {
    this.#grantResults(record);
    try {
      const text = question.trim() === "" ? "对方需要补充信息。" : question;
      this.#o.store.transition(record.callId, "input_required", { question: text, now: this.#now() });
      try { this.#o.store.appendMessage({ callId: record.callId, userId: record.userId, direction: "from_child", purpose: "question", text, now: this.#now() }); } catch { /* the transcript is best effort */ }
    } catch { /* already terminal */ }
    this.#wake(record.callId);
  }

  /** The result text plus references to the revisions the child returned (only ones with a real revision id; external references live on the call). */
  #resultParts(record: AgentCallRecord, resultText: string): MessagePart[] {
    const refs = (this.#statusArtifacts(record).artifacts ?? []).flatMap((found): MessagePart[] => found.revision_id === undefined ? []
      : [{ kind: "artifact_ref", revision_id: found.revision_id, ...(found.artifact_id === undefined ? {} : { artifact_id: found.artifact_id }), name: found.name, artifact_kind: found.kind }]);
    return [{ kind: "text", text: resultText }, ...refs];
  }

  #applyFinal(record: AgentCallRecord, final: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    this.#grantResults(record);
    this.#finishCall(record.callId, final, resultText, reason === null ? (final === "completed" ? null : `child_${final}`) : REASON.test(reason) ? reason : `child_${final}`);
    if (resultText !== null && resultText !== "") {
      try { this.#o.store.appendMessage({ callId: record.callId, userId: record.userId, direction: "from_child", purpose: "result", text: resultText, parts: this.#resultParts(record, resultText), now: this.#now() }); } catch { /* best effort */ }
    }
  }

  /** Terminal transition that tolerates a call that is already terminal (a late child event, a double cancel). */
  #finishCall(callId: string, state: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    try {
      this.#o.store.transition(callId, state, { now: this.#now(), ...(reason === null ? {} : { reason }), ...(resultText === null || resultText === "" ? {} : { resultText }) });
    } catch (error) { if (!(error instanceof PersonalCollaborationError)) throw error; }
    // The target's record changed with this settlement; a stale one would hide it from the next describe.
    try { const call = this.#o.store.getById(callId); if (call !== null) this.#records.forget({ ownerAccountId: call.targetOwnerAccountId, agentId: call.targetAgentId }); } catch { /* the cache expires on its own */ }
    this.#wake(callId);
  }

  async #cancelOne(userId: string, record: AgentCallRecord): Promise<void> {
    if (record.childKind === "a2a") await this.#o.remote?.cancel(record.callId);
    else if (record.childRequestId !== null) await this.#o.cancelChild(userId, record.childRequestId);
  }

  #markUnknown(callId: string): void {
    try { this.#o.store.transition(callId, "unknown", { now: this.#now(), reason: "submission_unknown" }); } catch (error) { if (!(error instanceof PersonalCollaborationError)) throw error; }
  }

  /** Wakes blocked waits of one call; used by remote adapters after they record a state change. */
  wake(callId: string): void { this.#wake(callId); }

  #appendCancel(record: AgentCallRecord): void {
    try { this.#o.store.appendMessage({ callId: record.callId, userId: record.userId, direction: "to_child", purpose: "cancel", text: "cancel", now: this.#now() }); } catch { /* best effort */ }
  }

  #stash(childRequestId: string, event: EarlyEvent): void {
    // Only a child being started can report before it is bound; every other task's events are simply not ours.
    if (this.#starting === 0) return;
    if (this.#early.size >= EARLY_EVENTS_MAX) this.#early.delete(this.#early.keys().next().value!);
    this.#early.set(childRequestId, event);
  }
  #replayEarly(callId: string, childRequestId: string): void {
    const event = this.#early.get(childRequestId);
    if (event === undefined) return;
    this.#early.delete(childRequestId);
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null || record.callId !== callId) return;
    if (event.kind === "question") this.#applyQuestion(record, event.question); else this.#applyFinal(record, event.final, event.resultText, event.reason);
  }

  #wake(callId: string): void {
    const set = this.#wakers.get(callId);
    if (set === undefined) return;
    for (const wake of [...set]) wake();
  }

  #own(parent: AgentCallParent, callId: string): AgentCallRecord {
    const record = this.#guard(() => this.#o.store.get(parent.userId, callId));
    if (record === null || record.parentRequestId !== parent.requestId) return fail("agent_call_unknown_call");
    return record;
  }

  #status(record: AgentCallRecord, stillWaiting = false): AgentCallStatus {
    const parsed = agentCallStatusSchema.safeParse({
      call_id: record.callId, target: { agent_id: record.targetAgentId, owner_account_id: record.targetOwnerAccountId }, state: record.state,
      ...(record.resultText !== null ? { result_text: record.resultText } : {}),
      ...(record.state === "input_required" && record.question !== null ? { question: record.question } : {}),
      ...(record.reason !== null ? { reason: record.reason } : {}),
      ...(stillWaiting ? { still_waiting: true } : {}), depth: record.depth, ...this.#statusArtifacts(record),
    });
    return parsed.success ? parsed.data : fail("agent_call_failed");
  }

  /** Revisions the callee published for this call that the caller can read (granted when the child answered or ended). */
  #statusArtifacts(record: AgentCallRecord): { artifacts?: Array<{ artifact_id?: string; revision_id?: string; kind: "text" | "json" | "file"; name: string; media_type: string; size_bytes: number; external_reference?: true; via?: "handoff"; url?: string }> } {
    const artifacts = this.#o.artifacts;
    if (record.childKind === "a2a") {
      // Imported revisions (producer = this caller, tagged with the call) plus what the peer returned but was not saved.
      try {
        const imported = (artifacts?.listByProducer(record.parentRequestId) ?? []).filter(found => found.callId === record.callId && found.source !== null && Object.hasOwn(found.source, "remote"))
          .map(found => ({ artifact_id: found.artifactId, revision_id: found.revisionId, kind: found.kind, name: found.name, media_type: found.mediaType, size_bytes: found.sizeBytes }));
        const references = record.externalRefs.map(ref => ({ kind: "file" as const, name: ref.name, media_type: ref.mediaType,
          size_bytes: ref.sizeBytes, external_reference: true as const, ...(ref.url === undefined ? {} : { url: ref.url }) }));
        const all = [...imported, ...references].slice(0, 64);
        return all.length === 0 ? {} : { artifacts: all };
      } catch { return {}; }
    }
    if (artifacts === undefined || record.childKind !== "personal" || record.childRequestId === null) return {};
    try {
      const ref = (found: ArtifactRecord) => ({ artifact_id: found.artifactId, revision_id: found.revisionId, kind: found.kind, name: found.name, media_type: found.mediaType, size_bytes: found.sizeBytes });
      const own = artifacts.listByProducer(record.childRequestId).filter(found => artifacts.canRead(record.parentRequestId, found.revisionId)).map(ref);
      // Handed-up revisions come from elsewhere in the chain (the callee's own children or input); published ones are not listed twice.
      const seen = new Set(own.map(item => item.revision_id));
      const handed = artifacts.listHandedTo(record.parentRequestId, record.callId).filter(found => !seen.has(found.revisionId)).map(found => ({ ...ref(found), via: "handoff" as const }));
      const refs = [...own, ...handed].slice(0, 64);
      return refs.length === 0 ? {} : { artifacts: refs };
    } catch { return {}; }
  }

  /** Store failures are internal: callers only ever see agent_call_failed. */
  #guard<T>(run: () => T): T {
    try { return run(); } catch (error) {
      if (error instanceof AgentCallError) throw error;
      throw new AgentCallError("agent_call_failed");
    }
  }
}
