import { createHash } from "node:crypto";
import { z } from "zod";
import { KNOWLOOM_SERVER_NAME, knowloomMcpServerConfig } from "../knowledge/knowloom-runtime.ts";
import { inventoryRows, type PreparedRunKnowledgeScope, type RunKnowledgeScopeAdapter, type RunKnowledgeScopeIdentity } from "../knowledge/run-knowledge-scope.ts";
import { isScopeKbId, isScopeServerId } from "../knowledge/scope-grants.ts";
import { WEB_ACCESS_SERVER_NAME } from "../web/access-config.ts";

/** A parent-issued run grant. Its bearer reaches only the scoped proxy, never an upstream service. */
export const personalKnowledgeGrantSchema = z.object({
  serverId: z.string().regex(/^knowloom-scope-[0-9a-f]{36}$/),
  url: z.string().refine(value => {
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(value);
    return match !== null && Number(match[1]) <= 65535;
  }),
  token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  kbIds: z.array(z.string().refine(isScopeKbId)).min(1).max(1000)
    .refine(ids => new Set(ids).size === ids.length),
}).strict();

export type PersonalKnowledgeGrant = z.infer<typeof personalKnowledgeGrantSchema>;

/** Bounded retry for transient scope fences (e.g. a heartbeat endpoint republication
 * racing the inventory probe). Invalid grants and deterministic selections never retry. */
export interface ExecutorKnowledgeRetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Called only after authenticated dispatch has captured the grant outside model-controlled run input. */
export async function prepareExecutorKnowledge(
  identity: RunKnowledgeScopeIdentity,
  grant: PersonalKnowledgeGrant,
  adapter: RunKnowledgeScopeAdapter,
  webAccessEnabled: boolean,
  retry?: ExecutorKnowledgeRetryOptions,
): Promise<PreparedRunKnowledgeScope> {
  const parsed = personalKnowledgeGrantSchema.safeParse(grant);
  if (!parsed.success) throw new Error("Executor knowledge grant is invalid");
  const accepted = parsed.data;
  const { type, url, headers, enabled, timeout, bearerToken } = knowloomMcpServerConfig(accepted.url, accepted.token);
  const attempts = Math.max(1, Math.min(5, Math.floor(retry?.attempts ?? 3)));
  const delayMs = Math.max(0, Math.min(5000, Math.floor(retry?.delayMs ?? 200)));
  const sleep = retry?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    let rows;
    try {
      await adapter.upsert(accepted.serverId, { type, url, headers, bearerToken, enabled, timeout, run_scoped: true });
      rows = inventoryRows(await adapter.inventory([accepted.serverId]));
    } catch (error) {
      // Control errors can contain provider configuration; log only the class/code, never the scoped bearer.
      const name = error instanceof Error ? error.name : "unknown";
      const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
      process.stderr.write(`[voxloom] executor knowledge upsert failed: ${name}${typeof code === "string" ? ` code=${code}` : ""}\n`);
      if (attempt < attempts) { await sleep(delayMs * attempt); continue; }
      throw new Error("Executor knowledge scope is unavailable");
    }
    const target = rows.find(row => row.id === accepted.serverId);
    if (!target || !target.run_scoped || !target.available || rows.some(row => isScopeServerId(row.id) && !row.run_scoped)) {
      const scoped = rows.filter(row => isScopeServerId(row.id));
      process.stderr.write(`[voxloom] executor knowledge target unavailable: id=${accepted.serverId} target=${target ? `${target.run_scoped}/${target.available}/${target.status}` : "missing"} rows=${rows.length} scoped=${scoped.length} bad=${scoped.filter(row => !row.run_scoped).length}\n`);
      if (attempt < attempts) { await sleep(delayMs * attempt); continue; }
      throw new Error("Executor knowledge scope is unavailable");
    }
    const selected = rows.filter(row => row.available
      && (row.run_scoped ? row.id === accepted.serverId
        : row.id !== KNOWLOOM_SERVER_NAME && (webAccessEnabled || row.id !== WEB_ACCESS_SERVER_NAME)))
      .map(row => row.id).sort();
    if (selected.length > 64) throw new Error("Executor knowledge scope is unavailable");
    return Object.freeze({
      scopeId: `executor-knowledge-${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`,
      serverId: accepted.serverId,
      kbIds: Object.freeze([...accepted.kbIds].sort()),
      mcp_scope: Object.freeze({ schema_version: "flyclaw.runtime.mcp-scope.v1" as const, server_ids: Object.freeze(selected) }),
    });
  }
}
