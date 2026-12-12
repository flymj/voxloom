import { randomUUID } from "node:crypto";
import { fetchDirectLoopback, isLoopbackHttpUrl } from "@aerie/agent-core";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../accounts/personal-tools/channel-ledger.ts";
import type { PersonalRequestAgent } from "../accounts/personal-tools/model.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import { tenantRegistryFile } from "../chat/directory.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { PROVISIONS_FILE, readProvisionsRoot } from "../config/provisions.ts";
import { CredentialStore } from "../secrets/credential-store.ts";
import { Registry } from "../storage/registry.ts";
import { installationKnowledgeRefs } from "../share-source.ts";
import { resolveKnowLoomScopeSources } from "./endpoint.ts";
import { KNOWLEDGE_STATE_FILE } from "./knowledge-provisioner.ts";
import type { KnowledgeEntitlementAuthorityPort, KnowledgeEntitlementSnapshot } from "./knowledge-entitlement-authority.ts";
import { normalizeTwinKnowledgeSnapshot, twinKnowledgeSnapshotsEqual, type TwinKnowledgeSnapshot } from "../accounts/personal-tools/digital-twin/knowledge-authority.ts";
import { parseKbRef } from "./kb-ref.ts";
import { startKnowloomScopeServer, type KnowLoomScopeServerHandle, type KnowLoomScopeSource, type KnowLoomScopeSources } from "./knowloom-scope-server.ts";
import { MCP_MAX_RESPONSE_BYTES } from "../mcp/client.ts";

/** The only knowledge authority sent over the executor link: never upstream credentials. */
export interface PersonalKnowledgeGrant { serverId: string; url: string; token: string; kbIds: string[] }
export interface PersonalKnowledgeLease { grant: PersonalKnowledgeGrant; close(): Promise<void> }
/** Host-only proof bound to a persisted twin request; no HTTP or executor input can mint it. */
export interface TwinKnowledgeBindingAuthority {
  kind: "digital_twin";
  requestId: string;
  accountId: string;
  agentId: string;
  snapshot: TwinKnowledgeSnapshot;
  current(): TwinKnowledgeSnapshot | null;
  refresh?(): Promise<TwinKnowledgeSnapshot | null>;
}
export interface PersonalKnowledgeOptions {
  platformPaths: VoxLoomPaths;
  userId: string;
  agent: PersonalRequestAgent;
  requestedKbIds: readonly string[];
  isLive: () => boolean;
  /**
   * Awaited before any protected read. `kbIds` are the Agent-bound ids (as requested) this access is for; null when the
   * access cannot be attributed to a requested KB, which a caller must treat as private (fail closed).
   */
  beforeAccess: (access: { kbIds: readonly string[] | null }) => void | Promise<void>;
  /** Host verifies the original channel intake and its live sender binding. */
  platformChannel?: (() => { installationId: string; connectionId: string; conversationId: string } | null) | undefined;
  /** Required for p: bindings and cross-owner self mappings; absent means those bindings fail closed. */
  authority?: KnowledgeEntitlementAuthorityPort;
  /** Replaces only the twin Agent-KB binding gate; source, account and issuance checks still apply. */
  bindingAuthority?: TwinKnowledgeBindingAuthority;
  /** The Runtime-visible server id for this task's scope (derived from the task id, see stable-scope-names.ts); absent: a random one. */
  serverId?: string;
}
interface Binding {
  original: string;
  ref: string;
  sourceId: string;
  kbId: string;
  sourceVersion?: string;
  url: string;
  token: string | null;
}
type FailureCode = "personal_knowledge_unavailable" | "personal_knowledge_task_inactive"
  | "personal_knowledge_agent_unavailable" | "personal_knowledge_binding_changed"
  | "personal_knowledge_not_entitled" | "personal_knowledge_source_unavailable" | "personal_knowledge_source_changed";
class PersonalKnowledgeError extends Error {
  constructor(code: FailureCode) { super(code); }
}
class StaleAuthorityError extends Error {}
const deny = (code: FailureCode = "personal_knowledge_unavailable"): never => { throw new PersonalKnowledgeError(code); };
const rethrow = (error: unknown): never => { if (error instanceof PersonalKnowledgeError) throw error; return deny(); };

/** Filesystem generations catch an unobserved remove/restore while a request is in flight. */
function fileVersion(path: string, identityOnly = false): string | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return deny();
    return (identityOnly ? [stat.dev, stat.ino] : [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size]).map(String).join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * A separate listener/store per task gives close a single, immediate revocation
 * boundary. Agent refs retain the owner's meaning; every credential comes from
 * the initiating account's existing self/user/provisioned source resolver.
 */
export async function preparePersonalKnowledge(options: PersonalKnowledgeOptions): Promise<PersonalKnowledgeLease> {
  const { platformPaths, userId } = options;
  const agent = { ...options.agent };
  const requested = [...new Set(options.requestedKbIds)];
  const platformAgent = agent.ownerAccountId === PLATFORM_OWNER_ACCOUNT_ID;
  if (requested.length === 0 || requested.length > 1000 || !requested.every(ref => parseKbRef(ref) !== null)) return deny();
  let closed = false, revoked = false;
  const requiresAuthority = !platformAgent && (userId !== agent.ownerAccountId
    || requested.some(ref => parseKbRef(ref)?.sourceId.startsWith("p:") === true));
  let entitlementSnapshot: KnowledgeEntitlementSnapshot | null = null, entitlementGeneration = 0;
  const refreshAuthority = async (): Promise<void> => {
    const generation = ++entitlementGeneration;
    try {
      if (options.bindingAuthority?.refresh !== undefined) {
        const refreshed = await options.bindingAuthority.refresh();
        if (generation !== entitlementGeneration) throw new StaleAuthorityError();
        if (refreshed === null) return deny("personal_knowledge_binding_changed");
      }
    } catch (error) {
      if (error instanceof StaleAuthorityError || generation !== entitlementGeneration) throw new StaleAuthorityError();
      revoked = true; return rethrow(error);
    }
    if (!requiresAuthority) return;
    try {
      if (options.authority === undefined) return deny("personal_knowledge_not_entitled");
      const snapshot = await options.authority.snapshot(userId);
      if (generation !== entitlementGeneration) throw new StaleAuthorityError();
      if (snapshot.status === "unavailable") return deny("personal_knowledge_source_unavailable");
      entitlementSnapshot = snapshot;
    } catch (error) {
      if (error instanceof StaleAuthorityError || generation !== entitlementGeneration) throw new StaleAuthorityError();
      revoked = true; return rethrow(error);
    }
  };
  const twinAuthority = (): TwinKnowledgeSnapshot | null => {
    const proof = options.bindingAuthority;
    if (proof === undefined) return null;
    if (platformAgent || userId !== agent.ownerAccountId || proof.kind !== "digital_twin" || proof.requestId.trim() === ""
      || proof.accountId !== userId || proof.agentId !== agent.agentId) return deny("personal_knowledge_binding_changed");
    const pinned = normalizeTwinKnowledgeSnapshot(proof.snapshot), current = normalizeTwinKnowledgeSnapshot(proof.current());
    if (!twinKnowledgeSnapshotsEqual(pinned, current) || JSON.stringify(requested) !== JSON.stringify(current.effectiveRefs)) {
      return deny("personal_knowledge_binding_changed");
    }
    return current;
  };
  let server: KnowLoomScopeServerHandle | undefined, root: string | undefined;
  try {
    const ownerFile = tenantRegistryFile(platformPaths, agent.ownerAccountId);
    if (ownerFile === null) return deny("personal_knowledge_agent_unavailable");
    // Registry journals also change for task/session bookkeeping. Only database
    // replacement belongs in this filesystem fence; authorization mutations use
    // a durable counter below, and the subject Agent has its own revision.
    const stamps = () => JSON.stringify([
      fileVersion(platformPaths.registryDb, true), fileVersion(ownerFile, true),
      fileVersion(join(platformPaths.root, PROVISIONS_FILE)), fileVersion(join(platformPaths.root, KNOWLEDGE_STATE_FILE)),
    ]);
    const authority = () => {
      if (closed || revoked || !options.isLive()) return deny("personal_knowledge_task_inactive");
      const version = stamps();
      const platform = Registry.openReadOnly(platformPaths.registryDb);
      const currentOwnerFile = tenantRegistryFile(platformPaths, agent.ownerAccountId);
      const sameRegistry = currentOwnerFile === ownerFile && ownerFile === platformPaths.registryDb;
      const owner = currentOwnerFile === ownerFile
        ? (sameRegistry ? platform : Registry.openReadOnly(ownerFile))
        : null;
      try {
        if (platform === null || owner === null) return deny("personal_knowledge_agent_unavailable");
        const accounts = platform.accounts();
        const authorizationVersion = accounts.authorizationVersion();
        if (accounts.getUser(userId)?.enabled !== true || (!platformAgent && accounts.getUser(agent.ownerAccountId)?.enabled !== true)) return deny("personal_knowledge_agent_unavailable");
        if (!platformAgent && userId !== agent.ownerAccountId && !accounts.agentsGrantedTo(userId).some(ref =>
          ref.ownerAccountId === agent.ownerAccountId && ref.agentId === agent.agentId)) return deny("personal_knowledge_agent_unavailable");
        const captured = owner.getAgentRevision(agent.agentId, agent.revision), live = owner.getAgent(agent.agentId);
        if (captured === null || live === null || !captured.enabled || !live.enabled || captured.kind !== "local" || live.kind !== "local") return deny("personal_knowledge_agent_unavailable");
        let channelVersion: unknown = null;
        let lent = new Set<string>(), lentInstallationId: string | undefined;
        if (platformAgent) {
          const channel = options.platformChannel?.();
          if (!channel) return deny("personal_knowledge_agent_unavailable");
          const installation = owner.getInstallation(channel.installationId), connection = owner.getConnection(channel.connectionId);
          if (!connection?.enabled || connection.provider !== "dingtalk" || !installation?.enabled || installation.state !== "active"
            || installation.provider !== "dingtalk" || installation.connectionId !== channel.connectionId || installation.conversationId !== channel.conversationId
            || installation.agentId !== agent.agentId) return deny("personal_knowledge_agent_unavailable");
          const installed = owner.resolveInstallationAgent(installation);
          // K2: refs the source account lent to this group are bound by the installation record, not by the Agent definition.
          lent = new Set(installationKnowledgeRefs(installation.shareSource));
          lentInstallationId = installation.installationId;
          if (!installed?.enabled || installed.revision !== agent.revision || requested.some(ref => !installed.knowloomKbs.includes(ref) && !lent.has(ref))) return deny("personal_knowledge_binding_changed");
          channelVersion = [installation.installationId, installation.revision, installation.bindingEpoch, connection.revision, connection.secretGeneration];
        }
        const twin = twinAuthority();
        const authorized = (ref: string): boolean => {
          if (twin !== null) return twin.effectiveRefs.includes(ref);
          if (lent.has(ref)) return true;
          if (captured.knowloomKbs.includes(ref) && live.knowloomKbs.includes(ref)) return true;
          return false;
        };
        if (requested.some(ref => !authorized(ref))) return deny("personal_knowledge_binding_changed");
        const groups = new Set(accounts.groupsOf(userId).map(group => group.groupId));
        const provisions = readProvisionsRoot(platformPaths.root).knowledge.filter(entry =>
          entry.groupIds.some(id => groups.has(id))
          && (entry.source.kind !== "account" || accounts.getUser(entry.source.accountId)?.enabled === true));
        if (stamps() !== version || accounts.authorizationVersion() !== authorizationVersion
          || owner.getAgent(agent.agentId)?.revision !== live.revision) return deny();
        return { version: JSON.stringify([version, authorizationVersion, live.revision, channelVersion, twin?.fingerprint ?? null]), fileVersion: version, provisions, lent, installationId: lentInstallationId };
      } finally { if (owner !== platform) owner?.close(); platform?.close(); }
    };
    authority();
    const callerPaths = prepareAccountTenant(platformPaths, userId).paths;
    // CredentialStore.open adjusts permissions: reject links before that mutation.
    fileVersion(callerPaths.credentialsFile);
    const sourcePaths = platformAgent ? platformPaths : callerPaths;
    fileVersion(sourcePaths.credentialsFile);
    const credentials = CredentialStore.open(sourcePaths.credentialsFile);
    const readSources = (): KnowLoomScopeSources => {
      let resolved: KnowLoomScopeSources;
      try { resolved = resolveKnowLoomScopeSources(sourcePaths, credentials, { allInstallationShares: true }); } catch { return deny("personal_knowledge_source_unavailable"); }
      if (platformAgent) return resolved;
      // Tenant files are only a credential cache. A p: row without a current
      // independently verified host snapshot must never become an authority.
      const sources = new Map([...resolved.sources].filter(([id]) => !id.startsWith("p:")));
      for (const entry of entitlementSnapshot?.entitlements ?? []) {
        const snapshot = entitlementSnapshot;
        if (snapshot === null) return deny("personal_knowledge_not_entitled");
        sources.set(`p:${entry.knowledgeId}`, {
          kind: "provisioned", label: entry.label, url: entry.url, token: entry.token, kbIds: [...entry.kbIds],
          version: snapshot.sourceVersions[`p:${entry.knowledgeId}`] ?? snapshot.version,
        });
      }
      return { ...resolved, sources };
    };
    const provision = (sourceId: string, kbId: string, sources: KnowLoomScopeSources) => {
      const source = sources.sources.get(sourceId);
      const entry = entitlementSnapshot?.entitlements.find(item => `p:${item.knowledgeId}` === sourceId && item.kbIds.includes(kbId));
      const sourceVersion = entitlementSnapshot?.sourceVersions[sourceId];
      if (!entry || !source || source.kind !== "provisioned" || !source.kbIds?.includes(kbId) || sourceVersion === undefined) {
        return deny("personal_knowledge_not_entitled");
      }
      return { entry, source, sourceVersion };
    };
    const initial = authority();
    await refreshAuthority();
    const initialSources = readSources();
    const bindings: Binding[] = requested.map(original => {
      const parsed = parseKbRef(original)!;
      let sourceId = parsed.sourceId;
      if (sourceId === "self" && !platformAgent && userId !== agent.ownerAccountId) {
        const matching = initial.provisions.filter(entry => entry.source.kind === "account"
          && entry.source.accountId === agent.ownerAccountId && entry.kbIds.includes(parsed.kbId))
          .sort((a, b) => a.knowledgeId.localeCompare(b.knowledgeId));
        sourceId = matching.map(entry => `p:${entry.knowledgeId}`).find(id => {
          try { provision(id, parsed.kbId, initialSources); return true; } catch { return false; }
        }) ?? deny("personal_knowledge_not_entitled");
      }
      if (sourceId === "self") {
        if (!initialSources.self || !initialSources.self.url) return deny("personal_knowledge_source_unavailable");
        return { original, ref: original, sourceId, kbId: parsed.kbId, url: initialSources.self.url, token: initialSources.self.token };
      }
      if (sourceId.startsWith("u:")) {
        if (!platformAgent && userId !== agent.ownerAccountId) return deny("personal_knowledge_not_entitled");
        const source = initialSources.sources.get(sourceId);
        if (!source || source.kind !== "user") return deny("personal_knowledge_source_unavailable");
        return { original, ref: original, sourceId, kbId: parsed.kbId, url: source.url, token: source.token };
      }
      if (sourceId.startsWith("s:")) {
        // Only a platform Agent in its verified channel installation may read a lent share, and only the refs that installation lists.
        const source = initialSources.sources.get(sourceId);
        if (!platformAgent || !initial.lent.has(original) || !source || source.kind !== "shared" || source.audienceInstallationId !== initial.installationId
          || !source.kbIds?.includes(parsed.kbId)) return deny("personal_knowledge_not_entitled");
        return { original, ref: original, sourceId, kbId: parsed.kbId, url: source.url, token: source.token };
      }
      const { source, sourceVersion } = provision(sourceId, parsed.kbId, initialSources);
      return { original, ref: `${sourceId}/${parsed.kbId}`, sourceId, kbId: parsed.kbId, sourceVersion, url: source.url, token: source.token };
    });
    const kbIds = [...new Set(bindings.map(binding => binding.ref))];
    const current = () => {
      try {
        const live = authority(), resolved = readSources();
        const selected = new Map<string, KnowLoomScopeSource>();
        let self: KnowLoomScopeSources["self"] = null;
        for (const binding of bindings) {
          const source = binding.sourceId === "self" ? resolved.self : resolved.sources.get(binding.sourceId);
          if (!source || source.url !== binding.url || source.token !== binding.token) return deny("personal_knowledge_source_changed");
          if (binding.sourceId.startsWith("p:")) {
            provision(binding.sourceId, binding.kbId, resolved);
            if (binding.sourceVersion === undefined || entitlementSnapshot?.sourceVersions[binding.sourceId] !== binding.sourceVersion) {
              return deny("personal_knowledge_source_changed");
            }
          }
          if (binding.sourceId.startsWith("s:")) {
            const shared = source as KnowLoomScopeSource;
            if (!live.lent.has(binding.original) || shared.kind !== "shared" || shared.audienceInstallationId !== live.installationId) return deny("personal_knowledge_not_entitled");
          }
          if (binding.sourceId === "self") self = { ...source };
          else {
            const typed = source as KnowLoomScopeSource;
            selected.set(binding.sourceId, { ...typed, kbIds: bindings.filter(item => item.sourceId === binding.sourceId).map(item => item.kbId) });
          }
        }
        if (stamps() !== live.fileVersion) return deny();
        return { version: JSON.stringify([live.version, entitlementSnapshot?.version ?? null]), sources: { self, sources: selected, version: resolved.version } };
      } catch (error) { if (error instanceof StaleAuthorityError) throw error; revoked = true; return rethrow(error); }
    };
    current();
    root = mkdtempSync(join(callerPaths.root, ".personal-knowledge-"));
    server = await startKnowloomScopeServer({
      root, sources: () => current().sources,
      resolveScope: () => { current(); return kbIds; }, scopeVersion: () => current().version,
      fetchImpl: async (url, init) => {
        const response = await (isLoopbackHttpUrl(url) ? fetchDirectLoopback(url, init) : fetch(url, init));
        const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
        let size = 0;
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value === undefined) continue;
            size += value.byteLength;
            if (size > MCP_MAX_RESPONSE_BYTES) { await reader.cancel(); return deny("personal_knowledge_source_unavailable"); }
            chunks.push(value);
          }
        }
        // Response headers do not prove the body is still authorized. Buffer first,
        // then refresh before any protected bytes reach the scope consumer.
        await refreshAuthority();
        current();
        return new Response(chunks.length === 0 ? null : new Blob(chunks), {
          status: response.status, statusText: response.statusText, headers: response.headers,
        });
      },
      beforeAccess: async access => {
        current();
        await refreshAuthority();
        current();
        const originals = new Map(bindings.map(binding => [binding.ref, binding.original]));
        const named = access.kbIds.map(ref => originals.get(ref));
        await options.beforeAccess({ kbIds: named.length > 0 && named.every(id => id !== undefined) ? named as string[] : null });
        await refreshAuthority();
        current();
      },
    });
    current();
    const issued = server.issueScope({ scopeId: randomUUID(), agentId: agent.agentId, revision: agent.revision, kbIds,
      ...(initial.installationId === undefined ? {} : { installationId: initial.installationId }) }, options.serverId);
    const listener = server, storeRoot = root;
    let closing: Promise<void> | undefined;
    return {
      grant: { serverId: issued.serverId, url: listener.url, token: issued.token, kbIds: [...kbIds] },
      close: () => closing ??= (async () => {
        closed = true;
        try { await listener.close(); } finally { rmSync(storeRoot, { recursive: true, force: true }); }
      })(),
    };
  } catch (error) {
    closed = true;
    try { await server?.close(); } finally { if (root) rmSync(root, { recursive: true, force: true }); }
    return rethrow(error);
  }
}
