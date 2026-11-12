/**
 * The helper calls a lead made for a person in one Workbench conversation. Only the person's own calls are listed: the store is
 * read by requester, and the conversation decides which of their tasks count. Message bodies never leave beyond two excerpts.
 */
import { AccountHttpError } from "../../accounts/http.ts";
import type { AgentCatalog } from "../../accounts/agent-catalog.ts";
import { isTerminalCallState } from "../../accounts/personal-tools/agent-call-protocol.ts";
import type { AgentCallRecord } from "../../accounts/personal-tools/collaboration-store.ts";
import type { PersonalToolsService } from "../../accounts/personal-tools/service.ts";
import { ACTIVITY_LIMITS, type WorkbenchActivity, type WorkbenchActivityCall } from "./collaboration-wire.ts";

type Source = { provider: string; conversationId: string };
export interface ActivityDeps {
  service: Pick<PersonalToolsService, "conversationCalls" | "cancelConversationCall">;
  catalog: Pick<AgentCatalog, "get">;
  rooms: { isMember(roomId: string, userId: string): boolean };
  sharing: { available(connectionId: string, conversationId: string): boolean };
}
export interface ActivityCommand { action: "activity" | "activity_cancel"; accountId: string; connectionId: string; conversationId: string; callId?: string }

const notFound = () => new AccountHttpError(404, "not_found", "Not found.");

/** Which of the person's tasks belong to this conversation; null when the person cannot see the conversation at all. */
function belongsTo(deps: ActivityDeps, command: ActivityCommand): ((source: Source) => boolean) | null {
  const { accountId, connectionId, conversationId } = command;
  const exact = (source: Source) => source.provider === "workbench" && source.conversationId === conversationId;
  if (conversationId.startsWith("agent:")) {
    const row = deps.catalog.get({ ownerAccountId: accountId, agentId: conversationId.slice("agent:".length) });
    return row !== null && row.enabled && row.kind === "local" ? exact : null;
  }
  if (conversationId.startsWith("shared:")) return conversationId.split(":")[1] === accountId && deps.sharing.available(connectionId, conversationId) ? exact : null;
  if (conversationId.startsWith("room:")) {
    const roomId = conversationId.slice("room:".length);
    return deps.rooms.isMember(roomId, accountId) ? source => source.provider === "workbench" && source.conversationId.startsWith(`roomtask:${roomId}:${accountId}:`) : null;
  }
  return null;
}

function excerpt(text: string, max: number): string {
  const points = Array.from(text.replace(/\s+/gu, " ").trim());
  return points.length <= max ? points.join("") : `${points.slice(0, max - 1).join("")}…`;
}

/** `shared`: the conversation is a group-shared Agent's, where a call to the viewer's own Agent is a consultation the viewer agreed to. */
function project(deps: ActivityDeps, accountId: string, item: { call: AgentCallRecord; brief: string }, shared: boolean): WorkbenchActivityCall {
  const { call } = item, settled = isTerminalCallState(call.state);
  const target = call.childKind === "personal" ? deps.catalog.get({ ownerAccountId: call.targetOwnerAccountId, agentId: call.targetAgentId }) : null;
  const result = call.state === "completed" && call.resultText !== null ? excerpt(call.resultText, ACTIVITY_LIMITS.result) : "";
  return { callId: call.callId, taskId: call.parentRequestId, targetName: target?.name ?? "Agent",
    targetOwnerName: call.targetOwnerAccountId === accountId ? null : target?.ownerDisplayName ?? null,
    ...(shared && call.targetOwnerAccountId === accountId ? { own: true as const } : {}),
    state: call.state, brief: excerpt(item.brief, ACTIVITY_LIMITS.brief), ...(result === "" ? {} : { result }),
    detached: call.detached, startedAt: call.createdAt, settledAt: settled ? call.updatedAt : null, canCancel: !settled };
}

export async function runActivityCommand(deps: ActivityDeps, command: ActivityCommand): Promise<Record<string, unknown>> {
  const belongs = belongsTo(deps, command);
  if (belongs === null) throw notFound();
  if (command.action === "activity") {
    const calls = deps.service.conversationCalls(command.accountId, belongs, ACTIVITY_LIMITS.calls).reverse().map(item => project(deps, command.accountId, item, command.conversationId.startsWith("shared:")));
    return { calls } satisfies WorkbenchActivity;
  }
  const settled = command.callId === undefined ? null : await deps.service.cancelConversationCall(command.accountId, command.callId, belongs);
  if (settled === null) throw notFound();
  return { call: project(deps, command.accountId, settled, command.conversationId.startsWith("shared:")) };
}
