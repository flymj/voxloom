import { z } from "zod";

import {
  accountFailure,
  accountJson,
  AccountHttpError,
  readAccountJson,
} from "../accounts/http.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import {
  KNOWLEDGE_SOURCE_ID_PATTERN,
  MAX_KNOWLEDGE_SOURCES,
  normalizeKnowledgeSourceUrl,
  readSettings,
  writeSettings,
  type McpHttpServerConfig,
  type McpServerInput,
} from "../config/settings.ts";
import { McpClient, McpError } from "../mcp/client.ts";
import { KNOWLEDGE_SOURCE_TOKEN_PATTERN, type CredentialStore } from "../secrets/credential-store.ts";
import { adaptFetchLike, parseKbTable, type FetchLike } from "./knowloom-bridge.ts";

const TEST_TIMEOUT_MS = 15_000;
const ROUTE = /^\/api\/admin\/v1\/knowledge\/sources(?:\/([^/]+)(\/test)?)?$/u;

export interface UserKnowledgeSource {
  sourceId: string;
  label: string;
  url: string;
  tokenConfigured: boolean;
}

export interface ResolvedUserKnowledgeSource {
  sourceId: string;
  label: string;
  url: string;
  token: string;
}

export type KnowledgeSourceTestResult =
  | { ok: true; kbs: Array<{ kbId: string; name: string; queryable: boolean; docs: number }> }
  | { ok: false; reason: "unauthorized" | "unreachable" | "invalid_response" };

export class KnowledgeSourceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

interface Context {
  paths: VoxLoomPaths;
  credentials: CredentialStore;
}

function assertSourceId(sourceId: string): void {
  if (!KNOWLEDGE_SOURCE_ID_PATTERN.test(sourceId)) {
    throw new KnowledgeSourceError(400, "invalid_request", "Knowledge source id is invalid.");
  }
}

/** The `knowloom`-profile MCP servers: the user's knowledge sources (migrated from the legacy list on read). */
function profileServers(paths: VoxLoomPaths): McpHttpServerConfig[] {
  return readSettings(paths).mcpServers.filter((server): server is McpHttpServerConfig => server.transport === "streamable-http" && server.profile === "knowloom");
}

export function listUserKnowledgeSources(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
): UserKnowledgeSource[] {
  return profileServers(paths).map((source) => ({
    sourceId: source.serverId,
    label: source.label,
    url: source.url,
    tokenConfigured: credentials.getMcpCredential(source.serverId) !== null,
  }));
}

export function upsertUserKnowledgeSource(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  input: { sourceId: string; label: string; url: string; token?: string | undefined },
): UserKnowledgeSource {
  assertSourceId(input.sourceId);
  const label = input.label.trim();
  if (label === "" || label.length > 200) {
    throw new KnowledgeSourceError(400, "invalid_request", "Knowledge source label is invalid.");
  }
  let url: string;
  try {
    url = normalizeKnowledgeSourceUrl(input.url);
  } catch (error) {
    throw new KnowledgeSourceError(400, "invalid_request", (error as Error).message);
  }
  const servers = readSettings(paths).mcpServers;
  const sources = servers.filter((server): server is McpHttpServerConfig => server.transport === "streamable-http" && server.profile === "knowloom");
  const existing = sources.find((source) => source.serverId === input.sourceId);
  if (existing === undefined && servers.some((server) => server.serverId === input.sourceId)) {
    throw new KnowledgeSourceError(400, "invalid_request", "Knowledge source id is used by another MCP server.");
  }
  const token = input.token?.trim();
  if (token !== undefined && !KNOWLEDGE_SOURCE_TOKEN_PATTERN.test(token)) {
    throw new KnowledgeSourceError(400, "invalid_request", "Knowledge source token is invalid.");
  }
  if (existing === undefined) {
    if (token === undefined) {
      throw new KnowledgeSourceError(400, "token_required", "A token is required for a new knowledge source.");
    }
    if (sources.length >= MAX_KNOWLEDGE_SOURCES) {
      throw new KnowledgeSourceError(400, "limit_reached", "Too many knowledge sources.");
    }
  }
  const previousToken = credentials.getMcpCredential(input.sourceId);
  if (token !== undefined) credentials.putMcpCredential(input.sourceId, { kind: "bearer", accessToken: token });
  const entry: McpServerInput = existing === undefined
    ? {
      serverId: input.sourceId,
      label,
      url,
      transport: "streamable-http",
      auth: { kind: "bearer" },
      readOnly: true,
      profile: "knowloom",
      createdAt: new Date().toISOString(),
    }
    : { ...existing, label, url };
  try {
    writeSettings(paths, {
      mcpServers: existing === undefined
        ? [...servers, entry]
        : servers.map((server) => (server.serverId === input.sourceId ? entry : server)),
    });
  } catch (error) {
    if (token !== undefined) {
      if (previousToken === null) credentials.deleteMcpCredential(input.sourceId);
      else credentials.putMcpCredential(input.sourceId, previousToken);
    }
    throw error;
  }
  return {
    sourceId: input.sourceId,
    label,
    url,
    tokenConfigured: credentials.getMcpCredential(input.sourceId) !== null,
  };
}

export function removeUserKnowledgeSource(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  sourceId: string,
): void {
  assertSourceId(sourceId);
  const servers = readSettings(paths).mcpServers;
  if (!servers.some((server) => server.serverId === sourceId && server.transport === "streamable-http" && server.profile === "knowloom")) {
    throw new KnowledgeSourceError(404, "not_found", "Knowledge source not found.");
  }
  writeSettings(paths, { mcpServers: servers.filter((server) => server.serverId !== sourceId) });
  credentials.deleteMcpCredential(sourceId);
}

export function resolveUserKnowledgeSources(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
): ResolvedUserKnowledgeSource[] {
  // Read-only on purpose: callers fence on the credentials file's identity, so resolving must not rewrite it.
  return profileServers(paths).flatMap((source) => {
    const token = credentials.getKnowledgeSourceToken(source.serverId);
    return token === null ? [] : [{ sourceId: source.serverId, label: source.label, url: source.url, token }];
  });
}

export async function testUserKnowledgeSource(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  sourceId: string,
  fetchImpl?: FetchLike,
): Promise<KnowledgeSourceTestResult> {
  assertSourceId(sourceId);
  const source = profileServers(paths).find((item) => item.serverId === sourceId);
  if (source === undefined) {
    throw new KnowledgeSourceError(404, "not_found", "Knowledge source not found.");
  }
  const token = credentials.getKnowledgeSourceToken(sourceId);
  if (token === null) return { ok: false, reason: "unauthorized" };
  return await probeKnowledgeSource({ url: source.url, token }, fetchImpl);
}

/** initialize + list_kbs against one MCP endpoint with a bounded per-request timeout. Failures carry only a reason. */
export async function probeKnowledgeSource(
  source: { url: string; token: string | null },
  fetchImpl?: FetchLike,
): Promise<KnowledgeSourceTestResult> {
  const token = source.token;
  let client: McpClient;
  try {
    client = new McpClient({
      url: source.url,
      tokenProvider: token === null ? undefined : { header: async () => `Bearer ${token}` },
      timeoutMs: TEST_TIMEOUT_MS,
      clientInfo: { name: "voxloom", version: "0.1.4" },
      ...(fetchImpl === undefined ? {} : { fetchImpl: adaptFetchLike(fetchImpl) }),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  try {
    const result = await client.callTool("list_kbs", {});
    if (result.text === "") return { ok: false, reason: "invalid_response" };
    return {
      ok: true,
      kbs: parseKbTable(result.text).map((kb) => ({
        kbId: kb.kbId,
        name: kb.name,
        queryable: kb.queryable,
        docs: kb.docs,
      })),
    };
  } catch (error) {
    const code = error instanceof McpError ? error.code : "invalid_response";
    return { ok: false, reason: code === "unauthorized" || code === "unreachable" ? code : "invalid_response" };
  }
}

const upsertBodySchema = z
  .object({
    label: z.string().trim().min(1).max(200),
    url: z.string().max(2_000),
    token: z.string().max(256).optional(),
  })
  .strict();
const emptyBodySchema = z.object({}).strict();

async function readEmptyBody(request: Request): Promise<void> {
  const text = (await request.text()).trim();
  if (text === "") return;
  emptyBodySchema.parse(JSON.parse(text));
}

export async function handleKnowledgeSourcesRequest(
  request: Request,
  ctx: Context,
): Promise<Response | null> {
  const match = ROUTE.exec(new URL(request.url).pathname);
  if (match === null) return null;
  const rawId = match[1];
  const isTest = match[2] !== undefined;
  try {
    if (rawId === undefined) {
      if (request.method !== "GET") return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
      return accountJson(200, { sources: listUserKnowledgeSources(ctx.paths, ctx.credentials) });
    }
    let sourceId: string;
    try {
      sourceId = decodeURIComponent(rawId);
    } catch {
      throw new KnowledgeSourceError(400, "invalid_request", "Knowledge source id is invalid.");
    }
    if (isTest) {
      if (request.method !== "POST") return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
      await readEmptyBody(request);
      return accountJson(200, await testUserKnowledgeSource(ctx.paths, ctx.credentials, sourceId));
    }
    if (request.method === "PUT") {
      const body = upsertBodySchema.parse(await readAccountJson(request));
      const existed = listUserKnowledgeSources(ctx.paths, ctx.credentials).some((item) => item.sourceId === sourceId);
      const source = upsertUserKnowledgeSource(ctx.paths, ctx.credentials, {
        sourceId,
        label: body.label,
        url: body.url,
        token: body.token,
      });
      return accountJson(existed ? 200 : 201, { source });
    }
    if (request.method === "DELETE") {
      removeUserKnowledgeSource(ctx.paths, ctx.credentials, sourceId);
      return accountJson(200, { removed: true });
    }
    return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
  } catch (error) {
    if (error instanceof KnowledgeSourceError) {
      return accountFailure(new AccountHttpError(error.status, error.code, error.message));
    }
    return accountFailure(error);
  }
}
