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

/**
 * Inbound A2A conversation session key: binds turns sharing the same `(token/contact, contextId)` on one Agent
 * to a single durable executor session while isolating different callers and different `contextId`s.
 */
export function a2aConversationSessionKey(
  userId: string,
  ownerAccountId: string,
  agentId: string,
  connectionScope: string,
  conversationId: string,
): string {
  return createHash("sha256").update(JSON.stringify(["a2a", userId, ownerAccountId, agentId, connectionScope, conversationId])).digest("hex");
}

/** The conversation id an interactive Agent API task source belongs to, or null (never matches routine runs). */
export function apiConversationOf(source: { provider: string; connectionScope: string; conversationId: string }, userId: string): string | null {
  if (source.provider !== "mcp" || source.connectionScope !== `mcp:${userId}` || !source.conversationId.startsWith(PREFIX)) return null;
  const id = source.conversationId.slice(PREFIX.length);
  return API_CONVERSATION_ID.test(id) ? id : null;
}

/** The conversation thread id for both interactive Agent API turns and scheduled/background runs targeting `agent_thread`. */
export function apiThreadOf(source: { provider: string; connectionScope: string; conversationId: string }, userId: string): string | null {
  const direct = apiConversationOf(source, userId);
  if (direct !== null) return direct;
  if (source.provider !== "routine" || !source.connectionScope.startsWith("routine:") || !source.conversationId.startsWith(PREFIX)) return null;
  const id = source.conversationId.slice(PREFIX.length);
  return API_CONVERSATION_ID.test(id) ? id : null;
}

export function fallbackAgentThreadId(agentId: string): string {
  const sanitized = agentId.replace(/[^A-Za-z0-9._-]/gu, "_");
  return `agent.${sanitized === "" ? "default" : sanitized}`.slice(0, 64);
}
