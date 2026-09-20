import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  parseOptions,
  success,
  type CliResult,
  type ParsedOptions,
} from "../cli-support.ts";
import type { RuntimeHost } from "../runtime/runtime-host.ts";

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface SkillRootSnapshotEntry {
  path: string;
  source: string;
  exists: boolean;
}

function skillRootEntries(snapshot: Record<string, unknown>): SkillRootSnapshotEntry[] {
  const raw = snapshot["skill_roots"];
  if (!Array.isArray(raw)) return [];
  const entries: SkillRootSnapshotEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record["path"] !== "string") continue;
    entries.push({
      path: record["path"],
      source: typeof record["source"] === "string" ? record["source"] : "",
      exists: record["exists"] === true,
    });
  }
  return entries;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function resolveSkillPath(value: string): string {
  return resolve(expandHome(value));
}

function realPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function hasSkillManifest(directory: string): boolean {
  return lstatSync(join(directory, "SKILL.md"), { throwIfNoEntry: false })?.isFile() === true;
}

function skillSourceDirectory(source: string): string {
  const stat = lstatSync(source, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error(`skill source ${source} does not exist`);
  const directory = stat.isFile() && basename(source) === "SKILL.md" ? dirname(source) : source;
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`skill source ${directory} is not a directory`);
  }
  if (!hasSkillManifest(directory)) {
    throw new Error(`skill source ${directory} must contain SKILL.md`);
  }
  return directory;
}

function rootSkillNames(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => hasSkillManifest(join(root, name)))
    .sort();
}

function rootOptionValue(options: ParsedOptions, name: string): string | null {
  const value = options.values.get(name);
  return value === undefined ? null : realPath(resolveSkillPath(value));
}

export async function skillCommand(
  runtime: RuntimeHost,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    parseOptions(args.slice(1), []);
    const entries = skillRootEntries(await runtime.config("runtime.config.skill_roots"));
    const skills: { name: string; root: string; path: string; source: string }[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.exists) continue;
      for (const name of rootSkillNames(entry.path)) {
        if (seen.has(name)) continue;
        seen.add(name);
        skills.push({
          name,
          root: entry.path,
          path: join(entry.path, name),
          source: entry.source,
        });
      }
    }
    const missingRoots = entries.filter((entry) => !entry.exists).map((entry) => entry.path);
    return success({ skills, skill_count: skills.length, missing_roots: missingRoots }, json);
  }
  if (action === "install") {
    const sourceArg = args[1];
    if (sourceArg === undefined || sourceArg.startsWith("--")) {
      throw new Error("skill install needs a SOURCE path");
    }
    const options = parseOptions(args.slice(2), ["--root", "--name"], ["--force"]);
    const source = skillSourceDirectory(resolveSkillPath(sourceArg));
    const name = options.values.get("--name")?.trim() || basename(source);
    if (!SKILL_NAME_PATTERN.test(name)) throw new Error(`invalid skill name ${name}`);
    const entries = skillRootEntries(
      await runtime.config("runtime.config.skill_roots"),
    );
    const rootOption = options.values.get("--root");
    const root =
      rootOption !== undefined
        ? resolveSkillPath(rootOption)
        : (entries.find((entry) => entry.source === "default") ?? entries[0])?.path;
    if (root === undefined) {
      throw new Error("no skill root is registered; add one with voxloom skill-root add");
    }
    mkdirSync(root, { recursive: true });
    const canonicalRoot = realPath(root);
    let registeredRoot = false;
    if (!entries.some((entry) => realPath(entry.path) === canonicalRoot)) {
      await runtime.config("runtime.config.add_skill_root", { path: root });
      registeredRoot = true;
    }
    const destination = join(root, name);
    if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
      if (!options.flags.has("--force")) {
        throw new Error(
          `skill ${name} already exists at ${destination}; pass --force to replace it`,
        );
      }
      if (realPath(destination) === realPath(source)) {
        throw new Error(
          `skill source ${source} is the destination ${destination}; refusing to delete the source`,
        );
      }
      if (!hasSkillManifest(destination)) {
        throw new Error(
          `refusing to replace ${destination}: existing directory is not an installed skill (missing SKILL.md)`,
        );
      }
      rmSync(destination, { recursive: true, force: true });
    }
    cpSync(source, destination, { recursive: true });
    const refreshed = await runtime.config("runtime.config.refresh_skills");
    return success(
      {
        installed: { name, root, path: destination },
        root_registered: registeredRoot,
        skill_count: refreshed["skill_count"],
      },
      json,
    );
  }
  if (action === "remove") {
    const name = args[1];
    if (name === undefined || name.startsWith("--")) {
      throw new Error("skill remove needs a NAME");
    }
    const options = parseOptions(args.slice(2), ["--root"]);
    if (!SKILL_NAME_PATTERN.test(name)) throw new Error(`invalid skill name ${name}`);
    const entries = skillRootEntries(
      await runtime.config("runtime.config.skill_roots"),
    );
    const scoped = rootOptionValue(options, "--root");
    if (scoped !== null && !entries.some((entry) => realPath(entry.path) === scoped)) {
      throw new Error(`skill root ${scoped} is not registered`);
    }
    const candidates = entries
      .filter((entry) => entry.exists)
      .map((entry) => entry.path)
      .filter((path) => scoped === null || realPath(path) === scoped)
      .filter((path) => hasSkillManifest(join(path, name)));
    if (candidates.length === 0) {
      throw new Error(
        scoped === null
          ? `skill ${name} not found in any skill root`
          : `skill ${name} not found in ${scoped}`,
      );
    }
    if (candidates.length > 1) {
      throw new Error(
        `skill ${name} exists in multiple roots: ${candidates.join(", ")}; pass --root`,
      );
    }
    const root = candidates[0]!;
    const destination = join(root, name);
    rmSync(destination, { recursive: true, force: true });
    const refreshed = await runtime.config("runtime.config.refresh_skills");
    return success(
      {
        removed: { name, root, path: destination },
        skill_count: refreshed["skill_count"],
      },
      json,
    );
  }
  throw new Error("unknown skill command");
}
