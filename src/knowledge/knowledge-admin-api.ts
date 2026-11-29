import { readPlatformModelReferences, readPlatformModelSyncStatus, syncPlatformModels } from "../config/platform-model-sync.ts";
import { join } from "node:path";

import { z } from "zod";

import type { Registry } from "../storage/registry.ts";
import { resolvePaths } from "../config/paths.ts";
import {
  presentProvisions,
  readProvisionsRoot,
  withKnowledgeProvision,
  withoutKnowledgeProvision,
  type VoxLoomProvisions,
} from "../config/provisions.ts";
import { mutateProvisionsRoot } from "../config/provision-mutations.ts";
import {
  normalizeKnowLoomMcpUrl,
  readTenantKnowLoomEndpoint,
  resolveKnowLoomEndpoint,
  type KnowLoomResolvedEndpoint,
} from "./endpoint.ts";
import { KnowLoomBridge, type KnowLoomKbList } from "./knowloom-bridge.ts";
import type { KnowledgeProvisioner } from "./knowledge-provisioner.ts";
import {
  sameKnowledgeProvisionSource,
  type KnowledgeProvisionSource,
} from "./knowledge-provision-source.ts";
import {
  createKnowledgeProvisionIssuer,
  type KnowledgeProvisionIssuer,
} from "./supervise-client.ts";

const KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const KNOWLEDGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("platform") }).strict(),
  z.object({ kind: z.literal("account"), accountId: z.string().regex(ACCOUNT_ID) }).strict(),
]);
const knowledgeFields = {
  label: z.string().trim().min(1).max(200),
  kbIds: z.array(z.string().regex(KB_ID)).min(1).max(64),
  groupIds: z.array(z.string().min(1).max(128)).max(64),
};
const canonicalUpsertSchema = z.object({
  expectedRevision: z.number().int().positive(),
  ...knowledgeFields,
  source: sourceSchema,
}).strict();
const legacyUpsertSchema = z.object({
  ...knowledgeFields,
  sourceAccountId: z.string().regex(ACCOUNT_ID),
}).strict();
const upsertSchema = z.union([canonicalUpsertSchema, legacyUpsertSchema]);
const deleteSchema = z.object({ expectedRevision: z.number().int().positive().optional() }).strict();

type UpsertBody = z.output<typeof upsertSchema>;
type Accounts = ReturnType<Registry["accounts"]>;
type Authority = Pick<KnowledgeProvisionIssuer, "describe">;
type MutationFailure = { status: number; failure: { code: string; message: string } };

export type KnowledgeCatalogLister = (url: string, token: string) => Promise<KnowLoomKbList>;

const defaultLister: KnowledgeCatalogLister = (url, token) =>
  new KnowLoomBridge({
    endpoint: url,
    ...(token === "" ? {} : { authorization: token }),
    timeoutMs: 15_000,
  }).listKbs();

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

function revisionConflict(current: VoxLoomProvisions) {
  return {
    status: 409 as const,
    failure: {
      code: "revision_conflict",
      message: "Knowledge provisions changed; read the latest revision before retrying.",
      currentRevision: current.revision,
    },
  };
}

function sourceEndpoint(root: string, source: KnowledgeProvisionSource): KnowLoomResolvedEndpoint {
  return source.kind === "platform"
    ? resolveKnowLoomEndpoint(resolvePaths(root))
    : readTenantKnowLoomEndpoint(join(root, "users", source.accountId));
}

function usableEndpoint(source: KnowledgeProvisionSource, endpoint: KnowLoomResolvedEndpoint): boolean {
  return normalizeKnowLoomMcpUrl(endpoint.url) !== null
    && (source.kind === "platform" || endpoint.token !== null);
}

async function matchingAuthority(
  source: KnowledgeProvisionSource,
  endpoint: KnowLoomResolvedEndpoint,
  authority: Authority,
): Promise<boolean> {
  try {
    const described = await authority.describe(source);
    if (described === null || !sameKnowledgeProvisionSource(described.source, source)) return false;
    const sourceUrl = normalizeKnowLoomMcpUrl(endpoint.url);
    const authorityUrl = normalizeKnowLoomMcpUrl(described.mcpUrl);
    return sourceUrl !== null && sourceUrl === authorityUrl;
  } catch {
    return false;
  }
}

async function sharingSourceFailure(
  root: string,
  accounts: Accounts,
  source: KnowledgeProvisionSource,
  authority: Authority,
): Promise<MutationFailure | null> {
  if (source.kind === "account" && accounts.getUser(source.accountId)?.enabled !== true) {
    return { status: 404, failure: { code: "source_account_not_found", message: "Source account not found or disabled." } };
  }
  let endpoint: KnowLoomResolvedEndpoint;
  try { endpoint = sourceEndpoint(root, source); }
  catch { return { status: 503, failure: { code: "knowloom_unavailable", message: "The knowledge source is unavailable." } }; }
  if (!usableEndpoint(source, endpoint)) {
    return { status: 503, failure: { code: "knowloom_unavailable", message: "The knowledge source is unavailable." } };
  }
  if (!await matchingAuthority(source, endpoint, authority)) {
    return { status: 503, failure: { code: "sharing_unavailable", message: "Knowledge token issuing is unavailable for this source." } };
  }
  return null;
}

function addsAuthorization(
  current: VoxLoomProvisions,
  knowledgeId: string,
  source: KnowledgeProvisionSource,
  kbIds: readonly string[],
  groupIds: readonly string[],
): boolean {
  const existing = current.knowledge.find(item => item.knowledgeId === knowledgeId);
  if (existing === undefined || !sameKnowledgeProvisionSource(existing.source, source)) return true;
  return kbIds.some(kbId => !existing.kbIds.includes(kbId))
    || groupIds.some(groupId => !existing.groupIds.includes(groupId));
}

function canonicalSource(body: UpsertBody): KnowledgeProvisionSource {
  return "source" in body ? body.source : { kind: "account", accountId: body.sourceAccountId };
}

export interface KnowledgeAdminOptions {
  registry: Registry;
  provisionsRoot: string;
  provisioner: KnowledgeProvisioner;
  /** Called after any knowledge mutation so entitlements are reconciled. */
  onChanged: () => void;
  listKbs?: KnowledgeCatalogLister;
  /** Issuer capability probe; production uses the supervised KnowLoom issuer. */
  authority?: Authority;
}

/** Bearer-only platform routes for knowledge provisions; the caller must have authorized the operator. */
export async function handleKnowledgeAdminRequest(
  request: Request,
  options: KnowledgeAdminOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const accounts = options.registry.accounts();
  const authority = options.authority ?? createKnowledgeProvisionIssuer();

  if (request.method === "GET" && path === "/api/admin/v1/provisions") {
    const counts = options.provisioner.distributedCounts();
    return json(200, { ...presentProvisions(readProvisionsRoot(options.provisionsRoot), (id) => counts.get(id) ?? 0), modelSync: await syncPlatformModels({root:options.provisionsRoot,references:readPlatformModelReferences(options.provisionsRoot)}) });
  }

  const upsert = path.match(/^\/api\/admin\/v1\/provisions\/knowledge\/([^/]+)$/u);
  if (upsert !== null && request.method === "PUT") {
    const knowledgeId = decodeURIComponent(upsert[1]!);
    if (!KNOWLEDGE_ID.test(knowledgeId)) {
      return json(400, { code: "invalid_knowledge_id", message: "Knowledge ID must be lowercase letters, digits and dashes." });
    }
    let body: UpsertBody;
    try { body = upsertSchema.parse(await request.json()); }
    catch { return json(400, { code: "invalid_request", message: "Invalid knowledge provision." }); }
    if (new Set(body.kbIds).size !== body.kbIds.length || new Set(body.groupIds).size !== body.groupIds.length) {
      return json(400, { code: "invalid_request", message: "kbIds and groupIds must be unique." });
    }
    const unknownGroup = body.groupIds.find((groupId) => accounts.getGroup(groupId) === null);
    if (unknownGroup !== undefined) {
      return json(400, { code: "unknown_group", message: `Unknown group ${unknownGroup}.` });
    }

    const source = canonicalSource(body);
    // Capability probing is asynchronous, while the root mutation callback is
    // deliberately synchronous. Fence the probed snapshot by revision inside
    // the same lock that performs CAS, so a legacy writer cannot race it either.
    const snapshot = readProvisionsRoot(options.provisionsRoot);
    const sourceFailure = addsAuthorization(snapshot, knowledgeId, source, body.kbIds, body.groupIds)
      ? await sharingSourceFailure(options.provisionsRoot, accounts, source, authority)
      : null;
    const result = await mutateProvisionsRoot(options.provisionsRoot, (current) => {
      if ("expectedRevision" in body && current.revision !== body.expectedRevision) return revisionConflict(current);
      if (current.revision !== snapshot.revision) return revisionConflict(current);
      if (sourceFailure !== null) return sourceFailure;
      try {
        return {
          status: 200 as const,
          payload: withKnowledgeProvision(current, {
            knowledgeId,
            label: body.label,
            source,
            kbIds: body.kbIds,
            groupIds: body.groupIds,
          }),
        };
      } catch (error) {
        return { status: 400 as const, failure: { code: "invalid_knowledge", message: error instanceof Error ? error.message : String(error) } };
      }
    });
    if (!("payload" in result)) return json(result.status, result.failure);
    options.onChanged();
    return json(200, { ...presentProvisions(result.payload, (id) => options.provisioner.distributedCounts().get(id) ?? 0), modelSync: readPlatformModelSyncStatus(options.provisionsRoot) });
  }

  const remove = path.match(/^\/api\/admin\/v1\/provisions\/knowledge\/([^/]+)\/delete$/u);
  if (remove !== null && request.method === "POST") {
    const knowledgeId = decodeURIComponent(remove[1]!);
    if (!KNOWLEDGE_ID.test(knowledgeId)) {
      return json(400, { code: "invalid_knowledge_id", message: "Knowledge ID must be lowercase letters, digits and dashes." });
    }
    let body: z.output<typeof deleteSchema>;
    try {
      const text = await request.text();
      body = deleteSchema.parse(text.trim() === "" ? {} : JSON.parse(text));
    } catch { return json(400, { code: "invalid_request", message: "Invalid knowledge provision deletion." }); }
    const result = await mutateProvisionsRoot(options.provisionsRoot, (current) => {
      if (body.expectedRevision !== undefined && current.revision !== body.expectedRevision) return revisionConflict(current);
      try {
        return { status: 200 as const, payload: withoutKnowledgeProvision(current, knowledgeId) };
      } catch (error) {
        return { status: 404 as const, failure: { code: "not_found", message: error instanceof Error ? error.message : String(error) } };
      }
    });
    if (!("payload" in result)) return json(result.status, result.failure);
    options.onChanged();
    return json(200, { ...presentProvisions(result.payload, (id) => options.provisioner.distributedCounts().get(id) ?? 0), modelSync: readPlatformModelSyncStatus(options.provisionsRoot) });
  }

  if (request.method === "GET" && path === "/api/admin/v1/knowledge/catalog") {
    const kind = url.searchParams.get("source");
    let source: KnowledgeProvisionSource;
    if (kind === "platform") {
      if (url.searchParams.has("accountId")) return json(400, { code: "invalid_request", message: "Platform catalog does not take accountId." });
      source = { kind: "platform" };
    } else {
      if (kind !== null && kind !== "account") return json(400, { code: "invalid_request", message: "source must be platform or account." });
      const accountId = url.searchParams.get("accountId") ?? "";
      if (!ACCOUNT_ID.test(accountId)) return json(400, { code: "invalid_request", message: "accountId must be an account UUID." });
      if (accounts.getUser(accountId)?.enabled !== true) {
        return json(404, { code: "account_not_found", message: "Account not found or disabled." });
      }
      source = { kind: "account", accountId };
    }

    let endpoint: KnowLoomResolvedEndpoint;
    try { endpoint = sourceEndpoint(options.provisionsRoot, source); }
    catch { return json(503, { code: "knowloom_unavailable", message: "The knowledge source is unavailable." }); }
    if (!usableEndpoint(source, endpoint)) {
      return json(503, { code: "knowloom_unavailable", message: "The knowledge source is unavailable." });
    }
    let list: KnowLoomKbList;
    try { list = await (options.listKbs ?? defaultLister)(endpoint.url, endpoint.token ?? ""); }
    catch { return json(503, { code: "knowloom_unavailable", message: "The knowledge source is unavailable." }); }
    const sharingAvailable = await matchingAuthority(source, endpoint, authority);
    return json(200, {
      source,
      kbs: list.kbs.map((kb) => ({ kbId: kb.kbId, name: kb.name, queryable: kb.queryable, docs: kb.docs })),
      sharing: sharingAvailable
        ? { available: true }
        : { available: false, reason: "Knowledge token issuing is unavailable for this source." },
    });
  }
  return null;
}
