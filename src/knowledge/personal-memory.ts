import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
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

/** P2-3: directory (and marker agent id) of an account's cross-Agent store. Not a valid Agent id segment, so no Agent can collide with it. */
export const PERSON_STORE_DIR = "_person";

/** Deterministic store identity of an account's person store. */
export function personMemoryIdentity(accountId: string): PersonalMemoryIdentity {
  requireSegment(accountId, "account id");
  return {
    workspaceId: uuidV5(`person-memory:${accountId}`, PERSONAL_MEMORY_NAMESPACE),
    installationId: uuidV5(`person-memory-installation:${accountId}`, PERSONAL_MEMORY_NAMESPACE),
  };
}

/** Directory (under the account) of the L1 group notebooks, and of the archived ones. Neither is a valid Agent id segment. */
export const GROUP_STORE_DIR = "_groups";
export const GROUP_ARCHIVE_DIR = "_groups_archive";
/** Directory (under the account) of the L1 per-caller A2A stores. Not a valid Agent id segment. */
export const A2A_STORE_DIR = "_a2a";
/** How long an archived notebook is kept before the sweeper removes it. */
export const GROUP_ARCHIVE_MS = 30 * 24 * 3_600_000;

export interface GroupMemoryKey extends PersonalMemoryKey { groupId: string }
export interface A2aMemoryKey extends PersonalMemoryKey { callerScope: string }

/** Deterministic safe directory segment for an A2A caller's `connectionScope` (e.g. `a2a:<tokenId>`, `contact:<id>`). */
export function a2aCallerDirKey(callerScope: string): string {
  const trimmed = callerScope.trim();
  if (trimmed === "" || trimmed.length > 256) throw new Error("a2a caller scope is invalid");
  return `c_${createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 32)}`;
}

/** Deterministic store identity of the continuous L1 memory store of one (owner account, Agent, A2A caller). */
export function a2aMemoryIdentity(key: A2aMemoryKey): PersonalMemoryIdentity {
  requireSegment(key.accountId, "account id");
  requireSegment(key.agentId, "agent id");
  const callerKey = a2aCallerDirKey(key.callerScope);
  return {
    workspaceId: uuidV5(`a2a-memory:${key.accountId}:${key.agentId}:${callerKey}`, PERSONAL_MEMORY_NAMESPACE),
    installationId: uuidV5(`a2a-memory-installation:${key.accountId}:${key.agentId}:${callerKey}`, PERSONAL_MEMORY_NAMESPACE),
  };
}

/** Deterministic store identity of the L1 notebook of one (account, Agent, group). */
export function groupMemoryIdentity(key: GroupMemoryKey): PersonalMemoryIdentity {
  requireSegment(key.accountId, "account id");
  requireSegment(key.agentId, "agent id");
  requireSegment(key.groupId, "group id");
  return {
    workspaceId: uuidV5(`group-memory:${key.accountId}:${key.agentId}:${key.groupId}`, PERSONAL_MEMORY_NAMESPACE),
    installationId: uuidV5(`group-memory-installation:${key.accountId}:${key.agentId}:${key.groupId}`, PERSONAL_MEMORY_NAMESPACE),
  };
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
    for (const source of readPersonalMarker(store.paths.root)?.migratedFrom ?? []) registerSourceForgetHook(source, store);
    if (this.#openInstallation !== undefined) {
      const open = this.#openInstallation;
      const installationId = id.installationId;
      MemoryLifecycleService.forgetPropagators.set(installationId, ids => propagateForgetToSources(store, ids, open));
      this.#registered.add(installationId);
    }
    return store;
  }

  /**
   * P2-3: the account's person store (`<root>/<account>/_person/`), created on first use. Its marker carries `scope: "person"`, so a
   * person x agent lookup can never open it and it can never be mistaken for another account's store.
   */
  openPerson(accountId: string): WorkspaceStore {
    const id = personMemoryIdentity(accountId);
    const cacheKey = `${accountId}\u0000${PERSON_STORE_DIR}`;
    const existing = this.#stores.get(cacheKey);
    if (existing !== undefined) return existing;
    const store = WorkspaceStore.open({
      workspacesDir: join(this.#root, accountId, PERSON_STORE_DIR),
      workspaceId: id.workspaceId,
      installationId: id.installationId,
      now: this.#now,
    });
    try {
      if (store.identity().installationId !== id.installationId) throw new WorkspaceIdentityMismatchError("person memory store belongs to another installation");
      const marker = readPersonalMarker(store.paths.root);
      if (marker === null) writePersonalMarker(store.paths.root, { accountId, agentId: PERSON_STORE_DIR, createdAt: this.#now(), scope: "person" });
      else if (marker.scope !== "person" || marker.accountId !== accountId || marker.agentId !== PERSON_STORE_DIR) {
        throw new WorkspaceIdentityMismatchError("person memory store belongs to another person");
      }
    } catch (error) {
      store.close();
      throw error;
    }
    this.#stores.set(cacheKey, store);
    return store;
  }

  /**
   * Group chat G3, L1: the notebook of one Agent in one group, `<root>/<account>/_groups/<agent>/<group>/`. It is a personal-governance
   * store (observation TTL, secret scan, tombstones, forget epoch) whose marker names the Agent and the group, so it can never be
   * opened as the Agent's own store or another group's. Created on first use.
   */
  openGroup(key: GroupMemoryKey): WorkspaceStore {
    const id = groupMemoryIdentity(key);
    const cacheKey = `${key.accountId}\u0000${GROUP_STORE_DIR}\u0000${key.agentId}\u0000${key.groupId}`;
    const existing = this.#stores.get(cacheKey);
    if (existing !== undefined) return existing;
    const store = WorkspaceStore.open({
      workspacesDir: join(this.#root, key.accountId, GROUP_STORE_DIR, key.agentId, key.groupId),
      workspaceId: id.workspaceId, installationId: id.installationId, now: this.#now,
    });
    try {
      if (store.identity().installationId !== id.installationId) throw new WorkspaceIdentityMismatchError("group memory store belongs to another installation");
      const marker = readPersonalMarker(store.paths.root);
      if (marker === null) writePersonalMarker(store.paths.root, { accountId: key.accountId, agentId: key.agentId, createdAt: this.#now(), scope: "group", groupId: key.groupId });
      else if (marker.scope !== "group" || marker.accountId !== key.accountId || marker.agentId !== key.agentId || marker.groupId !== key.groupId) {
        throw new WorkspaceIdentityMismatchError("group memory store belongs to another Agent or group");
      }
    } catch (error) { store.close(); throw error; }
    this.#stores.set(cacheKey, store);
    return store;
  }

  /** Whether the (account, Agent) personal store exists on disk (asking creates nothing). */
  hasAgent(key: PersonalMemoryKey): boolean {
    try { return existsSync(join(this.#root, key.accountId, key.agentId, personalMemoryIdentity(key.accountId, key.agentId).workspaceId)); } catch { return false; }
  }

  /** Whether the Agent has an L1 notebook for the group on disk (asking creates nothing). */
  hasGroup(key: GroupMemoryKey): boolean {
    try { return existsSync(join(this.#root, key.accountId, GROUP_STORE_DIR, key.agentId, key.groupId, groupMemoryIdentity(key).workspaceId)); } catch { return false; }
  }

  /** The groups this Agent has an L1 notebook for. */
  groupsOf(accountId: string, agentId: string): string[] {
    try { requireSegment(accountId, "account id"); requireSegment(agentId, "agent id"); } catch { return []; }
    const dir = join(this.#root, accountId, GROUP_STORE_DIR, agentId);
    if (!existsSync(dir)) return [];
    const found: string[] = [];
    for (const groupId of readdirSync(dir)) { if (this.hasGroup({ accountId, agentId, groupId })) found.push(groupId); }
    return found;
  }

  /** Every (Agent, group) pair of the account that has a notebook (for the group deletion that reaches all Agents of the owner). */
  groupNotebooksOf(accountId: string): Array<{ agentId: string; groupId: string }> {
    const dir = join(this.#root, accountId, GROUP_STORE_DIR);
    if (!existsSync(dir)) return [];
    const found: Array<{ agentId: string; groupId: string }> = [];
    for (const agentId of readdirSync(dir)) for (const groupId of this.groupsOf(accountId, agentId)) found.push({ agentId, groupId });
    return found;
  }

  #evictGroup(key: GroupMemoryKey): void {
    const cacheKey = `${key.accountId}\u0000${GROUP_STORE_DIR}\u0000${key.agentId}\u0000${key.groupId}`;
    const open = this.#stores.get(cacheKey);
    if (open !== undefined) { try { open.close(); } catch { /* already closed */ } this.#stores.delete(cacheKey); }
  }

  /** Removes the notebook, and any archived copy of it, and everything in them (the way down: leaving or deleting a group, or `forget_group`). True when one existed. */
  purgeGroup(key: GroupMemoryKey): boolean {
    this.#evictGroup(key);
    const dir = join(this.#root, key.accountId, GROUP_STORE_DIR, key.agentId, key.groupId);
    let existed = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    const archive = join(this.#root, key.accountId, GROUP_ARCHIVE_DIR, key.agentId);
    if (existsSync(archive)) {
      for (const name of readdirSync(archive)) {
        if (name.startsWith(`${key.groupId}.`) && /^\d{10,16}$/u.test(name.slice(key.groupId.length + 1))) { rmSync(join(archive, name), { recursive: true, force: true }); existed = true; }
      }
    }
    return existed;
  }

  /** Accounts that have at least one notebook. */
  notebookAccounts(): string[] {
    if (!existsSync(this.#root)) return [];
    return readdirSync(this.#root).filter(account => existsSync(join(this.#root, account, GROUP_STORE_DIR)));
  }

  /** Agents of the account that have a notebook but no store of their own yet: their Dream still has a report to write. */
  groupOnlyStores(): Array<PersonalMemoryKey & { installationIds: string[] }> {
    const found: Array<PersonalMemoryKey & { installationIds: string[] }> = [];
    if (!existsSync(this.#root)) return found;
    for (const account of readdirSync(this.#root)) {
      const groups = join(this.#root, account, GROUP_STORE_DIR);
      if (!existsSync(groups)) continue;
      for (const agentId of readdirSync(groups)) {
        try { if (!this.hasAgent({ accountId: account, agentId }) && this.groupsOf(account, agentId).length > 0) found.push({ accountId: account, agentId, installationIds: [] }); } catch { /* not a notebook layout */ }
      }
    }
    return found;
  }

  /**
   * Layered A2A L1: the continuous growing memory store of one exported Agent for one authenticated remote caller,
   * `<root>/<account>/_a2a/<agent>/<callerKey>/`. Strictly isolated from the Agent's main L2 store, L3 `_person`,
   * and other callers; continuous across topics/contextIds so the imported agent grows as one individual.
   */
  openA2a(key: A2aMemoryKey): WorkspaceStore {
    const callerKey = a2aCallerDirKey(key.callerScope);
    const id = a2aMemoryIdentity(key);
    const cacheKey = `${key.accountId}\u0000${A2A_STORE_DIR}\u0000${key.agentId}\u0000${callerKey}`;
    const existing = this.#stores.get(cacheKey);
    if (existing !== undefined) return existing;
    const store = WorkspaceStore.open({
      workspacesDir: join(this.#root, key.accountId, A2A_STORE_DIR, key.agentId, callerKey),
      workspaceId: id.workspaceId, installationId: id.installationId, now: this.#now,
    });
    try {
      if (store.identity().installationId !== id.installationId) throw new WorkspaceIdentityMismatchError("a2a memory store belongs to another installation");
      const marker = readPersonalMarker(store.paths.root);
      if (marker === null) writePersonalMarker(store.paths.root, { accountId: key.accountId, agentId: key.agentId, createdAt: this.#now(), scope: "a2a", callerScope: key.callerScope });
      else if (marker.scope !== "a2a" || marker.accountId !== key.accountId || marker.agentId !== key.agentId || marker.callerScope !== key.callerScope) {
        throw new WorkspaceIdentityMismatchError("a2a memory store belongs to another Agent or caller");
      }
    } catch (error) { store.close(); throw error; }
    this.#stores.set(cacheKey, store);
    return store;
  }

  /** Whether the Agent has an L1 A2A memory store for this caller on disk (asking creates nothing). */
  hasA2a(key: A2aMemoryKey): boolean {
    try {
      const callerKey = a2aCallerDirKey(key.callerScope);
      return existsSync(join(this.#root, key.accountId, A2A_STORE_DIR, key.agentId, callerKey, a2aMemoryIdentity(key).workspaceId));
    } catch { return false; }
  }

  /** Every authenticated caller scope that currently has an L1 A2A memory store under `(accountId, agentId)`. */
  a2aCallersOf(accountId: string, agentId: string): Array<{ callerKey: string; callerScope: string }> {
    try { requireSegment(accountId, "account id"); requireSegment(agentId, "agent id"); } catch { return []; }
    const dir = join(this.#root, accountId, A2A_STORE_DIR, agentId);
    if (!existsSync(dir)) return [];
    const found: Array<{ callerKey: string; callerScope: string }> = [];
    for (const callerKey of readdirSync(dir)) {
      if (!/^c_[0-9a-f]{32}$/u.test(callerKey)) continue;
      const callerDir = join(dir, callerKey);
      let children: string[];
      try { children = readdirSync(callerDir); } catch { continue; }
      for (const child of children) {
        try {
          const marker = readPersonalMarker(join(callerDir, child));
          if (marker !== null && marker.scope === "a2a" && marker.accountId === accountId && marker.agentId === agentId
            && typeof marker.callerScope === "string" && a2aCallerDirKey(marker.callerScope) === callerKey) {
            found.push({ callerKey, callerScope: marker.callerScope });
            break;
          }
        } catch { /* ignore malformed entry */ }
      }
    }
    return found;
  }

  /** Agents that have A2A caller L1 stores but no personal L2 store yet: Dream still distills their A2A memories into L2. */
  a2aOnlyStores(): Array<PersonalMemoryKey & { installationIds: string[] }> {
    const found: Array<PersonalMemoryKey & { installationIds: string[] }> = [];
    if (!existsSync(this.#root)) return found;
    for (const account of readdirSync(this.#root)) {
      const base = join(this.#root, account, A2A_STORE_DIR);
      if (!existsSync(base)) continue;
      let agents: string[];
      try { agents = readdirSync(base); } catch { continue; }
      for (const agentId of agents) {
        try {
          if (!this.hasAgent({ accountId: account, agentId }) && this.a2aCallersOf(account, agentId).length > 0) {
            found.push({ accountId: account, agentId, installationIds: [] });
          }
        } catch { /* not an a2a layout */ }
      }
    }
    return found;
  }

  /** Removes one caller's L1 A2A memory store cleanly. True when one existed. */
  purgeA2a(key: A2aMemoryKey): boolean {
    const callerKey = a2aCallerDirKey(key.callerScope);
    const cacheKey = `${key.accountId}\u0000${A2A_STORE_DIR}\u0000${key.agentId}\u0000${callerKey}`;
    const open = this.#stores.get(cacheKey);
    if (open !== undefined) { try { open.close(); } catch { /* already closed */ } this.#stores.delete(cacheKey); }
    const dir = join(this.#root, key.accountId, A2A_STORE_DIR, key.agentId, callerKey);
    const existed = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    return existed;
  }

  /** Moves the notebook out of reach for 30 days (`onLeave: archive_30d`); {@link sweepGroupArchives} deletes it then. True when one existed. */
  archiveGroup(key: GroupMemoryKey, now: number = this.#now()): boolean {
    this.#evictGroup(key);
    const from = join(this.#root, key.accountId, GROUP_STORE_DIR, key.agentId, key.groupId);
    if (!existsSync(from)) return false;
    const toParent = join(this.#root, key.accountId, GROUP_ARCHIVE_DIR, key.agentId);
    mkdirSync(toParent, { recursive: true, mode: 0o700 });
    renameSync(from, join(toParent, `${key.groupId}.${now}`));
    return true;
  }

  /** Deletes archived notebooks older than {@link GROUP_ARCHIVE_MS}; returns how many. Never touches a live notebook. */
  sweepGroupArchives(now: number = this.#now()): number {
    let removed = 0;
    if (!existsSync(this.#root)) return 0;
    for (const account of readdirSync(this.#root)) {
      const base = join(this.#root, account, GROUP_ARCHIVE_DIR);
      if (!existsSync(base)) continue;
      for (const agent of readdirSync(base)) {
        const agentDir = join(base, agent);
        for (const name of readdirSync(agentDir)) {
          const at = Number(/\.(\d{10,16})$/u.exec(name)?.[1]);
          if (Number.isFinite(at) && now - at >= GROUP_ARCHIVE_MS) { rmSync(join(agentDir, name), { recursive: true, force: true }); removed += 1; }
        }
      }
    }
    return removed;
  }

  /** Whether the account already has a person store on disk (no store is created by asking). */
  hasPerson(accountId: string): boolean {
    try {
      const marker = readPersonalMarker(join(this.#root, accountId, PERSON_STORE_DIR, personMemoryIdentity(accountId).workspaceId));
      return marker !== null && marker.scope === "person" && marker.accountId === accountId;
    } catch { return false; }
  }

  /** Accounts that have a person store on disk (marker present and matching its path). Hygiene and Dream go by this list. */
  personStores(): Array<{ accountId: string }> {
    const found: Array<{ accountId: string }> = [];
    if (!existsSync(this.#root)) return found;
    for (const account of readdirSync(this.#root)) {
      try {
        const marker = readPersonalMarker(join(this.#root, account, PERSON_STORE_DIR, personMemoryIdentity(account).workspaceId));
        if (marker !== null && marker.scope === "person" && marker.accountId === account) found.push({ accountId: account });
      } catch { /* not a person store of this layout */ }
    }
    return found;
  }

  /**
   * The personal stores that serve DM installations (their marker's `migratedFrom` names the installations, recorded at first open).
   * The Dream scheduler uses it to give each such store one Dream. Malformed or foreign entries are skipped.
   */
  directStores(): Array<PersonalMemoryKey & { installationIds: string[] }> {
    return this.stores().filter(item => item.installationIds.length > 0);
  }

  /**
   * Every personal store under the root (marker present and matching its path), whether or not a DM installation was ever migrated
   * into it: Workbench-only stores have empty `installationIds`. Scheduling and hygiene go by store, not by installation.
   */
  stores(): Array<PersonalMemoryKey & { installationIds: string[] }> {
    const found: Array<PersonalMemoryKey & { installationIds: string[] }> = [];
    if (!existsSync(this.#root)) return found;
    for (const account of readdirSync(this.#root)) {
      const accountDir = join(this.#root, account);
      let agents: string[];
      try { agents = readdirSync(accountDir); } catch { continue; }
      for (const agent of agents) {
        try {
          const marker = readPersonalMarker(join(accountDir, agent, personalMemoryIdentity(account, agent).workspaceId));
          if (marker !== null && marker.accountId === account && marker.agentId === agent) {
            found.push({ accountId: account, agentId: agent, installationIds: [...(marker.migratedFrom ?? [])] });
          }
        } catch { /* not a personal store of this layout */ }
      }
    }
    return found;
  }

  close(): void {
    for (const installationId of this.#registered) MemoryLifecycleService.forgetPropagators.delete(installationId);
    this.#registered.clear();
    // The source-forget hooks close over the stores below: drop them so a closed manager is not retained or called.
    for (const store of this.#stores.values()) unregisterSourceForgetHooks(store.identity().installationId);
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
  if (marker.scope !== undefined || marker.accountId !== key.accountId || marker.agentId !== key.agentId) {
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

/** Test seam: runs between the transactions of a migration (after the source seal, after the target import). */
export interface MigrationHooks {
  afterSeal?: () => void;
  afterImport?: () => void;
}

const MIGRATION_ACTOR = { actorId: "system:migration", role: "operator" as const, via: "cli" as const };

function requireMigrationStores(from: WorkspaceStore, to: WorkspaceStore, installationId: string): PersonalMemoryMarker {
  const marker = readPersonalMarker(to.paths.root);
  if (marker === null) throw new Error("migration target is not a personal memory store");
  if (readPersonalMarker(from.paths.root) !== null) throw new Error("migration source must be an installation store");
  if (from.identity().installationId !== installationId) {
    throw new WorkspaceIdentityMismatchError("migration source does not belong to the named installation");
  }
  return marker;
}

function updateMigrationMarker(to: WorkspaceStore, installationId: string, migrationId: string | null, state: "sealed" | "imported"): void {
  const marker = readPersonalMarker(to.paths.root);
  if (marker === null) return;
  const migratedFrom = marker.migratedFrom ?? [];
  const migrations = [...(marker.migrations ?? [])];
  if (migrationId !== null) {
    const index = migrations.findIndex(item => item.id === migrationId);
    if (index >= 0) migrations[index] = { ...migrations[index]!, state };
    else migrations.push({ id: migrationId, installationId, state });
  } else {
    for (let i = 0; i < migrations.length; i += 1) if (migrations[i]!.installationId === installationId && state === "imported") migrations[i] = { ...migrations[i]!, state };
  }
  const next: PersonalMemoryMarker = { ...marker, migratedFrom: migratedFrom.includes(installationId) ? migratedFrom : [...migratedFrom, installationId], migrations };
  if (JSON.stringify(next) !== JSON.stringify(marker)) writePersonalMarker(to.paths.root, next);
}

/**
 * Seal-first, journaled, idempotent move of a DM installation's `scope=group` active and pending entries into the person's store
 * (design 15.2, M4). Forgotten, retired, superseded and rejected rows and tombstones are never copied.
 *
 *   1. source transaction: select the migratable rows and seal them (retired + `migration.sealed`), so a concurrent source forget
 *      precedes the selection or follows the seal;
 *   2. marker: `migrations[{id,state:"sealed"}]` and `migratedFrom`;
 *   3. target transaction: import the sealed rows (`migration.imported`); marker state `imported`;
 *   4. reconcile forgets in both directions (`repairDirectInstallationMemory`).
 *
 * A crash anywhere leaves the sealed rows in the source as the journal; the repair finishes the import and the forget replay.
 */
export function migrateDirectInstallationMemory(
  from: WorkspaceStore,
  to: WorkspaceStore,
  options: { installationId: string; hooks?: MigrationHooks },
): DirectMemoryMigrationResult {
  requireMigrationStores(from, to, options.installationId);
  const migrationId = crypto.randomUUID();
  const sealedNow = from.memory().sealForMigration({ installationId: to.identity().installationId }, migrationId);
  options.hooks?.afterSeal?.();
  if (sealedNow.length > 0) {
    updateMigrationMarker(to, options.installationId, migrationId, "sealed");
    from.memory().recordAudit("migration.direct_installation_out", { to_installation_id: to.identity().installationId, migration_id: migrationId, sealed: sealedNow.length });
  } else {
    updateMigrationMarker(to, options.installationId, null, "sealed");
  }
  return repairDirectInstallationMemory(from, to, options);
}

/**
 * Finishes whatever a migration left pending, and is cheap (one audit query on the source) when nothing is: sealed source rows
 * without their target are imported from the sealed rows (unless the source row was forgotten meanwhile); a forget on either side
 * that did not reach the other is replayed; the marker state becomes `imported`.
 */
export function repairDirectInstallationMemory(
  from: WorkspaceStore,
  to: WorkspaceStore,
  options: { installationId: string; hooks?: MigrationHooks },
): DirectMemoryMigrationResult {
  requireMigrationStores(from, to, options.installationId);
  const targetInstallation = to.identity().installationId;
  let sealed = from.memory().sealedOutFor(targetInstallation);
  let copied = 0;
  let skipped = 0;
  if (sealed.length > 0) {
    const resolved = to.memory().migrationResolved(sealed.map(item => item.candidateId));
    const pending = sealed.filter(item => {
      const state = resolved.get(item.candidateId)!;
      return state.status === null && !state.skipped;
    });
    const withheld = pending.filter(item => item.sourceStatus === "forgotten");
    const importable = pending.filter(item => item.sourceStatus !== "forgotten");
    if (withheld.length > 0) {
      to.memory().recordImportSkipped(withheld.map(item => item.candidateId), { installationId: options.installationId, migrationId: withheld[0]!.migrationId });
    }
    if (importable.length > 0) {
      const result = to.memory().importMigratedRows(importable.map(item => item.row), { installationId: options.installationId, migrationId: importable[0]!.migrationId ?? crypto.randomUUID() });
      copied = result.copied.length;
      skipped = result.skipped;
    }
    options.hooks?.afterImport?.();
    // A source forget between the sealed read and the import commit: re-read the source and replay in both directions.
    sealed = from.memory().sealedOutFor(targetInstallation);
    const after = to.memory().migrationResolved(sealed.map(item => item.candidateId));
    for (const item of sealed) {
      const target = after.get(item.candidateId)!;
      if (target.status === null) continue;
      if (item.sourceStatus === "forgotten" && target.status !== "forgotten") {
        try { to.memory().forget(item.candidateId, MIGRATION_ACTOR); } catch { /* reconciled on the next open */ }
      } else if (target.status === "forgotten" && item.sourceStatus !== "forgotten") {
        try { from.memory().forgetMigratedOut(item.candidateId); } catch { /* reconciled on the next open */ }
      }
    }
    const unresolved = to.memory().migrationResolved(sealed.map(item => item.candidateId));
    if ([...unresolved.values()].every(state => state.status !== null || state.skipped)) {
      const ids = new Set(sealed.map(item => item.migrationId).filter((id): id is string => id !== null));
      if (ids.size === 0) updateMigrationMarker(to, options.installationId, null, "imported");
      for (const id of ids) updateMigrationMarker(to, options.installationId, id, "imported");
    }
  }
  registerSourceForgetHook(from.identity().installationId, to);
  return { copied, skipped };
}

/** A forget of a sealed row in the installation store is forwarded to the person's store (if it is still open). */
export function registerSourceForgetHook(sourceInstallationId: string, to: WorkspaceStore): void {
  const targetId = to.identity().installationId;
  const hooks = MemoryLifecycleService.sourceForgetPropagators.get(sourceInstallationId) ?? new Map<string, (ids: readonly string[]) => void>();
  hooks.set(targetId, ids => {
    for (const id of ids) {
      const entry = to.memory().get(id);
      if (entry !== null && entry.status !== "forgotten") to.memory().forget(id, MIGRATION_ACTOR);
    }
  });
  MemoryLifecycleService.sourceForgetPropagators.set(sourceInstallationId, hooks);
}

/** Removes every source-forget hook that targets the given (personal) installation. */
export function unregisterSourceForgetHooks(targetInstallationId: string): void {
  const all = MemoryLifecycleService.sourceForgetPropagators;
  for (const [source, hooks] of [...all]) {
    hooks.delete(targetInstallationId);
    if (hooks.size === 0) all.delete(source);
  }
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
