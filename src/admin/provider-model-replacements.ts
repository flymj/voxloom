import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "../storage/registry.ts";
import type { AgentDefinition, AgentCreateInput } from "../domain.ts";
import { canonicalDigest } from "../coding/canonical-digest.ts";
import { readPlatformModelReferences, readPlatformModelSyncStatus } from "../config/platform-model-sync.ts";
import { readProvisionsRoot } from "../config/provisions.ts";
import { PLATFORM_DEFAULT_MODEL_ID, assertManagedModelSelection } from "../config/managed-model-selection.ts";

export const modelFields = ["modelId", "memoryModelId", "backupModelId"] as const;
export type ModelPatch = { agentId: string; revision: number; patch: Partial<AgentCreateInput> };
export function providerReferenceSnapshot(root: string, allowUnmanaged = false) {
  const file = join(root, "registry.sqlite");
  const registry = existsSync(file) ? Registry.openReadOnly(file) : null;
  if (existsSync(file) && registry === null) throw Error("provider_sync_stale");
  let agents: AgentDefinition[];
  try { agents = registry?.listAgents() ?? []; } finally { registry?.close(); }
  const catalogFile = join(root, "runtime/runtime-models.json");
  // Legacy provision-only installations have no Runtime catalog to migrate.
  // A managed installation must still fail if its catalog is missing.
  const catalog = (allowUnmanaged && !existsSync(catalogFile) && readPlatformModelSyncStatus(root).state === "unmanaged"
    ? {} : JSON.parse(readFileSync(catalogFile, "utf8")).catalog ?? {}) as Record<string, { provider: string; model?: string; upstream_model?: string }>;
  const provisions = readProvisionsRoot(root), references = readPlatformModelReferences(root);
  const defaultId = Object.keys(catalog).find(id => catalog[id]!.provider === provisions.defaultModel?.providerId && (catalog[id]!.model ?? catalog[id]!.upstream_model) === provisions.defaultModel?.model);
  return { agents, catalog, provisions, references, defaultId, digest: canonicalDigest({agents, catalog, provisions, references}) };
}
export function providerUsages(snapshot: ReturnType<typeof providerReferenceSnapshot>, providerId: string) {
  return Object.entries(snapshot.catalog).filter(([,entry]) => entry.provider === providerId).map(([modelId,entry]) => ({
    modelId, upstreamModel: entry.model ?? entry.upstream_model!,
    ...(snapshot.defaultId === modelId ? { globalDefault: true } : {}),
    needsDefaultReplacement: snapshot.defaultId === modelId,
    agents: snapshot.agents.flatMap(agent => {
      const fields:string[] = modelFields.filter(field => (field !== "modelId" || agent.kind === "local") && agent[field] === modelId);
      if(agent.kind==="local" && agent.modelId===PLATFORM_DEFAULT_MODEL_ID && snapshot.defaultId===modelId)fields.push("defaultModel");
      return fields.length ? [{agentId:agent.agentId,displayName:agent.displayName,fields,modelId:agent.modelId,backupModelId:agent.backupModelId}] : [];
    }),
  })).filter(usage => usage.agents.length || usage.globalDefault);
}
/** All checked Agent writes share a single Registry transaction; immutable revisions remain intact. */
export function replaceProviderAgentModels(root: string, changes: ModelPatch[]) {
  if (!changes.length) return;
  const registry = Registry.open(join(root,"registry.sqlite"));
  try { registry.atomic(() => { for (const change of changes) {
    const current=registry.getAgent(change.agentId);
    if(!current || current.revision!==change.revision)throw Error("provider_sync_stale");
    assertManagedModelSelection(root,{kind:change.patch.kind??current.kind,modelId:change.patch.modelId??current.modelId,memoryModelId:change.patch.memoryModelId===undefined?current.memoryModelId:change.patch.memoryModelId,backupModelId:change.patch.backupModelId===undefined?current.backupModelId:change.patch.backupModelId});
    registry.updateAgent(change.agentId,change.revision,change.patch);
  } }); }
  finally { registry.close(); }
}
