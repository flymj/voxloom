import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync, type Stats } from "node:fs";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import type { VoxLoomPaths } from "../config/paths.ts";
import { readSharedSkillRoots } from "../config/skill-roots.ts";
import { idSchema } from "../domain.ts";
import { AgentSkillInspectionError, inspectAgentSkillPackage, MAX_TOTAL_BYTES } from "./agent-skill-store.ts";

export interface SkillCatalogLimits {
  maxEntries: number;
  maxDepth: number;
  maxInspectedBytes: number;
}

export const SKILL_CATALOG_LIMITS: Readonly<SkillCatalogLimits> = Object.freeze({
  maxEntries: 2000,
  maxDepth: 8,
  maxInspectedBytes: MAX_TOTAL_BYTES,
});

/** Trusted server configuration only; paths never appear in catalog DTOs. */
export interface SkillCatalogRootConfig {
  id: string;
  label: string;
  path: string;
}

export type SkillCatalogStatus = "ready" | "empty" | "missing" | "unreadable";
export interface SkillCatalogRoot {
  id: string;
  label: string;
  status: SkillCatalogStatus;
  /** `configured` roots come from administrator settings; the rest are built in. */
  source?: "builtin" | "configured";
  /** Fixed code explaining a configured root that failed re-validation. */
  reason?: string;
}
export interface SkillCatalogPluginRef {
  id: string;
  label: string;
  relativePath: string;
}
export interface SkillCatalogPlugin extends SkillCatalogPluginRef {
  rootId: string;
  complete: boolean;
  entryIds: string[];
}
interface SkillCatalogSource {
  id: string;
  rootId: string;
  relativePath: string;
  plugin?: SkillCatalogPluginRef;
}
export type SkillCatalogEntry = SkillCatalogSource & (
  | { status: "valid"; name: string; description: string; digest: string }
  | { status: "invalid"; reason: string }
);
interface SkillCatalogResult {
  rootId: string;
  relativePath: string;
  status: SkillCatalogStatus;
  complete: boolean;
  reason?: string;
}
export interface SkillCatalogBrowseResult extends SkillCatalogResult {
  directories: Array<{ name: string; relativePath: string }>;
}
export interface SkillCatalogScanResult extends SkillCatalogResult {
  entries: SkillCatalogEntry[];
  plugins: SkillCatalogPlugin[];
  /** Before query filtering, including invalid packages. */
  discoveredCount: number;
}
export interface SkillCatalogOptions {
  paths: VoxLoomPaths;
  agentId: string;
  roots: readonly SkillCatalogRootConfig[];
  limits?: Partial<SkillCatalogLimits>;
}
export interface SkillCatalogScanOptions {
  query?: string;
  signal?: AbortSignal;
}

class PathError extends Error {
  constructor(readonly code: "denied" | "missing" | "unreadable" | "changed") {
    super(code === "denied" ? "Catalog root or path is not allowed"
      : code === "changed" ? "Catalog source changed during discovery" : `Catalog directory is ${code}`);
  }
}

function sameDirectory(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function relativePath(value: string): string {
  if (value === "" || value === ".") return "";
  if (typeof value !== "string" || isAbsolute(value) || /^[A-Za-z]:/u.test(value) ||
    /[\\\u0000-\u001f\u007f]/u.test(value) || value.split("/").some(part => part === "" || part === "." || part === "..")) {
    throw new Error("Invalid catalog relative path");
  }
  return value;
}

function childPath(parent: string, name: string): string {
  return parent === "" ? name : `${parent}/${name}`;
}

function pathError(error: unknown): PathError {
  if (error instanceof PathError) return error;
  return new PathError((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable");
}

function pause(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AgentSkillInspectionError("cancelled", 0);
}

/** Request-local counters. Failed inspection reads count just like successful reads. */
class ScanBudget {
  readonly pins = new Map<string, Stats>();
  entries = 0;
  bytes = 0;
  constructor(readonly limits: Readonly<SkillCatalogLimits>, readonly signal?: AbortSignal) {}
  get remaining(): number { return this.limits.maxEntries - this.entries; }
  reserveEntry(): () => void {
    cancelled(this.signal);
    if (this.remaining <= 0) throw new AgentSkillInspectionError("entry-limit", 0);
    this.entries++;
    return () => { this.entries--; };
  }
}

export class SkillCatalogService {
  readonly #roots: readonly SkillCatalogRootConfig[];
  readonly #limits: Readonly<SkillCatalogLimits>;
  readonly #data: string;
  readonly #ownSources: string;
  readonly #projects: string;
  readonly #privatePaths: string[];

  constructor(options: SkillCatalogOptions) {
    const id = idSchema.parse(options.agentId).toLowerCase();
    this.#data = resolve(options.paths.root);
    this.#ownSources = join(this.#data, "agents", id, "skill-sources");
    this.#projects = join(this.#data, "projects");
    this.#privatePaths = [
      options.paths.registryDb, options.paths.credentialsFile, options.paths.runtimeDataDir,
      options.paths.runtimePackDir, options.paths.workspacesDir, options.paths.resourceWorkspacesDir,
      options.paths.receiptsDir, options.paths.aerieDataDir,
    ].map(path => resolve(path));
    const limits = { ...SKILL_CATALOG_LIMITS, ...options.limits };
    for (const key of Object.keys(SKILL_CATALOG_LIMITS) as Array<keyof SkillCatalogLimits>) {
      if (!Number.isSafeInteger(limits[key]) || limits[key] < 0 || limits[key] > SKILL_CATALOG_LIMITS[key]) {
        throw new Error("Invalid catalog limit");
      }
    }
    this.#limits = Object.freeze(limits);
    const ids = new Set<string>();
    this.#roots = options.roots.map(root => {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(root.id) || ids.has(root.id) ||
        !isAbsolute(root.path) || /[\u0000-\u001f\u007f]/u.test(root.path)) {
        throw new Error("Invalid catalog root configuration");
      }
      ids.add(root.id);
      return { id: root.id, label: root.label, path: resolve(root.path) };
    });
  }

  #allowed(path: string): boolean {
    if (this.#privatePaths.some(root => inside(root, path))) return false;
    const exception = inside(this.#ownSources, path) || inside(this.#projects, path);
    if (process.env.VOXLOOM_ACCOUNT_WORKER === "1") return exception || readSharedSkillRoots().some(root => inside(root.path, path));
    const platform = process.env.VOXLOOM_PLATFORM_ROOT;
    if (platform && inside(resolve(platform), path) && !exception) return false;
    return !inside(this.#data, path) || exception;
  }

  // Check every existing component, including those above a missing root. A
  // symlink in projects/skill-sources cannot redefine the exception boundary.
  #stat(path: string, root: string, pins: Map<string, Stats>): Stats {
    if (!this.#allowed(path)) throw new PathError("denied");
    let current = parse(path).root;
    const parts = path.slice(current.length).split(sep).filter(Boolean);
    try {
      let stat = lstatSync(current);
      for (let index = 0; index < parts.length; index++) {
        current = join(current, parts[index]!);
        stat = lstatSync(current);
        if (stat.isSymbolicLink() || realpathSync(current) !== current) throw new PathError("denied");
        const before = pins.get(current);
        if (before && !sameDirectory(before, stat)) throw new PathError("changed");
        if (index < parts.length - 1 && !stat.isDirectory()) throw new PathError("unreadable");
        if (stat.isDirectory() && inside(root, current)) pins.set(current, stat);
      }
      return stat;
    } catch (error) { throw pathError(error); }
  }

  #validate(root: SkillCatalogRootConfig, path: string, pins: Map<string, Stats>): Stats {
    if (!inside(root.path, path)) throw new PathError("denied");
    if (!this.#stat(root.path, root.path, pins).isDirectory()) throw new PathError("unreadable");
    return this.#stat(path, root.path, pins);
  }

  #root(id: string): SkillCatalogRootConfig {
    const root = this.#roots.find(root => root.id === id);
    if (root === undefined || !this.#allowed(root.path)) throw new PathError("denied");
    return root;
  }

  async roots(): Promise<SkillCatalogRoot[]> {
    const roots: SkillCatalogRoot[] = [];
    for (const root of this.#roots) {
      await pause();
      const pins = new Map<string, Stats>();
      try {
        if (!this.#validate(root, root.path, pins).isDirectory()) throw new PathError("unreadable");
        const handle = opendirSync(root.path, { bufferSize: 1 });
        try {
          this.#validate(root, root.path, pins);
          const entry = handle.readSync();
          this.#validate(root, root.path, pins);
          roots.push({ id: root.id, label: root.label, status: entry === null ? "empty" : "ready" });
        } finally { handle.closeSync(); }
      } catch (error) {
        const failure = pathError(error);
        if (failure.code !== "denied") roots.push({ id: root.id, label: root.label, status: failure.code === "changed" ? "unreadable" : failure.code });
      }
    }
    return roots;
  }

  // Reserve before every read. At the exact limit, EOF is unknown: report a
  // partial listing instead of spending another entry on an optimistic probe.
  // Pins detect observed replacement/mutation; path-based Node directory APIs
  // do not provide atomic containment against arbitrary hostile rename races.
  async #list(root: SkillCatalogRootConfig, path: string, budget: ScanBudget): Promise<{ names: string[]; complete: boolean }> {
    this.#validate(root, path, budget.pins);
    if (budget.remaining === 0) return { names: [], complete: false };
    const handle = opendirSync(path, { bufferSize: 1 });
    const names: string[] = [];
    let complete = false;
    try {
      this.#validate(root, path, budget.pins);
      while (budget.remaining > 0) {
        await pause();
        cancelled(budget.signal);
        this.#validate(root, path, budget.pins);
        const release = budget.reserveEntry();
        const entry = handle.readSync();
        this.#validate(root, path, budget.pins);
        if (entry === null) { release(); complete = true; break; }
        names.push(entry.name);
      }
      this.#validate(root, path, budget.pins);
    } finally { handle.closeSync(); }
    return { names: names.sort((a, b) => a.localeCompare(b, "en")), complete };
  }

  async browse(rootId: string, requested: string, signal?: AbortSignal): Promise<SkillCatalogBrowseResult> {
    const suffix = relativePath(requested);
    const root = this.#root(rootId);
    const path = join(root.path, suffix);
    const result: SkillCatalogBrowseResult = { rootId, relativePath: suffix, status: "ready", complete: true, directories: [] };
    const budget = new ScanBudget(this.#limits, signal);
    try {
      if (!this.#validate(root, path, budget.pins).isDirectory()) throw new PathError("unreadable");
    } catch (error) {
      const failure = pathError(error);
      if (failure.code === "denied") throw failure;
      return { ...result, status: failure.code === "changed" ? "unreadable" : failure.code, complete: false, reason: failure.message };
    }
    try {
      cancelled(signal);
      const listing = await this.#list(root, path, budget);
      if (!listing.complete) {
        result.complete = false;
        result.reason = "Catalog entry limit reached";
      }
      for (const name of listing.names) {
        const child = join(path, name);
        let childSuffix: string;
        try { childSuffix = relativePath(childPath(suffix, name)); } catch { continue; }
        try {
          if (this.#validate(root, child, budget.pins).isDirectory()) result.directories.push({ name, relativePath: childSuffix });
        } catch (error) {
          // A picker omits forbidden children. Scans, unlike pickers, must mark
          // these omissions incomplete rather than claiming a complete Plugin.
          if (pathError(error).code !== "denied") throw error;
        }
      }
      this.#validate(root, path, budget.pins);
      if (result.complete && result.directories.length === 0) result.status = "empty";
    } catch (error) {
      result.complete = false;
      result.reason = error instanceof AgentSkillInspectionError ? error.message : pathError(error).message;
      if (!(error instanceof AgentSkillInspectionError)) {
        result.status = "unreadable";
        result.directories = [];
      }
    }
    return result;
  }

  async scan(rootId: string, requested: string, options: SkillCatalogScanOptions = {}): Promise<SkillCatalogScanResult> {
    const suffix = relativePath(requested);
    const root = this.#root(rootId);
    const path = join(root.path, suffix);
    const result: SkillCatalogScanResult = {
      rootId, relativePath: suffix, status: "ready", complete: true, entries: [], plugins: [], discoveredCount: 0,
    };
    const budget = new ScanBudget(this.#limits, options.signal);
    try {
      if (!this.#validate(root, path, budget.pins).isDirectory()) throw new PathError("unreadable");
    } catch (error) {
      const failure = pathError(error);
      if (failure.code === "denied") throw failure;
      return { ...result, status: failure.code === "changed" ? "unreadable" : failure.code, complete: false, reason: failure.message };
    }
    const plugins = new Map<string, SkillCatalogPlugin>();
    const partial = (reason: string): void => {
      result.complete = false;
      result.reason ??= reason;
    };
    const sourceId = (kind: string, path: string): string => createHash("sha256")
      .update(JSON.stringify([kind, root.id, root.path, path])).digest("hex");
    const pluginFor = (path: string): SkillCatalogPlugin | undefined => {
      const parts = path.split("/");
      if (parts.length < 2 || parts.at(-2) !== "skills") return undefined;
      const pluginPath = parts.slice(0, -2).join("/");
      let plugin = plugins.get(pluginPath);
      if (plugin === undefined) {
        plugin = {
          id: sourceId("plugin", pluginPath), rootId, label: basename(join(root.path, pluginPath)),
          relativePath: pluginPath,
          // A member-only scan cannot certify membership of its parent Plugin.
          complete: inside(join(root.path, suffix), join(root.path, pluginPath, "skills")),
          entryIds: [],
        };
        plugins.set(pluginPath, plugin);
      }
      return plugin;
    };
    const walk = async (current: string, currentSuffix: string, depth: number): Promise<void> => {
      await pause();
      cancelled(options.signal);
      try {
        if (!this.#validate(root, current, budget.pins).isDirectory()) throw new PathError("unreadable");
        let manifest = false;
        try { lstatSync(join(current, "SKILL.md")); manifest = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (manifest) {
          const plugin = pluginFor(currentSuffix);
          const source: SkillCatalogSource = { id: sourceId("skill", currentSuffix), rootId, relativePath: currentSuffix };
          if (plugin) source.plugin = { id: plugin.id, label: plugin.label, relativePath: plugin.relativePath };
          let entry: SkillCatalogEntry;
          try {
            const inspection = await inspectAgentSkillPackage(current, {
              maxTotalBytes: this.#limits.maxInspectedBytes - budget.bytes,
              maxDepth: this.#limits.maxDepth - depth,
              signal: options.signal,
              reserveEntry: () => budget.reserveEntry(),
              validatePath: resource => { this.#validate(root, resource, budget.pins); },
            });
            budget.bytes += inspection.totalBytes;
            entry = { ...source, status: "valid", name: inspection.name, description: inspection.description, digest: inspection.digest };
          } catch (error) {
            if (!(error instanceof AgentSkillInspectionError)) throw error;
            budget.bytes += error.inspectedBytes;
            if (error.code === "cancelled" || error.code === "byte-limit" || error.code === "entry-limit" ||
              error.code === "depth-limit" || error.code === "changed") throw error;
            entry = { ...source, status: "invalid", reason: `${currentSuffix || "."}: ${error.message}` };
            if (error.code !== "invalid") partial(entry.reason);
          }
          result.entries.push(entry);
          plugin?.entryIds.push(entry.id);
          return; // A package is a leaf, including invalid packages.
        }
        const listing = await this.#list(root, current, budget);
        if (!listing.complete) partial("Catalog entry limit reached");
        for (const name of listing.names) {
          const child = join(current, name);
          let childSuffix: string;
          try { childSuffix = relativePath(childPath(currentSuffix, name)); }
          catch { partial("A directory entry is not allowed"); continue; }
          let stat: Stats;
          try { stat = this.#validate(root, child, budget.pins); }
          catch (error) {
            const failure = pathError(error);
            if (failure.code === "changed") throw failure;
            partial(failure.code === "denied" ? "A directory entry is not allowed" : `${childSuffix}: Directory unavailable`);
            continue;
          }
          if (!stat.isDirectory()) continue;
          if (depth >= this.#limits.maxDepth) { partial(`${childSuffix}: Discovery depth limit reached`); continue; }
          await walk(child, childSuffix, depth + 1);
        }
      } catch (error) {
        if (error instanceof AgentSkillInspectionError) throw error;
        const failure = pathError(error);
        if (failure.code === "changed") throw failure;
        partial(failure.code === "denied" ? "A directory is not allowed" : `${currentSuffix || "."}: Directory ${failure.code}`);
        if (current === path) result.status = failure.code === "denied" ? "unreadable" : failure.code;
      }
    };
    try {
      await walk(path, suffix, 0);
      for (const directory of budget.pins.keys()) {
        await pause();
        cancelled(options.signal);
        this.#validate(root, directory, budget.pins);
      }
    } catch (error) {
      const changed = error instanceof AgentSkillInspectionError ? error.code === "changed" : pathError(error).code === "changed";
      if (changed) {
        // Never expose paths from a listing whose identity no longer matches.
        result.entries = [];
        plugins.clear();
        result.reason = "Catalog source changed during discovery";
      }
      partial(error instanceof AgentSkillInspectionError ? error.message : pathError(error).message);
    }
    result.entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "en"));
    result.discoveredCount = result.entries.length;
    result.plugins = [...plugins.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath, "en"));
    // Conservative completeness: an omitted subtree may contain more members.
    if (!result.complete) for (const plugin of result.plugins) plugin.complete = false;
    if (result.complete && result.discoveredCount === 0) result.status = "empty";
    const query = options.query?.trim().toLocaleLowerCase("en");
    if (query) result.entries = result.entries.filter(entry => entry.status === "invalid" ||
      [entry.name, entry.description, entry.relativePath, entry.plugin?.label ?? ""].some(value => value.toLocaleLowerCase("en").includes(query)));
    return result;
  }
}
