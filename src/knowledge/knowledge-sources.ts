import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";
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
} from "../config/settings.ts";
import { KNOWLEDGE_SOURCE_TOKEN_PATTERN, type CredentialStore } from "../secrets/credential-store.ts";
import { parseKbTable, type FetchLike } from "./knowloom-bridge.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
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

export function listUserKnowledgeSources(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
): UserKnowledgeSource[] {
  return readSettings(paths).knowledgeSources.map((source) => ({
    sourceId: source.sourceId,
    label: source.label,
    url: source.url,
    tokenConfigured: credentials.getKnowledgeSourceToken(source.sourceId) !== null,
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
  const sources = readSettings(paths).knowledgeSources;
  const existing = sources.find((source) => source.sourceId === input.sourceId);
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
  const previousToken = credentials.getKnowledgeSourceToken(input.sourceId);
  if (token !== undefined) credentials.putKnowledgeSourceToken(input.sourceId, token);
  const next = existing === undefined
    ? [...sources, { sourceId: input.sourceId, label, url }]
    : sources.map((source) => (source.sourceId === input.sourceId ? { sourceId: input.sourceId, label, url } : source));
  try {
    writeSettings(paths, { knowledgeSources: next });
  } catch (error) {
    if (token !== undefined) {
      if (previousToken === null) credentials.deleteKnowledgeSourceToken(input.sourceId);
      else credentials.putKnowledgeSourceToken(input.sourceId, previousToken);
    }
    throw error;
  }
  return {
    sourceId: input.sourceId,
    label,
    url,
    tokenConfigured: credentials.getKnowledgeSourceToken(input.sourceId) !== null,
  };
}

export function removeUserKnowledgeSource(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  sourceId: string,
): void {
  assertSourceId(sourceId);
  const sources = readSettings(paths).knowledgeSources;
  if (!sources.some((source) => source.sourceId === sourceId)) {
    throw new KnowledgeSourceError(404, "not_found", "Knowledge source not found.");
  }
  writeSettings(paths, { knowledgeSources: sources.filter((source) => source.sourceId !== sourceId) });
  credentials.deleteKnowledgeSourceToken(sourceId);
}

export function resolveUserKnowledgeSources(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
): ResolvedUserKnowledgeSource[] {
  return readSettings(paths).knowledgeSources.flatMap((source) => {
    const token = credentials.getKnowledgeSourceToken(source.sourceId);
    return token === null ? [] : [{ sourceId: source.sourceId, label: source.label, url: source.url, token }];
  });
}

class TestFailure extends Error {
  constructor(readonly reason: "unauthorized" | "unreachable" | "invalid_response") {
    super(reason);
  }
}

function defaultFetch(): FetchLike {
  return (url, init) => (isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(body: string): Record<string, unknown> {
  const text = body.trim();
  try {
    if (text.startsWith("{")) {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) return parsed;
    } else {
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) {
          const parsed: unknown = JSON.parse(trimmed.slice(5).trim());
          if (isRecord(parsed)) return parsed;
        }
      }
    }
  } catch {
    // fall through
  }
  throw new TestFailure("invalid_response");
}

export async function testUserKnowledgeSource(
  paths: VoxLoomPaths,
  credentials: CredentialStore,
  sourceId: string,
  fetchImpl: FetchLike = defaultFetch(),
): Promise<KnowledgeSourceTestResult> {
  assertSourceId(sourceId);
  const source = readSettings(paths).knowledgeSources.find((item) => item.sourceId === sourceId);
  if (source === undefined) {
    throw new KnowledgeSourceError(404, "not_found", "Knowledge source not found.");
  }
  const token = credentials.getKnowledgeSourceToken(sourceId);
  if (token === null) return { ok: false, reason: "unauthorized" };
  return await probeKnowledgeSource({ url: source.url, token }, fetchImpl);
}

/** initialize + list_kbs against one MCP endpoint with a bounded per-request timeout. */
export async function probeKnowledgeSource(
  source: { url: string; token: string | null },
  fetchImpl: FetchLike = defaultFetch(),
): Promise<KnowledgeSourceTestResult> {
  const token = source.token;
  let sessionId: string | null = null;
  let requestId = 0;

  const post = async (payload: Record<string, unknown>): Promise<string> => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (sessionId !== null) headers["mcp-session-id"] = sessionId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    let response: Awaited<ReturnType<FetchLike>>;
    let text: string;
    try {
      response = await fetchImpl(source.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: "error",
      });
      text = await response.text();
    } catch {
      throw new TestFailure("unreachable");
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401 || response.status === 403) throw new TestFailure("unauthorized");
    if (response.status >= 500) throw new TestFailure("unreachable");
    const session = response.headers.get("mcp-session-id");
    if (session !== null && session !== "") sessionId = session;
    if (text.length > MAX_RESPONSE_BYTES) throw new TestFailure("invalid_response");
    if (payload.id === undefined) return text;
    if (!response.ok || text.trim() === "") throw new TestFailure("invalid_response");
    return text;
  };

  const rpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    requestId += 1;
    const envelope = parseEnvelope(await post({ jsonrpc: "2.0", id: requestId, method, params }));
    if (envelope.error !== undefined || !("result" in envelope)) throw new TestFailure("invalid_response");
    return envelope.result;
  };

  try {
    await rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "voxloom", version: "0.1.4" },
    });
    try {
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    } catch (error) {
      if (error instanceof TestFailure && error.reason === "unauthorized") throw error;
    }
    const result = await rpc("tools/call", { name: "list_kbs", arguments: {} });
    if (!isRecord(result) || result.isError === true || !Array.isArray(result.content)) {
      throw new TestFailure("invalid_response");
    }
    const text = result.content
      .filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "text")
      .map((item) => String(item.text ?? ""))
      .join("\n");
    if (text === "") throw new TestFailure("invalid_response");
    return {
      ok: true,
      kbs: parseKbTable(text).map((kb) => ({
        kbId: kb.kbId,
        name: kb.name,
        queryable: kb.queryable,
        docs: kb.docs,
      })),
    };
  } catch (error) {
    return { ok: false, reason: error instanceof TestFailure ? error.reason : "invalid_response" };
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
