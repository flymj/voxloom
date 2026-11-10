import { createHash } from "node:crypto";
import { prepareAccountTenant } from "../../tenant-layout.ts";
import type { VoxLoomPaths } from "../../../config/paths.ts";
import { listVisibleKnowledge, type VisibleKnowledgeBase } from "../../../knowledge/knowledge-visible-api.ts";
import type { KnowledgeEntitlementAuthorityPort } from "../../../knowledge/knowledge-entitlement-authority.ts";
import { CredentialStore } from "../../../secrets/credential-store.ts";
import { loadTenantAgentDefinition, type PersonalAgentLoader } from "../agent-run.ts";
import type { TwinInstanceKnowledgeReader } from "./instance-host.ts";

const VERSION_FORMAT = "voxloom.twin-visible-knowledge-source.v1";
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

function catalogRows(kbs: readonly VisibleKnowledgeBase[], sourceId: string) {
  return kbs.filter(kb => kb.sourceId === sourceId).map(kb => ({
    ref: kb.ref,
    kbId: kb.kbId,
    queryable: kb.queryable,
    docs: kb.docs,
  })).sort((left, right) => left.ref.localeCompare(right.ref));
}

export interface TwinInstanceKnowledgeReaderOptions {
  platformPaths: VoxLoomPaths;
  /** Shared root authority used by visible, personal-scope and Twin reads. */
  authority: KnowledgeEntitlementAuthorityPort;
  /** Defaults to the production read-only tenant Registry loader. */
  loadAgent?: PersonalAgentLoader;
}

/** Production host adapter for instance-host's trusted knowledgeContext port. */
export function createTwinInstanceKnowledgeReader(
  options: TwinInstanceKnowledgeReaderOptions,
): TwinInstanceKnowledgeReader {
  const loadAgent = options.loadAgent ?? loadTenantAgentDefinition;
  return async (owner, ref) => {
    const readAgent = () => {
      if (owner !== ref.ownerAccountId) throw new Error("twin knowledge Agent owner mismatch");
      const agent = loadAgent(options.platformPaths, { ...ref, revision: 0 });
      if (agent === null || agent.kind !== "local" || !agent.enabled) {
        throw new Error("twin knowledge Agent is unavailable");
      }
      return agent;
    };
    const before = readAgent();
    const tenant = prepareAccountTenant(options.platformPaths, owner).paths;
    const listed = await listVisibleKnowledge({
      paths: tenant,
      credentials: CredentialStore.open(tenant.credentialsFile),
      host: {
        userId: owner,
        snapshot: () => options.authority.snapshot(owner),
      },
    });
    const after = readAgent();
    if (before.revision !== after.revision || JSON.stringify(before.knowloomKbs) !== JSON.stringify(after.knowloomKbs)) {
      throw new Error("twin knowledge Agent changed while reading");
    }
    const status = listed.status;
    const sourceVersions = Object.fromEntries(listed.sources.map(source => {
      const provisionVersion = listed.sourceVersions?.[source.sourceId] ?? null;
      if (source.kind === "provisioned" && provisionVersion === null) {
        throw new Error("twin knowledge provision version is unavailable");
      }
      return [source.sourceId, digest({
        format: VERSION_FORMAT,
        sourceId: source.sourceId,
        kind: source.kind,
        provisionVersion,
        connectionVersion: listed.connectionVersions[source.sourceId] ?? null,
        kbs: catalogRows(listed.kbs, source.sourceId),
      })];
    }));
    return {
      agentRevision: before.revision,
      agentRefs: [...before.knowloomKbs],
      catalog: { status, kbs: listed.kbs, sourceVersions },
    };
  };
}

/** Attach to the existing TwinHost without changing instance-host's public API. */
export function attachTwinInstanceKnowledgeContext(host: object, reader: TwinInstanceKnowledgeReader): void {
  Object.defineProperty(host, "knowledgeContext", { value: reader, writable: true, configurable: true, enumerable: false });
}
