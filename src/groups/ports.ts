/**
 * The real ports of the group chat: Agent turns over the personal task service (the same admission as `POST /runs`, with the group
 * marker), and the Agent catalog of the account. Everything the service needs from the rest of VoxLoom is here, so the service itself
 * stays testable with fakes.
 */
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { McpToolError } from "../control/catalog.ts";
import { submitTask, type TaskOpsAgents } from "../control/task-ops.ts";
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
const OFFLINE_DETAIL = "This Qoder Cloud Agent is online at Qoder only while its owner's Flybots is connected to this engine, and it is not right now. Open Flybots and mention it again.";

export function createGroupTurnPort(deps: { service: PersonalToolsService; agents: TaskOpsAgents }): GroupTurnPort {
  const { service, agents } = deps;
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
  return {
    supportsImages: (accountId, agent) => service.agentTakesImages(accountId, agent),
    async start(input) {
      // A QCA Agent is no catalog Agent: it resolves only as the account's own connected target.
      if (agents.get(input.accountId, input.agent) === null && service.qcaGroupTarget(input.accountId, input.agent) !== null) return await qcaStart(input);
      try {
        const view = await submitTask(service, agents, { userId: input.accountId }, {
          ref: input.agent, input: input.input, idempotencyKey: input.idempotencyKey, uploads: input.files ?? [], conversation: input.conversation, groupChat: { groupId: input.groupId, grantSeq: input.grantSeq },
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
      const view = await service.task(accountId, runId);
      const deltas: string[] = [];
      let next = cursor;
      try {
        const page = service.taskEventsPage(accountId, runId, cursor, 200);
        if (!page.expired) for (const logged of page.events) { next = logged.readSeq; if (logged.event.kind === "body.delta") deltas.push(logged.event.delta); }
      } catch { /* streaming is best effort */ }
      switch (view.status) {
        case "completed": {
          const answer = view.result?.text !== undefined ? { text: view.result.text } : answerOf(accountId, runId);
          return { state: "done", cursor: next, deltas, status: "completed", text: answer.text };
        }
        case "failed": return { state: "done", cursor: next, deltas, status: "failed", text: null, reason: answerOf(accountId, runId).reason ?? "run_failed" };
        case "cancelled": return { state: "done", cursor: next, deltas, status: "cancelled", text: null, reason: "cancelled" };
        case "waiting_for_account": return { state: "refused", cursor: next, deltas, outcome: "unavailable", reason: "account_not_connected" };
        // Parked for the Agent's owner: the run stays as it is (an ordinary personal run waiting for an approval or an answer) and the owner decides through the run routes.
        case "waiting_for_approval": return { state: "waiting", cursor: next, deltas, kind: "approval" };
        case "waiting_for_input": return { state: "waiting", cursor: next, deltas, kind: "input" };
        case "unavailable": return { state: "refused", cursor: next, deltas, outcome: "unavailable", reason: "executor_unavailable" };
        default: return { state: "running", cursor: next, deltas };
      }
    },
    async cancel(accountId, runId) {
      if (runId.startsWith(QCA_RUN)) await service.cancelQcaGroupTurn(accountId, runId.slice(QCA_RUN.length));
      else await service.cancelTask(accountId, runId);
    },
  };
}

/** The Agent catalog as the group chat reads it: what an account may use, with its kind (`local` Agents and the account's own connected `qca` Agents join a group). */
export function createGroupDirectory(deps: {
  agents: TaskOpsAgents; accountLabel: (accountId: string) => string | null; accountEnabled: (accountId: string) => boolean;
  /** The Qoder Cloud Agents the account connected (not catalog Agents: they register through the desktop bridge); null when the account has none by this ref. */
  qca?: (accountId: string, ref: AgentRef) => { name: string; online?: boolean } | null;
}): GroupDirectory {
  return {
    agent: (accountId, ref): GroupAgentInfo | null => {
      const view = deps.agents.get(accountId, ref);
      if (view !== null) return { ref: { ownerAccountId: view.ownerAccountId, agentId: view.agentId }, name: view.name, kind: view.kind, enabled: true };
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
    const member = state.members.some(m => m.ref.kind === "agent" && m.ref.ownerAccountId === agent.ownerAccountId && m.ref.agentId === agent.agentId);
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
