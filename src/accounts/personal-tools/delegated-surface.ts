/**
 * The Workbench surface a delegated run (a room task or a group-shared Agent chat) belongs to. It is derived from the
 * conversation id the trusted intake stored on the task's source, so it needs no column of its own and survives restarts.
 * A conversation id that is not one of these shapes is not a delegated surface and gets no agent_call.
 */
export type DelegatedSurface = { kind: "shared" } | { kind: "room"; roomId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Prefixes: `roomtask:` / `shared:` for what the user opened, `roomchild:` / `sharedchild:` for a peer a lead started inside that surface. */
export function surfaceOfConversation(conversationId: string): DelegatedSurface | null {
  const parts = conversationId.split(":");
  if ((parts[0] === "roomtask" || parts[0] === "roomchild") && parts.length === 5 && UUID.test(parts[1]!)) return { kind: "room", roomId: parts[1]! };
  if ((parts[0] === "shared" || parts[0] === "sharedchild") && parts.length === 4) return { kind: "shared" };
  return null;
}

/** How a peer is opened from a delegated surface: exactly the delegation a direct open of that peer on the same surface would carry. */
export interface ChildDelegation { conversationId: string; installationId: string; pluginIds: string[]; shareRevision: number }
