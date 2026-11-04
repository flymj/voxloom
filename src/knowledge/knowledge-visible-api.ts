import { accountFailure, accountJson } from "../accounts/http.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { resolveKnowLoomScopeSources } from "./endpoint.ts";
import { probeKnowledgeSource } from "./knowledge-sources.ts";
import { KnowLoomBridge, type FetchLike } from "./knowloom-bridge.ts";

const ROUTE = "/api/admin/v1/knowledge/visible";

export interface VisibleKnowledgeBase {
  ref: string;
  source: "self" | "provisioned" | "user" | "shared";
  sourceId: string;
  label: string;
  kbId: string;
  name: string;
  queryable: boolean;
  docs: number;
}

export interface VisibleKnowledgeSource {
  sourceId: string;
  kind: "self" | "provisioned" | "user" | "shared";
  label: string;
  available: boolean;
}

export interface KnowledgeVisibleContext {
  paths: VoxLoomPaths;
  credentials: CredentialStore;
  fetchImpl?: FetchLike;
}

/** Every KB this account can currently see, across its own KnowLoom, platform
 * provisions and user-added sources. URLs and tokens never leave this module. */
export async function listVisibleKnowledge(
  ctx: KnowledgeVisibleContext,
): Promise<{ kbs: VisibleKnowledgeBase[]; sources: VisibleKnowledgeSource[] }> {
  const resolved = resolveKnowLoomScopeSources(ctx.paths, ctx.credentials);
  const targets: Array<{
    sourceId: string; kind: VisibleKnowledgeSource["kind"]; label: string;
    url: string; token: string | null; kbIds: readonly string[] | null;
  }> = [];
  if (resolved.self !== null) {
    targets.push({ sourceId: "self", kind: "self", label: "self", url: resolved.self.url, token: resolved.self.token, kbIds: null });
  }
  for (const [sourceId, source] of resolved.sources) {
    targets.push({ sourceId, kind: source.kind, label: source.label, url: source.url, token: source.token, kbIds: source.kbIds });
  }
  const results = await Promise.all(targets.map(async (target) => {
    try {
      const probe = await probeKnowledgeSource(
        { url: target.url, token: target.token },
        ...(ctx.fetchImpl === undefined ? [] : [ctx.fetchImpl]),
      );
      return probe.ok ? probe.kbs : null;
    } catch {
      return null;
    }
  }));
  const kbs: VisibleKnowledgeBase[] = [];
  const sources: VisibleKnowledgeSource[] = [];
  targets.forEach((target, index) => {
    const rows = results[index] ?? null;
    sources.push({ sourceId: target.sourceId, kind: target.kind, label: target.label, available: rows !== null });
    for (const row of rows ?? []) {
      if (target.kbIds !== null && !target.kbIds.includes(row.kbId)) continue;
      kbs.push({
        ref: target.sourceId === "self" ? row.kbId : `${target.sourceId}/${row.kbId}`,
        source: target.kind,
        sourceId: target.sourceId,
        label: target.label,
        kbId: row.kbId,
        name: row.name,
        queryable: row.queryable,
        docs: row.docs,
      });
    }
  });
  return { kbs, sources };
}

/** Query one already-visible KB with this account's own scope source. No URL/token/ref enumeration crosses the boundary. */
export async function queryVisibleKnowledge(
  ctx: KnowledgeVisibleContext,
  ref: string,
  question: string,
): Promise<{ ref: string; kbId: string; text: string }> {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 512 || typeof question !== "string" || question.trim() === "" || question.length > 8_000) {
    throw new Error("knowledge query is invalid");
  }
  const resolved = resolveKnowLoomScopeSources(ctx.paths, ctx.credentials);
  const slash = ref.indexOf("/");
  const sourceId = slash === -1 ? "self" : ref.slice(0, slash), kbId = slash === -1 ? ref : ref.slice(slash + 1);
  const source = sourceId === "self" ? resolved.self : resolved.sources.get(sourceId) ?? null;
  if (source === null || kbId === "") throw new Error("knowledge base is not visible");
  const granted = sourceId === "self" ? null : (source as { kbIds?: readonly string[] | null }).kbIds ?? null;
  if (granted !== null && !granted.includes(kbId)) throw new Error("knowledge base is not visible");
  const bridge = new KnowLoomBridge({
    endpoint: source.url,
    ...(source.token === null ? {} : { authorization: source.token }),
    ...(ctx.fetchImpl === undefined ? {} : { fetchFn: ctx.fetchImpl }),
    timeoutMs: 20_000,
  });
  const text = (await bridge.search({ kb: kbId, question: question.trim(), topK: 6 })).trim();
  if (text === "") throw new Error("knowledge base returned no result");
  return { ref, kbId, text };
}

export async function handleKnowledgeVisibleRequest(
  request: Request,
  ctx: KnowledgeVisibleContext,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== ROUTE) return null;
  if (request.method !== "GET") {
    return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
  }
  try {
    return accountJson(200, await listVisibleKnowledge(ctx));
  } catch (error) {
    return accountFailure(error);
  }
}
