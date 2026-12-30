/**
 * Sanitized catalog of every enabled account's local Agents. Tenant registries are opened read-only; a row carries the
 * public summary only: never instructions, model, knowledge, skills or paths. Platform Agents may be explicitly granted;
 * catalog membership itself never authorizes a person to use an Agent.
 */
import { tenantRegistryFile } from "../chat/directory.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../chat/model.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import type { AgentServiceProfile } from "../domain.ts";
import { Registry } from "../storage/registry.ts";
import type { AccountStore, AgentGrantRef } from "./store.ts";

export interface CatalogRow {
  ownerAccountId: string; ownerDisplayName: string; agentId: string; name: string; serviceProfile: AgentServiceProfile;
  enabled: boolean; revision: number; pzoneAccess: "off" | "registered" | "public";
  kind: "local" | "a2a"; a2aCardUrl: string; a2aAuth: "none" | "bearer"; a2aPublished: boolean; readOnly: boolean;
  /** Present only for `kind === "a2a"` rows: optional TLS SHA-256 fingerprint, LAN opt-in, and remote skills. */
  a2aCertPin?: string;
  a2aAllowPrivate?: boolean;
  a2aPeerPublicKey?: string;
  a2aRelayUrl?: string;
  a2aRelayCertPin?: string;
  a2aSkills?: string[];
  /** Configured single-run time limit of this Agent; null means no time limit. */
  maxTaskRuntimeSeconds: number | null;
}

export class AgentCatalog {
  constructor(private readonly paths: VoxLoomPaths, private readonly accounts: Pick<AccountStore, "listUsers" | "getUser">) {}

  /** Every local or external A2A Agent of an enabled account or the platform; unreadable owners yield nothing. */
  rowsOf(ownerAccountId: string): CatalogRow[] {
    const owner = ownerAccountId === PLATFORM_CHAT_OWNER_ID
      ? { enabled: true, displayName: "VoxLoom" }
      : this.accounts.getUser(ownerAccountId);
    if (owner === null || !owner.enabled) return [];
    let registry: Registry | null = null;
    try {
      const file = tenantRegistryFile(this.paths, ownerAccountId);
      registry = file === null ? null : Registry.openReadOnly(file);
      if (registry === null) return [];
      return registry.listAgents().filter(agent => agent.kind !== "qca").map(agent => ({
        ownerAccountId, ownerDisplayName: owner.displayName, agentId: agent.agentId, name: agent.displayName,
        serviceProfile: { ...agent.serviceProfile }, enabled: agent.enabled, revision: agent.revision, pzoneAccess: agent.pzoneAccess,
        kind: agent.kind as "local" | "a2a", a2aCardUrl: agent.a2aCardUrl, a2aAuth: agent.a2aAuth, a2aPublished: agent.a2aPublished, readOnly: agent.readOnly, maxTaskRuntimeSeconds: agent.limits.maxTaskRuntimeSeconds,
        ...(agent.kind === "a2a" ? {
          a2aSkills: [...agent.a2aSkills],
          ...(agent.a2aCertPin !== "" ? { a2aCertPin: agent.a2aCertPin } : {}),
          ...(agent.a2aAllowPrivate ? { a2aAllowPrivate: true } : {}),
          ...(agent.a2aPeerPublicKey !== "" ? { a2aPeerPublicKey: agent.a2aPeerPublicKey } : {}),
          ...(agent.a2aRelayUrl !== "" ? { a2aRelayUrl: agent.a2aRelayUrl } : {}),
          ...(agent.a2aRelayCertPin !== "" ? { a2aRelayCertPin: agent.a2aRelayCertPin } : {}),
        } : {}),
      }));
    } catch { return []; }
    finally { registry?.close(); }
  }

  /** Operator catalog, including platform Agents so administrators can issue explicit group grants. */
  rows(): CatalogRow[] { return [PLATFORM_CHAT_OWNER_ID, ...this.accounts.listUsers().map(user => user.userId)]
    .flatMap(owner => this.rowsOf(owner)); }

  get(ref: AgentGrantRef): CatalogRow | null {
    return this.rowsOf(ref.ownerAccountId).find(row => row.agentId === ref.agentId) ?? null;
  }

  /** Owner-authorized KB refs for one Agent; never part of the sanitized catalog row. */
  knowloomKbs(ownerAccountId: string, agentId: string): readonly string[] | null {
    const owner = this.accounts.getUser(ownerAccountId);
    if (owner === null || !owner.enabled) return null;
    let registry: Registry | null = null;
    try {
      const file = tenantRegistryFile(this.paths, ownerAccountId);
      registry = file === null ? null : Registry.openReadOnly(file);
      return registry?.getAgent(agentId)?.knowloomKbs ?? null;
    } catch { return null; }
    finally { registry?.close(); }
  }
}
