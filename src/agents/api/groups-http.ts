/**
 * `groups` routes of the Agent API (capability `groups`): `/groups`, `/groups/:id`, `/groups/:id/members`, `/groups/:id/messages`,
 * `/groups/:id/events` (SSE) and `/groups/:id/read`. Owner door, management preset only. The rules live in `src/groups`; this file
 * is parsing, framing and the mapping of {@link GroupError} onto the closed error set (the group's own reason rides as `details.toolCode`).
 */
import { parseAgentRef } from "../../control/catalog.ts";
import { GROUP_LIMITS, GroupError, ROUTING_POLICIES, type AgentRef, type GroupEvent, type GroupRouting, type LiveFrame, type Mention } from "../../groups/model.ts";
import type { GroupService } from "../../groups/service.ts";
import { AGENT_API_GROUPS, AgentApiError } from "./contract.ts";
import { parseEventCursor } from "./account-events.ts";
import { checkOutboundUrl } from "../../accounts/personal-tools/net-policy.ts";
import type { AgentAttestation, HomeDelivery } from "../../groups/service.ts";
import { handleBlobRequest } from "../../groups/blob-http.ts";
import { decodeInvitationCode } from "../../groups/invitations.ts";
import { isP2pOrigin } from "../../p2p/crypto.ts";

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (message: string): AgentApiError => new AgentApiError("invalid_request", message);

export interface GroupsRouteContext {
  request: Request;
  url: URL;
  /** The path after `/api/agent/v1`, split and decoded; `rest[0]` is `groups`. */
  rest: string[];
  accountId: string;
  service: GroupService;
  /** Reads a JSON object body with the Agent API's own limits and unknown-field refusal. */
  body(allowed: readonly string[]): Promise<Record<string, unknown>>;
}

/** Maps a group refusal onto the Agent API's closed code set. */
export function groupFailure(error: GroupError): AgentApiError { return new AgentApiError(error.code, error.message, error.reason); }

function agentRefOf(value: unknown, what: string): AgentRef {
  if (!isRecord(value) || Object.keys(value).some(key => key !== "ownerAccountId" && key !== "agentId")) throw invalid(`${what} must be {ownerAccountId, agentId}.`);
  const ref = parseAgentRef(value);
  if (ref === null) throw invalid(`${what} must be a stable Agent reference.`);
  return ref;
}

function agentListOf(value: unknown, min: number): AgentRef[] {
  if (!Array.isArray(value) || value.length < min || value.length > GROUP_LIMITS.agentsPerRequestMax) throw invalid(`agents must list ${min === 0 ? "at most" : `${min} to`} ${GROUP_LIMITS.agentsPerRequestMax} Agents as {ownerAccountId, agentId}.`);
  return value.map((item, index) => agentRefOf(item, `agents[${index}]`));
}

function routingOf(value: unknown): GroupRouting {
  if (!isRecord(value) || Object.keys(value).some(key => key !== "policy" && key !== "facilitator" && key !== "unbounded")) throw invalid("routing must be {policy, facilitator?, unbounded?}.");
  if (!(ROUTING_POLICIES as readonly unknown[]).includes(value.policy)) throw invalid(`routing.policy must be ${ROUTING_POLICIES.join(", ")}.`);
  if (value.unbounded !== undefined && value.unbounded !== true) throw invalid("routing.unbounded must be true (omit it for a bounded room).");
  return { policy: value.policy as GroupRouting["policy"], ...(value.facilitator === undefined ? {} : { facilitator: agentRefOf(value.facilitator, "routing.facilitator") }), ...(value.unbounded === true ? { unbounded: true as const } : {}) };
}

function settingsOf(value: unknown): { chain?: { maxRuns?: number; maxRunsPerAgent?: number }; waiting?: { ownerTimeoutSeconds?: number }; home?: string | null; history?: "all" | "from_join"; memory?: "may_be_learnt" | "stays_here"; files?: unknown; takeover?: unknown; retention?: unknown } {
  if (!isRecord(value) || Object.keys(value).some(key => !AGENT_API_GROUPS.settingsKeys.includes(key as never))) throw invalid(`settings may carry ${AGENT_API_GROUPS.settingsKeys.join(", ")}.`);
  const out: ReturnType<typeof settingsOf> = {};
  if (value.chain !== undefined) {
    if (!isRecord(value.chain) || Object.keys(value.chain).some(key => key !== "maxRuns" && key !== "maxRunsPerAgent")) throw invalid("settings.chain must be {maxRuns?, maxRunsPerAgent?}.");
    out.chain = {};
    for (const key of ["maxRuns", "maxRunsPerAgent"] as const) {
      const given = value.chain[key];
      if (given !== undefined) { if (typeof given !== "number") throw invalid(`settings.chain.${key} must be an integer.`); out.chain[key] = given; }
    }
  }
  if (value.waiting !== undefined) {
    if (!isRecord(value.waiting) || Object.keys(value.waiting).some(key => !AGENT_API_GROUPS.waitingSettingsKeys.includes(key as never))) throw invalid("settings.waiting must be {ownerTimeoutSeconds?}.");
    if (value.waiting.ownerTimeoutSeconds !== undefined && typeof value.waiting.ownerTimeoutSeconds !== "number") throw invalid("settings.waiting.ownerTimeoutSeconds must be an integer.");
    out.waiting = value.waiting.ownerTimeoutSeconds === undefined ? {} : { ownerTimeoutSeconds: value.waiting.ownerTimeoutSeconds };
  }
  if (value.home !== undefined) { if (value.home !== null && typeof value.home !== "string") throw invalid("settings.home must be a string or null."); out.home = value.home as string | null; }
  if (value.history !== undefined) { if (value.history !== "all" && value.history !== "from_join") throw invalid("settings.history must be all or from_join."); out.history = value.history; }
  if (value.memory !== undefined) { if (value.memory !== "may_be_learnt" && value.memory !== "stays_here") throw invalid("settings.memory must be may_be_learnt or stays_here."); out.memory = value.memory; }
  if (value.files !== undefined) out.files = value.files;
  if (value.takeover !== undefined) out.takeover = value.takeover; // validated by the service (mode, lease, eligible engines)
  if (value.retention !== undefined) out.retention = value.retention;
  return out;
}

function idOf(value: string | undefined): string {
  if (value === undefined || !/^[A-Za-z0-9_-]{1,64}$/u.test(value)) throw new AgentApiError("not_found", "Group not found.");
  return value;
}

function attestationsOf(value: unknown): AgentAttestation[] {
  if (!Array.isArray(value) || value.length > GROUP_LIMITS.agentsPerRequestMax) throw invalid(`remote must list at most ${GROUP_LIMITS.agentsPerRequestMax} Agent attestations.`);
  return value.map((item, index) => {
    if (!isRecord(item) || !isRecord(item.body) || typeof item.signature !== "string" || typeof item.publicKey !== "string") throw invalid(`remote[${index}] must be a signed attestation {body, publicKey, signature}.`);
    return item as unknown as AgentAttestation;
  });
}

/** `person-links` and `group-links` (capability `groupLinks`): wiring this engine to the same person's other engines. */
async function handleLinkRoutes(context: GroupsRouteContext): Promise<Response> {
  const { request, url, rest, accountId, service } = context;
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  if ([...url.searchParams].length > 0) throw invalid("This route takes no query parameters.");
  if (rest[0] === "person-links") {
    if (rest.length === 1) {
      only("GET", "PUT");
      if (request.method === "GET") return json({ links: service.personLinks(accountId) });
      const body = await context.body(["link", "signatures"]);
      return json({ link: service.personLinkPut(accountId, { link: body.link, signatures: body.signatures }) });
    }
    if (rest.length === 2 && rest[1] === "sign") {
      only("POST");
      const body = await context.body(["personId", "accounts"]);
      return json({ signature: service.personLinkSign(accountId, { personId: body.personId, accounts: body.accounts }) });
    }
    if (rest.length === 2) { only("DELETE"); return json({ personId: rest[1], deleted: service.deletePersonLink(accountId, rest[1]!) }); }
  }
  if (rest[0] === "group-links") {
    if (rest.length === 1) { only("GET"); return json({ links: service.links(accountId) }); }
    if (rest.length === 2 && rest[1] === "attest") {
      only("POST");
      const body = await context.body(["agent"]);
      return json({ attestation: service.attest(accountId, agentRefOf(body.agent, "agent")) });
    }
    if (rest.length === 2) {
      only("PUT", "DELETE");
      const groupId = idOf(rest[1]);
      if (request.method === "DELETE") return json(service.removeLink(accountId, groupId));
      const body = await context.body(["home", "token"]);
      if (!isRecord(body.home) || (body.token !== undefined && typeof body.token !== "string")) throw invalid("home is required; token is optional (the link is authenticated by this engine's identity).");
      const home = body.home as unknown as HomeDelivery;
      if (typeof home.origin !== "string" || typeof home.engineId !== "string" || typeof home.publicKey !== "string") throw invalid("home must be {engineId, publicKey, origin, certPin}.");
      let origin: URL;
      try { origin = new URL(home.origin); } catch { throw invalid("home.origin must be an https origin."); }
      // Loopback is allowed exactly as the SSH A2A path allows it (the person's own forwards); a private-range or special address is not.
      if (origin.protocol !== "https:" || await checkOutboundUrl(origin) !== "ok") throw new AgentApiError("invalid_request", "home.origin is not an address this engine may call.", "invalid_link");
      return json({ link: service.putLink(accountId, groupId, { home, ...(body.token === undefined ? {} : { token: body.token as string }) }) });
    }
  }
  throw new AgentApiError("not_found", "Not found.");
}

/**
 * G5 (capability `groupInvitations`): `/group-invitations/{preview,accept,decline}` (the invitee's engine reads a code and talks to the home), `/presence`
 * (the owner's client reports to its own engine) and, on the Agent's own engine, `/agents/:o/:a/groups/:g/{controls,drafts}`.
 */
async function handlePeopleRoutes(context: GroupsRouteContext): Promise<Response> {
  const { request, url, rest, accountId, service } = context;
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  if ([...url.searchParams].length > 0) throw invalid("This route takes no query parameters.");
  if (rest[0] === "presence" && rest.length === 1) {
    only("GET", "PUT");
    if (request.method === "GET") return json({ presence: service.presenceOwn(accountId) });
    const body = await context.body(["state", "ttlSeconds", "appearOffline"]);
    if (body.state !== undefined && body.state !== "online" && body.state !== "away") throw invalid("state must be online or away.");
    if (body.ttlSeconds !== undefined && typeof body.ttlSeconds !== "number") throw invalid("ttlSeconds must be an integer.");
    if (body.appearOffline !== undefined && typeof body.appearOffline !== "boolean") throw invalid("appearOffline must be a boolean.");
    return json({ presence: service.putPresence(accountId, { ...(body.state === undefined ? {} : { state: body.state as "online" | "away" }), ...(body.ttlSeconds === undefined ? {} : { ttlSeconds: body.ttlSeconds as number }), ...(body.appearOffline === undefined ? {} : { appearOffline: body.appearOffline as boolean }) }) });
  }
  if (rest[0] === "group-invitations" && rest.length === 2) {
    only("POST");
    const action = rest[1];
    if (action !== "preview" && action !== "accept" && action !== "decline") throw new AgentApiError("not_found", "Not found.");
    const body = await context.body(action === "accept" ? ["code", "agents", "asHumanOnly", "allowPrivate"] : ["code", "allowPrivate"]);
    if (body.allowPrivate !== undefined && typeof body.allowPrivate !== "boolean") throw invalid("allowPrivate must be a boolean.");
    // The address in the code is where this engine will connect: the same policy as an A2A peer (loopback is an ordinary peer; a private LAN address only when the person said so).
    const code = decodeInvitationCode(body.code);
    const dialOrigin = isP2pOrigin(code.origin) ? code.relayUrl : code.origin;
    if (dialOrigin === undefined) throw new AgentApiError("invalid_request", "This invitation names no reachable address or relay.", "invalid_link");
    const decision = await checkOutboundUrl(new URL(dialOrigin), body.allowPrivate === true ? { allowPrivate: true } : {});
    if (decision !== "ok") throw new AgentApiError("invalid_request", decision === "private" ? "The invitation's address is on a private network. If you trust it, accept with allowPrivate: true." : "This engine may not call the invitation's address.", decision === "private" ? "private_address" : "invalid_link");
    if (action === "preview") return json({ card: await service.previewInvitation(accountId, { code: body.code }) });
    if (action === "decline") return json(await service.declineInvitation(accountId, { code: body.code }));
    const asHumanOnly = body.asHumanOnly === true;
    if (body.asHumanOnly !== undefined && typeof body.asHumanOnly !== "boolean") throw invalid("asHumanOnly must be a boolean.");
    const joined = await service.acceptInvitation(accountId, { code: body.code, agents: agentListOf(body.agents ?? [], 0), asHumanOnly });
    await service.arrived(accountId, joined.groupId);
    return json({ joined }, 201);
  }
  if (rest[0] === "agents" && rest[3] === "groups" && typeof rest[4] === "string") {
    const agent = agentRefOf({ ownerAccountId: rest[1], agentId: rest[2] }, "agent");
    const groupId = idOf(rest[4]);
    if (rest.length === 6 && rest[5] === "controls") {
      only("GET", "PUT");
      if (request.method === "GET") return json(service.getControls(accountId, groupId, agent));
      return json(service.putControls(accountId, groupId, agent, await context.body(["reply", "muted", "dailyRuns", "dailyRunsFromOthers", "files"])));
    }
    if (rest.length === 6 && rest[5] === "drafts") { only("GET"); return json({ drafts: service.drafts(accountId, groupId, agent) }); }
    if (rest.length === 8 && rest[5] === "drafts" && rest[7] === "decision") {
      only("POST");
      const grantSeq = Number(rest[6]);
      if (!Number.isSafeInteger(grantSeq) || grantSeq < 1) throw new AgentApiError("not_found", "Draft not found.", "draft_not_found");
      const body = await context.body(["decision"]);
      if (body.decision !== "approve" && body.decision !== "reject") throw invalid("decision must be approve or reject.");
      return json(service.decideDraft(accountId, groupId, agent, grantSeq, body.decision));
    }
  }
  throw new AgentApiError("not_found", "Not found.");
}

export async function handleGroupsRoute(context: GroupsRouteContext): Promise<Response> {
  const { request, url, rest, accountId, service } = context;
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  const noQuery = (): void => { if ([...url.searchParams].length > 0) throw invalid("This route takes no query parameters."); };
  try {
    if (rest[0] === "presence" || rest[0] === "group-invitations" || rest[0] === "agents") return await handlePeopleRoutes(context);
    if (rest[0] === "person-links" || rest[0] === "group-links") return await handleLinkRoutes(context);
    if (rest.length === 1) {
      only("GET", "POST");
      if (request.method === "GET") { noQuery(); return json({ groups: service.list(accountId) }); }
      const body = await context.body(["name", "agents", "routing", "home"]);
      if (typeof body.name !== "string") throw invalid("name must be a string.");
      if (body.home !== undefined && body.home !== null && typeof body.home !== "string") throw invalid("home must be a string or null.");
      const group = service.create(accountId, {
        name: body.name, agents: agentListOf(body.agents ?? [], 0),
        ...(body.routing === undefined ? {} : { routing: routingOf(body.routing) }), ...(body.home === undefined ? {} : { home: body.home as string | null }),
      });
      return json({ group }, 201);
    }
    const groupId = idOf(rest[1]);
    if (rest.length === 2) {
      only("GET", "PATCH", "DELETE");
      noQuery();
      if (request.method === "GET") return json({ group: service.get(accountId, groupId) });
      if (request.method === "DELETE") { service.remove(accountId, groupId); return json({ groupId, deleted: true }); }
      const body = await context.body(["name", "routing", "settings"]);
      if (body.name !== undefined && typeof body.name !== "string") throw invalid("name must be a string.");
      return json({ group: service.patch(accountId, groupId, {
        ...(body.name === undefined ? {} : { name: body.name as string }), ...(body.routing === undefined ? {} : { routing: routingOf(body.routing) }), ...(body.settings === undefined ? {} : { settings: settingsOf(body.settings) }),
      }) });
    }
    const action = rest[2];
    // G4: the blob of a group (own door: the person's engine; the same calls between engines are in the group link).
    if ((rest.length === 4 || (rest.length === 5 && rest[4] === "meta")) && action === "blobs") {
      noQuery();
      if (!/^[0-9a-f]{64}$/u.test(rest[3] ?? "")) throw new AgentApiError("invalid_request", "The blob name must be the 64 lowercase hex characters of its SHA-256.", "invalid_sha256");
      return await handleBlobRequest(request, service, { kind: "account", accountId }, groupId, rest[3]!, rest.length === 5);
    }
    if (rest.length === 6 && action === "messages" && rest[4] === "attachments") {
      only("DELETE");
      noQuery();
      const seq = Number(rest[3]);
      if (!/^[0-9a-f]{64}$/u.test(rest[5] ?? "") || !Number.isSafeInteger(seq) || seq < 1) throw new AgentApiError("not_found", "Attachment not found.", "attachment_not_found");
      return json(service.removeFile(accountId, groupId, seq, rest[5]!));
    }
    // G5: invitations, people, roles, leaving, one's own Agents.
    if (action === "invitations" && (rest.length === 3 || rest.length === 4)) {
      noQuery();
      if (rest.length === 3) {
        only("GET", "POST");
        if (request.method === "GET") return json({ invitations: service.get(accountId, groupId).invitations });
        const body = await context.body(["note", "expiresInDays", "reusable", "rotate"]);
        return json({ invitation: service.createInvitation(accountId, groupId, { note: body.note, expiresInDays: body.expiresInDays, reusable: body.reusable, rotate: body.rotate }) }, 201);
      }
      only("DELETE");
      return json(service.revokeInvitation(accountId, groupId, rest[3]!));
    }
    if (action === "people" && rest.length === 4) { only("DELETE"); noQuery(); return json(service.removePerson(accountId, groupId, rest[3]!)); }
    if (action === "people" && rest.length === 5 && rest[4] === "role") {
      only("PUT");
      noQuery();
      const body = await context.body(["role"]);
      if (body.role !== "admin" && body.role !== "member") throw invalid("role must be admin or member.");
      return json({ group: service.setRole(accountId, groupId, rest[3]!, body.role) });
    }
    if (action === "stop" && rest.length === 3) { only("POST"); noQuery(); await context.body([]); return json(service.stop(accountId, groupId)); }
    if (action === "leave" && rest.length === 3) { only("POST"); noQuery(); await context.body([]); return json(service.leave(accountId, groupId)); }
    if (action === "my-agents" && rest.length === 3) {
      only("POST");
      noQuery();
      const body = await context.body(["agents"]);
      return json(service.addMyAgents(accountId, groupId, agentListOf(body.agents, 1)), 202);
    }
    if (action === "my-agents" && rest.length === 5) {
      only("DELETE");
      noQuery();
      const ref = parseAgentRef({ ownerAccountId: rest[3], agentId: rest[4] });
      if (ref === null) throw new AgentApiError("not_found", "Member not found.");
      return json(service.removeMyAgent(accountId, groupId, ref));
    }
    if (rest.length === 3 && action === "members") {
      only("POST");
      noQuery();
      const body = await context.body(["agents", "remote"]);
      const remote = body.remote === undefined ? [] : attestationsOf(body.remote);
      const local = agentListOf(body.agents ?? [], remote.length === 0 ? 1 : 0);
      let group = local.length === 0 ? service.get(accountId, groupId) : service.addMembers(accountId, groupId, local);
      if (remote.length === 0) return json({ group });
      const added = service.addRemoteMembers(accountId, groupId, remote);
      group = added.group;
      return json({ group, ...(added.links.length === 0 ? {} : { links: added.links }) });
    }
    if (rest.length === 5 && action === "links" && rest[4] === "token") {
      only("POST");
      noQuery();
      return json({ link: service.mintLinkToken(accountId, groupId, rest[3]!) });
    }
    if (rest.length === 4 && action === "pending") {
      only("DELETE");
      noQuery();
      return json(service.withdraw(accountId, groupId, rest[3]!));
    }
    if (rest.length === 4 && action === "home" && rest[3] === "handoff") {
      only("POST");
      noQuery();
      const body = await context.body(["to"]);
      if (typeof body.to !== "string") throw invalid("to must be the id of a member engine.");
      return json({ group: service.handoff(accountId, groupId, body.to) });
    }
    if (rest.length === 4 && action === "home" && rest[3] === "takeover") {
      only("POST");
      noQuery();
      const body = await context.body(["force"]);
      if (body.force !== undefined && typeof body.force !== "boolean") throw invalid("force must be a boolean.");
      return json({ group: service.takeover(accountId, groupId, { force: body.force === true }) });
    }
    if (rest.length === 5 && action === "members") {
      only("DELETE");
      noQuery();
      const ref = parseAgentRef({ ownerAccountId: rest[3], agentId: rest[4] });
      if (ref === null) throw new AgentApiError("not_found", "Member not found.");
      return json({ group: service.removeAgent(accountId, groupId, ref) });
    }
    if (rest.length === 3 && action === "messages") {
      only("POST");
      noQuery();
      const body = await context.body(["eventId", "text", "mentions", "replyTo", "attachments"]);
      if (typeof body.eventId !== "string") throw invalid("eventId must be a string.");
      if (typeof body.text !== "string") throw invalid("text must be a string.");
      if (body.replyTo !== undefined && typeof body.replyTo !== "string") throw invalid("replyTo must be an eventId.");
      const mentions: Mention[] | undefined = body.mentions === undefined ? undefined : agentListOf(body.mentions, 0);
      const { event, replayed, pending } = service.post(accountId, groupId, { eventId: body.eventId, text: body.text, ...(mentions === undefined ? {} : { mentions }), ...(body.replyTo === undefined ? {} : { replyTo: body.replyTo }), attachments: body.attachments });
      // A post accepted by an engine that is not the home waits in its outbox: 202, `event.seq` is 0 and `pending` names it.
      return json({ event, replayed, ...(pending === undefined ? {} : { pending }) }, pending !== undefined ? 202 : replayed ? 200 : 201);
    }
    // G3 pins: a person confirms or declines an Agent's proposal, or removes a pin.
    if (action === "pins" && (rest.length === 4 || rest.length === 5)) {
      const pinId = rest[3] ?? "";
      if (!/^[A-Za-z0-9._-]{8,64}$/u.test(pinId)) throw new AgentApiError("not_found", "Pin not found.", "pin_not_found");
      noQuery();
      if (rest.length === 5 && rest[4] === "decision") {
        only("POST");
        const body = await context.body(["decision"]);
        if (body.decision !== "confirm" && body.decision !== "reject") throw invalid("decision must be confirm or reject.");
        return json(service.decidePin(accountId, groupId, pinId, body.decision));
      }
      if (rest.length === 4) { only("DELETE"); return json(service.removePin(accountId, groupId, pinId)); }
    }
    if (rest.length === 3 && action === "read") {
      only("POST");
      noQuery();
      const body = await context.body(["seq"]);
      if (typeof body.seq !== "number") throw invalid("seq must be a non-negative integer.");
      return json(service.read(accountId, groupId, body.seq));
    }
    if (rest.length === 3 && action === "events") {
      only("GET");
      for (const key of url.searchParams.keys()) if (key !== "after") throw invalid(`Unknown query parameter ${key.slice(0, 40)}.`);
      let after: number | null;
      try { after = parseEventCursor(request.headers.get("last-event-id"), url.searchParams.get("after")); }
      catch (error) { throw invalid(error instanceof Error ? error.message : "The resume position is invalid."); }
      if (service.subscribers(groupId) >= AGENT_API_GROUPS.subscribersMax) throw new AgentApiError("unavailable", "Too many event streams are open for this group; close one and retry.");
      return openGroupStream({ service, accountId, groupId, after: after ?? 0, signal: request.signal });
    }
    throw new AgentApiError("not_found", "Not found.");
  } catch (error) {
    if (error instanceof GroupError) throw groupFailure(error);
    throw error;
  }
}

const sseFrame = (item: GroupEvent | LiveFrame | { type: "ready"; groupId: string; seq: number }): string =>
  `${"eventId" in item ? `id: ${item.seq}\n` : ""}event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`;

/**
 * The group's SSE stream: `ready {groupId, seq: head}` (no id), then every logged event after `after` in `seq` order (`id:` is the seq, so
 * Last-Event-ID resumes), then live: new logged events and live-only frames (`turn.typing`, `message.delta`: no id, never replayed).
 * The stream ends after `group.deleted`. A reader that falls behind is closed and resumes by its cursor.
 */
function openGroupStream(options: { service: GroupService; accountId: string; groupId: string; after: number; signal: AbortSignal }): Response {
  const { service, accountId, groupId, signal } = options;
  const encoder = new TextEncoder();
  // Throws not_found / cursor_ahead before any byte is sent.
  const replay = service.eventsAfter(accountId, groupId, options.after);
  let finish: () => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;
      let sent = options.after;
      finish = (): void => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearInterval(timer);
        unsubscribe?.();
        signal.removeEventListener("abort", finish);
        try { controller.close(); } catch { /* already cancelled */ }
      };
      const write = (text: string, guard: boolean): void => {
        if (closed) return;
        if (guard && (controller.desiredSize ?? 0) < -AGENT_API_GROUPS.backlogMax) { finish(); return; }
        try { controller.enqueue(encoder.encode(text)); } catch { finish(); }
      };
      const deliver = (item: GroupEvent | LiveFrame, guard: boolean): void => {
        if ("eventId" in item) {
          if (item.seq <= sent) return;
          sent = item.seq;
          write(sseFrame(item), guard);
          if (item.type === "group.deleted") finish();
        } else write(sseFrame(item), guard);
      };
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) { finish(); return; }
      // Subscribe before replaying: an event logged in between is delivered once (seq order), never lost.
      unsubscribe = service.subscribe(accountId, groupId, item => deliver(item, true));
      write(sseFrame({ type: "ready", groupId, seq: replay.length === 0 ? options.after : replay[replay.length - 1]!.seq }), false);
      for (const event of replay) deliver(event, false);
      // Anything logged between `eventsAfter` and the subscription is read once more by seq.
      for (const event of service.eventsAfter(accountId, groupId, sent)) deliver(event, false);
      if (closed) return;
      timer = setInterval(() => write(": keepalive\n\n", true), AGENT_API_GROUPS.keepaliveMs);
      (timer as { unref?: () => void }).unref?.();
    },
    cancel() { finish(); },
  });
  return new Response(body, { headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" } });
}
