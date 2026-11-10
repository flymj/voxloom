import { accountFailure, accountJson } from "../accounts/http.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { resolveKnowLoomScopeSources } from "./endpoint.ts";
import type { KnowledgeEntitlementSnapshot } from "./knowledge-entitlement-authority.ts";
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

/** Trusted process-local authority. Request JSON cannot construct or replace this context. */
export interface KnowledgeVisibleHost {
  userId: string;
  /** One coherent root/config/state/Registry/issuer read, refreshed at every fence. */
  snapshot: () => Promise<KnowledgeEntitlementSnapshot>;
}

export interface KnowledgeVisibleContext {
  paths: VoxLoomPaths;
  credentials: CredentialStore;
  fetchImpl?: FetchLike;
  host?: KnowledgeVisibleHost;
}

interface Target {
  sourceId: string;
  kind: VisibleKnowledgeSource["kind"];
  label: string;
  url: string;
  token: string | null;
  kbIds: readonly string[] | null;
  version?: string | undefined;
  hostVersion?: string | undefined;
  authorityVersion: string;
}

interface Snapshot {
  targets: Target[];
  sourceVersions: Record<string, string>;
  connectionVersions: Record<string, string>;
  status: "ready" | "partial" | "unavailable";
  version: string;
  issues: string[];
}

export interface VisibleKnowledgeCatalog {
  kbs: VisibleKnowledgeBase[];
  sources: VisibleKnowledgeSource[];
  sourceVersions: Record<string, string>;
  connectionVersions: Record<string, string>;
  status: "ready" | "partial" | "unavailable";
  version: string;
  issues: string[];
}

const sameStrings = (left: readonly string[] | null, right: readonly string[] | null): boolean =>
  left === right || (left !== null && right !== null && left.length === right.length && left.every((value, index) => value === right[index]));

async function readSnapshot(ctx: KnowledgeVisibleContext): Promise<Snapshot> {
  const resolved = resolveKnowLoomScopeSources(ctx.paths, ctx.credentials);
  const authority = ctx.host === undefined ? null : await ctx.host.snapshot();
  if (authority?.status === "unavailable") throw new Error("knowledge authorization unavailable");
  const authorityVersion = authority?.version ?? resolved.version;
  const targets: Target[] = [];
  if (resolved.self !== null) {
    targets.push({ sourceId: "self", kind: "self", label: "self", url: resolved.self.url, token: resolved.self.token, kbIds: null, version: resolved.self.version, authorityVersion });
  }
  // Distributed tenant rows are a credential cache, not authorization. Only
  // the verified host snapshot can introduce a provisioned source.
  for (const [sourceId, source] of resolved.sources) {
    if (sourceId.startsWith("p:")) continue;
    targets.push({ sourceId, kind: source.kind, label: source.label, url: source.url, token: source.token, kbIds: source.kbIds, version: source.version, authorityVersion });
  }
  for (const entry of authority?.entitlements ?? []) {
    targets.push({
      sourceId: `p:${entry.knowledgeId}`, kind: "provisioned", label: entry.label,
      url: entry.url, token: entry.token, kbIds: [...entry.kbIds], authorityVersion,
    });
  }
  const sourceVersions = { ...(authority?.sourceVersions ?? {}) };
  for (const target of targets) {
    const version = sourceVersions[target.sourceId];
    if (version !== undefined) target.hostVersion = version;
  }
  const connectionVersions = Object.fromEntries(targets.flatMap(target => target.version === undefined ? [] : [[target.sourceId, target.version]]));
  return { targets, sourceVersions, connectionVersions, status: authority?.status ?? "ready", version: authorityVersion, issues: [...(authority?.issues ?? [])] };
}

function sameTarget(left: Target, right: Target): boolean {
  return left.sourceId === right.sourceId && left.kind === right.kind && left.label === right.label
    && left.url === right.url && left.token === right.token && left.version === right.version
    && left.hostVersion === right.hostVersion && left.authorityVersion === right.authorityVersion && sameStrings(left.kbIds, right.kbIds);
}

function currentTarget(snapshot: Snapshot, expected: Target): Target | null {
  const current = snapshot.targets.find(target => target.sourceId === expected.sourceId);
  return current !== undefined && sameTarget(current, expected) ? current : null;
}

async function assertCurrentTarget(ctx: KnowledgeVisibleContext, expected: Target): Promise<void> {
  let current: Snapshot;
  try { current = await readSnapshot(ctx); } catch { throw new Error("knowledge authorization changed"); }
  if (currentTarget(current, expected) === null) throw new Error("knowledge authorization changed");
}

async function assertCurrentSnapshot(ctx: KnowledgeVisibleContext, expected: Snapshot): Promise<void> {
  let current: Snapshot;
  try { current = await readSnapshot(ctx); } catch { throw new Error("knowledge authorization changed"); }
  if (current.version !== expected.version || current.status !== expected.status
    || current.targets.length !== expected.targets.length
    || expected.targets.some(target => currentTarget(current, target) === null)) {
    throw new Error("knowledge authorization changed");
  }
}

/** Every KB this account can currently see, across its own KnowLoom, live host
 * provisions and user-added sources. URLs and tokens never leave this module. */
export async function listVisibleKnowledge(ctx: KnowledgeVisibleContext): Promise<VisibleKnowledgeCatalog> {
  const initial = await readSnapshot(ctx);
  const results = await Promise.all(initial.targets.map(async (target) => {
    try {
      await assertCurrentTarget(ctx, target);
      const probe = await probeKnowledgeSource(
        { url: target.url, token: target.token },
        ...(ctx.fetchImpl === undefined ? [] : [ctx.fetchImpl]),
      );
      if (!probe.ok) return null;
      const current = await readSnapshot(ctx);
      if (currentTarget(current, target) === null) throw new Error("knowledge authorization changed");
      return probe.kbs;
    } catch {
      return null;
    }
  }));
  // A changed or unreadable authority invalidates the whole response rather
  // than presenting an incomplete catalog as an authoritative empty result.
  await assertCurrentSnapshot(ctx, initial);
  const kbs: VisibleKnowledgeBase[] = [];
  const sources: VisibleKnowledgeSource[] = [];
  initial.targets.forEach((target, index) => {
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
  const failed = sources.filter(source => !source.available).length;
  const status = initial.status === "partial" || (failed > 0 && failed < sources.length) ? "partial"
    : failed > 0 && failed === sources.length ? "unavailable" : "ready";
  return {
    kbs,
    sources,
    sourceVersions: Object.fromEntries(initial.targets.flatMap(target =>
      target.hostVersion === undefined ? [] : [[target.sourceId, target.hostVersion]])),
    connectionVersions: Object.fromEntries(initial.targets.flatMap(target =>
      target.version === undefined ? [] : [[target.sourceId, target.version]])),
    status,
    version: initial.version,
    issues: [...initial.issues],
  };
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
  const slash = ref.indexOf("/");
  const sourceId = slash === -1 ? "self" : ref.slice(0, slash), kbId = slash === -1 ? ref : ref.slice(slash + 1);
  const target = (await readSnapshot(ctx)).targets.find(item => item.sourceId === sourceId);
  if (target === undefined || kbId === "" || (target.kbIds !== null && !target.kbIds.includes(kbId))) {
    throw new Error("knowledge base is not visible");
  }
  await assertCurrentTarget(ctx, target);
  const bridge = new KnowLoomBridge({
    endpoint: target.url,
    ...(target.token === null ? {} : { authorization: target.token }),
    ...(ctx.fetchImpl === undefined ? {} : { fetchFn: ctx.fetchImpl }),
    timeoutMs: 20_000,
  });
  const text = (await bridge.search({ kb: kbId, question: question.trim(), topK: 6 })).trim();
  await assertCurrentTarget(ctx, target);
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
    const { kbs, sources } = await listVisibleKnowledge(ctx);
    return accountJson(200, { kbs, sources });
  } catch (error) {
    return accountFailure(error);
  }
}
