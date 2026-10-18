import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  WorkspaceIdentityMismatchError,
  WorkspaceStore,
} from "../workspaces/workspace-store.ts";
import { MemoryLifecycleService } from "./memory-lifecycle.ts";
import {
  readPersonalMarker,
  writePersonalMarker,
  type PersonalMemoryMarker,
} from "../workspaces/memory-scope-marker.ts";

/**
 * Personal memory scope (design 15, store and policy only). One store per
 * (account, agent), rooted at `<personalMemoryDir>/<accountId>/<agentId>/`,
 * reusing the whole WorkspaceStore memory machinery. A JSON sidecar marker
 * records whose store it is and makes governance "personal".
 */

/** Fixed v5 namespace of personal memory identities. Never change it. */
export const PERSONAL_MEMORY_NAMESPACE = "7c1f3b2e-5a4d-5c8e-9b60-4d2a1e9f0a37";

function uuidV5(name: string, namespace: string): string {
  const namespaceBytes = Buffer.from(namespace.replace(/-/gu, ""), "hex");
  const hash = createHash("sha1").update(namespaceBytes).update(name, "utf8").digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Opens an installation's own store, or null when it cannot be (gone, not yet created). The caller closes nothing it did not open. */
export type InstallationStoreOpener = (installationId: string) => WorkspaceStore | null;

export interface PersonalMemoryKey {
  accountId: string;
  agentId: string;
}

export interface PersonalMemoryIdentity {
  workspaceId: string;
  installationId: string;
}

/** Deterministic store identity of a person x agent (UUIDs: WorkspaceStore.open requires them). */
export function personalMemoryIdentity(accountId: string, agentId: string): PersonalMemoryIdentity {
  requireSegment(accountId, "account id");
  requireSegment(agentId, "agent id");
  return {
    workspaceId: uuidV5(`personal-memory:${accountId}:${agentId}`, PERSONAL_MEMORY_NAMESPACE),
    installationId: uuidV5(`personal-memory-installation:${accountId}:${agentId}`, PERSONAL_MEMORY_NAMESPACE),
  };
}

/** Ids become directory names: no separators, no dots-only names, no control characters. */
function requireSegment(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value) || value === "." || value === "..") {
    throw new Error(`${label} is not a safe directory name`);
  }
}

export class PersonalMemoryManager {
  readonly #root: string;
  readonly #stores = new Map<string, WorkspaceStore>();
  readonly #now: () => number;
  readonly #openInstallation: InstallationStoreOpener | undefined;
  readonly #registered = new Set<string>();

  /**
   * `openInstallation` resolves a DM installation's own store (the same WorkspaceManager the Dream scheduler uses) so a forget of a
   * migrated-in entry can reach its source row. Without it, sealed source rows still stay invisible but are not erased.
   */
  constructor(personalMemoryRoot: string, options: { now?: () => number; openInstallation?: InstallationStoreOpener } = {}) {
    if (personalMemoryRoot.trim() === "") throw new Error("personal memory directory is required");
    this.#root = personalMemoryRoot;
    this.#now = options.now ?? Date.now;
    this.#openInstallation = options.openInstallation;
  }

  open(key: PersonalMemoryKey): WorkspaceStore {
    const id = personalMemoryIdentity(key.accountId, key.agentId);
    const cacheKey = `${key.accountId}\u0000${key.agentId}`;
    const existing = this.#stores.get(cacheKey);
    if (existing !== undefined) return existing;
    const store = WorkspaceStore.open({
      workspacesDir: join(this.#root, key.accountId, key.agentId),
      workspaceId: id.workspaceId,
      installationId: id.installationId,
      now: this.#now,
    });
    try {
      assertOwnedBy(store, key, id, this.#now());
    } catch (error) {
      store.close();
      throw error;
    }
    this.#stores.set(cacheKey, store);
    if (this.#openInstallation !== undefined) {
      const open = this.#openInstallation;
      const installationId = id.installationId;
      MemoryLifecycleService.forgetPropagators.set(installationId, ids => propagateForgetToSources(store, ids, open));
      this.#registered.add(installationId);
    }
    return store;
  }

  /**
   * The personal stores that serve DM installations (their marker's `migratedFrom` names the installations, recorded at first open).
   * The Dream scheduler uses it to give each such store one Dream. Malformed or foreign entries are skipped.
   */
  directStores(): Array<PersonalMemoryKey & { installationIds: string[] }> {
    const found: Array<PersonalMemoryKey & { installationIds: string[] }> = [];
    if (!existsSync(this.#root)) return found;
    for (const account of readdirSync(this.#root)) {
      const accountDir = join(this.#root, account);
      let agents: string[];
      try { agents = readdirSync(accountDir); } catch { continue; }
      for (const agent of agents) {
        try {
          const marker = readPersonalMarker(join(accountDir, agent, personalMemoryIdentity(account, agent).workspaceId));
          if (marker !== null && marker.accountId === account && marker.agentId === agent && (marker.migratedFrom ?? []).length > 0) {
            found.push({ accountId: account, agentId: agent, installationIds: [...marker.migratedFrom!] });
          }
        } catch { /* not a personal store of this layout */ }
      }
    }
    return found;
  }

  close(): void {
    for (const installationId of this.#registered) MemoryLifecycleService.forgetPropagators.delete(installationId);
    this.#registered.clear();
    for (const store of this.#stores.values()) store.close();
    this.#stores.clear();
  }
}

function assertOwnedBy(store: WorkspaceStore, key: PersonalMemoryKey, id: PersonalMemoryIdentity, now: number): void {
  const identity = store.identity();
  if (identity.installationId !== id.installationId) {
    throw new WorkspaceIdentityMismatchError("personal memory store belongs to another installation");
  }
  const marker = readPersonalMarker(store.paths.root);
  if (marker === null) {
    writePersonalMarker(store.paths.root, { accountId: key.accountId, agentId: key.agentId, createdAt: now });
    return;
  }
  if (marker.accountId !== key.accountId || marker.agentId !== key.agentId) {
    throw new WorkspaceIdentityMismatchError("personal memory store belongs to another person or agent");
  }
}

/** The marker of a personal store; null for any other workspace. */
export function personalMemoryMarker(store: WorkspaceStore): PersonalMemoryMarker | null {
  return readPersonalMarker(store.paths.root);
}

export interface DirectMemoryMigrationResult {
  copied: number;
  skipped: number;
}

/**
 * One-time move of a DM installation's `scope=group` active and pending
 * entries into the person's store (design 15.2). Idempotent; forgotten,
 * retired, superseded and rejected rows and tombstones are never copied. The
 * wiring slice decides when to call it.
 */
export function migrateDirectInstallationMemory(
  from: WorkspaceStore,
  to: WorkspaceStore,
  options: { installationId: string },
): DirectMemoryMigrationResult {
  const marker = readPersonalMarker(to.paths.root);
  if (marker === null) throw new Error("migration target is not a personal memory store");
  if (readPersonalMarker(from.paths.root) !== null) throw new Error("migration source must be an installation store");
  if (from.identity().installationId !== options.installationId) {
    throw new WorkspaceIdentityMismatchError("migration source does not belong to the named installation");
  }
  const rows = from.memory().migratableRows();
  const { copied, skipped } = to.memory().importMigratedRows(rows, { installationId: options.installationId });
  // M4: every offered row is sealed at the source (copied, already present, or withheld by a tombstone), so a feature rollback
  // that reads the installation store again cannot see content that the person's store now owns or has forgotten.
  const sealed = from.memory().sealMigratedOut(rows.map(row => row.candidate_id), { installationId: to.identity().installationId });
  // Forgets that happened in the personal store while the source was unreachable are replayed here.
  const forgottenHere = to.memory().migratedInSources().filter(item => item.installationId === options.installationId && to.memory().isForgotten(item.candidateId));
  for (const item of forgottenHere) from.memory().forgetMigratedOut(item.candidateId);
  const migratedFrom = marker.migratedFrom ?? [];
  if (!migratedFrom.includes(options.installationId)) {
    writePersonalMarker(to.paths.root, { ...marker, migratedFrom: [...migratedFrom, options.installationId] });
  }
  if (copied.length > 0 || sealed.length > 0) {
    from.memory().recordAudit("migration.direct_installation_out", {
      to_installation_id: to.identity().installationId, copied: copied.length, skipped,
    });
  }
  return { copied: copied.length, skipped };
}

/**
 * M4: entries forgotten in a personal store that were migrated in from DM installations are forgotten at their (sealed) source rows
 * too. Best effort per installation; `migrateDirectInstallationMemory` replays whatever could not be reached.
 */
export function propagateForgetToSources(personal: WorkspaceStore, candidateIds: readonly string[], open: InstallationStoreOpener): number {
  const wanted = new Set(candidateIds);
  const byInstallation = new Map<string, string[]>();
  for (const item of personal.memory().migratedInSources()) {
    if (!wanted.has(item.candidateId)) continue;
    byInstallation.set(item.installationId, [...(byInstallation.get(item.installationId) ?? []), item.candidateId]);
  }
  let forgotten = 0;
  for (const [installationId, ids] of byInstallation) {
    let source: WorkspaceStore | null = null;
    try { source = open(installationId); } catch { source = null; }
    if (source === null) continue;
    for (const id of ids) {
      try { if (source.memory().forgetMigratedOut(id)) forgotten += 1; } catch { /* reconciled on the next migration */ }
    }
  }
  return forgotten;
}
