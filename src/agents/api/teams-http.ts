/**
 * `teams` routes of the Agent API (`capabilities.teams`). Management preset only. The rules live in `src/teams`; this file is parsing and the
 * mapping of {@link TeamError} onto the closed error set (its reason rides as `details.toolCode`).
 *
 *   GET    /teams · POST /teams                             {name, description?}
 *   POST   /teams/preview · POST /teams/join                {code}
 *   GET    /teams/:id · PATCH {name?, description?} · DELETE
 *   GET    /teams/:id/code · POST /teams/:id/code           {expiresInDays?, maxUses?}   reset: the old code stops working
 *   POST   /teams/:id/leave
 *   POST   /teams/:id/members/remove                        {codeId}   everyone who joined with that code
 *   DELETE /teams/:id/members/:accountId · PUT …/role       {role}
 *   PUT    /teams/:id/bots/:ownerAccountId/:agentId         {dailyRuns?}   opens the caller's own Agent
 *   DELETE /teams/:id/bots/:ownerAccountId/:agentId
 *   POST   /teams/:id/bots/:ownerAccountId/:agentId/rpc     A2A 1.0 JSON-RPC / SSE
 *
 * An Agent on the member's own computer (`capabilities.teamRemoteBots`): the team's server is asked with `remote: {name, description}` in the
 * PUT above, and that computer's client carries the requests between the two servers.
 *   GET    /teams/relay?agents=id,id                        SSE of the team's server: `ready`, `request`, `cancel`
 *   POST   /teams/relay/:requestId                          {status, body}
 *   GET    /teams/away                                      own server: the own Agents opened to teams on other servers
 *   PUT    /teams/away/:serverId/:teamId/:agentId           {dailyRuns?} · DELETE
 *   POST   …/rpc                                            {caller, request} · POST …/cancel {accountId?}
 */
import type { AwayTeams } from "../../teams/away.ts";
import { TeamError } from "../../teams/model.ts";
import { TEAM_RELAY, type TeamRelay } from "../../teams/relay.ts";
import type { TeamService } from "../../teams/service.ts";
import { AGENT_API_TEAMS, AgentApiError } from "./contract.ts";

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });

export interface TeamsRouteContext {
  request: Request;
  url: URL;
  /** The path after `/api/agent/v1`, split and decoded; `rest[0]` is `teams`. */
  rest: string[];
  accountId: string;
  service: TeamService;
  relay?: TeamRelay | undefined;
  away?: AwayTeams | undefined;
  body(allowed: readonly string[], maxBytes?: number): Promise<Record<string, unknown>>;
}

export async function handleTeamsRoute(context: TeamsRouteContext): Promise<Response> {
  try { return await route(context); } catch (error) {
    if (error instanceof TeamError) throw new AgentApiError(error.code, error.message, error.reason);
    throw error;
  }
}

async function route({ request, url, rest, accountId, service, relay, away, body }: TeamsRouteContext): Promise<Response> {
  if (url.search !== "" && rest[1] !== "relay") throw new AgentApiError("invalid_request", "This route takes no query parameters.");
  const only = (...methods: string[]): void => { if (!methods.includes(request.method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  const [, id, part, first, second, third] = rest;
  const fields = AGENT_API_TEAMS;

  if (rest.length === 1) {
    only("GET", "POST");
    if (request.method === "GET") return json({ teams: service.list(accountId) });
    return json({ team: service.create(accountId, await body(fields.createFields)) }, 201);
  }
  if (rest.length === 2 && id === "preview") { only("POST"); return json({ preview: service.preview(accountId, (await body(fields.codeFields)).code) }); }
  if (rest.length === 2 && id === "join") { only("POST"); return json({ team: service.join(accountId, (await body(fields.codeFields)).code) }); }
  if (id === "relay" && relay !== undefined && rest.length <= 3) {
    if (part !== undefined) {
      only("POST");
      const answer = await body(fields.relayAnswerFields, TEAM_RELAY.answerMaxBytes);
      if (typeof answer.body !== "string" || !Number.isInteger(answer.status)) throw new AgentApiError("invalid_request", "status and body are required.");
      return json({ delivered: relay.answer(accountId, part, { status: answer.status as number, body: answer.body }) });
    }
    only("GET");
    const agents = url.searchParams.get("agents")?.split(",") ?? [];
    if ([...url.searchParams.keys()].join() !== "agents" || agents.length > TEAM_RELAY.agentsMax || agents.some(agent => !/^[A-Za-z0-9._-]{1,128}$/u.test(agent))) throw new AgentApiError("invalid_request", `agents must list 1 to ${TEAM_RELAY.agentsMax} Agent ids.`);
    const stream = relay.open(accountId, agents, request.signal);
    if (stream === null) throw new AgentApiError("unavailable", "Too many computers of this account are connected; close one and retry.");
    return new Response(stream, { headers: { ...SECURITY_HEADERS, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" } });
  }
  if (id === "away" && away !== undefined) {
    if (rest.length === 2) { only("GET"); return json({ bots: away.list(accountId) }); }
    if (part !== undefined && first !== undefined && second !== undefined && rest.length <= 6) {
      const ref = { serverId: part, teamId: first, agentId: second };
      if (third === "rpc") { only("POST"); return await away.rpc(accountId, ref, await body(fields.awayRpcFields), request.signal); }
      if (third === "cancel") {
        only("POST");
        const { accountId: member = null } = await body(fields.awayCancelFields);
        if (member !== null && typeof member !== "string") throw new AgentApiError("invalid_request", "accountId must be a string.");
        await away.cancel(accountId, ref, member);
        return json({ cancelled: true });
      }
      if (third === undefined) {
        only("PUT", "DELETE");
        if (request.method === "PUT") return json(away.open(accountId, ref, await body(fields.awayFields)));
        await away.close(accountId, ref);
        return json({ closed: true });
      }
    }
    throw new AgentApiError("not_found", "Not found.");
  }
  if (rest.length === 2) {
    only("GET", "PATCH", "DELETE");
    if (request.method === "GET") return json({ team: service.get(accountId, id) });
    if (request.method === "PATCH") return json({ team: service.update(accountId, id, await body(fields.createFields)) });
    await service.delete(accountId, id);
    return json({ deleted: true });
  }
  if (rest.length === 3 && part === "code") {
    only("GET", "POST");
    return json({ code: request.method === "GET" ? service.code(accountId, id) : service.resetCode(accountId, id, await body(fields.resetCodeFields)) });
  }
  if (rest.length === 3 && part === "leave") { only("POST"); await service.leave(accountId, id); return json({ left: true }); }
  if (part === "members" && first !== undefined) {
    if (rest.length === 4 && first === "remove") { only("POST"); return json(await service.removeJoinedWith(accountId, id, (await body(fields.removeFields)).codeId)); }
    if (rest.length === 4) { only("DELETE"); return json({ team: await service.removeMember(accountId, id, first) }); }
    if (rest.length === 5 && second === "role") { only("PUT"); return json({ team: service.setRole(accountId, id, first, (await body(fields.roleFields)).role) }); }
  }
  if (part === "bots" && first !== undefined && second !== undefined) {
    if (rest.length === 5) {
      only("PUT", "DELETE");
      if (request.method === "DELETE") return json({ team: await service.closeBot(accountId, id, first, second) });
      if (first !== accountId) throw new TeamError("not_found", "agent_not_found", "Only an Agent's owner can open it to a team.");
      return json({ team: service.openBot(accountId, id, second, await body(fields.botFields)) });
    }
    if (rest.length === 6 && third === "rpc") { only("POST"); return await service.rpc(accountId, id, first, second, request); }
  }
  throw new AgentApiError("not_found", "Not found.");
}
