/**
 * The contact link: `/api/contact-link/v1` on the engine's public A2A listener and C3 P2P relay tunnel (C1–C4).
 *
 *   POST /requests                             {inviteId, secret, contactId, to, from, link?}  a card is used
 *   POST /requests                             {username, contactId, from, link?, note?}       somebody asks by username (account servers)
 *   GET  /contacts/:id                                                                         how this side stands
 *   POST /contacts/:id/notice                  {state, contactId?}                             state notice
 *   GET  /contacts/:id/agents                                                                  C2 granted Agents directory
 *   GET  /contacts/:id/agents/:agentId/card                                                    C2 A2A 1.0 AgentCard
 *   POST /contacts/:id/agents/:agentId/a2a                                                     C2 A2A 1.0 JSON-RPC / SSE
 *   POST /contacts/:id/dm                                                                      1:1 DM open/reuse on peer
 *   GET  /contacts/:id/group-invites                                                           C4 pull queued invites
 *   POST /contacts/:id/group-invites           {inviteId, kind, groupId, groupName, ...}       C4 push group / DM invite
 *
 * Every call carries `Authorization: VoxContact v1.<engineId>.<ms>.<nonce>.<sig>`: the caller's engine signs the audience (this engine), the
 * invitation or contact addressed, the method and the path. Nothing here is served to a browser; the origin is reached by engines only.
 */
import { CONTACT_LIMITS, CONTACT_LINK_PATH, ContactError } from "./model.ts";
import type { ContactService } from "./service.ts";

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const STATUS: Record<ContactError["code"], number> = { invalid_request: 400, not_found: 404, not_granted: 403, unavailable: 503, payload_too_large: 413, revision_conflict: 409 };
const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/u;

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });
const failure = (status: number, code: string, message: string, reason: string): Response => json({ code, message, details: { reason } }, status);

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > CONTACT_LIMITS.bodyMaxBytes) throw new ContactError("payload_too_large", "body_too_large", "The request body is too large.");
  const text = await request.text();
  if (text.length > CONTACT_LIMITS.bodyMaxBytes) throw new ContactError("payload_too_large", "body_too_large", "The request body is too large.");
  let parsed: unknown;
  try { parsed = text === "" ? {} : JSON.parse(text); } catch { throw new ContactError("invalid_request", "invalid_json", "The body is not JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ContactError("invalid_request", "invalid_json", "The body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

/** The handler for the listener and C3 P2P tunnel: answers `null` for a path that is not the contact link's. */
export function createContactLinkHandler(service: ContactService): (request: Request) => Promise<Response | null> {
  return async request => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${CONTACT_LINK_PATH}/`)) return null;
    try {
      if (!service.available()) return failure(503, "unavailable", "This engine does not hold contacts.", "no_engine");
      if (url.search !== "") return failure(400, "invalid_request", "This route takes no query parameters.", "invalid_request");
      const parts = url.pathname.slice(CONTACT_LINK_PATH.length).split("/").slice(1);
      const header = request.headers.get("authorization");
      const only = (method: string): void => { if (request.method !== method) throw new ContactError("invalid_request", "method_not_allowed", `${method} is required.`); };
      if (parts.length === 1 && parts[0] === "requests") {
        only("POST");
        return json(await service.linkRequest(header, request.method, url.pathname, await readJson(request)), 201);
      }
      if (parts[0] === "contacts" && typeof parts[1] === "string" && /^ct_[A-Za-z0-9_-]{22}$/u.test(parts[1])) {
        const contactId = parts[1];
        if (parts.length === 2) { only("GET"); return json(service.linkStatus(header, request.method, url.pathname, contactId)); }
        if (parts.length === 3 && parts[2] === "notice") { only("POST"); return json(service.linkNotice(header, request.method, url.pathname, contactId, await readJson(request))); }
        if (parts.length === 3 && parts[2] === "agents") { only("GET"); return json(service.linkAgents(header, request.method, url.pathname, contactId)); }
        if (parts.length === 3 && parts[2] === "dm") { only("POST"); return json(service.linkOpenDm(header, request.method, url.pathname, contactId), 201); }
        if (parts.length === 3 && parts[2] === "group-invites") {
          if (request.method === "GET") return json(service.linkListGroupInvites(header, request.method, url.pathname, contactId));
          only("POST");
          return json(await service.linkReceiveGroupInvite(header, request.method, url.pathname, contactId, await readJson(request)), 201);
        }
        if (parts.length === 5 && parts[2] === "agents" && typeof parts[3] === "string" && AGENT_ID.test(parts[3])) {
          const agentId = decodeURIComponent(parts[3]);
          if (parts[4] === "card") { only("GET"); return json(service.linkAgentCard(header, request.method, url.pathname, contactId, agentId)); }
          if (parts[4] === "a2a") { only("POST"); return await service.linkAgentA2a(header, request.method, url.pathname, contactId, agentId, request); }
        }
      }
      return failure(404, "not_found", "Not found.", "not_found");
    } catch (error) {
      if (error instanceof ContactError) {
        const status = error.reason === "signature_refused" ? 401 : STATUS[error.code];
        return failure(status, error.reason === "signature_refused" ? "unauthorized" : error.code, error.message, error.reason);
      }
      return failure(500, "internal_error", "The contact link failed.", "internal_error");
    }
  };
}
