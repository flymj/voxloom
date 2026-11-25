/**
 * The group link, home side (G2): `/api/group-link/v1` on the engine's TLS A2A listener (the SSH one in G2). One protocol between engines of one
 * person; later phases reach other people's engines with the same calls.
 *
 *   POST /groups/:id/join        {engineId, publicKey}      the member engine presents its token and its key
 *   GET  /groups/:id/events      ?after=<seq>  SSE          the log from a position, then live; resumable; ids are seqs
 *   POST /groups/:id/proposals   {proposals: [...]}         events the member's people and Agents authored, signed by that engine
 *   GET  /groups/:id/term                                  G6: the term this engine follows and the claim that made it (any engine holding the group)
 *   POST /groups/:id/claim-notice {claim}                  G6: a member engine presents a higher claim; a home steps down, a replica follows
 *   POST /groups/:id/tail        {events: [...]}           G6: events of an earlier term, re-sequenced or dropped with a reason
 *   POST /groups/:id/heartbeat   {headSeq}                  presence; the home calls an engine offline 60 s after its last one
 *   POST /groups/:id/live        {frames: [...]}            typing and deltas of the engine's running Agents, relayed, never logged
 *   POST /groups/:id/invitation/{preview|join|decline}  {invitationId, secret, ...}  G5, no bearer: an invitee proves it holds an invitation's one-time secret
 *   HEAD|GET|PUT /groups/:id/blobs/:sha256                  G4: files of the group, ranged and hash-verified both ways (a member engine uploads what its people
 *                                                          attach before the home logs the message; a replica downloads on first read). See blob-http.ts.
 *
 * Authentication is a bearer token minted by this home for one (group, member engine) and scoped to that group; it is revoked when the engine's
 * last member leaves the group. Nothing here is served to a browser: the origin is reached by engines only.
 */
import { GroupError, type GroupEvent, type LiveFrame } from "./model.ts";
import type { GroupService } from "./service.ts";
import { handleBlobRequest } from "./blob-http.ts";

export const GROUP_LINK_PATH = "/api/group-link/v1";
const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const BODY_MAX = 512 * 1024;
const BACKLOG_MAX = 512;
const KEEPALIVE_MS = 15_000;
const STATUS: Record<GroupError["code"], number> = { invalid_request: 400, not_found: 404, not_granted: 403, idempotency_conflict: 409, revision_conflict: 409, unavailable: 503, payload_too_large: 413, placement_elsewhere: 409 };

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });
const failure = (status: number, code: string, message: string, reason?: string): Response => json({ code, message, ...(reason === undefined ? {} : { details: { reason } }) }, status);

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > BODY_MAX) throw new GroupError("payload_too_large", "body_too_large", "The request body is too large.");
  const text = await request.text();
  if (text.length > BODY_MAX) throw new GroupError("payload_too_large", "body_too_large", "The request body is too large.");
  let parsed: unknown;
  try { parsed = text === "" ? {} : JSON.parse(text); } catch { throw new GroupError("invalid_request", "invalid_json", "The body is not JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new GroupError("invalid_request", "invalid_json", "The body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

const sseFrame = (item: GroupEvent | LiveFrame | { type: "ready"; groupId: string; seq: number }): string =>
  `${"eventId" in item ? `id: ${item.seq}\n` : ""}event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`;

/** The handler for the listener: answers `null` for a path that is not the group link's. */
export function createGroupLinkHandler(service: GroupService): (request: Request) => Promise<Response | null> {
  return async request => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${GROUP_LINK_PATH}/`)) return null;
    try {
      const parts = url.pathname.slice(GROUP_LINK_PATH.length).split("/").slice(1).map(part => { try { return decodeURIComponent(part); } catch { return "\u0000"; } });
      if (parts[0] !== "groups" || !/^[A-Za-z0-9_-]{26}$/u.test(parts[1] ?? "") || !(parts.length === 3 || (parts.length === 4 && (parts[2] === "blobs" || parts[2] === "invitation")))) return failure(404, "not_found", "Not found.");
      const groupId = parts[1]!;
      const action = parts[2]!;
      // G5: an invitee that is no member yet proves it holds an invitation's one-time secret; no bearer token exists for it.
      if (action === "invitation") {
        if (request.method !== "POST") throw new GroupError("invalid_request", "method_not_allowed", "POST is required.");
        const body = await readJson(request);
        if (parts[3] === "preview") return json(service.invitationPreview(groupId, body));
        if (parts[3] === "join") return json(service.invitationJoin(groupId, body));
        if (parts[3] === "decline") return json(service.invitationDecline(groupId, body));
        return failure(404, "not_found", "Not found.");
      }
      const authorization = request.headers.get("authorization") ?? "";
      let engineId: string | null;
      let raw: string | undefined;
      if (authorization.startsWith("VoxEngine ")) {
        // G6: the member engine proves its identity; membership is read from this engine's own log, whatever term it is in.
        const verdict = service.linkAuthIdentity(authorization, groupId, request.method, url.pathname + url.search);
        if ("refused" in verdict) {
          if (verdict.refused === "unauthorized") return failure(401, "unauthorized", "A signed request of a member engine of this group is required.", verdict.reason);
          return failure(403, "not_granted", "This engine's people are no longer in the group.", verdict.reason);
        }
        engineId = verdict.engineId;
      } else {
        raw = /^Bearer ([^\s]+)$/u.exec(authorization)?.[1];
        engineId = raw === undefined ? null : service.linkAuth(raw, groupId);
      }
      if (engineId === null) {
        // G6: a token of an engine whose people are gone says so (`left` / `removed`), so a restarted engine reports the true reason.
        const closed = raw === undefined ? null : service.linkAuthRefusal(raw, groupId);
        if (closed !== null) return failure(403, "not_granted", "This engine's people are no longer in the group.", closed);
        return failure(401, "unauthorized", "A live group link token for this group is required.", "token_refused");
      }
      if (action === "blobs") {
        const sha256 = parts[3]!;
        if (!/^[0-9a-f]{64}$/u.test(sha256)) return failure(400, "invalid_request", "The blob name must be a SHA-256.", "invalid_sha256");
        return await handleBlobRequest(request, service, { kind: "engine", engineId }, groupId, sha256, false);
      }
      if (parts.length !== 3) return failure(404, "not_found", "Not found.");
      if (action === "term" && request.method === "GET") return json(service.linkTerm(groupId));
      if (action === "claim-notice" && request.method === "POST") return json(service.linkClaimNotice(groupId, await readJson(request)));
      const only = (method: string): void => { if (request.method !== method) throw new GroupError("invalid_request", "method_not_allowed", `${method} is required.`); };
      if (action === "join") {
        only("POST");
        const body = await readJson(request);
        if (body.engineId !== engineId || typeof body.publicKey !== "string") throw new GroupError("not_granted", "engine_mismatch", "The token belongs to another engine.");
        return json(service.linkJoin(groupId, engineId, { publicKey: body.publicKey, tail: body.tail }));
      }
      if (action === "proposals") {
        only("POST");
        const body = await readJson(request);
        if (!Array.isArray(body.proposals)) throw new GroupError("invalid_request", "invalid_proposals", "proposals must be a list.");
        return json({ results: service.linkPropose(groupId, engineId, body.proposals) });
      }
      if (action === "tail") {
        only("POST");
        const body = await readJson(request);
        if (!Array.isArray(body.events)) throw new GroupError("invalid_request", "invalid_proposals", "events must be a list.");
        return json({ results: service.linkTail(groupId, engineId, body.events) });
      }
      if (action === "heartbeat") {
        only("POST");
        const body = await readJson(request);
        return json(service.linkHeartbeat(groupId, engineId, body));
      }
      if (action === "live") {
        only("POST");
        const body = await readJson(request);
        return json({ relayed: Array.isArray(body.frames) ? service.linkLive(groupId, engineId, body.frames) : 0 });
      }
      if (action === "events") {
        only("GET");
        const after = Number(url.searchParams.get("after") ?? request.headers.get("last-event-id") ?? "0");
        if (!Number.isSafeInteger(after) || after < 0) throw new GroupError("invalid_request", "invalid_cursor", "after must be a non-negative integer.");
        return openStream(service, groupId, engineId, after, request.signal);
      }
      return failure(404, "not_found", "Not found.");
    } catch (error) {
      if (error instanceof GroupError) return failure(STATUS[error.code], error.code, error.message, error.reason);
      return failure(500, "internal_error", "The group link failed.");
    }
  };
}

function openStream(service: GroupService, groupId: string, engineId: string, after: number, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  // Refused before any byte when the cursor is ahead of the log (a hole is never guessed over).
  const replay = service.linkEvents(groupId, after, engineId);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;
      let sent = after;
      const finish = (): void => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearInterval(timer);
        unsubscribe?.();
        signal.removeEventListener("abort", finish);
        try { controller.close(); } catch { /* already cancelled */ }
      };
      const write = (text: string, guard: boolean): void => {
        if (closed) return;
        if (guard && (controller.desiredSize ?? 0) < -BACKLOG_MAX) { finish(); return; }
        try { controller.enqueue(encoder.encode(text)); } catch { finish(); }
      };
      const deliver = (item: GroupEvent | LiveFrame, guard: boolean): void => {
        if ("eventId" in item) {
          if (item.seq <= sent) return;
          sent = item.seq;
          write(sseFrame(item), guard);
        } else write(sseFrame(item), guard);
      };
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) { finish(); return; }
      const subscription = service.linkSubscribe(groupId, engineId, item => deliver(item, true), finish);
      unsubscribe = subscription.unsubscribe;
      write(sseFrame({ type: "ready", groupId, seq: after }), false);
      write(sseFrame({ type: "presence.changed", groupId, presence: subscription.presence }), false);
      for (const event of replay) deliver(event, false);
      for (const event of service.linkEvents(groupId, sent, engineId)) deliver(event, false);
      if (closed) return;
      timer = setInterval(() => write(": keepalive\n\n", true), KEEPALIVE_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    cancel() { /* the abort signal closes it */ },
  });
  return new Response(body, { headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" } });
}
