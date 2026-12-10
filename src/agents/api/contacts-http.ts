/**
 * `contacts` routes of the Agent API (capability `contacts`, C1 of Flybots design 2026-12-10-p2p-contacts.md). Owner door, management preset
 * only. The rules live in `src/contacts`; this file is parsing, the outbound address policy for a card's address, and the mapping of
 * {@link ContactError} onto the closed error set (the contact's own reason rides as `details.toolCode`).
 *
 *   GET    /contacts                    this account's contacts and requests, newest change first
 *   POST   /contacts/preview            {code, allowPrivate?}   what a card says (nothing is sent)
 *   POST   /contacts/connect            {code, allowPrivate?}   use a card: a request to its owner
 *   POST   /contacts/sync                                       ask other engines now; answers the list
 *   GET    /contacts/:id
 *   POST   /contacts/:id/accept | /decline                      answer a request made with this account's card
 *   DELETE /contacts/:id                                        end a contact or withdraw a request
 *   GET    /contacts/invites  ·  POST /contacts/invites {expiresInDays?, note?}  ·  DELETE /contacts/invites/:id
 */
import { checkOutboundUrl } from "../../accounts/personal-tools/net-policy.ts";
import { ContactError } from "../../contacts/model.ts";
import type { ContactService } from "../../contacts/service.ts";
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
   * The card's address is where this engine will connect: the same policy as an A2A peer. `private` from the policy means two different
   * things, told apart by asking again with `allowPrivate`: a LAN address (allowed once the person says yes) or an address that is never
   * allowed (link-local / metadata, unspecified, multicast), which no yes changes.
   */
  const classify = async (origin: string): Promise<"ok" | "private" | "forbidden"> => {
    const url = new URL(origin);
    const plain = await check(url, {});
    if (plain === "ok") return "ok";
    if (plain !== "private") return "forbidden";
    return await check(url, { allowPrivate: true }) === "ok" ? "private" : "forbidden";
  };
  const readCard = async (allowed: readonly string[]) => {
    const body = await context.body(allowed);
    if (body.allowPrivate !== undefined && typeof body.allowPrivate !== "boolean") throw new AgentApiError("invalid_request", "allowPrivate must be a boolean.");
    const preview = service.preview(accountId, body.code);
    return { body, preview, address: await classify(preview.address.origin) };
  };
  const forbidden = (): never => { throw new AgentApiError("invalid_request", "This engine may not call the address on that card.", "invalid_link"); };

  if (rest.length === 1) {
    only("GET");
    return json({ contacts: service.list(accountId) });
  }
  const [, second, third] = rest;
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
    return json({ contact: await service.connect(accountId, body.code) }, 201);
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
  if (rest.length === 2) {
    only("GET", "DELETE");
    if (request.method === "GET") return json({ contact: service.get(accountId, second) });
    return json({ contact: await service.remove(accountId, second) });
  }
  if (rest.length === 3 && (third === "accept" || third === "decline")) {
    only("POST");
    return json({ contact: third === "accept" ? await service.accept(accountId, second) : await service.decline(accountId, second) });
  }
  throw new AgentApiError("not_found", "Not found.");
}
