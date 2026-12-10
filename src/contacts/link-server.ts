/**
 * The contact link: `/api/contact-link/v1` on the engine's public A2A listener (C1 of Flybots design 2026-12-10-p2p-contacts.md).
 *
 *   POST /requests                 {inviteId, secret, contactId, to, from: {accountId, displayName, publicKey}, link?}  a card is used
 *   GET  /contacts/:id                                     how this side of a relation stands (pending, active, declined, removed)
 *   POST /contacts/:id/notice      {state, contactId?}     the caller's side became active, declined or removed
 *
 * Every call carries `Authorization: VoxContact v1.<engineId>.<ms>.<nonce>.<sig>`: the caller's engine signs the audience (this engine), the
 * invitation or contact addressed, the method and the path. Nothing here is served to a browser; the origin is reached by engines only.
 */
import { CONTACT_LIMITS, CONTACT_LINK_PATH, ContactError } from "./model.ts";
import type { ContactService } from "./service.ts";

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const STATUS: Record<ContactError["code"], number> = { invalid_request: 400, not_found: 404, not_granted: 403, unavailable: 503, payload_too_large: 413, revision_conflict: 409 };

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

/** The handler for the listener: answers `null` for a path that is not the contact link's. */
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
        if (parts.length === 2) { only("GET"); return json(service.linkStatus(header, request.method, url.pathname, parts[1])); }
        if (parts.length === 3 && parts[2] === "notice") { only("POST"); return json(service.linkNotice(header, request.method, url.pathname, parts[1], await readJson(request))); }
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
