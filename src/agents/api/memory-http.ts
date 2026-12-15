/**
 * Memory routes of the Agent API (capabilities `groupMemory` & `personalMemory`). Owner door, management preset only,
 * and only for an Agent the caller owns:
 *
 *   GET  /agents/:owner/:agent/dream-report                       the Dream report with per-group sections (candidates, gates, decision state)
 *   POST /agents/:owner/:agent/dream-report/decisions             {reportId, decisions: [{candidateId, decision}], groupPolicy?, groupId?}
 *   POST /agents/:owner/:agent/dream                              trigger a manual Dream pass for this Agent (bounded per day)
 *   GET|PUT /agents/:owner/:agent/groups/:groupId/memory          the owner's per-group settings {promote, onLeave}
 *   POST /agents/:owner/:agent/groups/:groupId/forget             {alsoPromoted}: forget what the Agent learnt in the group
 *   PUT  /agents/:owner/:agent/memories/:candidateId/shareable    {shareable}: null | "groups" | "group:<id>"
 *   GET  /agents/:owner/:agent/memories                           list Agent + cross-Agent person personal memory entries with content
 *   POST /agents/:owner/:agent/memories                           {text, scope?: "agent" | "person", idempotencyKey?}: remember one entry
 *   PUT  /agents/:owner/:agent/memories/:candidateId              {content, expectedRevision?}: edit an active or pending entry
 *   POST /agents/:owner/:agent/memories/:candidateId/confirm      {use?: "profile" | "retrieval", expectedRevision?}: confirm / promote an entry
 *   DELETE /agents/:owner/:agent/memories/:candidateId            (?expectedRevision=): irreversibly forget one entry
 *
 * The rules live in `src/memory`; this file is parsing, framing and the mapping of {@link PersonalMemoryError} onto the closed error set.
 */
import { PersonalMemoryError, type PersonalMemoryService } from "../../knowledge/personal-memory-service.ts";
import { AgentApiError } from "./contract.ts";

const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: SECURITY_HEADERS });

export function memoryFailure(error: PersonalMemoryError): AgentApiError {
  const toolCode = error.code;
  switch (error.code) {
    case "not_found": return new AgentApiError("not_found", error.message, toolCode);
    case "forbidden": return new AgentApiError("not_granted", error.message, toolCode);
    case "revision_conflict": return new AgentApiError("revision_conflict", error.message, toolCode);
    case "unavailable": return new AgentApiError("unavailable", error.message, toolCode);
    default: return new AgentApiError("invalid_request", error.message, toolCode);
  }
}

export interface MemoryRouteContext {
  request: Request;
  /** The path after `/api/agent/v1`, split and decoded; `rest[0]` is `agents`. */
  rest: string[];
  accountId: string;
  management: boolean;
  /** Whether the caller owns this Agent. */
  owns(agentId: string): boolean;
  memory: PersonalMemoryService | null;
  body(allowed: readonly string[]): Promise<Record<string, unknown>>;
}

/** Whether the path is one of the memory routes (so the caller dispatches here rather than to another `agents/...` route). */
export function isMemoryRoute(rest: string[]): boolean {
  const [head, , , a, b, c] = rest;
  if (head !== "agents") return false;
  if (rest.length === 4 && (a === "dream-report" || a === "dream" || a === "memories")) return true;
  if (rest.length === 5 && a === "dream-report" && b === "decisions") return true;
  if (rest.length === 5 && a === "memories" && b !== undefined && b !== "") return true;
  if (rest.length === 6 && a === "groups" && c === "memory") return true;
  if (rest.length === 6 && a === "groups" && c === "forget") return true;
  return rest.length === 6 && a === "memories" && (c === "shareable" || c === "confirm");
}

function optionalRevision(value: unknown, field = "expectedRevision"): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AgentApiError("invalid_request", `${field} must be a positive integer.`);
  }
  return value;
}

export async function handleMemoryRoute(ctx: MemoryRouteContext): Promise<Response> {
  const { request, rest } = ctx;
  const method = request.method;
  const allow = (...methods: string[]): void => { if (!methods.includes(method)) throw new AgentApiError("method_not_allowed", `${methods.join(" or ")} is required.`); };
  if (!ctx.management) throw new AgentApiError("scope_required", "This operation requires a management-preset credential.");
  const [, owner, agentId, area, second, third] = rest;
  if (owner !== ctx.accountId || agentId === undefined || !ctx.owns(agentId)) throw new AgentApiError("not_found", "Agent not found.");
  if (ctx.memory === null) throw new AgentApiError("unavailable", "Personal memory is unavailable in this deployment.");
  const scope = { accountId: ctx.accountId, agentId };
  try {
    if (area === "dream-report" && rest.length === 4) { allow("GET"); return json({ report: ctx.memory.dreamReport(scope) }); }
    if (area === "dream" && rest.length === 4) { allow("POST"); return json({ dream: ctx.memory.dreamNow(scope) }); }
    if (area === "dream-report" && second === "decisions") {
      allow("POST");
      const body = await ctx.body(["reportId", "decisions", "groupPolicy", "groupId"]);
      if (typeof body.reportId !== "string" || !Array.isArray(body.decisions) || body.decisions.length > 100) throw new AgentApiError("invalid_request", "reportId and decisions (at most 100) are required.");
      const decisions = body.decisions.map((item, index) => {
        const row = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
        if (typeof row.candidateId !== "string" || (row.decision !== "approve" && row.decision !== "reject") || Object.keys(row).some(key => key !== "candidateId" && key !== "decision")) {
          throw new AgentApiError("invalid_request", `decisions[${index}] must be {candidateId, decision: approve | reject}.`);
        }
        return { candidateId: row.candidateId, decision: row.decision as "approve" | "reject" };
      });
      if (body.groupPolicy !== undefined && body.groupPolicy !== "never") throw new AgentApiError("invalid_request", "groupPolicy can only be never.");
      if (body.groupId !== undefined && typeof body.groupId !== "string") throw new AgentApiError("invalid_request", "groupId must be a string.");
      return json(ctx.memory.dreamDecide(scope, { reportId: body.reportId, decisions, ...(body.groupPolicy === "never" ? { groupPolicy: "never" as const } : {}), ...(typeof body.groupId === "string" ? { groupId: body.groupId } : {}) }));
    }
    if (area === "groups" && third === "memory") {
      allow("GET", "PUT");
      if (method === "GET") return json({ settings: ctx.memory.groupMemorySettings(scope, second!) });
      const body = await ctx.body(["promote", "onLeave"]);
      if (body.promote !== undefined && body.promote !== "ask" && body.promote !== "auto" && body.promote !== "never") throw new AgentApiError("invalid_request", "promote must be ask, auto or never.");
      if (body.onLeave !== undefined && body.onLeave !== "purge" && body.onLeave !== "archive_30d") throw new AgentApiError("invalid_request", "onLeave must be purge or archive_30d.");
      const patch: { promote?: "ask" | "auto" | "never"; onLeave?: "purge" | "archive_30d" } = { ...(body.promote === undefined ? {} : { promote: body.promote }), ...(body.onLeave === undefined ? {} : { onLeave: body.onLeave }) };
      return json({ settings: ctx.memory.groupMemorySettings(scope, second!, patch) });
    }
    if (area === "groups" && third === "forget") {
      allow("POST");
      const body = await ctx.body(["alsoPromoted"]);
      if (typeof body.alsoPromoted !== "boolean") throw new AgentApiError("invalid_request", "alsoPromoted must be true or false.");
      return json({ forgotten: ctx.memory.forgetGroup(scope, second!, body.alsoPromoted) });
    }
    if (area === "memories" && rest.length === 4) {
      allow("GET", "POST");
      if (method === "GET") {
        const url = new URL(request.url);
        for (const key of url.searchParams.keys()) {
          if (key !== "status" && key !== "limit") throw new AgentApiError("invalid_request", `unknown query parameter ${key}.`);
        }
        const statusRaw = url.searchParams.get("status") ?? "active";
        if (statusRaw !== "active" && statusRaw !== "pending" && statusRaw !== "all") throw new AgentApiError("invalid_request", "status must be active, pending or all.");
        const limitRaw = url.searchParams.get("limit");
        let limit = 100;
        if (limitRaw !== null) {
          if (!/^\d+$/u.test(limitRaw)) throw new AgentApiError("invalid_request", "limit must be an integer between 1 and 200.");
          limit = Number(limitRaw);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new AgentApiError("invalid_request", "limit must be an integer between 1 and 200.");
        }
        const agent = ctx.memory.listDetails(scope, { status: statusRaw, limit });
        const person = ctx.memory.listDetails({ ...scope, layer: "person" }, { status: statusRaw, limit });
        return json({ agent: agent.entries, person: person.entries, forgetEpoch: agent.forgetEpoch, personForgetEpoch: person.forgetEpoch });
      }
      const body = await ctx.body(["text", "scope", "idempotencyKey"]);
      if (typeof body.text !== "string" || body.text.trim() === "") throw new AgentApiError("invalid_request", "text is required.");
      if (body.scope !== undefined && body.scope !== "agent" && body.scope !== "person") throw new AgentApiError("invalid_request", "scope must be agent or person.");
      if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || body.idempotencyKey === "")) throw new AgentApiError("invalid_request", "idempotencyKey must be a non-empty string.");
      const remembered = ctx.memory.remember(scope, {
        text: body.text,
        ...(body.scope === undefined ? {} : { scope: body.scope }),
        ...(body.idempotencyKey === undefined ? {} : { idempotencyKey: body.idempotencyKey }),
      });
      return json({ remembered }, 201);
    }
    if (area === "memories" && rest.length === 5) {
      allow("PUT", "DELETE");
      if (method === "PUT") {
        const body = await ctx.body(["content", "expectedRevision"]);
        if (typeof body.content !== "string" || body.content.trim() === "") throw new AgentApiError("invalid_request", "content is required.");
        const expectedRevision = optionalRevision(body.expectedRevision);
        return json({ memory: ctx.memory.edit(scope, second!, { content: body.content, ...(expectedRevision === undefined ? {} : { expectedRevision }) }) });
      }
      const url = new URL(request.url);
      for (const key of url.searchParams.keys()) {
        if (key !== "expectedRevision") throw new AgentApiError("invalid_request", `unknown query parameter ${key}.`);
      }
      const revRaw = url.searchParams.get("expectedRevision");
      let expectedRevision: number | undefined;
      if (revRaw !== null) {
        if (!/^\d+$/u.test(revRaw)) throw new AgentApiError("invalid_request", "expectedRevision must be a positive integer.");
        expectedRevision = optionalRevision(Number(revRaw));
      }
      return json({ forgotten: ctx.memory.forget(scope, second!, expectedRevision) });
    }
    if (area === "memories" && third === "confirm") {
      allow("POST");
      const body = request.body === null ? {} : await ctx.body(["use", "expectedRevision"]);
      if (body.use !== undefined && body.use !== "profile" && body.use !== "retrieval") throw new AgentApiError("invalid_request", "use must be profile or retrieval.");
      const expectedRevision = optionalRevision(body.expectedRevision);
      return json({ memory: ctx.memory.confirm(scope, second!, { ...(body.use === undefined ? {} : { use: body.use }), ...(expectedRevision === undefined ? {} : { expectedRevision }) }) });
    }
    if (area === "memories" && third === "shareable") {
      allow("PUT");
      const body = await ctx.body(["shareable"]);
      if (!Object.hasOwn(body, "shareable")) throw new AgentApiError("invalid_request", "shareable is required (null, \"groups\" or \"group:<groupId>\").");
      return json(ctx.memory.setShareable(scope, second!, body.shareable as never));
    }
  } catch (error) {
    if (error instanceof PersonalMemoryError) throw memoryFailure(error);
    throw error;
  }
  throw new AgentApiError("not_found", "Not found.");
}
