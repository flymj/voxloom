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
 */
import { TeamError } from "../../teams/model.ts";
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
  body(allowed: readonly string[]): Promise<Record<string, unknown>>;
}

export async function handleTeamsRoute(context: TeamsRouteContext): Promise<Response> {
  try { return await route(context); } catch (error) {
    if (error instanceof TeamError) throw new AgentApiError(error.code, error.message, error.reason);
    throw error;
  }
}

async function route({ request, url, rest, accountId, service, body }: TeamsRouteContext): Promise<Response> {
  if (url.search !== "") throw new AgentApiError("invalid_request", "This route takes no query parameters.");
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
