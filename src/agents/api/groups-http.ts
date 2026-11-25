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
  if (!isRecord(value) || Object.keys(value).some(key => key !== "policy" && key !== "facilitator")) throw invalid("routing must be {policy, facilitator?}.");
  if (!(ROUTING_POLICIES as readonly unknown[]).includes(value.policy)) throw invalid(`routing.policy must be ${ROUTING_POLICIES.join(", ")}.`);
  return { policy: value.policy as GroupRouting["policy"], ...(value.facilitator === undefined ? {} : { facilitator: agentRefOf(value.facilitator, "routing.facilitator") }) };
}

function settingsOf(value: unknown): { chain?: { maxRuns?: number; maxRunsPerAgent?: number }; waiting?: { ownerTimeoutSeconds?: number }; home?: string | null; history?: "all" | "from_join" } {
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
  return out;
}

function idOf(value: string | undefined): string {
  if (value === undefined || !/^[A-Za-z0-9_-]{1,64}$/u.test(value)) throw new AgentApiError("not_found", "Group not found.");
  return value;
}

export async function handleGroupsRoute(context: GroupsRouteContext): Promise<Response> {
  const { request, url, rest, accountId, service } = context;
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  const noQuery = (): void => { if ([...url.searchParams].length > 0) throw invalid("This route takes no query parameters."); };
  try {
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
    if (rest.length === 3 && action === "members") {
      only("POST");
      noQuery();
      const body = await context.body(["agents"]);
      return json({ group: service.addMembers(accountId, groupId, agentListOf(body.agents, 1)) });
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
      const body = await context.body(["eventId", "text", "mentions", "replyTo"]);
      if (typeof body.eventId !== "string") throw invalid("eventId must be a string.");
      if (typeof body.text !== "string") throw invalid("text must be a string.");
      if (body.replyTo !== undefined && typeof body.replyTo !== "string") throw invalid("replyTo must be an eventId.");
      const mentions: Mention[] | undefined = body.mentions === undefined ? undefined : agentListOf(body.mentions, 0);
      const { event, replayed } = service.post(accountId, groupId, { eventId: body.eventId, text: body.text, ...(mentions === undefined ? {} : { mentions }), ...(body.replyTo === undefined ? {} : { replyTo: body.replyTo }) });
      return json({ event, replayed }, replayed ? 200 : 201);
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
