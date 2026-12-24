/**
 * The real ports of the group chat: Agent turns over the personal task service (the same admission as `POST /runs`, with the group
 * marker), and the Agent catalog of the account. Everything the service needs from the rest of VoxLoom is here, so the service itself
 * stays testable with fakes.
 */
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import type { LoggedEvent } from "../accounts/personal-tools/run-events/model.ts";
import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { McpToolError } from "../control/catalog.ts";
import { submitTask, type TaskOpsAgents } from "../control/task-ops.ts";
import { MONOLOGUE_WINDOW_LINES, monologueFromRunEvents, monologueFromTrace } from "../presentation/run-narration.ts";
import type { TraceStep } from "../trace/run-trace.ts";
import type { AgentRef } from "./model.ts";
import type { GroupAgentInfo, GroupDirectory, GroupTurnPort, TurnPoll } from "./service.ts";
import { TurnRefused } from "./service.ts";
import { groupMemoryOf, memberKey, TURN_DETAIL_MAX_CHARS } from "./model.ts";
import type { GroupInfo } from "../dream/group-dream.ts";
import { privateAttachmentSeqs } from "./attachments.ts";
import type { GroupMemoryPort } from "../memory/group-notebook.ts";

const reasonOf = (error: unknown): { outcome: "unavailable" | "failed"; reason: string } => {
  if (error instanceof PersonalControlError) {
    if (error.code === "UNAVAILABLE") return { outcome: "unavailable", reason: "executor_unavailable" };
    if (error.code === "NOT_FOUND") return { outcome: "unavailable", reason: "agent_unavailable" };
    if (error.code === "conversation_busy") return { outcome: "unavailable", reason: "conversation_busy" };
    return { outcome: "failed", reason: `start_${String(error.code).toLowerCase()}`.slice(0, 64) };
  }
  if (error instanceof McpToolError) {
    if (error.code === "not_found" || error.code === "not_granted") return { outcome: "unavailable", reason: "agent_unavailable" };
    if (error.code === "team_unavailable") return { outcome: "unavailable", reason: error.code };
    return { outcome: "failed", reason: `start_${error.code}`.slice(0, 64) };
  }
  return { outcome: "failed", reason: "start_failed" };
};

/** A QCA Agent's turn runs under this run id: `qca:<callId>` of the desktop-bridge call that carries it. */
const QCA_RUN = "qca:";
/** What a person is told when the call to a QCA Agent ends without an answer, by the call's own reason (the bridge carries no text of Qoder's on a failure). */
const QCA_FAILURES: Record<string, { outcome: "unavailable" | "failed"; reason: string; detail: string }> = {
  remote_failed: { outcome: "failed", reason: "qca_failed", detail: "The Qoder Cloud Agent reported a failure and gave no answer. Open its own chat in Flybots to see why, then mention it again." },
  remote_egress_denied: { outcome: "failed", reason: "qca_egress_denied", detail: "Flybots did not authorize sending this message to Qoder. Allow QCA collaboration in Flybots, then mention it again." },
  remote_timeout: { outcome: "failed", reason: "qca_timeout", detail: "The Qoder Cloud Agent did not answer in time." },
  remote_bridge_unavailable: { outcome: "unavailable", reason: "qca_offline", detail: "The Qoder connection of this Agent is gone from this engine. Reconnect it in Flybots." },
  remote_bridge_revoked: { outcome: "unavailable", reason: "qca_offline", detail: "The Qoder connection of this Agent was removed. Reconnect it in Flybots." },
  submission_unknown: { outcome: "failed", reason: "qca_unknown_outcome", detail: "It is not known whether Qoder received the message; it was not sent again." },
};
/** An imported A2A Agent's turn runs under this run id: `a2a:<requestId>` of the direct A2A run (`createA2aDirectTask`) the owner's engine started for it. */
const A2A_RUN = "a2a:";
type A2aFailure = { outcome: "unavailable" | "failed"; reason: string; detail: string };
/**
 * What a person is told when the call to an imported A2A Agent ends without an answer, by the direct run's own reason code. The words are ours: the provider's
 * text is never copied into a reason or a detail (except the quoted question of `a2a_needs_input`), and nothing here names a key, a token or an address.
 */
const A2A_FAILURES: Record<string, A2aFailure> = {
  remote_auth_missing: { outcome: "unavailable", reason: "a2a_key_missing", detail: "The key of this A2A Agent is not on this engine. Re-import the Agent with a valid key." },
  remote_auth_required: { outcome: "unavailable", reason: "a2a_auth_refused", detail: "The A2A Agent did not answer: its provider refused the key. Re-import it with a valid key." },
  remote_unreachable: { outcome: "unavailable", reason: "a2a_unreachable", detail: "The A2A Agent did not answer: its provider could not be reached, or its card is gone. Check that the Agent is still online, or import it again." },
  remote_card_invalid: { outcome: "unavailable", reason: "a2a_unreachable", detail: "The A2A Agent did not answer: its card is gone or unreadable. Import it again." },
  pin_mismatch: { outcome: "unavailable", reason: "a2a_certificate", detail: "The A2A Agent did not answer: its provider's certificate is not the one pinned when it was imported. Check the Agent, then import it again." },
  cert_expired: { outcome: "unavailable", reason: "a2a_certificate", detail: "The A2A Agent did not answer: its provider's certificate has expired." },
  missing_cert: { outcome: "unavailable", reason: "a2a_certificate", detail: "The A2A Agent did not answer: its provider presented no certificate to check against the pin. Import it again." },
  https_required: { outcome: "unavailable", reason: "a2a_certificate", detail: "The A2A Agent did not answer: a pinned certificate needs an https address. Import it again." },
  origin_mismatch: { outcome: "unavailable", reason: "a2a_unreachable", detail: "The A2A Agent did not answer: its card points to another address than the one imported. Import it again." },
  redirect_refused: { outcome: "unavailable", reason: "a2a_unreachable", detail: "The A2A Agent did not answer: its provider redirected the request, which is not followed. Import it again." },
  invalid_url: { outcome: "unavailable", reason: "a2a_unreachable", detail: "The A2A Agent did not answer: its address is not valid. Import it again." },
  remote_rejected: { outcome: "failed", reason: "a2a_rejected", detail: "The A2A Agent's provider rejected the message and gave no answer." },
  remote_cancelled: { outcome: "failed", reason: "a2a_cancelled_by_provider", detail: "The A2A Agent's provider cancelled the turn and gave no answer." },
  remote_failed: { outcome: "failed", reason: "a2a_failed", detail: "The A2A Agent reported a failure and gave no answer." },
  interrupted_by_restart: { outcome: "failed", reason: "a2a_unknown_outcome", detail: "This engine restarted while the message was being handed to the A2A Agent. It is not known whether its provider received it; it was not sent again." },
};
/** Every reason an imported A2A member's turn can end with (the SDK lists them as `GROUP_A2A_TURN_REASONS`; a test keeps the two the same). */
export const A2A_TURN_REASONS: readonly string[] = [...new Set([...Object.values(A2A_FAILURES).map(item => item.reason), "a2a_needs_input", "a2a_gone", "a2a_unavailable"])].sort();
const A2A_FAILED_GENERIC: A2aFailure = { outcome: "failed", reason: "a2a_failed", detail: "The A2A Agent ended the turn without an answer." };
const A2A_GONE_DETAIL = "The A2A Agent this member stands for is no longer imported on this engine (deleted, disabled or without a card). Remove it from the group, or import it again.";
const OFFLINE_DETAIL = "This Qoder Cloud Agent is online at Qoder only while its owner's Flybots is connected to this engine, and it is not right now. Open Flybots and mention it again.";

export function createGroupTurnPort(deps: { service: PersonalToolsService; agents: TaskOpsAgents }): GroupTurnPort {
  const { service, agents } = deps;
  const TRACE_POLL_MS = 500;
  const MAX_TRACE_STEPS = 400;
  const traceCache = new Map<string, { at: number; after: number; steps: TraceStep[]; monologue: string[] }>();
  const a2aEventsCache = new Map<string, LoggedEvent[]>();
  const readLocalMonologue = async (accountId: string, runId: string): Promise<string[]> => {
    const key = `${accountId}:${runId}`;
    const now = Date.now();
    const cached = traceCache.get(key);
    if (cached !== undefined && now - cached.at < TRACE_POLL_MS) return cached.monologue;
    const entry = cached ?? { at: 0, after: 0, steps: [], monologue: [] };
    entry.at = now;
    try {
      for (let guard = 0; guard < 5; guard += 1) {
        const page = await service.trace(accountId, runId, { after: entry.after, limit: 200 });
        if (page.steps.length > 0) entry.steps.push(...page.steps);
        entry.after = page.nextAfter;
        if (!page.hasMore) break;
      }
      if (entry.steps.length > MAX_TRACE_STEPS * 2) entry.steps = entry.steps.slice(-MAX_TRACE_STEPS);
      entry.monologue = monologueFromTrace(entry.steps, { limit: MONOLOGUE_WINDOW_LINES }).lines;
    } catch { /* best effort */ }
    traceCache.set(key, entry);
    return entry.monologue;
  };
  const dropRunCaches = (accountId: string, runId: string): void => {
    traceCache.delete(`${accountId}:${runId}`);
    a2aEventsCache.delete(`${accountId}:${runId}`);
  };
  const answerOf = (accountId: string, runId: string): { text: string | null; reason?: string } => {
    // After a restart the in-memory result is gone: the run's event log still holds the committed answer.
    try {
      const page = service.taskEventsPage(accountId, runId, 0, 100_000);
      if (page.expired) return { text: null };
      const commits = new Map<string, string>();
      let resultOutputId: string | undefined;
      let reason: string | undefined;
      for (const logged of page.events) {
        if (logged.event.kind === "body.commit" && logged.event.purpose !== "progress") commits.set(logged.event.outputId, logged.event.text);
        if (logged.event.kind === "terminal") { resultOutputId = logged.event.resultOutputId; reason = logged.event.reasonCode; }
      }
      return { text: resultOutputId === undefined ? null : commits.get(resultOutputId) ?? null, ...(reason === undefined ? {} : { reason }) };
    } catch { return { text: null }; }
  };
  const qcaStart = async (input: Parameters<GroupTurnPort["start"]>[0]): Promise<{ runId: string }> => {
    const target = service.qcaGroupTarget(input.accountId, input.agent);
    if (target === null) throw new TurnRefused("unavailable", "agent_unavailable", "That Qoder Cloud Agent is not connected to this engine.");
    // An offline desktop cannot lease the delivery: startQcaGroupTurn says so (UNAVAILABLE) at once, unless the turn's call already exists (a restart).
    try {
      const { callId } = await service.startQcaGroupTurn(input.accountId, { groupId: input.groupId, grantSeq: input.grantSeq, agent: input.agent, message: input.input, deadlineAt: Date.now() + 11 * 60_000 });
      return { runId: `${QCA_RUN}${callId}` };
    } catch (error) {
      if (error instanceof PersonalControlError && error.code === "UNAVAILABLE") throw new TurnRefused("unavailable", "qca_offline", "The desktop of this Qoder Cloud Agent is offline.", OFFLINE_DETAIL);
      if (error instanceof PersonalControlError && error.code === "NOT_FOUND") throw new TurnRefused("unavailable", "agent_unavailable", "That Qoder Cloud Agent is not connected to this engine.");
      throw new TurnRefused("failed", "qca_start_failed", error instanceof Error ? error.message : undefined, "The message could not be handed to the Qoder connection of this Agent.");
    }
  };
  const qcaPoll = (accountId: string, runId: string, cursor: number): TurnPoll => {
    const call = service.qcaGroupTurn(accountId, runId.slice(QCA_RUN.length));
    if (call === null) throw new Error("qca turn not found");
    switch (call.state) {
      case "completed": return { state: "done", cursor, deltas: [], status: "completed", text: call.text };
      case "cancelled": return { state: "done", cursor, deltas: [], status: "cancelled", text: null, reason: "cancelled" };
      case "failed": {
        const known = QCA_FAILURES[call.reason ?? ""] ?? { outcome: "failed" as const, reason: "qca_failed", detail: QCA_FAILURES.remote_failed!.detail };
        return known.outcome === "unavailable" ? { state: "refused", cursor, deltas: [], outcome: "unavailable", reason: known.reason, detail: known.detail }
          : { state: "done", cursor, deltas: [], status: "failed", text: null, reason: known.reason, detail: known.detail };
      }
      case "unknown": return { state: "done", cursor, deltas: [], status: "failed", text: null, reason: QCA_FAILURES.submission_unknown!.reason, detail: QCA_FAILURES.submission_unknown!.detail };
      // The Qoder Agent asked its caller a question. A group has no one to answer it per turn (the room's people answer in the room): the turn ends and says what was asked.
      case "input_required": return { state: "refused", cursor, deltas: [], outcome: "failed", reason: "qca_needs_input", detail: `The Qoder Cloud Agent asked a question instead of answering: ${Array.from(call.question ?? "").slice(0, TURN_DETAIL_MAX_CHARS - 90).join("")}` };
      default: return { state: "running", cursor, deltas: [] };
    }
  };
  const a2aStart = async (input: Parameters<GroupTurnPort["start"]>[0]): Promise<{ runId: string }> => {
    const view = agents.get(input.accountId, input.agent);
    if (view === null || view.kind !== "a2a" || !view.a2aCardUrl) throw new TurnRefused("unavailable", "a2a_gone", "The imported A2A Agent is gone.", A2A_GONE_DETAIL);
    try {
      // Words only: the service already turned images and files into lines of the transcript, so nothing else is handed over (the direct run would refuse images).
      const task = await submitTask(service, agents, { userId: input.accountId }, { ref: input.agent, input: input.input, idempotencyKey: input.idempotencyKey, uploads: [], conversation: input.conversation });
      return { runId: `${A2A_RUN}${task.request.requestId}` };
    } catch (error) {
      if (error instanceof PersonalControlError && error.code === "UNAVAILABLE") throw new TurnRefused("unavailable", "a2a_unavailable", "A2A calls are not available on this engine.", "This engine cannot call A2A Agents right now (the A2A feature is off or not ready). Try again later.");
      if (error instanceof McpToolError && error.code === "not_found") throw new TurnRefused("unavailable", "a2a_gone", "The imported A2A Agent is gone.", A2A_GONE_DETAIL);
      const { outcome, reason } = reasonOf(error);
      throw new TurnRefused(outcome, reason, error instanceof Error ? error.message : undefined);
    }
  };
  const a2aPoll = async (accountId: string, runId: string, cursor: number): Promise<TurnPoll> => {
    const requestId = runId.slice(A2A_RUN.length);
    const cacheKey = `${accountId}:${requestId}`;
    const view = await service.task(accountId, requestId);
    const deltas: string[] = [];
    let next = cursor;
    let monologue: string[] = [];
    try {
      const page = service.taskEventsPage(accountId, requestId, cursor, 200);
      if (!page.expired) {
        const held = a2aEventsCache.get(cacheKey) ?? [];
        for (const logged of page.events) {
          next = logged.readSeq;
          if (logged.event.kind === "body.delta") deltas.push(logged.event.delta);
          held.push(logged);
        }
        if (held.length > 400) held.splice(0, held.length - 400);
        a2aEventsCache.set(cacheKey, held);
        if (view.status !== "completed" && view.status !== "failed" && view.status !== "cancelled") {
          monologue = monologueFromRunEvents(held, { limit: MONOLOGUE_WINDOW_LINES }).lines;
        }
      }
    } catch { /* streaming is best effort */ }
    switch (view.status) {
      case "completed": {
        dropRunCaches(accountId, requestId);
        const answer = view.result?.text !== undefined ? { text: view.result.text } : answerOf(accountId, requestId);
        return { state: "done", cursor: next, deltas, status: "completed", text: answer.text };
      }
      case "cancelled": {
        dropRunCaches(accountId, requestId);
        // Cancelled by this engine (Stop, the room's removal): `owner_cancelled`. Cancelled by the provider on its own is a failure of the turn.
        const reason = answerOf(accountId, requestId).reason;
        if (reason === "remote_cancelled") return { state: "done", cursor: next, deltas, status: "failed", text: null, reason: A2A_FAILURES.remote_cancelled!.reason, detail: A2A_FAILURES.remote_cancelled!.detail };
        return { state: "done", cursor: next, deltas, status: "cancelled", text: null, reason: "cancelled" };
      }
      case "failed": {
        dropRunCaches(accountId, requestId);
        const known = A2A_FAILURES[answerOf(accountId, requestId).reason ?? ""] ?? A2A_FAILED_GENERIC;
        return known.outcome === "unavailable" ? { state: "refused", cursor: next, deltas, outcome: "unavailable", reason: known.reason, detail: known.detail }
          : { state: "done", cursor: next, deltas, status: "failed", text: null, reason: known.reason, detail: known.detail };
      }
      // The Agent asked its caller a question. A group has no one to answer it per turn (the room's people answer in the room): the turn ends and says what was asked; the service cancels the parked run.
      case "waiting_for_input": case "waiting_for_approval":
        dropRunCaches(accountId, requestId);
        return { state: "refused", cursor: next, deltas, outcome: "failed", reason: "a2a_needs_input", detail: `The A2A Agent asked a question instead of answering: ${Array.from(view.question ?? "").slice(0, TURN_DETAIL_MAX_CHARS - 90).join("")}` };
      case "unavailable": case "waiting_for_account": dropRunCaches(accountId, requestId); return { state: "refused", cursor: next, deltas, outcome: "unavailable", reason: "a2a_unavailable", detail: "This engine cannot call A2A Agents right now. Try again later." };
      case "unknown": dropRunCaches(accountId, requestId); return { state: "done", cursor: next, deltas, status: "failed", text: null, reason: A2A_FAILURES.interrupted_by_restart!.reason, detail: A2A_FAILURES.interrupted_by_restart!.detail };
      default: return { state: "running", cursor: next, deltas, ...(monologue.length > 0 ? { monologue } : {}) };
    }
  };
  return {
    supportsImages: (accountId, agent) => { const view = agents.get(accountId, agent); return view?.kind === "a2a" ? false : service.agentTakesImages(accountId, agent); },
    async start(input) {
      if (input.agentKind === "a2a") return await a2aStart(input);
      // A QCA Agent is no catalog Agent: it resolves only as the account's own connected target.
      if (agents.get(input.accountId, input.agent) === null && service.qcaGroupTarget(input.accountId, input.agent) !== null) return await qcaStart(input);
      try {
        const view = await submitTask(service, agents, { userId: input.accountId }, {
          ref: input.agent, input: input.input, idempotencyKey: input.idempotencyKey, uploads: input.files ?? [], conversation: input.conversation, groupChat: { groupId: input.groupId, grantSeq: input.grantSeq, ...(input.ownerOnly === true ? { ownerOnly: true as const } : {}) },
          ...(input.images === undefined ? {} : { images: input.images }),
        });
        return { runId: view.request.requestId };
      } catch (error) {
        const { outcome, reason } = reasonOf(error);
        throw new TurnRefused(outcome, reason, error instanceof Error ? error.message : undefined);
      }
    },
    async poll(accountId, runId, cursor): Promise<TurnPoll> {
      if (runId.startsWith(QCA_RUN)) return qcaPoll(accountId, runId, cursor);
      if (runId.startsWith(A2A_RUN)) return await a2aPoll(accountId, runId, cursor);
      const view = await service.task(accountId, runId);
      const deltas: string[] = [];
      let next = cursor;
      try {
        const page = service.taskEventsPage(accountId, runId, cursor, 200);
        if (!page.expired) for (const logged of page.events) { next = logged.readSeq; if (logged.event.kind === "body.delta") deltas.push(logged.event.delta); }
      } catch { /* streaming is best effort */ }
      switch (view.status) {
        case "completed": {
          dropRunCaches(accountId, runId);
          const answer = view.result?.text !== undefined ? { text: view.result.text } : answerOf(accountId, runId);
          return { state: "done", cursor: next, deltas, status: "completed", text: answer.text };
        }
        case "failed": dropRunCaches(accountId, runId); return { state: "done", cursor: next, deltas, status: "failed", text: null, reason: answerOf(accountId, runId).reason ?? "run_failed" };
        case "cancelled": dropRunCaches(accountId, runId); return { state: "done", cursor: next, deltas, status: "cancelled", text: null, reason: "cancelled" };
        case "waiting_for_account": dropRunCaches(accountId, runId); return { state: "refused", cursor: next, deltas, outcome: "unavailable", reason: "account_not_connected" };
        // Parked for the Agent's owner: the run stays as it is (an ordinary personal run waiting for an approval or an answer) and the owner decides through the run routes.
        case "waiting_for_approval": return { state: "waiting", cursor: next, deltas, kind: "approval" };
        case "waiting_for_input": return { state: "waiting", cursor: next, deltas, kind: "input" };
        case "unavailable": dropRunCaches(accountId, runId); return { state: "refused", cursor: next, deltas, outcome: "unavailable", reason: "executor_unavailable" };
        default: {
          const monologue = await readLocalMonologue(accountId, runId);
          return { state: "running", cursor: next, deltas, ...(monologue.length > 0 ? { monologue } : {}) };
        }
      }
    },
    async cancel(accountId, runId) {
      if (runId.startsWith(QCA_RUN)) await service.cancelQcaGroupTurn(accountId, runId.slice(QCA_RUN.length));
      else if (runId.startsWith(A2A_RUN)) { dropRunCaches(accountId, runId.slice(A2A_RUN.length)); await service.cancelTask(accountId, runId.slice(A2A_RUN.length)); }
      else { dropRunCaches(accountId, runId); await service.cancelTask(accountId, runId); }
    },
  };
}

/** The Agent catalog as the group chat reads it: what an account may use, with its kind (`local` Agents, the account's own connected `qca` Agents and its imported `a2a` Agents join a group). */
export function createGroupDirectory(deps: {
  agents: TaskOpsAgents; accountLabel: (accountId: string) => string | null; accountEnabled: (accountId: string) => boolean;
  /** The Qoder Cloud Agents the account connected (not catalog Agents: they register through the desktop bridge); null when the account has none by this ref. */
  qca?: (accountId: string, ref: AgentRef) => { name: string; online?: boolean } | null;
}): GroupDirectory {
  return {
    agent: (accountId, ref): GroupAgentInfo | null => {
      const view = deps.agents.get(accountId, ref);
      if (view !== null) return { ref: { ownerAccountId: view.ownerAccountId, agentId: view.agentId }, name: view.name, kind: view.kind, enabled: true, ...(view.kind === "a2a" ? { hasCard: typeof view.a2aCardUrl === "string" && view.a2aCardUrl !== "" } : {}) };
      const qca = deps.qca?.(accountId, ref);
      return qca === null || qca === undefined ? null : { ref: { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId }, name: qca.name, kind: "qca", enabled: true };
    },
    accountLabel: accountId => deps.accountLabel(accountId) ?? "Me",
    accountEnabled: deps.accountEnabled,
    qcaState: (accountId, ref) => { const found = deps.qca?.(accountId, ref); return found === null || found === undefined || found.online === undefined ? "unknown" : found.online ? "online" : "offline"; },
  };
}

/**
 * Group chat G3: the group as an Agent's memory sees it (its `memory` setting, whether it ended or the Agent left, when it was last active,
 * member handles for "X said"). Reads this engine's copy of the log.
 */
export function createGroupMemoryDirectory(groups: { store(): import("./store.ts").GroupStore }): {
  info(groupId: string, agent: { ownerAccountId: string; agentId: string }): GroupInfo | null;
  gone(groupId: string, agent: { ownerAccountId: string; agentId: string }): boolean | null;
} {
  const info = (groupId: string, agent: { ownerAccountId: string; agentId: string }): GroupInfo | null => {
    const store = groups.store();
    const state = store.state(groupId);
    if (state === null) return null;
    const found = state.members.find(m => m.ref.kind === "agent" && m.ref.ownerAccountId === agent.ownerAccountId && m.ref.agentId === agent.agentId);
    // An imported A2A Agent has no group memory (no notebook, no Dream): it is not a memory subject here.
    if (found?.agentKind === "a2a") return null;
    const member = found !== undefined;
    const last = store.event(groupId, store.head(groupId));
    return {
      groupId, name: state.name, policy: groupMemoryOf(state.settings), gone: state.deleted || !member, lastActiveAt: last?.at ?? state.createdAt,
      labelOf: ref => state.members.find(m => memberKey(m.ref) === memberKey(ref))?.handle ?? (ref.kind === "human" ? ref.accountId : ref.agentId),
      // G4: a note that rests on a message with an attachment its poster marked private is never promoted.
      attachmentPrivate: provenance => { const seqs = privateAttachmentSeqs(store.events(groupId)); return provenance.seqs.some(seq => seqs.has(seq)); },
    };
  };
  return { info, gone: (groupId, agent) => { const found = info(groupId, agent); return found === null ? null : found.gone; } };
}

/**
 * Group chat G3: what the memory of a group run reads from the log (the turn it answers, who wrote the messages it cites) and the
 * pins of a group. Reads the engine's own copy of the log; writes nothing.
 */
export function createGroupMemoryPort(groups: { store(): import("./store.ts").GroupStore; pinsOf(groupId: string): import("./model.ts").GroupPin[]; proposePin: import("./service.ts").GroupService["proposePin"] }): GroupMemoryPort {
  return {
    turn(groupId, grantSeq) {
      const store = groups.store();
      const grant = store.event(groupId, grantSeq);
      if (grant === null || grant.type !== "turn.granted") return null;
      const upToSeq = grant.body.upToSeq;
      return {
        upToSeq, triggerSeq: grant.body.triggerSeq, chainId: grant.body.chainId,
        message(seq) {
          if (seq > upToSeq) return null;
          const event = store.event(groupId, seq);
          return event !== null && event.type === "message.posted" && event.author.kind !== "system" ? { at: event.at, author: event.author } : null;
        },
      };
    },
    pins: groupId => groups.pinsOf(groupId),
    proposePin: (groupId, agent, input) => groups.proposePin(groupId, agent, input),
  };
}
