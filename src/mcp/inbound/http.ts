import {
  MCP_INBOUND_PATH, MCP_INBOUND_PROTOCOL_VERSION, MCP_INBOUND_SERVER_NAME, MCP_INBOUND_SERVER_VERSION,
  MCP_MAX_REQUEST_BYTES, MCP_TOOLS, MANAGEMENT_MCP_TOOLS, TENANT_AGENT_TOOLS, toolError, type McpPrincipal, type ToolOutcome,
} from "./tools.ts";

export type McpAuthResult =
  | { ok: true; principal: McpPrincipal }
  | { ok: false; status: number; code: string; message: string };

export interface McpInboundOptions {
  /**
   * Authenticates a request. Implementations must read only the Authorization bearer: a cookie, even a valid session,
   * is never an MCP credential. A worker additionally verifies the trusted principal header against its own account.
   */
  authenticate(request: Request): McpAuthResult | Promise<McpAuthResult>;
  /** Tools executed in this process (server info, Agent reads, tasks, read-only listings). */
  execute(principal: McpPrincipal, name: string, args: Record<string, unknown>): Promise<ToolOutcome>;
  /**
   * Parent only: hand a tenant-Agent write to the account's worker. The callback must replace the user's bearer with the
   * worker token and send `x-voxloom-mcp-principal`; returning null falls back to local execution.
   */
  forwardTenantTool?(input: { request: Request; text: string; principal: McpPrincipal; name: string; args: Record<string, unknown> }): Promise<Response | ToolOutcome | null>;
  /**
   * Parent only: a platform-level refusal checked before forwarding (for example a group grant the tenant cannot see).
   */
  beforeTenantTool?(name: string, args: Record<string, unknown>, principal: McpPrincipal): { isError: boolean; payload: unknown } | null;
  /** Issues a recoverable anonymous session for an unauthenticated initialize. */
  createAnonymousSession?(recoveryCode?: string): { sessionId: string; principal: McpPrincipal; recoveryCode?: string } | null;
}

const json = (body: unknown, status = 200): Response => Response.json(body, {
  status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" },
});
const rpcResult = (id: string | number | null, result: unknown): Response => json({ jsonrpc: "2.0", id, result });
const rpcError = (id: string | number | null, code: number, message: string): Response =>
  json({ jsonrpc: "2.0", id, error: { code, message } });

/** Bound the bytes actually read: chunked requests have no usable content-length and must not be buffered unbounded. Null means over the limit. */
export async function readBoundedBody(request: Request, limit: number): Promise<Buffer | null> {
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader !== undefined) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Inbound MCP (JSON-RPC 2.0 over Streamable HTTP, POST only). Mounted on the console's public `/api/mcp/v1`, separate
 * from the loopback `/mcp` mount proxy; no session id and no SSE are needed for the stateless tools offered here.
 */
export class McpInboundHttp {
  constructor(private readonly options: McpInboundOptions) {}

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.pathname !== MCP_INBOUND_PATH) return null;
    const auth = await this.options.authenticate(request);
    if (!auth.ok) return json({ code: auth.code, message: auth.message }, auth.status);
    if (request.method !== "POST") return json({ code: "method_not_allowed", message: "POST is required." }, 405);
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return json({ code: "unsupported_media_type", message: "application/json is required." }, 415);
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MCP_MAX_REQUEST_BYTES) {
      return json({ code: "payload_too_large", message: "Request body is too large." }, 413);
    }
    let text: string;
    try {
      const bytes = await readBoundedBody(request, MCP_MAX_REQUEST_BYTES);
      if (bytes === null) return json({ code: "payload_too_large", message: "Request body is too large." }, 413);
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return rpcError(null, -32700, "Invalid JSON");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, "Invalid JSON");
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string"
      || ("id" in parsed && typeof parsed.id !== "string" && !(typeof parsed.id === "number" && Number.isSafeInteger(parsed.id)))) {
      return rpcError(null, -32600, "Invalid request");
    }
    const notification = !("id" in parsed);
    const id = typeof parsed.id === "string" || typeof parsed.id === "number" ? parsed.id : null;
    const method = parsed.method;
    if (!["initialize", "ping", "notifications/initialized", "tools/list", "tools/call"].includes(method)) {
      return notification ? new Response(null, { status: 202 }) : rpcError(id, -32601, "Method not supported");
    }
    if (method === "notifications/initialized") {
      return notification ? new Response(null, { status: 202 }) : rpcError(id, -32600, "Invalid request");
    }
    if (notification) return new Response(null, { status: 202 });
    const params = parsed.params === undefined ? {} : parsed.params;
    if (!isRecord(params)) return rpcError(id, -32602, "Invalid parameters");
    try {
      if (method === "initialize") {
        const requested = params.protocolVersion;
        const recoveryCode = params.recoveryCode === undefined ? undefined : params.recoveryCode;
        if (recoveryCode !== undefined && (typeof recoveryCode !== "string" || !/^vgr_[0-9a-f]{64}$/u.test(recoveryCode))) {
          return rpcError(id, -32602, "Invalid recovery code.");
        }
        const result: Record<string, unknown> = {
          protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18"].includes(String(requested))
            ? requested : MCP_INBOUND_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_INBOUND_SERVER_NAME, version: MCP_INBOUND_SERVER_VERSION },
          instructions: "VoxLoom Agents and isolated task runs. Use list_agents or list_agent_entries to choose a published or granted Agent; an entry's ownerLabel is the publisher name shown by @publisher/agent, while ref remains the stable authority. submit_task is asynchronous and returns immediately with a durable taskId: retain the service/taskId and end the current turn after reporting it. Do not poll get_task/task_events in a loop; the task keeps running without this connection, and a host may own background notification. Query later once when the person asks or when a host notice arrives. A lost transport response is outcome_unknown, not permission to submit a new key. Reconnecting does not cancel a task. Read the current approval revision before reply/approve and the Agent/entry revision before update/publish. Capability-widening Agent edits and publication beyond a granted entry or to anonymous execution need the owner's interactive confirmation; this channel cannot acknowledge them. An anonymous client receives voxloom.recoveryCode once; pass it back on a later initialize to reattach the same guest tasks after losing the session capability. An anonymous submit_task also returns a task-scoped receipt; retain it and pass receipt (never a URL) to get_task/task_events/artifacts if that session is lost. Every failure names a stable code.",
        };
        // An anonymous initialize creates a bounded, recoverable task capability. It is never a task id or a cookie.
        if (auth.principal.anonymous === true && this.options.createAnonymousSession !== undefined) {
          const session = recoveryCode === undefined ? this.options.createAnonymousSession() : this.options.createAnonymousSession(recoveryCode);
          if (session === null) return rpcError(id, -32001, "Invalid or expired recovery code.");
          result.voxloom = { recoveryCode: session.recoveryCode ?? null };
          const response = json({ jsonrpc: "2.0", id, result });
          response.headers.set("mcp-session-id", session.sessionId);
          return response;
        }
        return json({ jsonrpc: "2.0", id, result });
      }
      if (method === "ping") return rpcResult(id, {});
      if (method === "tools/list") return rpcResult(id, { tools: MCP_TOOLS });
      const name = params.name;
      if (typeof name !== "string" || name.length === 0 || name.length > 80) return rpcError(id, -32602, "Invalid parameters");
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isRecord(args)) return rpcError(id, -32602, "Invalid parameters");
      // Anonymous callers may only discover published Agents, unless a task-scoped receipt authorizes that one task.
      const receiptAuthorized = typeof args.receipt === "string"
        && ["get_task", "task_events", "list_task_artifacts", "get_task_artifact", "reply_task", "cancel_task", "revoke_task_receipt"].includes(name);
      if (auth.principal.anonymous === true && !receiptAuthorized && !["server_info", "list_agents", "get_agent", "list_agent_entries"].includes(name)) {
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ code: "auth_required", message: "This operation needs a personal mcp-scoped token." }) }],
          isError: true,
        });
      }
      if (auth.principal.preset === "usage" && MANAGEMENT_MCP_TOOLS.has(name)) {
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ code: "scope_required", message: "This operation requires a management-preset credential." }) }],
          isError: true,
        });
      }
      if (TENANT_AGENT_TOOLS.has(name)) {
        const refused = this.options.beforeTenantTool?.(name, args, auth.principal) ?? null;
        if (refused !== null) {
          return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(refused.payload) }], isError: true });
        }
        if (this.options.forwardTenantTool !== undefined) {
          const forwarded = await this.options.forwardTenantTool({ request, text, principal: auth.principal, name, args });
          if (forwarded instanceof Response) return forwarded;
          if (forwarded !== null) return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(forwarded.payload) }], isError: forwarded.isError });
        }
      }
      const outcome = await this.options.execute(auth.principal, name, args);
      const result: { content: Array<{ type: "text"; text: string }>; isError?: true } = {
        content: [{ type: "text", text: JSON.stringify(outcome.payload) }],
      };
      if (outcome.isError) result.isError = true;
      return rpcResult(id, result);
    } catch {
      const failure = toolError("internal_error", "The operation could not be completed.");
      return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(failure.payload) }], isError: true });
    }
  }
}
