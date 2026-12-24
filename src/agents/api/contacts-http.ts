/**
 * `contacts` routes of the Agent API (C1–C4 of Flybots design 2026-12-10-p2p-contacts.md). Owner door, management preset
 * only. The rules live in `src/contacts`; this file is parsing, the outbound address policy for a card's address, and the
 * mapping of {@link ContactError} onto the closed error set (the contact's own reason rides as `details.toolCode`).
 *
 *   GET    /contacts                                       this account's contacts and requests, newest change first
 *   POST   /contacts/preview                               {code, allowPrivate?}   what a card says (nothing is sent)
 *   POST   /contacts/connect                               {code, allowPrivate?}   use a card: a request to its owner
 *   POST   /contacts/request                               {server, username, note?} ask a person of an account server by username
 *   POST   /contacts/sync                                  ask other engines now; answers the list
 *   GET    /contacts/invites · POST /contacts/invites · DELETE /contacts/invites/:id
 *   GET    /contacts/group-invites                         C4 incoming & outgoing group invitations via contacts
 *   POST   /contacts/group-invites/:inviteId/accept        {agents?, asHumanOnly?}
 *   POST   /contacts/group-invites/:inviteId/decline
 *   GET    /contacts/:id · DELETE /contacts/:id
 *   POST   /contacts/:id/accept | /decline
 *   POST   /contacts/:id/chat                              1-click 1:1 DM group with an active contact
 *   GET    /contacts/:id/grants · PUT /contacts/:id/grants C2 per-contact Agent grants & allowGroupInvites
 *   GET    /contacts/:id/peer-agents                       C2 contact's Agents shared with you
 *   GET    /contacts/:id/peer-agents/:agentId/card         C2 A2A 1.0 AgentCard over contact link
 *   POST   /contacts/:id/peer-agents/:agentId/rpc          C2 A2A 1.0 JSON-RPC / SSE proxy over contact link
 *   POST   /contacts/:id/group-invites                     {groupId, note?, expiresInDays?} C4 invite contact to a group
 */
import { checkOutboundUrl } from "../../accounts/personal-tools/net-policy.ts";
import { ContactError } from "../../contacts/model.ts";
import type { ContactService } from "../../contacts/service.ts";
import { isP2pOrigin, normalizeRelayUrl } from "../../p2p/crypto.ts";
import { AGENT_API_CONTACTS, AgentApiError } from "./contract.ts";

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });

export interface ContactsRouteContext {
  request: Request;
  url: URL;
  /** The path after `/api/agent/v1`, split and decoded; `rest[0]` is `contacts`. */
  rest: string[];
  accountId: string;
  service: ContactService;
  body(allowed: readonly string[]): Promise<Record<string, unknown>>;
  /** The outbound address policy; injectable for tests. */
  checkAddress?: (url: URL, options: { allowPrivate?: boolean }) => Promise<string>;
}

export function contactFailure(error: ContactError): AgentApiError { return new AgentApiError(error.code, error.message, error.reason); }

export async function handleContactsRoute(context: ContactsRouteContext): Promise<Response> {
  try {
    return await route(context);
  } catch (error) {
    if (error instanceof ContactError) throw contactFailure(error);
    throw error;
  }
}

async function route(context: ContactsRouteContext): Promise<Response> {
  const { request, url, rest, accountId, service } = context;
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  if ([...url.searchParams].length > 0) throw new AgentApiError("invalid_request", "This route takes no query parameters.");
  if (!service.available()) throw new AgentApiError("unavailable", "This VoxLoom has no engine identity, so it cannot hold contacts.", "no_engine");
  const check = context.checkAddress ?? ((target, options) => checkOutboundUrl(target, options));

  /**
   * The card's address is where this engine will connect: the same policy as an A2A peer. For C3 key-dialed relay cards
   * (`vxp2p://<engineId>`), validate the relay URL instead.
   */
  const classify = async (origin: string, relayUrl?: string | null): Promise<"ok" | "private" | "forbidden"> => {
    const target = isP2pOrigin(origin) ? relayUrl : origin;
    if (typeof target !== "string" || target === "") return "forbidden";
    // The relay this engine is already connected to.
    if (isP2pOrigin(origin) && target === service.relayUrl) return "ok";
    const parsed = new URL(target);
    const plain = await check(parsed, {});
    if (plain === "ok") return "ok";
    if (plain !== "private") return "forbidden";
    return await check(parsed, { allowPrivate: true }) === "ok" ? "private" : "forbidden";
  };
  const readCard = async (allowed: readonly string[]) => {
    const body = await context.body(allowed);
    if (body.allowPrivate !== undefined && typeof body.allowPrivate !== "boolean") throw new AgentApiError("invalid_request", "allowPrivate must be a boolean.");
    const preview = service.preview(accountId, body.code, body.friend === true);
    return { body, preview, address: await classify(preview.address.origin, preview.address.relayUrl) };
  };
  const forbidden = (): never => { throw new AgentApiError("invalid_request", "This engine may not call the address on that card.", "invalid_link"); };

  if (rest.length === 1) {
    only("GET");
    return json({ contacts: service.list(accountId) });
  }
  const [, second, third, fourth, fifth] = rest;
  if (rest.length === 2 && second === "friend-code") {
    only("POST");
    const body = await context.body(["action", "code"]);
    return json(await service.friendCode(accountId, body.action, body.code));
  }
  if (rest.length === 2 && second === "preview") {
    only("POST");
    const { preview, address } = await readCard(AGENT_API_CONTACTS.previewFields);
    if (address === "forbidden") forbidden();
    return json({ preview: { peer: preview.peer, existing: preview.existing, privateAddress: address === "private", ...(preview.note === undefined ? {} : { note: preview.note }) } });
  }
  if (rest.length === 2 && second === "connect") {
    only("POST");
    const { body, address } = await readCard(AGENT_API_CONTACTS.connectFields);
    if (address === "forbidden") forbidden();
    if (address === "private" && body.allowPrivate !== true) throw new AgentApiError("invalid_request", "The card's address is on a private network. If you trust it, connect with allowPrivate: true.", "private_address");
    if (body.friend !== undefined && typeof body.friend !== "boolean") throw new AgentApiError("invalid_request", "friend must be a boolean.");
    return json({ contact: await service.connect(accountId, body.code, body.friend === true) }, 201);
  }
  if (rest.length === 2 && second === "request") {
    only("POST");
    const body = await context.body(AGENT_API_CONTACTS.requestFields);
    // The person typed this address, so a private one needs no second question.
    const server = normalizeRelayUrl(body.server);
    if (server !== null && await check(new URL(server), { allowPrivate: true }) !== "ok") forbidden();
    return json({ contact: await service.request(accountId, body) }, 201);
  }
  if (rest.length === 2 && second === "sync") {
    only("POST");
    return json({ contacts: await service.refresh(accountId) });
  }
  if (second === "invites") {
    if (rest.length === 2) {
      only("GET", "POST");
      if (request.method === "GET") return json({ invites: service.invites(accountId) });
      const body = await context.body(AGENT_API_CONTACTS.createInviteFields);
      return json({ invite: service.createInvite(accountId, body) }, 201);
    }
    if (rest.length === 3) {
      only("DELETE");
      return json({ invite: service.revokeInvite(accountId, third) });
    }
    throw new AgentApiError("not_found", "Not found.");
  }
  if (second === "group-invites") {
    if (rest.length === 2) {
      only("GET");
      return json({ invites: service.listGroupInvites(accountId) });
    }
    if (rest.length === 4 && third !== undefined && (fourth === "accept" || fourth === "decline")) {
      only("POST");
      if (fourth === "decline") return json({ invite: await service.declineGroupInvite(accountId, third) });
      const body = await context.body(AGENT_API_CONTACTS.acceptGroupInviteFields);
      return json({ joined: await service.acceptGroupInvite(accountId, third, body) }, 201);
    }
    throw new AgentApiError("not_found", "Not found.");
  }
  if (rest.length === 2) {
    only("GET", "DELETE");
    if (request.method === "GET") return json({ contact: service.get(accountId, second) });
    return json({ contact: await service.remove(accountId, second) });
  }
  if (rest.length === 3 && (third === "accept" || third === "decline")) {
    only("POST");
    return json({ contact: third === "accept" ? await service.accept(accountId, second) : await service.decline(accountId, second) });
  }
  if (rest.length === 3 && third === "chat") {
    only("POST");
    return json({ chat: await service.openChat(accountId, second) }, 201);
  }
  if (rest.length === 3 && third === "grants") {
    only("GET", "PUT");
    if (request.method === "GET") return json({ grants: service.getGrants(accountId, second) });
    const body = await context.body(AGENT_API_CONTACTS.setGrantsFields);
    return json({ grants: service.setGrants(accountId, second, body) });
  }
  if (rest.length === 3 && third === "peer-agents") {
    only("GET");
    return json({ agents: await service.listPeerAgents(accountId, second) });
  }
  if (rest.length === 3 && third === "group-invites") {
    only("POST");
    const body = await context.body(AGENT_API_CONTACTS.inviteToGroupFields);
    return json({ invite: await service.inviteToGroup(accountId, second, body) }, 201);
  }
  if (rest.length === 5 && third === "peer-agents" && fourth !== undefined && (fifth === "card" || fifth === "rpc")) {
    if (fifth === "card") {
      only("GET");
      return json({ card: await service.peerAgentCard(accountId, second, fourth) });
    }
    only("POST");
    return await service.peerAgentRpc(accountId, second, fourth, request);
  }
  throw new AgentApiError("not_found", "Not found.");
}
