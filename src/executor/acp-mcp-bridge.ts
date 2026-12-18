import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { inProcess } from "@aerie/agent-core";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

interface ExposedTool {
  readonly mcpName: string;
  readonly canonicalName: string;
  readonly provider: inProcess.HostCapabilityProvider;
  readonly operation: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface AcpMcpBridgeToolEvent {
  readonly phase: "requested" | "completed" | "failed";
  readonly toolName: string;
  readonly mcpName: string;
  readonly callId: string;
  readonly args?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface AcpMcpBridgeOptions {
  readonly providers: readonly inProcess.HostCapabilityProvider[];
  readonly binding: inProcess.HostCapabilityBinding;
  readonly clientRequestId: string;
  readonly originClientRequestId?: string | undefined;
  readonly sessionId: string;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly onToolEvent?: ((event: AcpMcpBridgeToolEvent) => void) | undefined;
}

export interface AcpMcpBridgeHandle {
  readonly url: string;
  readonly token: string;
  readonly serverName: "voxloom";
  readonly tools: ReadonlyArray<{ readonly mcpName: string; readonly canonicalName: string }>;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toMcpToolName(namespace: string, operation: string): string | null {
  const raw = `${namespace}__${operation}`.replace(/[^A-Za-z0-9_-]/g, "_");
  if (raw.length === 0 || raw.length > 64 || !MCP_TOOL_NAME_RE.test(raw)) return null;
  return raw;
}

function bearerMatches(header: string | null, expected: string): boolean {
  if (header === null) return false;
  const want = Buffer.from(`Bearer ${expected}`, "utf8");
  const got = Buffer.from(header, "utf8");
  return got.byteLength === want.byteLength && timingSafeEqual(got, want);
}

function jsonRpcResponse(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Per-run loopback Streamable-HTTP MCP server that exposes a run's granted VoxLoom
 * `HostCapabilityProvider` operations (`agent_self`, `agent_call`, `agent_artifacts`,
 * `voxloom_admin`, etc.) to an ACP CLI process.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1:0` with a per-run random 32-byte Bearer token.
 * - Exposes ONLY operations explicitly listed in `binding.grants`.
 * - Every call runs through the existing VoxLoom capability provider (which enforces
 *   run liveness, owner authority, revision checks, Change cards, and link deadlines).
 */
export function startAcpMcpBridge(options: AcpMcpBridgeOptions): AcpMcpBridgeHandle | null {
  const providerById = new Map<string, inProcess.HostCapabilityProvider>();
  for (const provider of options.providers) {
    providerById.set(provider.provider_id, provider);
  }

  const toolsByMcpName = new Map<string, ExposedTool>();
  const toolList: ExposedTool[] = [];
  for (const grant of options.binding.grants) {
    const provider = providerById.get(grant.provider_id);
    if (provider === undefined) continue;
    for (const operation of grant.operations) {
      const spec = provider.operations[operation];
      if (spec === undefined) continue;
      const mcpName = toMcpToolName(provider.namespace, operation);
      if (mcpName === null || toolsByMcpName.has(mcpName)) continue;
      const entry: ExposedTool = {
        mcpName,
        canonicalName: `${provider.namespace}.${operation}`,
        provider,
        operation,
        description: spec.description,
        inputSchema: spec.parameters,
      };
      toolsByMcpName.set(mcpName, entry);
      toolList.push(entry);
    }
  }

  if (toolList.length === 0) return null;

  const token = randomBytes(32).toString("hex");
  const originClientRequestId = options.originClientRequestId ?? options.clientRequestId;

  const handleMessage = async (raw: unknown): Promise<Record<string, unknown> | null> => {
    if (!isRecord(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
      return jsonRpcError(null, -32600, "Invalid JSON-RPC request");
    }
    const id = typeof raw.id === "string" || typeof raw.id === "number" ? raw.id : null;
    const isNotification = raw.id === undefined;
    const method = raw.method;
    const params = isRecord(raw.params) ? raw.params : {};

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }
    if (method === "initialize") {
      const protocolVersion = typeof params.protocolVersion === "string" && params.protocolVersion.trim() !== ""
        ? params.protocolVersion.trim()
        : "2025-03-26";
      return jsonRpcResponse(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "voxloom", version: "1.0.0" },
      });
    }
    if (method === "ping") {
      return jsonRpcResponse(id, {});
    }
    if (method === "tools/list") {
      return jsonRpcResponse(id, {
        tools: toolList.map((tool) => ({
          name: tool.mcpName,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    }
    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const tool = toolsByMcpName.get(name);
      if (tool === undefined) {
        return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
      }
      if (options.signal.aborted) {
        return jsonRpcResponse(id, {
          content: [{ type: "text", text: JSON.stringify({ error: "cancelled", message: "The run has ended." }) }],
          isError: true,
        });
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      const callId = randomUUID();
      options.onToolEvent?.({
        phase: "requested",
        toolName: tool.canonicalName,
        mcpName: tool.mcpName,
        callId,
        args,
      });
      const context: inProcess.HostCapabilityInvocationContext = {
        provider_id: tool.provider.provider_id,
        subject_id: options.binding.subject_id,
        subject_revision: options.binding.subject_revision,
        session_id: options.sessionId,
        run_id: options.runId,
        client_request_id: options.clientRequestId,
        origin_client_request_id: originClientRequestId,
        call_id: callId,
        signal: options.signal,
      };
      try {
        const result = await tool.provider.invoke(context, tool.operation, args);
        options.onToolEvent?.({
          phase: "completed",
          toolName: tool.canonicalName,
          mcpName: tool.mcpName,
          callId,
          result,
        });
        return jsonRpcResponse(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: false,
        });
      } catch (error) {
        const errorCode = error instanceof inProcess.HostCapabilityError
          ? error.code
          : typeof (error as { code?: unknown } | null)?.code === "string"
            ? String((error as { code: string }).code)
            : "capability_failed";
        const errorMessage = error instanceof Error ? error.message : String(error);
        options.onToolEvent?.({
          phase: "failed",
          toolName: tool.canonicalName,
          mcpName: tool.mcpName,
          callId,
          errorCode,
          errorMessage,
        });
        return jsonRpcResponse(id, {
          content: [{ type: "text", text: JSON.stringify({ error: errorCode, message: errorMessage }) }],
          isError: true,
        });
      }
    }
    if (isNotification) return null;
    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  };

  const hasToolCall = (value: unknown): boolean =>
    (isRecord(value) && value.method === "tools/call")
    || (Array.isArray(value) && value.some((item) => isRecord(item) && item.method === "tools/call"));

  let server: ReturnType<typeof Bun.serve> | null = null;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/mcp") return new Response("Not found", { status: 404 });
      if (!bearerMatches(request.headers.get("authorization"), token)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (request.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST, DELETE" } });
      }
      const declaredLength = Number(request.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        return new Response("Payload Too Large", { status: 413 });
      }
      let bodyText: string;
      try {
        const buffer = await request.arrayBuffer();
        if (buffer.byteLength > MAX_BODY_BYTES) return new Response("Payload Too Large", { status: 413 });
        bodyText = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch {
        return Response.json(jsonRpcError(null, -32700, "Invalid UTF-8 body"), { status: 400 });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        return Response.json(jsonRpcError(null, -32700, "Parse error"), { status: 400 });
      }
      if (hasToolCall(parsed)) {
        // Long-running host capability calls (e.g. approval waits or delegated agent calls) can exceed 255s.
        try { server?.timeout(request, 0); } catch { /* best effort */ }
      }
      if (Array.isArray(parsed)) {
        const responses = (await Promise.all(parsed.map((item) => handleMessage(item))))
          .filter((item): item is Record<string, unknown> => item !== null);
        if (responses.length === 0) return new Response(null, { status: 202 });
        return Response.json(responses, { status: 200 });
      }
      const response = await handleMessage(parsed);
      if (response === null) return new Response(null, { status: 202 });
      return Response.json(response, { status: 200 });
    },
  });

  const listener = server;
  const url = `http://127.0.0.1:${listener.port}/mcp`;
  let closed = false;
  return {
    url,
    token,
    serverName: "voxloom",
    tools: toolList.map((tool) => ({ mcpName: tool.mcpName, canonicalName: tool.canonicalName })),
    async close() {
      if (closed) return;
      closed = true;
      await listener.stop(true);
    },
  };
}
