import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_API_MARKETPLACE, AgentApiError } from "../agents/api/contract.ts";
import { agentSkillsSchema, type AgentDefinition, type AgentSkillRef } from "../domain.ts";
import type { MarketplaceSkillInstallInput, MarketplaceSkillInstallResult, MarketplaceSkillPackage, MarketplaceSkillSearch } from "../../sdk/agent-client/src/types.ts";
import { loadCatalog, materializePackage, searchCatalog } from "./vivarium-marketplace/marketplace.mjs";
import type { AgentSkillPackage, AgentSkillStore } from "./agent-skill-store.ts";
import type { SkillLibrary, SkillLibraryEntry } from "./skill-library.ts";

export const DEFAULT_VIVARIUM_SOURCE = "git@code.alibaba-inc.com:luoti.mj/vivarium.git";

type Snapshot = Awaited<ReturnType<typeof loadCatalog>>;
type Package = Snapshot["catalog"]["packages"][number];
interface Target {
  agent: AgentDefinition;
  store: AgentSkillStore;
  bind(skills: AgentSkillRef[]): AgentDefinition;
}
type WithTarget = <T>(use: (target: Target) => T) => T;
interface LibraryTarget {
  library: SkillLibrary;
  actor: string;
}
type WithLibrary = <T>(use: (target: LibraryTarget) => T) => T;

function numericVersion(version: string): number[] {
  return version.split(".").map(Number);
}
function newerVersion(candidate: string, installed: string): boolean {
  const left = numericVersion(candidate);
  const right = numericVersion(installed);
  const first = left.map((part, index) => part - (right[index] ?? 0)).find(delta => delta !== 0);
  return first !== undefined && first > 0;
}

function entryDirectory(entry: Package["entries"][number]): string | undefined {
  if (entry.kind !== "skill" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(entry.entryId)) return;
  const path = entry.installPath;
  if (typeof path !== "string" || path.split("/").some(part => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") ||
      /[\\:\u0000-\u001f]/u.test(path)) return;
  if (path === "SKILL.md" || path.endsWith("/SKILL.md")) return dirname(path);
}

function unsupported(pkg: Package): string | undefined {
  if (pkg.kind !== "plugin" && pkg.kind !== "standalone-skill") return "This package requires a different host.";
  if (pkg.entries.length === 0 || pkg.entries.length > 64 || pkg.entries.some(entry => entryDirectory(entry) === undefined) ||
      new Set(pkg.entries.map(entry => entry.entryId)).size !== pkg.entries.length) return "VoxLoom cannot install this package's skill layout.";
  const unsupportedHost = pkg.hosts?.voxloom;
  if (unsupportedHost?.status === "unsupported") return unsupportedHost.reason;
  if (pkg.components?.some(component => component !== "skills")) return "This package includes components that VoxLoom cannot install.";
  if (pkg.entries.some(entry => (entry.dependencies?.length ?? 0) > 0)) return "This package declares dependencies outside individual skills.";
  if (pkg.version === null || !/^\d+\.\d+\.\d+$/u.test(pkg.version)) return "This package uses an unsupported version format.";
}

export class VivariumMarketplace {
  readonly #sourceKey: string;
  #lastRead: { revision: string; date: string } | undefined;

  constructor(private readonly source: string, private readonly cacheDir: string) {
    this.#sourceKey = createHash("sha256").update(source).digest("hex");
  }

  #originPrefix(packageId: string): string {
    return `vivarium:${this.#sourceKey}:${packageId}:`;
  }

  #installed(pkg: Package, installed: AgentSkillPackage[], agent: AgentDefinition) {
    const prefix = this.#originPrefix(pkg.packageId);
    const owned = installed.filter(item => item.source.startsWith(prefix));
    const byName = new Map(owned.map(item => [item.name, item]));
    const names = new Set(pkg.entries.map(entry => entry.entryId));
    const conflict = installed.find(item => names.has(item.name) && !byName.has(item.name));
    const versions = new Set(owned.map(item => item.source.slice(prefix.length).split(":")[0]!));
    const installedVersion = versions.size === 1 ? [...versions][0]! : undefined;
    const complete = pkg.entries.length > 0 && pkg.entries.every(entry => byName.has(entry.entryId));
    const enabled = complete && pkg.entries.every(entry => {
      const item = byName.get(entry.entryId)!;
      return agent.skills.some(skill => skill.name === item.name && skill.digest === item.digest);
    });
    return { prefix, byName, conflict, installedVersion, enabled };
  }

  async search(query: string, refresh: boolean, withTarget: WithTarget): Promise<MarketplaceSkillSearch> {
    withTarget(() => undefined);
    let snapshot: Snapshot;
    let stale = false;
    try {
      snapshot = await loadCatalog(this.source, { cacheDir: this.cacheDir, refresh });
    } catch {
      if (!refresh) throw new AgentApiError("unavailable", "The Vivarium catalog could not be read.");
      try { snapshot = await loadCatalog(this.source, { cacheDir: this.cacheDir }); stale = true; }
      catch { throw new AgentApiError("unavailable", "The Vivarium catalog could not be refreshed."); }
    }
    if (!stale && (refresh || this.#lastRead?.revision !== snapshot.revision)) {
      this.#lastRead = { revision: snapshot.revision, date: new Date().toISOString() };
    }
    const packages = withTarget(({ store, agent }) => {
      const installed = store.list(agent.agentId);
      return searchCatalog(snapshot.catalog, query).slice(0, AGENT_API_MARKETPLACE.maxPackages).map((pkg): MarketplaceSkillPackage => {
        const status = this.#installed(pkg, installed, agent);
        const reason = unsupported(pkg) ?? (status.conflict ? `Skill "${status.conflict.name}" is already installed from a different source.` : undefined);
        return {
          packageId: pkg.packageId, kind: pkg.kind, version: pkg.version ?? "", description: pkg.description,
          entries: pkg.entries.map(({ entryId, description }) => ({ entryId, description })),
          ...(status.installedVersion === undefined ? {} : { installedVersion: status.installedVersion }),
          enabled: status.enabled,
          installable: reason === undefined,
          ...(reason === undefined ? {} : { reason }),
          updateAvailable: pkg.version !== null && status.installedVersion !== undefined && newerVersion(pkg.version, status.installedVersion),
        };
      });
    });
    return { source: "vivarium", revision: snapshot.revision, packages, stale,
      ...(this.#lastRead?.revision === snapshot.revision ? { refreshedAt: this.#lastRead.date } : {}) };
  }

  async install(input: MarketplaceSkillInstallInput, withTarget: WithTarget): Promise<MarketplaceSkillInstallResult> {
    withTarget(() => undefined);
    let snapshot: Snapshot;
    try { snapshot = await loadCatalog(this.source, { cacheDir: this.cacheDir }); }
    catch { throw new AgentApiError("unavailable", "The Vivarium catalog could not be read."); }
    if (snapshot.revision !== input.revision) throw new AgentApiError("revision_conflict", "The catalog has changed. Refresh the marketplace and select the package again.");
    const pkg = snapshot.catalog.packages.find(candidate => candidate.packageId === input.packageId);
    if (pkg === undefined) throw new AgentApiError("not_found", "Marketplace package not found.");
    const reason = unsupported(pkg);
    if (reason !== undefined) throw new AgentApiError("invalid_request", reason);

    const staging = mkdtempSync(join(tmpdir(), "voxloom-vivarium-"));
    const destination = join(staging, "package");
    try {
      try { await materializePackage(snapshot, pkg.packageId, destination); }
      catch { throw new AgentApiError("unavailable", "The pinned marketplace package could not be retrieved."); }
      return withTarget(target => this.#installPrepared(target, pkg, destination, input));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  #installPrepared({ agent, store, bind }: Target, pkg: Package, directory: string, input: MarketplaceSkillInstallInput): MarketplaceSkillInstallResult {
    const id = agent.agentId;
    const current = store.list(id);
    const status = this.#installed(pkg, current, agent);
    if (status.conflict !== undefined) throw new AgentApiError("revision_conflict", `Skill "${status.conflict.name}" already belongs to another source.`);
    if (pkg.version === null) throw new AgentApiError("invalid_request", "This marketplace package has no installable version.");
    if (status.installedVersion !== undefined && newerVersion(status.installedVersion, pkg.version)) {
      throw new AgentApiError("revision_conflict", "The Agent has a newer version of this package.");
    }
    if ([...status.byName.keys()].some(name => !pkg.entries.some(entry => entry.entryId === name))) {
      throw new AgentApiError("revision_conflict", "This update removes installed entries. Remove those entries before upgrading.");
    }
    const source = `${status.prefix}${pkg.version}:${input.revision}`;
    const prepared = pkg.entries.map(entry => {
      try { return store.stage(id, join(directory, entryDirectory(entry)!), { name: entry.entryId }); }
      catch { throw new AgentApiError("invalid_request", `Marketplace skill "${entry.entryId}" failed VoxLoom package validation.`); }
    });
    if (status.installedVersion === pkg.version && prepared.some(item => {
      const earlier = status.byName.get(item.name);
      return earlier !== undefined && earlier.digest !== item.digest;
    })) throw new AgentApiError("revision_conflict", "This package changed without a new version.");

    let selection: AgentSkillRef[] | undefined;
    let bindingError: string | undefined;
    try {
      const selected = new Map(agent.skills.map(skill => [skill.name, skill]));
      for (const item of prepared) {
        if (input.enable === true || selected.has(item.name)) selected.set(item.name, { name: item.name, digest: item.digest });
      }
      selection = agentSkillsSchema.parse([...selected.values()]);
      store.scope(id, selection);
    } catch {
      bindingError = "The package is available on this Agent, but the requested skill selection could not be validated.";
    }

    const applied: typeof prepared = [];
    try {
      for (const item of prepared) {
        const earlier = status.byName.get(item.name);
        if (earlier?.digest === item.digest && earlier.source === source) continue;
        store.installPrepared(id, item, { force: earlier !== undefined, source });
        applied.push(item);
      }
    } catch {
      for (const item of applied.reverse()) {
        const earlier = status.byName.get(item.name);
        if (earlier === undefined) store.remove(id, item.name);
        else store.installPrepared(id, earlier, { force: true });
      }
      throw new AgentApiError("unavailable", "VoxLoom could not publish the marketplace package.");
    }

    let updated = agent;
    if (selection !== undefined && bindingError === undefined && (
      selection.length !== agent.skills.length || selection.some((item, index) => item.digest !== agent.skills[index]?.digest)
    )) {
      try { updated = bind(selection); }
      catch { bindingError = "The package was installed, but the Agent selection could not be saved. Retry enablement."; }
    }
    const result = this.#installed(pkg, store.list(id), updated);
    if (result.installedVersion !== pkg.version) throw new AgentApiError("unavailable", "VoxLoom could not read back the installed package version.");
    return { installedVersion: result.installedVersion, enabled: result.enabled, ...(bindingError === undefined ? {} : { bindingError }) };
  }

  #installedInLibrary(pkg: Package, entries: SkillLibraryEntry[]) {
    const prefix = this.#originPrefix(pkg.packageId);
    const owned = entries.filter(item => item.source.startsWith(prefix));
    const byName = new Map(owned.map(item => [item.name, item]));
    const names = new Set(pkg.entries.map(entry => entry.entryId));
    const conflict = entries.find(item => names.has(item.name) && !byName.has(item.name));
    const versions = new Set(owned.map(item => item.source.slice(prefix.length).split(":")[0]!));
    const installedVersion = versions.size === 1 ? [...versions][0]! : undefined;
    const complete = pkg.entries.length > 0 && pkg.entries.every(entry => byName.has(entry.entryId));
    return { prefix, byName, conflict, installedVersion, enabled: complete };
  }

  async searchLibrary(query: string, refresh: boolean, withLibrary: WithLibrary): Promise<MarketplaceSkillSearch> {
    withLibrary(() => undefined);
    let snapshot: Snapshot;
    let stale = false;
    try {
      snapshot = await loadCatalog(this.source, { cacheDir: this.cacheDir, refresh });
    } catch {
      if (!refresh) throw new AgentApiError("unavailable", "The Vivarium catalog could not be read.");
      try { snapshot = await loadCatalog(this.source, { cacheDir: this.cacheDir }); stale = true; }
      catch { throw new AgentApiError("unavailable", "The Vivarium catalog could not be refreshed."); }
    }
    if (!stale && (refresh || this.#lastRead?.revision !== snapshot.revision)) {
      this.#lastRead = { revision: snapshot.revision, date: new Date().toISOString() };
    }
    const packages = withLibrary(({ library }) => {
      const entries = library.list();
      return searchCatalog(snapshot.catalog, query).slice(0, AGENT_API_MARKETPLACE.maxPackages).map((pkg): MarketplaceSkillPackage => {
        const status = this.#installedInLibrary(pkg, entries);
        const reason = unsupported(pkg) ?? (status.conflict ? `Skill "${status.conflict.name}" is already in your skill library from a different source.` : undefined);
        return {
          packageId: pkg.packageId, kind: pkg.kind, version: pkg.version ?? "", description: pkg.description,
          entries: pkg.entries.map(({ entryId, description }) => ({ entryId, description })),
          ...(status.installedVersion === undefined ? {} : { installedVersion: status.installedVersion }),
          enabled: status.enabled,
          installable: reason === undefined,
          ...(reason === undefined ? {} : { reason }),
          updateAvailable: pkg.version !== null && status.installedVersion !== undefined && newerVersion(pkg.version, status.installedVersion),
        };
      });
    });
    return { source: "vivarium", revision: snapshot.revision, packages, stale,
      ...(this.#lastRead?.revision === snapshot.revision ? { refreshedAt: this.#lastRead.date } : {}) };
  }

  async installLibrary(input: { packageId: string; revision: string }, withLibrary: WithLibrary): Promise<MarketplaceSkillInstallResult> {
    withLibrary(() => undefined);
    let snapshot: Snapshot;
    try { snapshot = await loadCatalog(this.source, { cacheDir: this.cacheDir }); }
    catch { throw new AgentApiError("unavailable", "The Vivarium catalog could not be read."); }
    if (snapshot.revision !== input.revision) throw new AgentApiError("revision_conflict", "The catalog has changed. Refresh the marketplace and select the package again.");
    const pkg = snapshot.catalog.packages.find(candidate => candidate.packageId === input.packageId);
    if (pkg === undefined) throw new AgentApiError("not_found", "Marketplace package not found.");
    const reason = unsupported(pkg);
    if (reason !== undefined) throw new AgentApiError("invalid_request", reason);

    const staging = mkdtempSync(join(tmpdir(), "voxloom-vivarium-lib-"));
    const destination = join(staging, "package");
    try {
      try { await materializePackage(snapshot, pkg.packageId, destination); }
      catch { throw new AgentApiError("unavailable", "The pinned marketplace package could not be retrieved."); }
      return withLibrary(({ library, actor }) => {
        const current = library.list();
        const status = this.#installedInLibrary(pkg, current);
        if (status.conflict !== undefined) throw new AgentApiError("revision_conflict", `Skill "${status.conflict.name}" already belongs to another source in your library.`);
        if (pkg.version === null) throw new AgentApiError("invalid_request", "This marketplace package has no installable version.");
        if (status.installedVersion !== undefined && newerVersion(status.installedVersion, pkg.version)) {
          throw new AgentApiError("revision_conflict", "Your skill library already has a newer version of this package.");
        }
        if ([...status.byName.keys()].some(name => !pkg.entries.some(entry => entry.entryId === name))) {
          throw new AgentApiError("revision_conflict", "This update removes installed entries. Remove those entries before upgrading.");
        }
        const origin = `${status.prefix}${pkg.version}:${input.revision}`;
        for (const entry of pkg.entries) {
          try {
            library.install(
              { kind: "path", path: join(destination, entryDirectory(entry)!) },
              { force: status.byName.has(entry.entryId), actor, origin },
            );
          } catch {
            throw new AgentApiError("invalid_request", `Marketplace skill "${entry.entryId}" failed VoxLoom library validation.`);
          }
        }
        const after = this.#installedInLibrary(pkg, library.list());
        if (after.installedVersion !== pkg.version) throw new AgentApiError("unavailable", "VoxLoom could not read back the installed library package version.");
        return { installedVersion: after.installedVersion, enabled: after.enabled };
      });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}
