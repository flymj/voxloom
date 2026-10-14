import { readPlatformModelReferences, readPlatformModelSyncStatus, syncPlatformModels } from "../config/platform-model-sync.ts";
import { join } from "node:path";

import { z } from "zod";

import type { Registry } from "../storage/registry.ts";
import {
  mutateProvisionsRoot,
  presentProvisions,
  readProvisionsRoot,
  withKnowledgeProvision,
  withoutKnowledgeProvision,
} from "../config/provisions.ts";
import { readTenantKnowLoomEndpoint } from "./endpoint.ts";
import { KnowLoomBridge, type KnowLoomKbList } from "./knowloom-bridge.ts";
import type { KnowledgeProvisioner } from "./knowledge-provisioner.ts";

const KB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const KNOWLEDGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const upsertSchema = z.object({
  label: z.string().trim().min(1).max(200),
  sourceAccountId: z.string().regex(ACCOUNT_ID),
  kbIds: z.array(z.string().regex(KB_ID)).min(1).max(64),
  groupIds: z.array(z.string().min(1).max(128)).max(64),
}).strict();

export type KnowledgeCatalogLister = (url: string, token: string) => Promise<KnowLoomKbList>;

const defaultLister: KnowledgeCatalogLister = (url, token) =>
  new KnowLoomBridge({ endpoint: url, authorization: token, timeoutMs: 15_000 }).listKbs();

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

export interface KnowledgeAdminOptions {
  registry: Registry;
  provisionsRoot: string;
  provisioner: KnowledgeProvisioner;
  /** Called after any knowledge mutation so entitlements are reconciled. */
  onChanged: () => void;
  listKbs?: KnowledgeCatalogLister;
}

/** Bearer-only platform routes for knowledge provisions; the caller must have authorized the operator. */
export async function handleKnowledgeAdminRequest(
  request: Request,
  options: KnowledgeAdminOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const accounts = options.registry.accounts();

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
    let body: z.output<typeof upsertSchema>;
    try { body = upsertSchema.parse(await request.json()); }
    catch { return json(400, { code: "invalid_request", message: "Invalid knowledge provision." }); }
    if (new Set(body.kbIds).size !== body.kbIds.length || new Set(body.groupIds).size !== body.groupIds.length) {
      return json(400, { code: "invalid_request", message: "kbIds and groupIds must be unique." });
    }
    if (accounts.getUser(body.sourceAccountId)?.enabled !== true) {
      return json(404, { code: "source_account_not_found", message: "Source account not found or disabled." });
    }
    const unknownGroup = body.groupIds.find((groupId) => accounts.getGroup(groupId) === null);
    if (unknownGroup !== undefined) {
      return json(400, { code: "unknown_group", message: `Unknown group ${unknownGroup}.` });
    }
    const result = await mutateProvisionsRoot(options.provisionsRoot, (current) => {
      try {
        return {
          status: 200 as const,
          payload: withKnowledgeProvision(current, {
            knowledgeId,
            label: body.label,
            source: { accountId: body.sourceAccountId },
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
    const result = await mutateProvisionsRoot(options.provisionsRoot, (current) => {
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
    const accountId = url.searchParams.get("accountId") ?? "";
    if (!ACCOUNT_ID.test(accountId)) return json(400, { code: "invalid_request", message: "accountId must be an account UUID." });
    if (accounts.getUser(accountId)?.enabled !== true) {
      return json(404, { code: "account_not_found", message: "Account not found or disabled." });
    }
    const endpoint = readTenantKnowLoomEndpoint(join(options.provisionsRoot, "users", accountId));
    if (endpoint.url === "" || endpoint.token === null) {
      return json(503, { code: "knowloom_unavailable", message: "The account's knowledge service is unavailable." });
    }
    try {
      const list = await (options.listKbs ?? defaultLister)(endpoint.url, endpoint.token);
      return json(200, {
        accountId,
        kbs: list.kbs.map((kb) => ({ kbId: kb.kbId, name: kb.name, queryable: kb.queryable, docs: kb.docs })),
      });
    } catch {
      return json(503, { code: "knowloom_unavailable", message: "The account's knowledge service is unavailable." });
    }
  }
  return null;
}
