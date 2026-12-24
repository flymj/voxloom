/**
 * `friends` routes of the Agent API. Management preset only. The rules live in `src/friends`.
 *
 * On an account server (`capabilities.friends`):
 *   GET    /friends
 *   PUT    /friends/engine                {engineId, publicKey, proof}   lets the person's engine use the relay
 *   POST   /friends/requests              {username, card, note?}
 *   POST   /friends/requests/:id/accept   {engineId}                     answers the asker's contact card
 *   POST   /friends/requests/:id/finish                                  the two engines are connected
 *   DELETE /friends/requests/:id                                         withdraw, or refuse
 *   PUT    /friends/blocks/:username · DELETE
 * On the person's own engine (`capabilities.friendLink`):
 *   GET    /friends/link · PUT {relayUrl, name}
 * What an Agent asks of its owner's friends, done by the owner's app (`capabilities.friendAsks`):
 *   POST   /friends/asks/:id/take       the ask, for the first app that wants it
 *   POST   /friends/asks/:id/answer     {ok, list | outcome, name | code, message}
 */
import type { FriendDirectory } from "../../friends/directory.ts";
import type { FriendDesk } from "../../friends/desk.ts";
import type { FriendLink } from "../../friends/link.ts";
import { FriendError } from "../../friends/model.ts";
import { AGENT_API_FRIENDS, AgentApiError } from "./contract.ts";

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

export interface FriendsRouteContext {
  request: Request;
  url: URL;
  /** The path after `/api/agent/v1`, split and decoded; `rest[0]` is `friends`. */
  rest: string[];
  accountId: string;
  directory?: FriendDirectory | undefined;
  link?: FriendLink | undefined;
  desk?: FriendDesk | undefined;
  body(allowed: readonly string[]): Promise<Record<string, unknown>>;
}

export async function handleFriendsRoute(context: FriendsRouteContext): Promise<Response> {
  try { return await route(context); } catch (error) {
    if (error instanceof FriendError) throw new AgentApiError(error.code, error.message, error.reason);
    throw error;
  }
}

async function route({ request, url, rest, accountId, directory, link, desk, body }: FriendsRouteContext): Promise<Response> {
  if (url.search !== "") throw new AgentApiError("invalid_request", "This route takes no query parameters.");
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  const [, part, id, action] = rest, fields = AGENT_API_FRIENDS;

  if (part === "link" && rest.length === 2) {
    only("GET", "PUT");
    if (link === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not take a friend link.");
    return json(request.method === "GET" ? link.view(accountId) : link.set(accountId, await body(fields.linkFields)));
  }
  if (part === "asks" && id !== undefined && rest.length === 4 && (action === "take" || action === "answer")) {
    only("POST");
    if (desk === undefined) throw new AgentApiError("unavailable", "This VoxLoom does not hand over what Agents ask.");
    if (action === "take") return json(desk.take(accountId, id));
    desk.answer(accountId, id, await body(fields.asks.answerFields));
    return json({ ok: true });
  }
  if (directory === undefined) throw new AgentApiError("unavailable", "Other people cannot sign in to this VoxLoom, so nobody can be found here.");
  if (rest.length === 1) { only("GET"); return json(directory.view(accountId)); }
  if (part === "engine" && rest.length === 2) { only("PUT"); return json(directory.register(accountId, await body(fields.engineFields))); }
  if (part === "requests") {
    if (id === undefined) { only("POST"); return json(directory.request(accountId, await body(fields.requestFields)), 201); }
    if (action === undefined) { only("DELETE"); return json(directory.remove(accountId, id)); }
    if (rest.length === 4 && action === "accept") { only("POST"); await body(fields.acceptFields); return json(directory.accept(accountId, id)); }
    if (rest.length === 4 && action === "finish") { only("POST"); return json(directory.finish(accountId, id)); }
  }
  if (part === "blocks" && id !== undefined && rest.length === 3) { only("PUT", "DELETE"); return json(request.method === "PUT" ? directory.block(accountId, id) : directory.unblock(accountId, id)); }
  throw new AgentApiError("not_found", "Not found.");
}
