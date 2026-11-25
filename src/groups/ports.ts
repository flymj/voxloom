/**
 * The real ports of the group chat: Agent turns over the personal task service (the same admission as `POST /runs`, with the group
 * marker), and the Agent catalog of the account. Everything the service needs from the rest of VoxLoom is here, so the service itself
 * stays testable with fakes.
 */
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { McpToolError } from "../control/catalog.ts";
import { submitTask, type TaskOpsAgents } from "../control/task-ops.ts";
import type { GroupAgentInfo, GroupDirectory, GroupTurnPort, TurnPoll } from "./service.ts";
import { TurnRefused } from "./service.ts";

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
  return {
    async start(input) {
      try {
        const view = await submitTask(service, agents, { userId: input.accountId }, {
          ref: input.agent, input: input.input, idempotencyKey: input.idempotencyKey, uploads: [], conversation: input.conversation, groupChat: { groupId: input.groupId },
        });
        return { runId: view.request.requestId };
      } catch (error) {
        const { outcome, reason } = reasonOf(error);
        throw new TurnRefused(outcome, reason, error instanceof Error ? error.message : undefined);
      }
    },
    async poll(accountId, runId, cursor): Promise<TurnPoll> {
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
    async cancel(accountId, runId) { await service.cancelTask(accountId, runId); },
  };
}

/** The Agent catalog as the group chat reads it: what an account may use, with its kind (only `local` Agents join a group). */
export function createGroupDirectory(deps: { agents: TaskOpsAgents; accountLabel: (accountId: string) => string | null; accountEnabled: (accountId: string) => boolean }): GroupDirectory {
  return {
    agent: (accountId, ref): GroupAgentInfo | null => {
      const view = deps.agents.get(accountId, ref);
      return view === null ? null : { ref: { ownerAccountId: view.ownerAccountId, agentId: view.agentId }, name: view.name, kind: view.kind, enabled: true };
    },
    accountLabel: accountId => deps.accountLabel(accountId) ?? "Me",
    accountEnabled: deps.accountEnabled,
  };
}
