/** The calls one person's own top-level tasks made, for the conversations those tasks came from (Workbench activity). */
import type { AgentCallRecord, PersonalCollaborationStore } from "./collaboration-store.ts";

export interface TaskSource { provider: string; conversationId: string }
export interface ActivityItem { call: AgentCallRecord; brief: string }
const SCAN = 200;

/**
 * The newest `limit` calls of `userId` (newest first) whose parent task `belongs` accepts, each with the request text it carried. Calls of other requesters are never read: the store is keyed by the
 * requester, so a room member's helper calls are invisible to the others whatever the conversation.
 */
export function topLevelConversationCalls(
  store: Pick<PersonalCollaborationStore, "recentTopLevelCalls" | "listMessages">, userId: string,
  readSource: (requestId: string, call: AgentCallRecord) => TaskSource | null, belongs: (source: TaskSource) => boolean, limit: number,
): ActivityItem[] {
  const verdicts = new Map<string, boolean>(), found: ActivityItem[] = [];
  for (const call of store.recentTopLevelCalls(userId, SCAN)) {
    let ok = verdicts.get(call.parentRequestId);
    if (ok === undefined) {
      let source: TaskSource | null = null;
      try { source = readSource(call.parentRequestId, call); } catch { source = null; }
      ok = source !== null && belongs(source);
      verdicts.set(call.parentRequestId, ok);
    }
    if (!ok) continue;
    const first = store.listMessages(userId, call.callId, 1)[0];
    found.push({ call, brief: first?.purpose === "request" ? first.text : "" });
    if (found.length >= limit) break;
  }
  return found;
}
