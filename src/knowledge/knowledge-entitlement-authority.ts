import { createHash } from "node:crypto";
import { join } from "node:path";
import type { AccountStore } from "../accounts/store.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import {
  readProvisionsRoot,
  readSharedProvisionsRoot,
  type KnowledgeProvision,
  type SharedKnowledgeProvision,
} from "../config/provisions.ts";
import { readKnowledgeProvisionState, type KnowledgeProvisionDiskState } from "./knowledge-provision-state.ts";
import { isAccountKnowledgeProvisionSource, knowledgeSourceKey, sameKnowledgeProvisionSource } from "./knowledge-provision-source.ts";
import type { KnowledgeProvisionIssuer, KnowledgeTokenAuthority } from "./supervise-client.ts";

const VERSION_FORMAT = "voxloom.knowledge-entitlement-authority.v1";
const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const tokenDigest = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const sorted = (values: readonly string[]): string[] => [...values].sort();
const kbIdsDigest = (kbIds: readonly string[]): string => sha256(sorted(kbIds));

export interface KnowledgeEntitlementSnapshot {
  status: "ready" | "partial" | "unavailable";
  entitlements: SharedKnowledgeProvision[];
  sourceVersions: Record<string, string>;
  version: string;
  /** Stable, sanitized reason codes. No endpoint, credential, path or timestamp is included. */
  issues: string[];
}

export interface KnowledgeEntitlementAuthorityPort {
  snapshot(accountId: string): Promise<KnowledgeEntitlementSnapshot>;
}

interface Desired {
  entry: KnowledgeProvision;
  sourceAccountEnabled: boolean;
}

interface LocalRead {
  authorizationEpoch: number;
  desired: Map<string, Desired>;
  state: KnowledgeProvisionDiskState;
  stored: Map<string, SharedKnowledgeProvision>;
  supplied: SharedKnowledgeProvision[];
  provisionsRevision: number;
  /** Internal compare fence only; it is never returned or used as the public version. */
  fence: string;
}

class ReadFailure extends Error {
  constructor(readonly issue: string) { super(issue); }
}

function readStage<T>(issue: string, read: () => T): T {
  try { return read(); } catch { throw new ReadFailure(issue); }
}

function sameAuthority(left: KnowledgeTokenAuthority, right: KnowledgeTokenAuthority): boolean {
  return left.authorityId === right.authorityId
    && left.issuerOrigin === right.issuerOrigin
    && left.mcpUrl === right.mcpUrl
    && sameKnowledgeProvisionSource(left.source, right.source);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  const a = sorted(left), b = sorted(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Root-host authority for every consumer of distributed knowledge credentials.
 * The synchronous provisioner remains the writer; this port independently
 * verifies its output against current configuration, state, Registry and issuer.
 */
export class KnowledgeEntitlementAuthority implements KnowledgeEntitlementAuthorityPort {
  readonly #paths: VoxLoomPaths;
  readonly #registry: { accounts(): AccountStore };
  readonly #issuer: Pick<KnowledgeProvisionIssuer, "describe">;
  readonly #entitlements: (accountId: string) => readonly SharedKnowledgeProvision[];

  constructor(options: {
    paths: VoxLoomPaths;
    registry: { accounts(): AccountStore };
    issuer: Pick<KnowledgeProvisionIssuer, "describe">;
    entitlements: (accountId: string) => readonly SharedKnowledgeProvision[];
  }) {
    this.#paths = options.paths;
    this.#registry = options.registry;
    this.#issuer = options.issuer;
    this.#entitlements = options.entitlements;
  }

  #readLocal(accountId: string): LocalRead {
    const accounts = readStage("registry_unavailable", () => this.#registry.accounts());
    const before = readStage("registry_unavailable", () => ({
      enabled: accounts.getUser(accountId)?.enabled === true,
      epoch: accounts.authorizationVersion(),
      groups: accounts.groupsOf(accountId).map(group => group.groupId),
    }));
    const configured = readStage("configuration_unavailable", () => readProvisionsRoot(this.#paths.root));
    const state = readStage("state_unavailable", () => readKnowledgeProvisionState(this.#paths.root));
    const tenantRoot = join(this.#paths.root, "users", accountId);
    const storedRows = readStage("tenant_credentials_unavailable", () => readSharedProvisionsRoot(tenantRoot).knowledge);
    const supplied = readStage("entitlements_unavailable", () => [...this.#entitlements(accountId)]);
    const groups = new Set(before.groups);
    const desired = new Map<string, Desired>();
    if (before.enabled) {
      for (const entry of configured.knowledge) {
        if (!entry.groupIds.some(groupId => groups.has(groupId))) continue;
        if (desired.has(entry.knowledgeId)) throw new ReadFailure("configuration_unavailable");
        const source = entry.source, sourceAccountEnabled = isAccountKnowledgeProvisionSource(source)
          ? readStage("registry_unavailable", () => accounts.getUser(source.accountId)?.enabled === true)
          : true;
        desired.set(entry.knowledgeId, { entry, sourceAccountEnabled });
      }
    }
    const after = readStage("registry_unavailable", () => accounts.authorizationVersion());
    if (after !== before.epoch) throw new ReadFailure("authorization_changed");
    return {
      authorizationEpoch: after,
      desired,
      state,
      stored: new Map(storedRows.map(row => [row.knowledgeId, row])),
      supplied,
      provisionsRevision: configured.revision,
      fence: sha256({ before, after, configured, state, storedRows, supplied }),
    };
  }

  #sourceVersion(
    sourceId: string,
    desired: Desired,
    local: LocalRead,
    issuanceId: string | null,
    authorityId: string | null,
  ): string {
    return sha256({
      format: VERSION_FORMAT,
      sourceId,
      source: knowledgeSourceKey(desired.entry.source),
      issuanceId,
      authorityId,
      authorizationGeneration: local.authorizationEpoch,
      provisionsGeneration: local.provisionsRevision,
      stateGeneration: local.state.schemaVersion === 2 ? local.state.nextIssuanceId : 1,
      kbIdsDigest: kbIdsDigest(desired.entry.kbIds),
    });
  }

  async snapshot(accountId: string): Promise<KnowledgeEntitlementSnapshot> {
    let local: LocalRead;
    try {
      local = this.#readLocal(accountId);
    } catch (error) {
      const issue = error instanceof ReadFailure ? error.issue : "authority_unavailable";
      return {
        status: "unavailable",
        entitlements: [],
        sourceVersions: {},
        version: sha256({ format: VERSION_FORMAT, accountId, issues: [issue] }),
        issues: [issue],
      };
    }

    const sourceVersions: Record<string, string> = {};
    const issues: string[] = [];
    const entitlements: SharedKnowledgeProvision[] = [];
    const described = new Map<string, Promise<KnowledgeTokenAuthority | null>>();
    for (const [knowledgeId, want] of local.desired) {
      const sourceId = `p:${knowledgeId}`;
      const issuanceId = local.state.schemaVersion === 2
        ? local.state.current[`${accountId}|${knowledgeId}`] ?? null
        : null;
      const record = issuanceId !== null && local.state.schemaVersion === 2
        ? local.state.records[issuanceId]
        : undefined;
      sourceVersions[sourceId] = this.#sourceVersion(
        sourceId, want, local, issuanceId, record?.authority.authorityId ?? null,
      );
      let pending = described.get(knowledgeSourceKey(want.entry.source));
      if (pending === undefined) {
        try { pending = this.#issuer.describe(want.entry.source); }
        catch { pending = Promise.resolve(null); }
        described.set(knowledgeSourceKey(want.entry.source), pending);
      }
      let authority: KnowledgeTokenAuthority | null;
      try { authority = await pending; } catch { authority = null; }
      if (authority === null) {
        return this.#unavailable(accountId, local, sourceVersions, ["issuer_unavailable"]);
      }
      const invalid: string[] = [];
      if (!want.sourceAccountEnabled) invalid.push("source_disabled");
      if (local.state.schemaVersion !== 2 || issuanceId === null || record === undefined) invalid.push("issuance_missing");
      const credential = local.stored.get(knowledgeId);
      const supplied = local.supplied.find(item => item.knowledgeId === knowledgeId);
      if (credential === undefined || supplied === undefined) invalid.push("credential_missing");
      if (record !== undefined) {
        const principal = `voxloom:${accountId}:${knowledgeId}:${issuanceId}`;
        if (record.issuanceId !== issuanceId || record.accountId !== accountId || record.knowledgeId !== knowledgeId
          || record.principal !== principal) invalid.push("principal_mismatch");
        if (record.status !== "active") invalid.push("issuance_inactive");
        if (record.authorizationEpoch !== local.authorizationEpoch) invalid.push("authorization_epoch_mismatch");
        if (!sameKnowledgeProvisionSource(record.source, want.entry.source)
          || !sameKnowledgeProvisionSource(record.authority.source, want.entry.source)) invalid.push("source_mismatch");
        if (!sameAuthority(record.authority, authority)
          || !sameAuthority(authority, { ...authority, source: want.entry.source })) invalid.push("authority_mismatch");
        if (record.kbIdsDigest !== kbIdsDigest(want.entry.kbIds)) invalid.push("kb_mismatch");
        if (credential !== undefined) {
          if (record.tokenDigest === null || record.tokenDigest !== tokenDigest(credential.token)) invalid.push("token_mismatch");
          if (credential.url !== authority.mcpUrl || record.authority.mcpUrl !== authority.mcpUrl) invalid.push("source_url_mismatch");
          if (record.kbIdsDigest !== kbIdsDigest(credential.kbIds)
            || !sameStrings(credential.kbIds, want.entry.kbIds)) invalid.push("kb_mismatch");
        }
      }
      if (credential !== undefined && supplied !== undefined) {
        if (supplied.url !== authority.mcpUrl || supplied.url !== credential.url) invalid.push("source_url_mismatch");
        if (tokenDigest(supplied.token) !== tokenDigest(credential.token)) invalid.push("token_mismatch");
        if (!sameStrings(supplied.kbIds, want.entry.kbIds)) invalid.push("kb_mismatch");
      }
      for (const issue of new Set(invalid)) issues.push(`${knowledgeId}:${issue}`);
      if (invalid.length === 0 && credential !== undefined) {
        entitlements.push({
          knowledgeId,
          label: want.entry.label,
          url: authority.mcpUrl,
          token: credential.token,
          kbIds: [...want.entry.kbIds],
        });
      }
    }

    try {
      const current = this.#readLocal(accountId);
      if (current.fence !== local.fence) throw new ReadFailure("authorization_changed");
    } catch (error) {
      return this.#unavailable(accountId, local, sourceVersions, [
        error instanceof ReadFailure ? error.issue : "authority_unavailable",
      ]);
    }
    const uniqueIssues = [...new Set(issues)].sort();
    return {
      status: uniqueIssues.length === 0 ? "ready" : "partial",
      entitlements,
      sourceVersions,
      version: this.#version(accountId, local, sourceVersions, uniqueIssues),
      issues: uniqueIssues,
    };
  }

  #version(
    accountId: string,
    local: LocalRead,
    sourceVersions: Record<string, string>,
    issues: readonly string[],
  ): string {
    return sha256({
      format: VERSION_FORMAT,
      accountId,
      authorizationGeneration: local.authorizationEpoch,
      provisionsGeneration: local.provisionsRevision,
      stateGeneration: local.state.schemaVersion === 2 ? local.state.nextIssuanceId : 1,
      sourceVersions: Object.entries(sourceVersions).sort(([left], [right]) => left.localeCompare(right)),
      issues: [...issues].sort(),
    });
  }

  #unavailable(
    accountId: string,
    local: LocalRead,
    sourceVersions: Record<string, string>,
    issues: string[],
  ): KnowledgeEntitlementSnapshot {
    return {
      status: "unavailable",
      entitlements: [],
      sourceVersions,
      version: this.#version(accountId, local, sourceVersions, issues),
      issues,
    };
  }
}
