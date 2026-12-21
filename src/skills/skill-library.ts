import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  cpSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  canonicalDataDirectory,
  SkillStore,
  type AgentSkillPackage,
} from "./agent-skill-store.ts";
import { extractSkillArchive, SkillArchiveError } from "./skill-archive.ts";
import { SkillAccessConfirmationRequired, type SkillAccess, type SkillAccessCheckOptions, type SkillAccessLevel } from "./skill-access.ts";

export type SkillLibraryErrorCode =
  | "skill_invalid" | "skill_exists" | "skill_source_denied" | "skill_archive_invalid" | "skill_not_found"
  | "skill_link_invalid" | "skill_ref_not_found" | "skill_link_not_skill_md" | "skill_source_unreachable" | "confirmation_required";

export class SkillLibraryError extends Error {
  constructor(readonly code: SkillLibraryErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "SkillLibraryError";
  }
}

export type SkillLibrarySource =
  | { kind: "path"; path: string }
  | { kind: "archive"; file: string }
  | { kind: "skill_md"; file: string };

export interface SkillLibraryEntry {
  name: string;
  digest: string;
  description: string;
  source: string;
  installedAt: string;
  /** Declared / detected / override; `level` is the effective level. */
  access: SkillAccess;
  level: SkillAccessLevel;
}

export interface SkillLibraryAuditEntry {
  at: string;
  actor: string;
  action: "install" | "remove" | "access_override";
  name: string;
  digest: string;
  source: string;
  /** access_override only: the level before and after, and the baseline (declared/detected) it was set against. */
  from?: SkillAccessLevel;
  to?: SkillAccessLevel | null;
}

export interface SkillLibraryScope {
  roots: string[];
  refs: { name: string; digest: string }[];
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function entryMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Account-level (or platform-level) skill collection rooted at `<dataRoot>/skill-library/`.
 * Same internal layout and validation as an Agent's store, plus an append-only audit log.
 */
export class SkillLibrary {
  readonly #dataRoot: string;
  readonly #root: string;
  readonly #store: SkillStore;

  private constructor(dataRoot: string, check: SkillAccessCheckOptions) {
    this.#dataRoot = canonicalDataDirectory(dataRoot);
    this.#root = join(this.#dataRoot, "skill-library");
    this.#store = new SkillStore({
      boundary: this.#dataRoot,
      root: this.#root,
      skills: join(this.#root, "skills"),
      metadata: join(this.#root, "metadata"),
      snapshots: join(this.#root, "snapshots"),
      staging: join(this.#root, ".staging"),
      prepare: () => mkdirSync(this.#dataRoot, { recursive: true, mode: 0o700 }),
    }, check);
  }

  /** `check.toolLevelOf` lets the static check price MCP tool refs found in a skill; without it they count as write. */
  static open(dataRoot: string, check: SkillAccessCheckOptions = {}): SkillLibrary {
    return new SkillLibrary(dataRoot, check);
  }

  get root(): string {
    return this.#root;
  }

  list(): SkillLibraryEntry[] {
    try {
      return this.#store.list().map((item) => this.#entry(item));
    } catch (error) {
      throw new SkillLibraryError("skill_invalid", entryMessage(error));
    }
  }

  install(
    source: SkillLibrarySource,
    options: { force?: boolean | undefined; actor: string; /** Provenance label recorded instead of the (temporary) local path, for uploads staged by the service. */ origin?: string | undefined },
  ): SkillLibraryEntry {
    const actor = this.#actor(options.actor);
    const file = source.kind === "path" ? source.path : source.file;
    const description = this.#checkLocation(file);
    let temporary: string | undefined;
    try {
      let directory: string;
      let recorded: string;
      if (source.kind === "path") {
        directory = description;
        recorded = options.origin ?? `path:${description}`;
      } else {
        mkdirSync(join(this.#root, ".staging"), { recursive: true, mode: 0o700 });
        temporary = join(this.#root, ".staging", `archive-${randomUUID()}`);
        try {
          directory = extractSkillArchive(resolve(file), join(temporary, "package"));
        } catch (error) {
          if (error instanceof SkillArchiveError) throw new SkillLibraryError("skill_archive_invalid", error.message);
          throw error;
        }
        recorded = options.origin ?? `${source.kind}:${description}`;
      }
      let installed: AgentSkillPackage;
      try {
        installed = this.#store.install(directory, { force: options.force, recordedSource: recorded });
      } catch (error) {
        const message = entryMessage(error);
        if (message.includes("is already installed")) throw new SkillLibraryError("skill_exists", message);
        throw new SkillLibraryError("skill_invalid", message);
      }
      this.#audit({ actor, action: "install", name: installed.name, digest: installed.digest, source: recorded });
      return this.#entry(installed);
    } finally {
      if (temporary !== undefined) rmSync(temporary, { recursive: true, force: true });
    }
  }

  /** The SKILL.md text of an installed skill, read from its immutable snapshot; null when the skill is not installed. */
  readMarkdown(name: string): string | null {
    let item: AgentSkillPackage | undefined;
    try { item = this.#store.list().find((candidate) => candidate.name === name); }
    catch (error) { throw new SkillLibraryError("skill_invalid", entryMessage(error)); }
    if (item === undefined) return null;
    return readFileSync(join(this.#root, "snapshots", item.digest, item.name, "SKILL.md"), "utf8");
  }

  /**
   * Secret- and path-free inspection of one installed library skill: metadata, sorted relative file paths (no host paths),
   * and a bounded SKILL.md preview. Returns null when not installed.
   */
  inspect(name: string, maxChars = 16_000): {
    name: string;
    description: string;
    digest: string;
    level: SkillAccessLevel;
    access: AgentSkillPackage["access"];
    files: string[];
    skillMarkdown: string;
    truncated: boolean;
  } | null {
    let item: AgentSkillPackage | undefined;
    try { item = this.#store.list().find((candidate) => candidate.name === name); }
    catch (error) { throw new SkillLibraryError("skill_invalid", entryMessage(error)); }
    if (item === undefined) return null;
    const entry = this.#entry(item);
    const snapshotRoot = join(this.#root, "snapshots", item.digest, item.name);
    const files: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      if (files.length >= 128) return;
      for (const child of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
        if (files.length >= 128) break;
        const full = join(dir, child.name);
        const rel = prefix === "" ? child.name : `${prefix}/${child.name}`;
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full, rel);
        else if (st.isFile()) files.push(rel);
      }
    };
    try { walk(snapshotRoot, ""); } catch { /* fallback if snapshot dir missing */ }
    const raw = readFileSync(join(snapshotRoot, "SKILL.md"), "utf8");
    const truncated = raw.length > maxChars;
    return {
      name: entry.name,
      description: entry.description,
      digest: entry.digest,
      level: entry.level,
      access: item.access,
      files,
      skillMarkdown: truncated ? `${raw.slice(0, maxChars)}\n…（内容已截断）` : raw,
      truncated,
    };
  }

  /**
   * Replaces the SKILL.md of an installed skill and keeps every other file of the package. This is `install` with `force` over a
   * staged copy of the current snapshot; the previous package stays in its content-addressed snapshot. The recorded source and the
   * user's access override are kept (the override lives apart from the package metadata).
   */
  replaceMarkdown(name: string, markdown: string, options: { actor: string }): SkillLibraryEntry {
    let item: AgentSkillPackage | undefined;
    try { item = this.#store.list().find((candidate) => candidate.name === name); }
    catch (error) { throw new SkillLibraryError("skill_invalid", entryMessage(error)); }
    if (item === undefined) throw new SkillLibraryError("skill_not_found", `Skill ${name} is not in the library`);
    const staging = join(this.#root, ".staging", `replace-${randomUUID()}`);
    try {
      mkdirSync(join(this.#root, ".staging"), { recursive: true, mode: 0o700 });
      cpSync(join(this.#root, "snapshots", item.digest, item.name), staging, { recursive: true });
      const file = join(staging, "SKILL.md");
      rmSync(file, { force: true });
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeSync(fd, markdown); } finally { closeSync(fd); }
      return this.install({ kind: "path", path: staging }, { force: true, actor: options.actor, origin: item.source });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  /** Sets or clears the user's level override. Lowering needs `skill_level:<name>` in `acknowledged` and is audited. */
  setAccessOverride(name: string, level: SkillAccessLevel | null, options: { actor: string; acknowledged?: readonly string[] | undefined }): SkillLibraryEntry {
    const actor = this.#actor(options.actor);
    let before: AgentSkillPackage | undefined;
    try { before = this.#store.list().find((item) => item.name === name); }
    catch (error) { throw new SkillLibraryError("skill_invalid", entryMessage(error)); }
    if (before === undefined) throw new SkillLibraryError("skill_not_found", `Skill ${name} is not in the library`);
    let after: AgentSkillPackage;
    try { after = this.#store.setAccessOverride(name, level, { acknowledged: options.acknowledged }); }
    catch (error) {
      if (error instanceof SkillAccessConfirmationRequired) {
        throw new SkillLibraryError("confirmation_required", error.message, { required: [error.key] });
      }
      throw new SkillLibraryError("skill_invalid", entryMessage(error));
    }
    this.#audit({ actor, action: "access_override", name, digest: after.digest, source: after.source, from: before.level, to: level });
    return this.#entry(after);
  }

  remove(name: string, actor: string): void {
    const who = this.#actor(actor);
    let existing: AgentSkillPackage | undefined;
    try {
      existing = this.#store.list().find((item) => item.name === name);
    } catch (error) {
      throw new SkillLibraryError("skill_invalid", entryMessage(error));
    }
    if (existing === undefined) throw new SkillLibraryError("skill_not_found", `Skill ${name} is not in the library`);
    try {
      this.#store.remove(name);
    } catch (error) {
      throw new SkillLibraryError("skill_invalid", entryMessage(error));
    }
    this.#audit({ actor: who, action: "remove", name, digest: existing.digest, source: existing.source });
  }

  /** Immutable snapshot roots + refs for the whole library or the named skills, validated by Runtime strict discovery. */
  scope(names: readonly string[] | "all"): SkillLibraryScope {
    try {
      const installed = this.#store.list();
      const wanted = names === "all" ? installed.map((item) => item.name) : [...names];
      if (new Set(wanted).size !== wanted.length) throw new Error("Skill selection contains duplicate names");
      const byName = new Map(installed.map((item) => [item.name, item]));
      const refs = wanted.map((name) => {
        const found = byName.get(name);
        if (found === undefined) throw new SkillLibraryError("skill_not_found", `Skill ${name} is not in the library`);
        return { name: found.name, digest: found.digest };
      });
      return { roots: this.#store.scope(refs).roots, refs };
    } catch (error) {
      if (error instanceof SkillLibraryError) throw error;
      throw new SkillLibraryError("skill_invalid", entryMessage(error));
    }
  }

  audit(limit = Infinity): SkillLibraryAuditEntry[] {
    let names: string[];
    try { names = readdirSync(this.#root).filter(name => /^audit-\d+-[a-f0-9-]+\.jsonl$/.test(name)).sort().reverse(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const entries: SkillLibraryAuditEntry[] = [];
    for (const name of ["audit.jsonl", ...names]) {
      const path = join(this.#root, name);
      try {
        if (!lstatSync(path).isFile()) throw new Error("Skill library audit log must be a regular file");
        const lines = readFileSync(path, "utf8").trimEnd().split("\n");
        for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
          if (lines[i]) entries.push(JSON.parse(lines[i]!));
        }
        if (entries.length >= limit) break;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return entries.reverse();
  }

  #actor(actor: string): string {
    if (typeof actor !== "string" || actor.trim() === "" || actor.length > 200) {
      throw new SkillLibraryError("skill_invalid", "A non-empty actor is required");
    }
    return actor;
  }

  #entry(item: AgentSkillPackage): SkillLibraryEntry {
    const installedAt = new Date(lstatSync(join(this.#root, "metadata", `${item.name}.json`)).mtimeMs).toISOString();
    return { name: item.name, digest: item.digest, description: item.description, source: item.source, installedAt, access: item.access, level: item.level };
  }

  /**
   * A local source must live outside the data root, or inside the owner's projects/ or agent-homes/. Returns
   * the canonical path to record as provenance. Symlink and special-file checks happen in the store's inspection.
   */
  #checkLocation(path: string): string {
    if (!isAbsolute(path)) throw new SkillLibraryError("skill_source_denied", "Skill source must be an absolute path");
    let canonical: string;
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new SkillLibraryError("skill_source_denied", "Skill source must not be a symbolic link");
      canonical = realpathSync(path);
    } catch (error) {
      if (error instanceof SkillLibraryError) throw error;
      throw new SkillLibraryError("skill_invalid", `Skill source does not exist: ${path}`);
    }
    if (inside(this.#dataRoot, canonical) &&
      !inside(join(this.#root, ".staging"), canonical) &&
      !inside(join(this.#dataRoot, "projects"), canonical) &&
      !inside(join(this.#dataRoot, "agent-homes"), canonical)) {
      throw new SkillLibraryError("skill_source_denied", "Skill source cannot read private service state");
    }
    return canonical;
  }

  #audit(entry: Omit<SkillLibraryAuditEntry, "at">): void {
    mkdirSync(this.#root, { recursive: true, mode: 0o700 });
    const record: SkillLibraryAuditEntry = { at: new Date().toISOString(), ...entry };
    const path = join(this.#root, "audit.jsonl");
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing?.isFile() && existing.size >= 16 * 1024 ** 2) {
      renameSync(path, join(this.#root, `audit-${Date.now()}-${randomUUID()}.jsonl`));
    }
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Skill library audit log is not a regular file");
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
  }
}
