import { timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { z } from "zod";

import type { VoxLoomPaths } from "../config/paths.ts";
import type { AgentCreateInput } from "../domain.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import {
  Registry,
  RevisionConflictError,
} from "../storage/registry.ts";
import { WorkspaceManager } from "../workspaces/workspace-manager.ts";
import { AdminService } from "./admin-service.ts";
import {
  CONSOLE_CSS,
  CONSOLE_HTML,
  CONSOLE_JS,
} from "./console-assets.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_BODY_BYTES = 128 * 1024;
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

const nullablePositiveInteger = z.number().int().positive().nullable();
const limitsSchema = z.object({
  maxConcurrentTasks: nullablePositiveInteger,
  maxChildAgentsPerTask: nullablePositiveInteger,
  maxTaskRuntimeSeconds: nullablePositiveInteger,
  maxChildRuntimeSeconds: nullablePositiveInteger,
  maxToolCallsPerTask: nullablePositiveInteger,
}).strict();
const agentCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(200),
  modelId: z.string().trim().min(1).max(500),
  instructions: z.string().trim().min(1).max(64_000),
  capabilityPacks: z.array(z.enum(["assistant", "coding"])).min(1).max(2),
  limits: limitsSchema.optional(),
}).strict();
const agentPatchSchema = agentCreateSchema.partial().extend({
  expectedRevision: z.number().int().positive(),
}).strict();
const channelCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(200),
  clientId: z.string().trim().min(1).max(500),
  robotCode: z.string().trim().min(1).max(500),
  clientSecret: z.string().trim().min(1).max(4_096),
}).strict();
const channelPatchSchema = z.object({
  expectedRevision: z.number().int().positive(),
  defaultAgentId: z.string().uuid().nullable(),
  streamingCardTemplateId: z.string().trim().min(1).max(500).nullable(),
  streamingCardContentKey: z.string().trim().min(1).max(100),
  reactionEmotionId: z.string().trim().min(1).max(500).nullable(),
  reactionBackgroundId: z.string().trim().min(1).max(500).nullable(),
}).strict();
const codingWorkspaceCreateSchema = z.object({
  displayName: z.string().trim().min(1).max(200),
  rootPath: z.string().trim().min(1).max(4_096),
}).strict();
const bindSchema = z.object({
  connectionId: z.string().min(1).max(512),
  conversationId: z.string().min(1).max(512),
  agentId: z.string().uuid(),
  agentRevisionPolicy: z.enum(["follow_latest", "pinned"]),
  pinnedAgentRevision: z.number().int().positive().nullable(),
  codingWorkspaceId: z.string().uuid().nullable(),
  expectedRevision: z.number().int().positive().nullable(),
}).strict();
const rebindSchema = z.object({
  expectedRevision: z.number().int().positive(),
  agentId: z.string().uuid(),
  agentRevisionPolicy: z.enum(["follow_latest", "pinned"]),
  pinnedAgentRevision: z.number().int().positive().nullable(),
  codingWorkspaceId: z.string().uuid().nullable(),
}).strict();
const revisionSchema = z.object({
  expectedRevision: z.number().int().positive(),
}).strict();
const knowledgeImportSchema = z.object({
  releaseDir: z.string().trim().min(1).max(4_096),
  label: z.string().trim().min(1).max(200),
}).strict();
const candidatePatchSchema = z.object({
  expectedRevision: z.number().int().positive(),
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(64_000),
}).strict();

export interface AdminConsoleHost {
  origin: string;
  openUrl: string;
  token: string;
  stop(): Promise<void>;
}

export async function startAdminConsole(options: {
  paths: VoxLoomPaths;
  hostname?: string;
  port?: number;
  token?: string;
}): Promise<AdminConsoleHost> {
  const hostname = options.hostname ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error("administration console must bind to a loopback host");
  }
  const port = options.port ?? 47_821;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("administration console port is invalid");
  }
  const token = options.token ?? crypto.randomUUID().replaceAll("-", "");
  if (token.length < 16) throw new Error("administration console token is invalid");
  mkdirSync(options.paths.root, { recursive: true, mode: 0o700 });
  const registry = Registry.open(options.paths.registryDb);
  const workspaces = new WorkspaceManager(options.paths.workspacesDir);
  const credentials = CredentialStore.open(options.paths.credentialsFile);
  const admin = new AdminService({ registry, workspaces, credentials });
  let closed = false;
  let origin = "";
  try {
    const server = Bun.serve({
      hostname,
      port,
      fetch: async (request) =>
        await handleRequest(request, admin, token, origin),
    });
    origin = `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}`;
    return {
      origin,
      openUrl: `${origin}/#token=${encodeURIComponent(token)}`,
      token,
      async stop() {
        if (closed) return;
        closed = true;
        await server.stop(true);
        workspaces.close();
        registry.close();
      },
    };
  } catch (error) {
    workspaces.close();
    registry.close();
    throw error;
  }
}

async function handleRequest(
  request: Request,
  admin: AdminService,
  token: string,
  origin: string,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/") {
    return textResponse(CONSOLE_HTML, "text/html; charset=utf-8");
  }
  if (request.method === "GET" && url.pathname === "/assets/console.css") {
    return textResponse(CONSOLE_CSS, "text/css; charset=utf-8");
  }
  if (request.method === "GET" && url.pathname === "/assets/console.js") {
    return textResponse(CONSOLE_JS, "text/javascript; charset=utf-8");
  }
  if (!url.pathname.startsWith("/api/admin/v1")) {
    return jsonResponse(404, { code: "not_found", message: "Not found." });
  }
  if (!authorized(request, token)) {
    return jsonResponse(401, {
      code: "unauthorized",
      message: "Console authorization is required.",
    });
  }
  const mutation = request.method !== "GET" && request.method !== "HEAD";
  if (mutation) {
    if (request.headers.get("origin") !== origin) {
      return jsonResponse(403, {
        code: "origin_rejected",
        message: "Request origin was rejected.",
      });
    }
    if (!/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) {
      return jsonResponse(415, {
        code: "json_required",
        message: "JSON content type is required.",
      });
    }
  }
  try {
    return await routeRequest(request, url, admin);
  } catch (error) {
    if (
      error instanceof RevisionConflictError ||
      (error instanceof Error && error.message.includes("revision conflict"))
    ) {
      return jsonResponse(409, {
        code: "revision_conflict",
        message: "This item changed. Refresh and review before saving again.",
      });
    }
    if (error instanceof z.ZodError) {
      return jsonResponse(400, {
        code: "invalid_request",
        message: "One or more fields are invalid.",
      });
    }
    if (error instanceof Error && error.message.endsWith("not found")) {
      return jsonResponse(404, { code: "not_found", message: "Item not found." });
    }
    return jsonResponse(400, {
      code: "request_failed",
      message: "The request could not be completed.",
    });
  }
}

async function routeRequest(
  request: Request,
  url: URL,
  admin: AdminService,
): Promise<Response> {
  const path = url.pathname;
  if (request.method === "GET" && path === "/api/admin/v1/overview") {
    return jsonResponse(200, admin.overview());
  }
  if (request.method === "GET" && path === "/api/admin/v1/agents") {
    return jsonResponse(200, admin.listAgents());
  }
  if (request.method === "POST" && path === "/api/admin/v1/agents") {
    return jsonResponse(201, admin.createAgent(agentCreateSchema.parse(
      await requestBody(request),
    )));
  }
  const agentMatch = path.match(/^\/api\/admin\/v1\/agents\/([^/]+)$/u);
  if (agentMatch !== null && request.method === "PATCH") {
    const body = agentPatchSchema.parse(await requestBody(request));
    const { expectedRevision, ...rawPatch } = body;
    const patch = Object.fromEntries(
      Object.entries(rawPatch).filter(([, value]) => value !== undefined),
    ) as Partial<AgentCreateInput>;
    return jsonResponse(200, admin.updateAgent(
      decodeURIComponent(agentMatch[1]!),
      expectedRevision,
      patch,
    ));
  }
  const agentAction = path.match(
    /^\/api\/admin\/v1\/agents\/([^/]+)\/(enable|disable)$/u,
  );
  if (agentAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setAgentEnabled(
      decodeURIComponent(agentAction[1]!),
      agentAction[2] === "enable",
      body.expectedRevision,
    ));
  }
  if (request.method === "GET" && path === "/api/admin/v1/channels") {
    return jsonResponse(200, admin.listChannels());
  }
  if (request.method === "POST" && path === "/api/admin/v1/channels") {
    const body = channelCreateSchema.parse(await requestBody(request));
    const channel = admin.createChannel(body);
    body.clientSecret = "";
    return jsonResponse(201, channel);
  }
  const channelMatch = path.match(/^\/api\/admin\/v1\/channels\/([^/]+)$/u);
  if (channelMatch !== null && request.method === "PATCH") {
    const body = channelPatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.configureChannel({
      connectionId: decodeURIComponent(channelMatch[1]!),
      ...body,
    }));
  }
  const channelAction = path.match(
    /^\/api\/admin\/v1\/channels\/([^/]+)\/(enable|disable)$/u,
  );
  if (channelAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setChannelEnabled(
      decodeURIComponent(channelAction[1]!),
      channelAction[2] === "enable",
      body.expectedRevision,
    ));
  }
  if (
    request.method === "GET" &&
    path === "/api/admin/v1/conversations/discovered"
  ) {
    return jsonResponse(200, admin.listDiscoveredConversations());
  }
  if (request.method === "GET" && path === "/api/admin/v1/installations") {
    return jsonResponse(200, admin.listInstallations());
  }
  if (
    request.method === "POST" &&
    path === "/api/admin/v1/installations/bind"
  ) {
    return jsonResponse(201, admin.bindInstallation(bindSchema.parse(
      await requestBody(request),
    )));
  }
  const installationAction = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/(pause|resume|unbind)$/u,
  );
  if (installationAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setInstallationState(
      decodeURIComponent(installationAction[1]!),
      installationAction[2] as "pause" | "resume" | "unbind",
      body.expectedRevision,
    ));
  }
  const installationRebind = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/rebind$/u,
  );
  if (installationRebind !== null && request.method === "POST") {
    const body = rebindSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.rebindInstallation({
      installationId: decodeURIComponent(installationRebind[1]!),
      ...body,
    }));
  }
  const knowledgeMatch = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge$/u,
  );
  if (knowledgeMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.installationKnowledge(
      decodeURIComponent(knowledgeMatch[1]!),
    ));
  }
  const knowledgeImport = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/import$/u,
  );
  if (knowledgeImport !== null && request.method === "POST") {
    const body = knowledgeImportSchema.parse(await requestBody(request));
    return jsonResponse(201, admin.importStaticKnowledge({
      installationId: decodeURIComponent(knowledgeImport[1]!),
      ...body,
    }));
  }
  const staticKnowledgeAction = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/bundles\/([^/]+)\/disable$/u,
  );
  if (staticKnowledgeAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.disableStaticKnowledge({
      installationId: decodeURIComponent(staticKnowledgeAction[1]!),
      bundleId: decodeURIComponent(staticKnowledgeAction[2]!),
      expectedRevision: body.expectedRevision,
    }));
  }
  const dynamicKnowledgeMatch = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/candidates\/([^/]+)$/u,
  );
  if (dynamicKnowledgeMatch !== null && request.method === "PATCH") {
    const body = candidatePatchSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.editDynamicKnowledge({
      installationId: decodeURIComponent(dynamicKnowledgeMatch[1]!),
      candidateId: decodeURIComponent(dynamicKnowledgeMatch[2]!),
      ...body,
    }));
  }
  const dynamicKnowledgeAction = path.match(
    /^\/api\/admin\/v1\/installations\/([^/]+)\/knowledge\/candidates\/([^/]+)\/(confirm|reject)$/u,
  );
  if (dynamicKnowledgeAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    const input = {
      installationId: decodeURIComponent(dynamicKnowledgeAction[1]!),
      candidateId: decodeURIComponent(dynamicKnowledgeAction[2]!),
      expectedRevision: body.expectedRevision,
    };
    return jsonResponse(
      200,
      dynamicKnowledgeAction[3] === "confirm"
        ? admin.confirmDynamicKnowledge(input)
        : admin.rejectDynamicKnowledge(input),
    );
  }
  if (request.method === "GET" && path === "/api/admin/v1/coding-workspaces") {
    return jsonResponse(200, admin.listCodingWorkspaces());
  }
  if (request.method === "POST" && path === "/api/admin/v1/coding-workspaces") {
    return jsonResponse(201, admin.createCodingWorkspace(
      codingWorkspaceCreateSchema.parse(await requestBody(request)),
    ));
  }
  const codingWorkspaceAction = path.match(
    /^\/api\/admin\/v1\/coding-workspaces\/([^/]+)\/(enable|disable)$/u,
  );
  if (codingWorkspaceAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    return jsonResponse(200, admin.setCodingWorkspaceEnabled(
      decodeURIComponent(codingWorkspaceAction[1]!),
      codingWorkspaceAction[2] === "enable",
      body.expectedRevision,
    ));
  }
  if (request.method === "GET" && path === "/api/admin/v1/tasks") {
    const installationId = url.searchParams.get("installationId");
    const rawState = url.searchParams.get("state");
    return jsonResponse(200, admin.listTasks({
      installationId,
      state: rawState as Parameters<AdminService["listTasks"]>[0]["state"],
    }));
  }
  const taskAction = path.match(
    /^\/api\/admin\/v1\/tasks\/([^/]+)\/(cancel|retry)$/u,
  );
  if (taskAction !== null && request.method === "POST") {
    const body = revisionSchema.parse(await requestBody(request));
    const taskId = decodeURIComponent(taskAction[1]!);
    return jsonResponse(
      200,
      taskAction[2] === "cancel"
        ? admin.cancelTask(taskId, body.expectedRevision)
        : admin.retryTask(taskId, body.expectedRevision),
    );
  }
  const taskMatch = path.match(/^\/api\/admin\/v1\/tasks\/([^/]+)$/u);
  if (taskMatch !== null && request.method === "GET") {
    return jsonResponse(200, admin.taskDetail(decodeURIComponent(taskMatch[1]!)));
  }
  return jsonResponse(404, { code: "not_found", message: "Not found." });
}

async function requestBody(request: Request): Promise<unknown> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    throw new Error("request body is too large");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new Error("request body is too large");
  }
  return JSON.parse(text) as unknown;
}

function authorized(request: Request, token: string): boolean {
  const provided = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${token}`;
  const left = new TextEncoder().encode(provided);
  const right = new TextEncoder().encode(expected);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function textResponse(body: string, contentType: string): Response {
  return new Response(body, {
    status: 200,
    headers: { ...SECURITY_HEADERS, "content-type": contentType },
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}
