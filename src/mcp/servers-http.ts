import { randomUUID } from "node:crypto";

import { z } from "zod";

import { accountJson, AccountHttpError, readAccountJson } from "../accounts/http.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { parseMcpServerConfig, readSettings } from "../config/settings.ts";
import { mcpLevelRank, type McpToolLevel } from "./servers.ts";
import { checkMcpEndpoint, type McpEndpointDecision } from "./endpoint-policy.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { McpError } from "./client.ts";
import {
  credentialStateOf, MCP_STATUS_CONCURRENCY, McpStatusStore, needsProbe, probeAndRecord, statusOf,
} from "./server-status.ts";
import type { McpScopeToolsResult } from "./mount-host.ts";
import {
  addMcpServer,
  authenticateMcpHeadless,
  beginMcpBrowserAuth,
  clearMcpCredential,
  clearMcpSecretHeaders,
  listMcpServers,
  McpServerError,
  probeMcpDraft,
  removeMcpServer,
  setMcpCredential,
  setMcpSecretHeaders,
  updateMcpServer,
  type McpListedServer,
  type McpServiceOptions,
} from "./servers.ts";

const ROUTE = /^\/api\/admin\/v1\/mcp\/(?:(available)|(test-draft)|servers(?:\/([^/]+)(?:\/(test|tools|credential|oauth\/begin|oauth\/finish))?)?)$/u;
const FLOW_TTL_MS = 10 * 60_000;
const MAX_FLOWS = 16;

export interface McpHttpContext {
  /** The scope's settings (platform for the operator, the tenant for an account worker). */
  paths: VoxLoomPaths;
  credentials: CredentialStore;
  /** Ids of the Agents in this scope that mount `serverId`. */
  agentsUsing: (serverId: string) => string[];
  /** Ids of the installations in this scope whose group-shared tools come from `serverId`. */
  installationsSharing?: ((serverId: string) => string[]) | undefined;
  /** Live `tools/list` of one server in this scope with run-time tiers (the mount host's `tools`). */
  tools?: ((serverId: string) => Promise<McpScopeToolsResult>) | undefined;
  /** Operator only (absent in account workers): `tools/list` of a server in another account's scope, for `?source=`. */
  sourceTools?: ((accountId: string, serverId: string) => Promise<McpScopeToolsResult>) | undefined;
  /** Display names for `usedBy` (absent: the id). */
  agentName?: ((agentId: string) => string | undefined) | undefined;
  installationLabel?: ((installationId: string) => string | undefined) | undefined;
  /** A user override of a tool's risk level was saved (persistent audit `mcp.tool_level`). */
  onToolLevelChange?: ((change: { serverId: string; tool: string; from: string; to: string; principal: string }) => void) | undefined;
  /** Who OAuth flows are bound to: "operator" on the root console, the account id in a worker. */
  principal: string;
  service?: McpServiceOptions | undefined;
  now?: (() => number) | undefined;
  /** Test seam for the endpoint policy; defaults to the system resolver. */
  resolveHost?: ((hostname: string) => Promise<string[]>) | undefined;
}

const authSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("bearer") }).strict(),
  z.object({ kind: z.literal("headers") }).strict(),
  z.object({
    kind: z.literal("oauth"),
    resource: z.string().max(2_000).optional(),
    authorizationServer: z.string().max(2_000).optional(),
    clientId: z.string().max(256).optional(),
    scopes: z.array(z.string().max(128)).max(32).optional(),
    headless: z.object({
      endpoint: z.string().max(2_000),
      tool: z.string().max(128).optional(),
      codeArgument: z.string().max(128).optional(),
    }).strict().optional(),
  }).strict(),
]);
const secretHeadersSchema = z.record(z.string().max(64), z.string().min(1).max(2_048));
const putBodySchema = z.object({
  label: z.string().max(200),
  url: z.string().max(2_000),
  auth: authSchema,
  headers: z.record(z.string().max(64), z.string().max(512)).optional(),
  timeoutMs: z.number().int().optional(),
  readOnly: z.boolean(),
  tools: z.object({
    allow: z.array(z.string().max(128)).max(64).optional(),
    deny: z.array(z.string().max(128)).max(64).optional(),
    confirm: z.array(z.string().max(128)).max(64).optional(),
    levels: z.record(z.string().max(128), z.enum(["read", "write", "high"])).optional(),
  }).strict().optional(),
  bearer: z.string().max(8_192).optional(),
  /** Declared secret header names (values stay as they are); omitted keeps the stored set. */
  secretHeaderNames: z.array(z.string().max(64)).max(8).optional(),
  /** Write-only secret header values; omitted keeps them. Rotate or clear through the credential route. */
  secretHeaders: secretHeadersSchema.optional(),
  acknowledged: z.array(z.string().max(500)).max(200).default([]),
}).strict();
const draftBodySchema = z.object({
  label: z.string().max(200),
  url: z.string().max(2_000),
  auth: authSchema,
  headers: z.record(z.string().max(64), z.string().max(512)).optional(),
  timeoutMs: z.number().int().optional(),
  readOnly: z.boolean().default(true),
  tools: putBodySchema.shape.tools,
  bearer: z.string().max(8_192).optional(),
  secretHeaders: secretHeadersSchema.optional(),
  /** `private` acknowledges a private/loopback endpoint, exactly like the CLI `--ack private`. */
  acknowledged: z.array(z.string().max(500)).max(200).default([]),
}).strict();
const credentialBodySchema = z.union([
  z.object({ bearer: z.string().max(8_192) }).strict(),
  z.object({ secretHeaders: secretHeadersSchema }).strict(),
  z.object({ clearHeaders: z.array(z.string().max(64)).min(1).max(8) }).strict(),
  z.object({ code: z.string().min(1).max(8_192) }).strict(),
  z.object({ clear: z.literal(true) }).strict(),
]);
const finishBodySchema = z.object({ flowId: z.string().max(100), code: z.string().min(1).max(8_192) }).strict();

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response =>
  accountJson(status, { code, message, ...extra });

async function readOptionalBody(request: Request): Promise<void> {
  const text = (await request.text()).trim();
  if (text === "") return;
  z.object({}).strict().parse(JSON.parse(text));
}

/** Stable, secret-free failure of an upstream exchange. */
function exchangeFailure(error: McpError, headless: boolean): Response {
  const code = headless
    ? (error.code === "tool_error" ? "headless_code_rejected" : error.code === "invalid_response" ? "headless_response_unrecognised" : error.code)
    : (error.code === "invalid_response" ? "invalid_code" : error.code);
  return fail(422, code, "The server did not accept the sign-in.");
}

function zodMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue === undefined ? "One or more fields are invalid." : `${issue.path.join(".") || "request"}: ${issue.message}`.slice(0, 300);
}

interface Flow {
  principal: string;
  serverId: string;
  expiresAt: number;
  finish: (pasted: string) => Promise<McpListedServer>;
}

/**
 * `/api/admin/v1/mcp/*` for one scope (the operator on the root console, one user inside their account worker).
 * Returns null for any other path. Entries with the `knowloom` profile are knowledge sources and never appear here.
 */
export function createMcpHttpHandler(ctx: McpHttpContext): (request: Request) => Promise<Response | null> {
  const flows = new Map<string, Flow>();
  const now = ctx.now ?? Date.now;
  const visible = (): McpListedServer[] => listMcpServers(ctx.paths, ctx.credentials).filter((server) => server.profile !== "knowloom");
  const exists = (serverId: string): boolean => visible().some((server) => server.serverId === serverId);
  const require = (serverId: string): void => {
    if (!exists(serverId)) throw new McpServerError("not_found", "MCP server not found.");
  };
  const cache = new McpStatusStore(ctx.paths.root);
  const inflight = new Map<string, Promise<unknown>>();
  const probeDeps = () => ({ store: ctx.credentials, cache, now, service: ctx.service });
  /** One probe per server at a time; concurrent callers share it. */
  const probeOnce = <T>(serverId: string, run: () => Promise<T>): Promise<T> => {
    const running = inflight.get(serverId) as Promise<T> | undefined;
    if (running !== undefined) return running;
    const started = run().finally(() => inflight.delete(serverId));
    inflight.set(serverId, started);
    return started;
  };
  const usedBy = (serverId: string) => ({
    agents: ctx.agentsUsing(serverId).map((agentId) => ({ agentId, displayName: ctx.agentName?.(agentId) ?? agentId })),
    installations: (ctx.installationsSharing?.(serverId) ?? []).map((installationId) => ({ installationId, label: ctx.installationLabel?.(installationId) ?? installationId })),
  });
  /** `refresh`: absent = cached only, `stale` = unchecked / older than 10 min / changed fingerprint, `all` = everything. */
  async function listing(refresh: string | null): Promise<Response> {
    if (refresh !== null && refresh !== "stale" && refresh !== "all") return fail(400, "invalid_request", "refresh must be stale or all.");
    const servers = visible();
    if (refresh !== null) {
      const configs = readSettings(ctx.paths).mcpServers.filter((config) =>
        (config.transport !== "streamable-http" || config.profile !== "knowloom") && needsProbe(config, ctx.credentials, cache, now(), refresh));
      try {
        const queue = [...configs];
        const worker = async (): Promise<void> => {
          for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
            const config = next;
            try { await probeOnce(config.serverId, () => probeAndRecord(config, probeDeps())); } catch { /* the entry keeps its last status */ }
          }
        };
        await Promise.all(Array.from({ length: Math.min(MCP_STATUS_CONCURRENCY, queue.length) }, worker));
      } catch {
        return fail(502, "status_probe_failed", "MCP server status could not be refreshed.");
      }
    }
    const configs = new Map(readSettings(ctx.paths).mcpServers.map((config) => [config.serverId, config]));
    return accountJson(200, {
      servers: servers.map((server) => {
        const config = configs.get(server.serverId)!;
        return {
          ...server,
          status: statusOf(config, ctx.credentials, cache),
          credentialState: credentialStateOf(config, ctx.credentials),
          usedBy: usedBy(server.serverId),
        };
      }),
    });
  }

  function suggestId(body: { label: string; url: string }): string {
    const taken = new Set(readSettings(ctx.paths).mcpServers.map((item) => item.serverId));
    const kebab = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40).replace(/-+$/u, "");
    let host = "";
    try { host = new URL(body.url).hostname.replace(/^www\./u, "").replace(/\.[a-z]{2,}$/u, ""); } catch { /* validated later */ }
    let base = kebab(body.label) || kebab(host) || "mcp";
    if (!/^[a-z0-9]/u.test(base)) base = `mcp-${base}`;
    if (!taken.has(base)) return base;
    for (let n = 2; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }

  /** Refuse an endpoint before any credential is attached or a probe is made. Shared by draft and save. */
  async function endpointRefusal(urlText: string, acknowledged: readonly string[]): Promise<Response | null> {
    let url: URL;
    try { url = new URL(urlText); } catch { return fail(400, "invalid_request", "MCP server URL is invalid."); }
    const decision: McpEndpointDecision = await checkMcpEndpoint(url, {
      allowPrivate: acknowledged.includes("private"),
      ...(ctx.resolveHost === undefined ? {} : { resolve: ctx.resolveHost }),
    });
    if (decision === "ok") return null;
    if (decision === "link_local") return fail(400, "link_local_endpoint", "Link-local and metadata MCP hosts are not allowed.");
    if (decision === "private") return fail(409, "confirmation_required", "Private MCP hosts need explicit confirmation.", { changes: ["private"] });
    if (decision === "resolve") return fail(400, "invalid_request", "The MCP server host could not be resolved.");
    if (decision === "credentials") return fail(400, "invalid_request", "The MCP server URL must not contain credentials.");
    if (decision === "scheme") return fail(400, "invalid_request", "MCP server URLs must use http or https.");
    return fail(400, "invalid_request", "The MCP server host is invalid.");
  }

  async function testDraft(request: Request): Promise<Response> {
    const raw = await readAccountJson(request);
    if (typeof raw === "object" && raw !== null && (raw as { auth?: { kind?: unknown } }).auth?.kind === "oauth") {
      return fail(422, "draft_oauth_unsupported", "OAuth servers must be saved before they can be tested.");
    }
    const body = draftBodySchema.parse(raw);
    if (body.bearer !== undefined && body.auth.kind !== "bearer") throw new McpServerError("invalid_request", "A bearer token only applies to bearer authentication.");
    const refused = await endpointRefusal(body.url, body.acknowledged);
    if (refused !== null) return refused;
    const draftSecretNames = Object.keys(body.secretHeaders ?? {});
    const suggestedId = suggestId(body);
    const config = parseMcpServerConfig({
      serverId: "draft", label: body.label.trim(), url: body.url, transport: "streamable-http", auth: body.auth,
      ...(body.headers === undefined || Object.keys(body.headers).length === 0 ? {} : { headers: body.headers }),
      ...(draftSecretNames.length === 0 ? {} : { secretHeaderNames: draftSecretNames }),
      ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs }),
      readOnly: body.readOnly, ...(body.tools === undefined ? {} : { tools: body.tools }),
      ...(body.acknowledged.includes("private") ? { allowPrivate: true } : {}),
      createdAt: new Date(now()).toISOString(),
    });
    const probed = await probeMcpDraft(config, body.bearer, ctx.service ?? {}, body.secretHeaders);
    return accountJson(200, probed.ok
      ? { ok: true, suggestedId, serverInfo: probed.serverInfo, tools: probed.tools }
      : { ok: false, suggestedId, serverInfo: null, tools: [], reason: probed.reason, ...(probed.detail === undefined ? {} : { detail: probed.detail }) });
  }

  const prune = (): void => {
    for (const [id, flow] of flows) if (flow.expiresAt <= now()) flows.delete(id);
  };

  /** Tools of `touched` whose effective level goes down. Unknown upstream facts are judged conservatively. */
  async function lowerings(
    serverId: string, touched: readonly string[], before: Record<string, McpToolLevel>, after: Record<string, McpToolLevel>,
  ): Promise<string[]> {
    let declared: Map<string, McpToolLevel> | null = null;
    const needsLive = touched.some((tool) => before[tool] === undefined || after[tool] === undefined);
    if (needsLive && ctx.tools !== undefined && exists(serverId)) {
      try {
        const listed = await ctx.tools(serverId);
        if (listed.ok) declared = new Map(listed.tools.map((tool) => [tool.name, tool.declared.level] as const));
      } catch { /* judged conservatively below */ }
    }
    return touched.filter((tool) => {
      const from = before[tool] ?? declared?.get(tool) ?? "high";
      const to = after[tool] ?? declared?.get(tool) ?? "read";
      return mcpLevelRank(to) < mcpLevelRank(from);
    });
  }

  function recordLevelChanges(
    serverId: string, touched: readonly string[], before: Record<string, McpToolLevel>, after: Record<string, McpToolLevel>,
  ): void {
    if (touched.length === 0) return;
    try {
      const store = new McpStatusStore(ctx.paths.root);
      const baseline = store.readDeclared(serverId);
      for (const tool of touched) delete baseline[tool]; // a changed override starts a new baseline
      store.writeDeclared(serverId, baseline);
    } catch { /* best effort */ }
    for (const tool of touched) {
      try {
        ctx.onToolLevelChange?.({ serverId, tool, from: before[tool] ?? "default", to: after[tool] ?? "default", principal: ctx.principal });
      } catch { /* the audit is best effort; the change is already saved */ }
    }
  }

  async function put(request: Request, serverId: string): Promise<Response> {
    const body = putBodySchema.parse(await readAccountJson(request));
    const refused = await endpointRefusal(body.url, body.acknowledged);
    if (refused !== null) return refused;
    const all = readSettings(ctx.paths).mcpServers;
    const stored = all.find((item) => item.serverId === serverId);
    if (stored?.transport === "streamable-http" && stored.profile === "knowloom") return fail(409, "already_exists", "This id is used by a knowledge source.");
    if (stored !== undefined && stored.transport !== "streamable-http") {
      return fail(409, "invalid_request", "A stdio MCP server cannot be replaced via streamable-http PUT.");
    }
    if (!body.readOnly && (stored === undefined || stored.readOnly) && !body.acknowledged.includes("write")) {
      return fail(409, "confirmation_required", "Allowing write tools needs explicit confirmation.", { changes: ["write"] });
    }
    // Lowering a tool's risk level (write -> read, high -> write / read) is the user vouching for the tool: it is acknowledged
    // per tool and audited. Raising needs nothing. A level without an override is judged against the live upstream declaration.
    const before = stored?.tools?.levels ?? {};
    const after = body.tools?.levels ?? {};
    const touched = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((tool) => before[tool] !== after[tool]);
    if (touched.length > 0) {
      const lowered = await lowerings(serverId, touched, before, after);
      const missing = lowered.filter((tool) => !body.acknowledged.includes(`tool_level:${tool}`));
      if (missing.length > 0) {
        return fail(409, "confirmation_required", "你确认此工具不会修改数据或对外发送", {
          changes: missing.map((tool) => `tool_level:${tool}`),
          details: { changes: missing.map((tool) => `tool_level:${tool}`) },
        });
      }
    }
    const common = {
      serverId,
      label: body.label.trim(),
      url: body.url,
      auth: body.auth,
      timeoutMs: body.timeoutMs,
      readOnly: body.readOnly,
      tools: body.tools,
      bearerToken: body.bearer,
      secretHeaders: body.secretHeaders,
      secretHeaderNames: body.secretHeaderNames,
      // The human acknowledgement is what authorizes an ongoing private endpoint; keep it on later edits.
      ...(body.acknowledged.includes("private") || (stored?.transport === "streamable-http" && stored.allowPrivate === true) ? { allowPrivate: true } : {}),
    };
    if (stored === undefined) {
      const created = addMcpServer(ctx.paths, ctx.credentials, { ...common, headers: body.headers });
      recordLevelChanges(serverId, touched, before, after);
      return accountJson(201, created);
    }
    const updated = updateMcpServer(ctx.paths, ctx.credentials, {
      ...common, headers: body.headers, keepHeaders: true, keepTimeout: true,
    });
    recordLevelChanges(serverId, touched, before, after);
    return accountJson(200, updated);
  }

  async function credential(request: Request, serverId: string): Promise<Response> {
    const body = credentialBodySchema.parse(await readAccountJson(request));
    require(serverId);
    if ("bearer" in body) return accountJson(200, setMcpCredential(ctx.paths, ctx.credentials, serverId, { kind: "bearer", accessToken: body.bearer }));
    if ("secretHeaders" in body) return accountJson(200, setMcpSecretHeaders(ctx.paths, ctx.credentials, serverId, body.secretHeaders));
    if ("clearHeaders" in body) return accountJson(200, clearMcpSecretHeaders(ctx.paths, ctx.credentials, serverId, body.clearHeaders));
    if ("clear" in body) return accountJson(200, clearMcpCredential(ctx.paths, ctx.credentials, serverId));
    try {
      return accountJson(200, await authenticateMcpHeadless(ctx.paths, ctx.credentials, serverId, body.code, ctx.service ?? {}));
    } catch (error) {
      if (error instanceof McpError) return exchangeFailure(error, true);
      throw error;
    }
  }

  async function begin(request: Request, serverId: string): Promise<Response> {
    await readOptionalBody(request);
    require(serverId);
    let started: Awaited<ReturnType<typeof beginMcpBrowserAuth>>;
    try {
      started = await beginMcpBrowserAuth(ctx.paths, ctx.credentials, serverId, ctx.service ?? {});
    } catch (error) {
      if (error instanceof McpError) return exchangeFailure(error, false);
      throw error;
    }
    prune();
    while (flows.size >= MAX_FLOWS) flows.delete(flows.keys().next().value as string); // oldest first
    const flowId = randomUUID();
    flows.set(flowId, { principal: ctx.principal, serverId, expiresAt: now() + FLOW_TTL_MS, finish: started.finish });
    return accountJson(200, { flowId, url: started.url });
  }

  async function finish(request: Request, serverId: string): Promise<Response> {
    const body = finishBodySchema.parse(await readAccountJson(request));
    require(serverId);
    prune();
    const flow = flows.get(body.flowId);
    if (flow === undefined || flow.serverId !== serverId || flow.principal !== ctx.principal) {
      return fail(410, "flow_expired", "The sign-in expired; start again.");
    }
    flows.delete(body.flowId); // single use
    try {
      return accountJson(200, await flow.finish(body.code));
    } catch (error) {
      if (error instanceof McpError) return exchangeFailure(error, false);
      throw error;
    }
  }

  return async (request) => {
    const match = ROUTE.exec(new URL(request.url).pathname);
    if (match === null) return null;
    const method = request.method;
    const notAllowed = () => fail(405, "method_not_allowed", "Method not allowed.");
    try {
      if (match[1] !== undefined) {
        if (method !== "GET") return notAllowed();
        // `credentialConfigured` here answers "will a call fail for want of a credential": servers without auth are fine.
        return accountJson(200, {
          servers: visible().map((server) => {
            const credentialState = server.credential.state === "partial" ? "missing" : server.credential.state;
            return {
              serverId: server.serverId, label: server.label, readOnly: server.readOnly,
              credentialConfigured: credentialState !== "missing", credentialState,
            };
          }),
        });
      }
      if (match[2] !== undefined) {
        if (method !== "POST") return notAllowed();
        return await testDraft(request);
      }
      if (match[3] === undefined) {
        if (method !== "GET") return notAllowed();
        return await listing(new URL(request.url).searchParams.get("refresh"));
      }
      let serverId: string;
      try {
        serverId = decodeURIComponent(match[3]);
      } catch {
        return fail(400, "invalid_request", "MCP server id is invalid.");
      }
      const action = match[4];
      if (action === undefined) {
        if (method === "PUT") return await put(request, serverId);
        if (method === "DELETE") {
          await readOptionalBody(request);
          require(serverId);
          const agents = ctx.agentsUsing(serverId);
          const installations = ctx.installationsSharing?.(serverId) ?? [];
          if (agents.length > 0 || installations.length > 0) {
            return fail(409, "in_use", "Agents or group conversations still use this MCP server.", { agents, installations });
          }
          removeMcpServer(ctx.paths, ctx.credentials, serverId);
          cache.remove(serverId);
          return new Response(null, { status: 204 });
        }
        return notAllowed();
      }
      if (action === "tools") {
        if (method !== "GET") return notAllowed();
        const source = new URL(request.url).searchParams.get("source");
        let listed: McpScopeToolsResult;
        if (source !== null && source !== "") {
          if (ctx.sourceTools === undefined) return fail(403, "source_not_allowed", "Only the operator can list another account's tools.");
          try {
            listed = await ctx.sourceTools(source, serverId);
          } catch {
            return fail(400, "source_invalid", "The source account is not valid.");
          }
        } else {
          require(serverId);
          if (ctx.tools === undefined) return fail(404, "unknown_server", "Tool listing is not available.");
          listed = await ctx.tools(serverId);
        }
        if (listed.ok) return accountJson(200, { server: listed.server, tools: listed.tools });
        const status = { unknown_server: 404, not_authenticated: 409, unauthorized: 409, unreachable: 502, failed: 502 }[listed.reason];
        return fail(status, listed.reason, listed.detail ? `The MCP server's tools could not be listed (${listed.detail}).` : "The MCP server's tools could not be listed.");
      }
      if (method !== "POST") return notAllowed();
      if (action === "test") {
        await readOptionalBody(request);
        require(serverId);
        const config = readSettings(ctx.paths).mcpServers.find((item) => item.serverId === serverId)!;
        // The explicit test also refreshes the persisted status, so the list shows what the user just saw.
        const { tested } = await probeOnce(serverId, () => probeAndRecord(config, probeDeps()));
        return accountJson(200, tested);
      }
      if (action === "credential") return await credential(request, serverId);
      if (action === "oauth/begin") return await begin(request, serverId);
      return await finish(request, serverId);
    } catch (error) {
      if (error instanceof AccountHttpError) return fail(error.status, error.code, error.message);
      if (error instanceof McpServerError) {
        const status = { invalid_request: 400, not_found: 404, already_exists: 409, limit_reached: 400, unsupported: 422 }[error.code];
        return fail(status, error.code, error.message);
      }
      if (error instanceof z.ZodError) return fail(400, "invalid_request", zodMessage(error));
      if (error instanceof SyntaxError) return fail(400, "invalid_request", "The request body is not valid JSON.");
      if (error instanceof McpError) return fail(502, error.code, "The MCP server could not be reached.");
      // Settings validation failures carry field messages; anything else is generic. Never echo secrets.
      if (error instanceof Error && error.name === "ZodError") return fail(400, "invalid_request", zodMessage(error as z.ZodError));
      return fail(400, "invalid_request", "The request could not be completed.");
    }
  };
}
