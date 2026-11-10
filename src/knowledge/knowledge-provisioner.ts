import { createHash } from "node:crypto";
import { join } from "node:path";

import type { AccountStore } from "../accounts/store.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import {
  distributeProvisions,
  readProvisionsRoot,
  readSharedProvisionsRoot,
  type KnowledgeProvision,
  type SharedKnowledgeProvision,
} from "../config/provisions.ts";
import { normalizeKnowLoomMcpUrl, readTenantKnowLoomEndpoint } from "./endpoint.ts";
import {
  emptyKnowledgeProvisionState,
  KNOWLEDGE_STATE_FILE,
  readKnowledgeProvisionState,
  writeKnowledgeProvisionState,
  type KnowledgeProvisionRecord,
  type KnowledgeProvisionState,
  type LegacyKnowledgeProvisionState,
} from "./knowledge-provision-state.ts";
import { knowledgeSourceKey, sameKnowledgeProvisionSource } from "./knowledge-provision-source.ts";
import type { KnowledgeProvisionIssuer, KnowledgeTokenAuthority } from "./supervise-client.ts";

export { KNOWLEDGE_STATE_FILE };

export interface KnowledgeDistribution {
  authorizedAccounts: number;
  activeAccounts: number;
  pendingIssueAccounts: number;
  pendingRevokeCount: number;
  blockedReason?: "source_disabled" | "source_unavailable" | "revoke_unavailable" | "legacy_issuer_unverified" | "state_unreadable";
}

interface Desired {
  accountId: string;
  entry: KnowledgeProvision;
  kbIdsDigest: string;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const currentKey = (accountId: string, knowledgeId: string) => `${accountId}|${knowledgeId}`;
const sorted = (values: readonly string[]) => [...values].sort();
const kbIdsDigest = (kbIds: readonly string[]) => sha256(JSON.stringify(sorted(kbIds)));
const sameMcpUrl = (left: string, right: string): boolean => {
  const a = normalizeKnowLoomMcpUrl(left), b = normalizeKnowLoomMcpUrl(right);
  return a !== null && b !== null && a === b;
};
const mcpUrlDigest = (value: string): string => sha256(normalizeKnowLoomMcpUrl(value) ?? `invalid:${value}`);
const sameKbIds = (left: readonly string[], right: readonly string[]) => {
  const a = sorted(left);
  const b = sorted(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
};

/** The v1 principal is retained solely for verified legacy revocation. */
export const knowledgePrincipal = (accountId: string, knowledgeId: string) =>
  `voxloom:${accountId}:${knowledgeId}`;
const issuancePrincipal = (accountId: string, knowledgeId: string, issuanceId: string) =>
  `voxloom:${accountId}:${knowledgeId}:${issuanceId}`;

function sameAuthority(left: KnowledgeTokenAuthority, right: KnowledgeTokenAuthority): boolean {
  return left.authorityId === right.authorityId
    && left.issuerOrigin === right.issuerOrigin
    && left.mcpUrl === right.mcpUrl
    && sameKnowledgeProvisionSource(left.source, right.source);
}

function warn(message: string): void {
  process.stderr.write(`[voxloom] knowledge provisions: ${message}\n`);
}

export type KnowledgeTokenIssuer = (
  accountId: string,
  principal: string,
  kbIds: readonly string[],
) => Promise<string | null>;
export type KnowledgeTokenRevoker = (accountId: string, principal: string) => Promise<boolean>;

/** Compatibility boundary for older embedders; the console uses createKnowledgeProvisionIssuer directly. */
function legacyIssuer(
  paths: VoxLoomPaths,
  issue: KnowledgeTokenIssuer,
  revoke: KnowledgeTokenRevoker,
): KnowledgeProvisionIssuer {
  return {
    async describe(source) {
      if (source.kind !== "account") return null;
      const endpoint = readTenantKnowLoomEndpoint(join(paths.root, "users", source.accountId));
      if (endpoint.url === "") return null;
      return {
        source,
        authorityId: `legacy:${source.accountId}`,
        issuerOrigin: `legacy:${source.accountId}`,
        mcpUrl: endpoint.url,
      };
    },
    async inspect() { return { status: "unavailable" }; },
    async issue(authority, principal, kbIds) {
      return authority.source.kind === "account"
        ? issue(authority.source.accountId, principal, kbIds)
        : null;
    },
    async revoke(authority, principal) {
      if (authority.source.kind !== "account") return "unavailable";
      try {
        return await revoke(authority.source.accountId, principal) ? "revoked" : "unavailable";
      } catch {
        return "unavailable";
      }
    },
  };
}

export class KnowledgeProvisioner {
  readonly #paths: VoxLoomPaths;
  readonly #registry: { accounts(): AccountStore };
  readonly #issuer: KnowledgeProvisionIssuer;
  readonly #issuerUnavailable = new Set<string>();
  readonly #revokeUnavailable = new Set<string>();
  #queue: Promise<void> = Promise.resolve();

  constructor(options: {
    paths: VoxLoomPaths;
    registry: { accounts(): AccountStore };
    issuer: KnowledgeProvisionIssuer;
  } | {
    paths: VoxLoomPaths;
    registry: { accounts(): AccountStore };
    issue: KnowledgeTokenIssuer;
    revoke: KnowledgeTokenRevoker;
  }) {
    this.#paths = options.paths;
    this.#registry = options.registry;
    this.#issuer = "issuer" in options
      ? options.issuer
      : legacyIssuer(options.paths, options.issue, options.revoke);
  }

  /** Only a current active generation whose complete tenant credential still matches is valid. */
  entitlements(accountId: string): SharedKnowledgeProvision[] {
    try {
      const disk = readKnowledgeProvisionState(this.#paths.root);
      if (disk.schemaVersion !== 2) return [];
      const accounts = this.#registry.accounts();
      const epochBefore = accounts.authorizationVersion();
      const desired = this.#desired(accountId);
      const authorizationEpoch = accounts.authorizationVersion();
      if (epochBefore !== authorizationEpoch || desired.size === 0) return [];
      const stored = readSharedProvisionsRoot(join(this.#paths.root, "users", accountId)).knowledge;
      const result: SharedKnowledgeProvision[] = [];
      for (const [knowledgeId, want] of desired) {
        const record = this.#currentRecord(disk, accountId, knowledgeId);
        const credential = stored.find(item => item.knowledgeId === knowledgeId);
        if (record !== undefined && credential !== undefined && this.#credentialMatches(record, want, credential, authorizationEpoch)) {
          result.push({
            ...credential,
            label: want.entry.label,
            url: record.authority.mcpUrl,
            kbIds: [...credential.kbIds],
          });
        }
      }
      return accounts.authorizationVersion() === authorizationEpoch ? result : [];
    } catch {
      return [];
    }
  }

  /** Historical name kept for the admin handler; values now carry the full distribution summary. */
  distributedCounts(): Map<string, KnowledgeDistribution> {
    const result = new Map<string, KnowledgeDistribution>();
    let entries: KnowledgeProvision[];
    try {
      entries = readProvisionsRoot(this.#paths.root).knowledge;
    } catch {
      return result;
    }
    let state: KnowledgeProvisionState | null = null;
    let stateUnreadable = false;
    try {
      const disk = readKnowledgeProvisionState(this.#paths.root);
      if (disk.schemaVersion === 2) state = disk;
    } catch {
      stateUnreadable = true;
    }
    const accounts = this.#registry.accounts().listUsers();
    for (const entry of entries) {
      const sourceDisabled = entry.source.kind === "account"
        && this.#registry.accounts().getUser(entry.source.accountId)?.enabled !== true;
      let authorizedAccounts = 0;
      let activeAccounts = 0;
      if (!sourceDisabled) {
        for (const account of accounts) {
          if (!account.enabled) continue;
          let desired: Map<string, Desired>;
          try { desired = this.#desired(account.userId); } catch { continue; }
          if (!desired.has(entry.knowledgeId)) continue;
          authorizedAccounts++;
          if (this.entitlements(account.userId).some(item => item.knowledgeId === entry.knowledgeId)) activeAccounts++;
        }
      }
      const pendingRevokeCount = state === null ? 0
        : Object.values(state.records).filter(record => record.knowledgeId === entry.knowledgeId && record.status === "revoke_pending").length
          + Object.values(state.legacyPending).filter(pending => pending.knowledgeId === entry.knowledgeId).length;
      const legacyPending = state !== null && Object.values(state.legacyPending).some(pending => pending.knowledgeId === entry.knowledgeId);
      const blockedReason = stateUnreadable ? "state_unreadable" as const
        : sourceDisabled ? "source_disabled" as const
          : legacyPending ? "legacy_issuer_unverified" as const
            : this.#revokeUnavailable.has(entry.knowledgeId) || pendingRevokeCount > 0 ? "revoke_unavailable" as const
              : this.#issuerUnavailable.has(entry.knowledgeId) ? "source_unavailable" as const
                : undefined;
      result.set(entry.knowledgeId, {
        authorizedAccounts,
        activeAccounts,
        pendingIssueAccounts: Math.max(0, authorizedAccounts - activeAccounts),
        pendingRevokeCount,
        ...(blockedReason === undefined ? {} : { blockedReason }),
      });
    }
    return result;
  }

  reconcile(): Promise<void> {
    return this.#enqueue(null);
  }

  reconcileAccount(accountId: string): Promise<void> {
    return this.#enqueue(accountId);
  }

  #enqueue(only: string | null): Promise<void> {
    const run = this.#queue.then(() => this.#run(only)).catch(() => {
      // A corrupt state file reaches this path without any write.
      warn("reconcile failed; delivery remains fail-closed");
    });
    this.#queue = run;
    return run;
  }

  #desired(accountId: string): Map<string, Desired> {
    const accounts = this.#registry.accounts();
    const result = new Map<string, Desired>();
    if (accounts.getUser(accountId)?.enabled !== true) return result;
    const entries = readProvisionsRoot(this.#paths.root).knowledge;
    if (entries.length === 0) return result;
    const groups = new Set(accounts.groupsOf(accountId).map(group => group.groupId));
    for (const entry of entries) {
      if (!entry.groupIds.some(groupId => groups.has(groupId))) continue;
      if (entry.source.kind === "account" && accounts.getUser(entry.source.accountId)?.enabled !== true) continue;
      result.set(entry.knowledgeId, { accountId, entry, kbIdsDigest: kbIdsDigest(entry.kbIds) });
    }
    return result;
  }

  #currentRecord(state: KnowledgeProvisionState, accountId: string, knowledgeId: string): KnowledgeProvisionRecord | undefined {
    const issuanceId = state.current[currentKey(accountId, knowledgeId)];
    return issuanceId === undefined ? undefined : state.records[issuanceId];
  }

  #credentialMatches(
    record: KnowledgeProvisionRecord,
    want: Desired,
    credential: SharedKnowledgeProvision,
    authorizationEpoch: number,
  ): boolean {
    return record.status === "active"
      && record.authorizationEpoch === authorizationEpoch
      && record.tokenDigest !== null
      && sameKnowledgeProvisionSource(record.source, want.entry.source)
      && sameKnowledgeProvisionSource(record.authority.source, record.source)
      && record.kbIdsDigest === want.kbIdsDigest
      && record.kbIdsDigest === kbIdsDigest(credential.kbIds)
      && sameKbIds(credential.kbIds, want.entry.kbIds)
      && sameMcpUrl(credential.url, record.authority.mcpUrl)
      && record.tokenDigest === sha256(credential.token);
  }

  #storedCredentials(accountId: string): Map<string, SharedKnowledgeProvision> {
    try {
      return new Map(readSharedProvisionsRoot(join(this.#paths.root, "users", accountId)).knowledge
        .map(item => [item.knowledgeId, item]));
    } catch {
      return new Map();
    }
  }

  /** Undefined means no delivered credential; null means the tenant file is unreadable. */
  #legacyCredential(accountId: string, knowledgeId: string): SharedKnowledgeProvision | null | undefined {
    try {
      return readSharedProvisionsRoot(join(this.#paths.root, "users", accountId)).knowledge
        .find(item => item.knowledgeId === knowledgeId);
    } catch {
      return null;
    }
  }

  #allocate(state: KnowledgeProvisionState): string {
    const issuanceId = `issuance-${state.nextIssuanceId}`;
    state.nextIssuanceId++;
    return issuanceId;
  }

  async #describe(source: KnowledgeProvision["source"], cache: Map<string, Promise<KnowledgeTokenAuthority | null>>): Promise<KnowledgeTokenAuthority | null> {
    const key = knowledgeSourceKey(source);
    let pending = cache.get(key);
    if (pending === undefined) {
      pending = this.#issuer.describe(source).catch(() => null);
      cache.set(key, pending);
    }
    return pending;
  }

  async #migrateLegacy(legacy: LegacyKnowledgeProvisionState): Promise<KnowledgeProvisionState> {
    const state = emptyKnowledgeProvisionState();
    for (const row of Object.values(legacy.rows)) {
      const key = currentKey(row.accountId, row.knowledgeId);
      const source = { kind: "account", accountId: row.sourceAccountId } as const;
      const principal = knowledgePrincipal(row.accountId, row.knowledgeId);
      const credential = this.#storedCredentials(row.accountId).get(row.knowledgeId);
      let authority: KnowledgeTokenAuthority | null = null;
      try { authority = await this.#issuer.describe(source); } catch { /* unverified */ }
      let verified = authority !== null && credential !== undefined
        && sameKnowledgeProvisionSource(authority.source, source)
        && sameMcpUrl(credential.url, authority.mcpUrl)
        && sha256(credential.token) === row.tokenDigest
        && sha256(JSON.stringify([row.sourceAccountId, sorted(credential.kbIds)])) === row.kbIdsDigest;
      if (verified && authority !== null && credential !== undefined) {
        try {
          const inspection = await this.#issuer.inspect(authority, principal);
          verified = inspection.status === "found"
            && inspection.tokenDigest === row.tokenDigest
            && sameKbIds(inspection.kbIds, credential.kbIds);
        } catch {
          verified = false;
        }
      }
      if (!verified) {
        state.legacyPending[key] = {
          accountId: row.accountId,
          knowledgeId: row.knowledgeId,
          sourceAccountId: row.sourceAccountId,
          tokenDigest: row.tokenDigest,
          kbIdsDigest: row.kbIdsDigest,
          ...(authority !== null && credential !== undefined && !sameMcpUrl(credential.url, authority.mcpUrl)
            ? { credentialUrlDigest: mcpUrlDigest(credential.url) } : {}),
          reason: "legacy_issuer_unverified",
        };
        continue;
      }
      const issuanceId = this.#allocate(state);
      state.records[issuanceId] = {
        issuanceId,
        accountId: row.accountId,
        knowledgeId: row.knowledgeId,
        source,
        authority: authority!,
        principal,
        tokenDigest: row.tokenDigest,
        kbIdsDigest: kbIdsDigest(credential!.kbIds),
        status: "revoke_pending",
      };
      state.current[key] = issuanceId;
    }
    writeKnowledgeProvisionState(this.#paths.root, state);
    return state;
  }

  async #retryLegacyPending(
    state: KnowledgeProvisionState,
    only: string | null,
    cache: Map<string, Promise<KnowledgeTokenAuthority | null>>,
  ): Promise<void> {
    for (const [key, pending] of Object.entries(state.legacyPending)) {
      if (only !== null && pending.accountId !== only) continue;
      // A concurrent/legacy record owns the lifecycle; never overwrite its
      // current pointer while retaining this pending evidence.
      if (state.current[key] !== undefined || Object.values(state.records).some(record =>
        record.accountId === pending.accountId && record.knowledgeId === pending.knowledgeId)) continue;
      const source = { kind: "account", accountId: pending.sourceAccountId } as const;
      const principal = knowledgePrincipal(pending.accountId, pending.knowledgeId);
      const credential = this.#legacyCredential(pending.accountId, pending.knowledgeId);
      const authority = await this.#describe(source, cache);
      if (authority === null) {
        this.#issuerUnavailable.add(pending.knowledgeId);
        continue;
      }
      const credentialMatches = credential !== null && (credential === undefined || (sameMcpUrl(credential.url, authority.mcpUrl)
        && sha256(credential.token) === pending.tokenDigest
        && sha256(JSON.stringify([pending.sourceAccountId, sorted(credential.kbIds)])) === pending.kbIdsDigest));
      const credentialUrlEvidence = pending.credentialUrlDigest === undefined
        || sha256(authority.mcpUrl) === pending.credentialUrlDigest
        || mcpUrlDigest(authority.mcpUrl) === pending.credentialUrlDigest
        || (credential !== null && credential !== undefined && sha256(credential.url) === pending.credentialUrlDigest
          && sameMcpUrl(credential.url, authority.mcpUrl));
      let verified = sameKnowledgeProvisionSource(authority.source, source) && credentialUrlEvidence;
      let inspectedKbIds: string[] | undefined;
      if (verified) {
        try {
          const inspection = await this.#issuer.inspect(authority, principal);
          // The first failed pass may already have cleared tenant delivery. In
          // that case the persisted v1 digest is the local evidence; never
          // treat an absent/unavailable inspection as a successful revocation.
          verified = inspection.status === "found"
            && inspection.tokenDigest === pending.tokenDigest
            && sha256(JSON.stringify([pending.sourceAccountId, sorted(inspection.kbIds)])) === pending.kbIdsDigest
            && credentialMatches
            && (credential === undefined || credential === null || sameKbIds(inspection.kbIds, credential.kbIds));
          if (inspection.status === "found") inspectedKbIds = [...inspection.kbIds];
        } catch {
          verified = false;
        }
      }
      const legacyKbIds = credential?.kbIds ?? inspectedKbIds;
      if (!verified || legacyKbIds === undefined) continue;
      const issuanceId = this.#allocate(state);
      state.records[issuanceId] = {
        issuanceId,
        accountId: pending.accountId,
        knowledgeId: pending.knowledgeId,
        source,
        authority,
        principal,
        tokenDigest: pending.tokenDigest,
        kbIdsDigest: kbIdsDigest(legacyKbIds),
        status: "revoke_pending",
      };
      state.current[key] = issuanceId;
      delete state.legacyPending[key];
      writeKnowledgeProvisionState(this.#paths.root, state);
    }
  }

  /** Persist local invalidation before revoke; absent is the only other successful terminal result. */
  async #revokeRecord(state: KnowledgeProvisionState, record: KnowledgeProvisionRecord): Promise<boolean> {
    let result: Awaited<ReturnType<KnowledgeProvisionIssuer["revoke"]>> = "unavailable";
    try { result = await this.#issuer.revoke(record.authority, record.principal); } catch { /* retry next pass */ }
    if (result !== "revoked" && result !== "absent") {
      this.#revokeUnavailable.add(record.knowledgeId);
      return false;
    }
    delete state.records[record.issuanceId];
    const key = currentKey(record.accountId, record.knowledgeId);
    if (state.current[key] === record.issuanceId) delete state.current[key];
    writeKnowledgeProvisionState(this.#paths.root, state);
    return true;
  }

  async #discardIssuance(state: KnowledgeProvisionState, record: KnowledgeProvisionRecord): Promise<void> {
    record.status = "revoke_pending";
    writeKnowledgeProvisionState(this.#paths.root, state);
    this.#writeTenant(record.accountId);
    await this.#revokeRecord(state, record);
    this.#writeTenant(record.accountId);
  }

  #writeTenant(accountId: string, issued?: SharedKnowledgeProvision, issuedEpoch?: number): boolean {
    if (this.#registry.accounts().getUser(accountId) === null) return true;
    try {
      const layout = prepareAccountTenant(this.#paths, accountId);
      distributeProvisions(this.#paths.root, layout.root, {
        accountId,
        knowledge: id => {
          const entries = this.entitlements(id).filter(item => item.knowledgeId !== issued?.knowledgeId);
          if (issued !== undefined && this.#registry.accounts().authorizationVersion() === issuedEpoch) {
            entries.push({ ...issued, kbIds: [...issued.kbIds] });
          }
          return entries;
        },
      });
      return true;
    } catch {
      warn("account provisions write failed");
      return false;
    }
  }

  async #run(only: string | null): Promise<void> {
    this.#issuerUnavailable.clear();
    this.#revokeUnavailable.clear();
    const disk = readKnowledgeProvisionState(this.#paths.root);
    const state = disk.schemaVersion === 1 ? await this.#migrateLegacy(disk) : disk;
    const configured = readProvisionsRoot(this.#paths.root).knowledge;
    if (Object.keys(state.records).length === 0 && Object.keys(state.legacyPending).length === 0 && configured.length === 0) return;

    const accounts = this.#registry.accounts();
    const accountIds = new Set<string>(only === null ? accounts.listUsers().map(user => user.userId) : [only]);
    for (const record of Object.values(state.records)) {
      if (only === null || record.accountId === only) accountIds.add(record.accountId);
    }
    for (const pending of Object.values(state.legacyPending)) {
      if (only === null || pending.accountId === only) accountIds.add(pending.accountId);
    }

    // An issuing row loaded from disk represents an uncertain upstream response.
    const deferred = new Set<string>();
    let recovered = false;
    for (const record of Object.values(state.records)) {
      if (record.status !== "issuing" || (only !== null && record.accountId !== only)) continue;
      record.status = "revoke_pending";
      deferred.add(currentKey(record.accountId, record.knowledgeId));
      recovered = true;
    }
    if (recovered) writeKnowledgeProvisionState(this.#paths.root, state);

    const authorityCache = new Map<string, Promise<KnowledgeTokenAuthority | null>>();
    if (disk.schemaVersion === 2) await this.#retryLegacyPending(state, only, authorityCache);
    for (const accountId of accountIds) {
      const epochBefore = accounts.authorizationVersion();
      const desired = this.#desired(accountId);
      const authorizationEpoch = accounts.authorizationVersion();
      const stableAuthorization = epochBefore === authorizationEpoch;
      const stored = this.#storedCredentials(accountId);

      // Invalidate source, authority, endpoint, KB, group and credential drift locally first.
      for (const record of Object.values(state.records)) {
        if (record.accountId !== accountId || record.status !== "active") continue;
        const key = currentKey(accountId, record.knowledgeId);
        const want = desired.get(record.knowledgeId);
        const credential = stored.get(record.knowledgeId);
        let valid = want !== undefined && credential !== undefined
          && this.#credentialMatches(record, want, credential, authorizationEpoch);
        if (valid && want !== undefined) {
          const authority = await this.#describe(want.entry.source, authorityCache);
          if (authority !== null && !sameAuthority(record.authority, authority)) valid = false;
        }
        if (valid) continue;
        record.status = "revoke_pending";
        if (want !== undefined && credential === undefined) deferred.add(key);
        writeKnowledgeProvisionState(this.#paths.root, state);
        this.#writeTenant(accountId);
      }

      // Clear legacy/unverified or locally invalid tenant bytes before remote confirmation.
      if (Object.keys(state.legacyPending).some(key => key.startsWith(`${accountId}|`))
        || Object.values(state.records).some(record => record.accountId === accountId && record.status === "revoke_pending")) {
        this.#writeTenant(accountId);
      }

      // All old generations, including rows for deleted accounts, are revoked before replacement.
      for (const record of Object.values(state.records)) {
        if (record.accountId !== accountId || record.status !== "revoke_pending") continue;
        await this.#revokeRecord(state, record);
        this.#writeTenant(accountId);
      }

      for (const [knowledgeId, want] of desired) {
        const key = currentKey(accountId, knowledgeId);
        if (!stableAuthorization || accounts.authorizationVersion() !== authorizationEpoch) continue;
        if (deferred.has(key) || state.current[key] !== undefined || state.legacyPending[key] !== undefined) continue;
        if (Object.values(state.records).some(record => record.accountId === accountId && record.knowledgeId === knowledgeId)) continue;
        const authority = await this.#describe(want.entry.source, authorityCache);
        if (authority === null) {
          this.#issuerUnavailable.add(knowledgeId);
          continue;
        }
        const issuanceId = this.#allocate(state);
        const principal = issuancePrincipal(accountId, knowledgeId, issuanceId);
        const record: KnowledgeProvisionRecord = {
          issuanceId,
          accountId,
          knowledgeId,
          source: structuredClone(want.entry.source),
          authority,
          principal,
          tokenDigest: null,
          kbIdsDigest: want.kbIdsDigest,
          authorizationEpoch,
          status: "issuing",
        };
        state.records[issuanceId] = record;
        state.current[key] = issuanceId;
        // Durably persist intent before any upstream issue call.
        writeKnowledgeProvisionState(this.#paths.root, state);

        let token: string | null = null;
        try { token = await this.#issuer.issue(authority, principal, want.entry.kbIds); } catch { /* uncertain: revoke below */ }
        if (token === null) {
          this.#issuerUnavailable.add(knowledgeId);
          await this.#discardIssuance(state, record);
          deferred.add(key);
          continue;
        }
        if (accounts.authorizationVersion() !== authorizationEpoch) {
          // The response belongs to an authorization epoch that is no longer current.
          await this.#discardIssuance(state, record);
          deferred.add(key);
          continue;
        }

        record.tokenDigest = sha256(token);
        record.status = "active";
        writeKnowledgeProvisionState(this.#paths.root, state);
        const issued: SharedKnowledgeProvision = {
          knowledgeId,
          label: want.entry.label,
          url: authority.mcpUrl,
          token,
          kbIds: [...want.entry.kbIds],
        };
        const delivered = accounts.authorizationVersion() === authorizationEpoch
          && this.#writeTenant(accountId, issued, authorizationEpoch)
          && accounts.authorizationVersion() === authorizationEpoch;
        if (!delivered) {
          // An uncertain or stale delivery is cleared before its principal is revoked.
          await this.#discardIssuance(state, record);
          deferred.add(key);
        }
      }

      // Label-only changes reuse the active token; no upstream rotation is needed.
      if (desired.size > 0 || stored.size > 0) this.#writeTenant(accountId);
    }
  }
}
