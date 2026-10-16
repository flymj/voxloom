import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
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

export type SkillLibraryErrorCode =
  | "skill_invalid" | "skill_exists" | "skill_source_denied" | "skill_archive_invalid" | "skill_not_found"
  | "skill_link_invalid" | "skill_ref_not_found" | "skill_link_not_skill_md" | "skill_source_unreachable";

export class SkillLibraryError extends Error {
  constructor(readonly code: SkillLibraryErrorCode, message: string) {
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
}

export interface SkillLibraryAuditEntry {
  at: string;
  actor: string;
  action: "install" | "remove";
  name: string;
  digest: string;
  source: string;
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

  private constructor(dataRoot: string) {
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
    });
  }

  static open(dataRoot: string): SkillLibrary {
    return new SkillLibrary(dataRoot);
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

  audit(): SkillLibraryAuditEntry[] {
    const path = join(this.#root, "audit.jsonl");
    let text: string;
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error("Skill library audit log must not be a symbolic link");
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as SkillLibraryAuditEntry);
  }

  #actor(actor: string): string {
    if (typeof actor !== "string" || actor.trim() === "" || actor.length > 200) {
      throw new SkillLibraryError("skill_invalid", "A non-empty actor is required");
    }
    return actor;
  }

  #entry(item: AgentSkillPackage): SkillLibraryEntry {
    const installedAt = new Date(lstatSync(join(this.#root, "metadata", `${item.name}.json`)).mtimeMs).toISOString();
    return { name: item.name, digest: item.digest, description: item.description, source: item.source, installedAt };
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
    const fd = openSync(join(this.#root, "audit.jsonl"), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Skill library audit log is not a regular file");
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
  }
}
