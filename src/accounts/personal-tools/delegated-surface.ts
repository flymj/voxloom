/**
 * The Workbench surface a delegated run (a room task or a group-shared Agent chat) belongs to. It is derived from the
 * conversation id the trusted intake stored on the task's source, so it needs no column of its own and survives restarts.
 * A conversation id that is not one of these shapes is not a delegated surface and gets no agent_call.
 */
/** `nested` marks a peer a lead started: it dispatches under the same surface, but only a surface's own lead may consult the requester's own Agents. */
export type DelegatedSurface = { kind: "shared"; nested?: true } | { kind: "room"; roomId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Prefixes: `roomtask:` / `shared:` for what the user opened, `roomchild:` / `sharedchild:` for a peer a lead started inside that surface. */
export function surfaceOfConversation(conversationId: string): DelegatedSurface | null {
  const parts = conversationId.split(":");
  if ((parts[0] === "roomtask" || parts[0] === "roomchild") && parts.length === 5 && UUID.test(parts[1]!)) return { kind: "room", roomId: parts[1]! };
  if (parts[0] === "shared" && parts.length === 4) return { kind: "shared" };
  if (parts[0] === "sharedchild" && parts.length === 4) return { kind: "shared", nested: true };
  return null;
}

/** How a peer is opened from a delegated surface: exactly the delegation a direct open of that peer on the same surface would carry. */
export interface ChildDelegation { conversationId: string; installationId: string; pluginIds: string[]; shareRevision: number; shareChoices?: ShareChoices }

/** What the owner's share lets travel with a delegated run besides the Agent itself. An absent value means off. */
export interface ShareChoices { knowledge: boolean; readTools: boolean }
export const NO_SHARE_CHOICES: ShareChoices = { knowledge: false, readTools: false };
export const shareChoicesOf = (share: { knowledge?: boolean | undefined; readTools?: boolean | undefined } | null): ShareChoices =>
  share === null ? NO_SHARE_CHOICES : { knowledge: share.knowledge === true, readTools: share.readTools === true };

/**
 * The conversation id of a requester's own Agent consulted by the shared lead (owner, agent) on the requester's behalf. It is not a
 * delegated surface: a consulted Agent never dispatches. The id names whose consent it runs under.
 */
export const consultConversationId = (requesterId: string, lead: { ownerAccountId: string; agentId: string }): string =>
  `consult:${requesterId}:${lead.ownerAccountId}:${encodeURIComponent(lead.agentId)}`;
export function parseConsultConversation(conversationId: string): { requesterId: string; lead: { ownerAccountId: string; agentId: string } } | null {
  const parts = conversationId.split(":");
  if (parts[0] !== "consult" || parts.length !== 4) return null;
  try { return { requesterId: parts[1]!, lead: { ownerAccountId: parts[2]!, agentId: decodeURIComponent(parts[3]!) } }; } catch { return null; }
}

/** A requester's own Agent that a delegated lead may consult: the child runs as the requester's personal task under a read ceiling. */
export interface ConsultTarget { conversationId: string; consentRevision: number }
