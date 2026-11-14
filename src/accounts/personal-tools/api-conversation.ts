import { createHash } from "node:crypto";

/**
 * Agent API conversations: a conversation is a name for one durable executor session, chosen by the client. The task's
 * source records it as `conversationId = "api:<id>"` (a prefix no other surface uses) and the executor session key is
 * derived from the account, the Agent and the id, so one id under another Agent or account is a different session.
 */
export const API_CONVERSATION_ID = /^[A-Za-z0-9._-]{1,64}$/u;
const PREFIX = "api:";

export const apiConversationSourceId = (id: string): string => `${PREFIX}${id}`;

export function apiConversationSessionKey(userId: string, ownerAccountId: string, agentId: string, id: string): string {
  return createHash("sha256").update(JSON.stringify(["agent-api", userId, ownerAccountId, agentId, id])).digest("hex");
}

/** The conversation id a task source belongs to, or null (any other provider, scope or conversation id shape). */
export function apiConversationOf(source: { provider: string; connectionScope: string; conversationId: string }, userId: string): string | null {
  if (source.provider !== "mcp" || source.connectionScope !== `mcp:${userId}` || !source.conversationId.startsWith(PREFIX)) return null;
  const id = source.conversationId.slice(PREFIX.length);
  return API_CONVERSATION_ID.test(id) ? id : null;
}
