import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import { skillSystem } from "@aerie/agent-core";

import {
  agentSkillRefSchema,
  agentSkillsSchema,
  idSchema,
  type AgentSkillRef,
} from "../domain.ts";

const MAX_FILES = 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 32;

export type AgentSkillPackage = AgentSkillRef & {
  description: string;
  path: string;
  source: string;
};

export interface AgentSkillStoreLocations {
  skillsDir: string;
  snapshotsDir: string;
  sourcesDir: string;
}

export interface AgentSkillPreparedInstall extends AgentSkillRef {
  description: string;
  source: string;
}

interface PackageFile {
  absolute: string;
  relative: string;
  mode: number;
}

interface PackageInspection {
  name: string;
  description: string;
  digest: string;
  files: PackageFile[];
}

interface PackageMetadata {
  schemaVersion: 1;
  digest: string;
  source: string;
}

function noEntry(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function optionalLstat(path: string): Stats | null {
  try {
    return lstatSync(path) as Stats;
  } catch (error) {
    if (noEntry(error)) return null;
    throw error;
  }
}

function canonicalDataDirectory(value: string): string {
  if (value.trim() === "") throw new Error("Agent Skill data directory is required");
  const requested = resolve(value);
  const existing = optionalLstat(requested);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error("Agent Skill data directory must not be a symbolic link");
    }
    if (!existing.isDirectory()) throw new Error("Agent Skill data directory must be a directory");
    return realpathSync(requested);
  }

  const missing: string[] = [];
  let ancestor = requested;
  while (optionalLstat(ancestor) === null) {
    missing.unshift(basename(ancestor));
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("Agent Skill data directory has no existing ancestor");
    ancestor = parent;
  }
  const ancestorStat = lstatSync(ancestor);
  if (!ancestorStat.isDirectory()) throw new Error("Agent Skill data directory parent is not a directory");
  return join(realpathSync(ancestor), ...missing);
}

function assertCanonicalName(name: string): string {
  return agentSkillRefSchema.shape.name.parse(name);
}

function assertInside(root: string, path: string): void {
  const suffix = relative(root, path);
  if (suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix))) {
    return;
  }
  throw new Error("Agent Skill path traversal is not allowed");
}

function assertSafeExisting(path: string, kind: "directory" | "file"): Stats {
  const stat = lstatSync(path) as Stats;
  if (stat.isSymbolicLink()) throw new Error(`Agent Skill path contains a symbolic link: ${path}`);
  if (realpathSync(path) !== resolve(path)) {
    throw new Error(`Agent Skill path contains a symbolic link: ${path}`);
  }
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) {
    throw new Error(`Agent Skill path is not a ${kind}: ${path}`);
  }
  return stat;
}

function ensureDirectory(root: string, path: string): void {
  assertInside(root, path);
  const suffix = relative(root, path);
  let current = root;
  for (const component of suffix === "" ? [] : suffix.split(sep)) {
    current = join(current, component);
    const stat = optionalLstat(current);
    if (stat === null) {
      mkdirSync(current, { mode: 0o700 });
      continue;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Agent Skill path contains a symbolic link: ${current}`);
    }
    if (!stat.isDirectory() || realpathSync(current) !== current) {
      throw new Error(`Agent Skill path is not a safe directory: ${current}`);
    }
  }
}

function parseManifest(content: string): { name: string; description: string } {
  const lines = content.replace(/^\ufeff/u, "").split(/\r?\n/u);
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === "") start += 1;
  if (lines[start]?.trim() !== "---") {
    throw new Error("SKILL.md must begin with YAML frontmatter");
  }
  let end = -1;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index]!.trim() === "---") {
      end = index;
      break;
    }
  }
  if (end < 0) throw new Error("SKILL.md YAML frontmatter is not closed");

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(lines.slice(start + 1, end).join("\n"));
  } catch (error) {
    throw new Error(`SKILL.md contains malformed YAML frontmatter: ${String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("SKILL.md frontmatter must be a mapping");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string") throw new Error("SKILL.md frontmatter name is required");
  if (typeof record.description !== "string" || record.description.trim() === "") {
    throw new Error("SKILL.md frontmatter description is required");
  }
  const name = assertCanonicalName(record.name);
  const description = record.description.trim();
  if (description.length > 16_000) throw new Error("SKILL.md description is too large");
  return { name, description };
}

function inspectPackage(directory: string): PackageInspection {
  assertSafeExisting(directory, "directory");
  const files: PackageFile[] = [];
  let totalBytes = 0;

  const walk = (current: string, prefix: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error(`Agent Skill package depth exceeds ${MAX_DEPTH}`);
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, "en"))) {
      const absolute = join(current, entry.name);
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        throw new Error(`Agent Skill package contains a symbolic link: ${path}`);
      }
      if (stat.isDirectory()) {
        walk(absolute, path, depth + 1);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Agent Skill package contains a special file: ${path}`);
      if (stat.size > MAX_FILE_BYTES) throw new Error(`Agent Skill file is too large: ${path}`);
      totalBytes += stat.size;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error("Agent Skill package total size is too large");
      files.push({ absolute, relative: path, mode: stat.mode & 0o777 });
      if (files.length > MAX_FILES) throw new Error("Agent Skill package contains too many files");
    }
  };
  walk(directory, "", 0);
  files.sort((a, b) => a.relative.localeCompare(b.relative, "en"));
  const manifestFile = files.find((file) => file.relative === "SKILL.md");
  if (manifestFile === undefined) throw new Error("Agent Skill package must contain SKILL.md");
  const manifest = parseManifest(readFileSync(manifestFile.absolute, "utf8"));

  const digest = createHash("sha256");
  for (const file of files) {
    const content = readFileSync(file.absolute);
    digest.update("file\0");
    digest.update(file.relative, "utf8");
    digest.update("\0exec\0");
    digest.update(String(file.mode & 0o111), "utf8");
    digest.update("\0size\0");
    digest.update(String(content.byteLength), "utf8");
    digest.update("\0");
    digest.update(content);
    digest.update("\0");
  }
  return { ...manifest, digest: digest.digest("hex"), files };
}

function validateRuntimeScope(
  roots: readonly string[],
  expected: readonly { name: string; path: string }[],
): void {
  const discovered = skillSystem.listExternalSkillsStrict(roots, {
    requiredManifestRoots: roots,
  });
  skillSystem.validateSkillResources(discovered);
  if (discovered.length !== expected.length) {
    throw new Error("Selected Agent Skill identities are not accepted by Runtime strict discovery");
  }
  const byQualifiedId = new Map(discovered.map((skill) => [skill.qualified_skill_id, skill]));
  for (const item of expected) {
    if (byQualifiedId.get(item.name)?.path !== item.path) {
      throw new Error(`Agent Skill ${item.name} is not accepted by Runtime strict discovery`);
    }
  }
}

function validateRuntimeCatalog(root: string, name: string, path: string): void {
  validateRuntimeScope([root], [{ name, path }]);
}

function copyPackage(inspection: PackageInspection, destination: string): void {
  mkdirSync(destination, { mode: 0o700 });
  for (const file of inspection.files) {
    const output = join(destination, ...file.relative.split("/"));
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    const stat = lstatSync(file.absolute);
    if (stat.isSymbolicLink()) {
      throw new Error(`Agent Skill package contains a symbolic link: ${file.relative}`);
    }
    if (!stat.isFile()) throw new Error(`Agent Skill package contains a special file: ${file.relative}`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`Agent Skill file is too large: ${file.relative}`);
    writeFileSync(output, readFileSync(file.absolute), { flag: "wx", mode: file.mode });
    chmodSync(output, file.mode);
  }
}

function sourceDirectory(source: string): string {
  const requested = resolve(source);
  const stat = optionalLstat(requested);
  if (stat === null) throw new Error(`Agent Skill source does not exist: ${source}`);
  if (stat.isSymbolicLink()) throw new Error("Agent Skill source must not be a symbolic link");
  if (stat.isFile()) {
    if (basename(requested) !== "SKILL.md") {
      throw new Error("Agent Skill source file must be named SKILL.md");
    }
    return realpathSync(dirname(requested));
  }
  if (!stat.isDirectory()) throw new Error("Agent Skill source must be a directory or SKILL.md");
  return realpathSync(requested);
}

function readMetadata(path: string): PackageMetadata {
  const stat = assertSafeExisting(path, "file");
  if (stat.size > 64 * 1024) throw new Error("Agent Skill metadata is too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Agent Skill metadata is invalid: ${String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Agent Skill metadata is invalid");
  }
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1 || typeof record.source !== "string") {
    throw new Error("Agent Skill metadata is invalid");
  }
  const digest = agentSkillRefSchema.shape.digest.parse(record.digest);
  return { schemaVersion: 1, digest, source: record.source };
}

export class AgentSkillStore {
  readonly #dataDir: string;

  constructor(dataDir: string) {
    this.#dataDir = canonicalDataDirectory(dataDir);
  }

  locations(agentId: string): AgentSkillStoreLocations {
    const id = idSchema.parse(agentId).toLowerCase();
    const agentRoot = join(this.#dataDir, "agents", id);
    return {
      skillsDir: join(agentRoot, "skills"),
      snapshotsDir: join(agentRoot, "skill-snapshots"),
      sourcesDir: join(agentRoot, "skill-sources"),
    };
  }

  list(agentId: string): AgentSkillPackage[] {
    const id = idSchema.parse(agentId).toLowerCase();
    const agentRoot = join(this.#dataDir, "agents", id);
    const skillsRoot = join(agentRoot, "skills");
    const metadataRoot = join(agentRoot, "skill-metadata");
    const stat = optionalLstat(skillsRoot);
    if (stat === null) return [];
    assertSafeExisting(skillsRoot, "directory");
    assertSafeExisting(metadataRoot, "directory");

    const packages: AgentSkillPackage[] = [];
    for (const entry of readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, "en"))) {
      const name = assertCanonicalName(entry.name);
      const path = join(skillsRoot, name);
      const inspection = inspectPackage(path);
      if (inspection.name !== name) throw new Error(`Agent Skill manifest name does not match ${name}`);
      const metadata = readMetadata(join(metadataRoot, `${name}.json`));
      if (metadata.digest !== inspection.digest) {
        throw new Error(`Agent Skill digest does not match metadata for ${name}`);
      }
      packages.push({
        name,
        digest: inspection.digest,
        description: inspection.description,
        path,
        source: metadata.source,
      });
    }
    return packages;
  }

  install(
    agentId: string,
    source: string,
    options: { name?: string | undefined; force?: boolean | undefined } = {},
  ): AgentSkillPackage {
    const prepared = this.stage(agentId, source, { name: options.name });
    return this.installPrepared(agentId, prepared, { force: options.force });
  }

  stage(
    agentId: string,
    source: string,
    options: { name?: string | undefined } = {},
  ): AgentSkillPreparedInstall {
    const id = idSchema.parse(agentId).toLowerCase();
    const canonicalSource = sourceDirectory(source);
    const sourceInspection = inspectPackage(canonicalSource);
    const name = options.name === undefined ? sourceInspection.name : assertCanonicalName(options.name);
    if (name !== sourceInspection.name) {
      throw new Error(`Agent Skill manifest name ${sourceInspection.name} does not match requested name ${name}`);
    }

    this.#ensureRoot();
    const agentRoot = join(this.#dataDir, "agents", id);
    const skillsRoot = join(agentRoot, "skills");
    const metadataRoot = join(agentRoot, "skill-metadata");
    const snapshotsRoot = join(agentRoot, "skill-snapshots");
    const stagingRoot = join(agentRoot, ".skill-staging");
    for (const path of [agentRoot, skillsRoot, metadataRoot, snapshotsRoot, stagingRoot]) {
      ensureDirectory(this.#dataDir, path);
    }

    const staging = join(stagingRoot, randomUUID());
    ensureDirectory(this.#dataDir, staging);
    const stagedCatalog = join(staging, "catalog");
    const stagedSource = join(stagedCatalog, name);
    try {
      ensureDirectory(this.#dataDir, stagedCatalog);
      copyPackage(sourceInspection, stagedSource);
      const stagedInspection = inspectPackage(stagedSource);
      if (stagedInspection.name !== name) throw new Error("Agent Skill manifest changed while staging");
      validateRuntimeCatalog(stagedCatalog, name, stagedSource);

      const digestRoot = join(snapshotsRoot, stagedInspection.digest);
      ensureDirectory(this.#dataDir, digestRoot);
      const snapshot = join(digestRoot, name);
      const snapshotStat = optionalLstat(snapshot);
      if (snapshotStat === null) {
        renameSync(stagedSource, snapshot);
      } else {
        const existingSnapshot = inspectPackage(snapshot);
        if (existingSnapshot.name !== name || existingSnapshot.digest !== stagedInspection.digest) {
          throw new Error(`Agent Skill snapshot digest mismatch for ${name}`);
        }
        rmSync(stagedSource, { recursive: true, force: true });
      }
      const snapshotInspection = inspectPackage(snapshot);
      if (snapshotInspection.digest !== stagedInspection.digest) {
        throw new Error(`Agent Skill snapshot digest mismatch for ${name}`);
      }
      return {
        name,
        digest: stagedInspection.digest,
        description: stagedInspection.description,
        source: canonicalSource,
      };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  installPrepared(
    agentId: string,
    prepared: AgentSkillPreparedInstall,
    options: {
      force?: boolean | undefined;
      replay?: boolean | undefined;
      source?: string | undefined;
    } = {},
  ): AgentSkillPackage {
    const id = idSchema.parse(agentId).toLowerCase();
    const name = assertCanonicalName(prepared.name);
    const digest = agentSkillRefSchema.shape.digest.parse(prepared.digest);
    const source = options.source ?? prepared.source;
    if (typeof source !== "string" || source.trim() === "" || source.includes("\0")) {
      throw new Error("Agent Skill source description is required");
    }
    const agentRoot = join(this.#dataDir, "agents", id);
    const skillsRoot = join(agentRoot, "skills");
    const metadataRoot = join(agentRoot, "skill-metadata");
    const snapshotsRoot = join(agentRoot, "skill-snapshots");
    const stagingRoot = join(agentRoot, ".skill-staging");
    for (const path of [agentRoot, skillsRoot, metadataRoot, snapshotsRoot, stagingRoot]) {
      ensureDirectory(this.#dataDir, path);
    }
    const snapshot = join(snapshotsRoot, digest, name);
    const snapshotInspection = inspectPackage(snapshot);
    if (snapshotInspection.name !== name || snapshotInspection.digest !== digest ||
      snapshotInspection.description !== prepared.description) {
      throw new Error(`Agent Skill prepared snapshot mismatch for ${name}`);
    }
    validateRuntimeCatalog(join(snapshotsRoot, digest), name, snapshot);

    const current = join(skillsRoot, name);
    const currentStat = optionalLstat(current);
    if (currentStat !== null) {
      const currentInspection = inspectPackage(current);
      const replayOfPublishedDigest = options.replay === true && currentInspection.digest === digest;
      if (options.force !== true && !replayOfPublishedDigest) {
        throw new Error(`Agent Skill ${name} is already installed; pass force to replace it`);
      }
    }
    const metadata = join(metadataRoot, `${name}.json`);
    if (optionalLstat(metadata) !== null) assertSafeExisting(metadata, "file");

    const staging = join(stagingRoot, randomUUID());
    ensureDirectory(this.#dataDir, staging);
    const stagedCurrent = join(staging, "current");
    const stagedMetadata = join(staging, "metadata.json");
    const backupCurrent = join(staging, "previous-current");
    const backupMetadata = join(staging, "previous-metadata.json");
    let publishedCurrent = false;
    let backedUpCurrent = false;
    let publishedMetadata = false;
    let backedUpMetadata = false;
    try {
      copyPackage(snapshotInspection, stagedCurrent);
      const currentInspection = inspectPackage(stagedCurrent);
      if (currentInspection.digest !== digest) {
        throw new Error(`Agent Skill staged digest mismatch for ${name}`);
      }
      const metadataValue: PackageMetadata = { schemaVersion: 1, digest, source };
      writeFileSync(stagedMetadata, `${JSON.stringify(metadataValue)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      if (currentStat !== null) {
        renameSync(current, backupCurrent);
        backedUpCurrent = true;
      }
      renameSync(stagedCurrent, current);
      publishedCurrent = true;
      if (optionalLstat(metadata) !== null) {
        renameSync(metadata, backupMetadata);
        backedUpMetadata = true;
      }
      renameSync(stagedMetadata, metadata);
      publishedMetadata = true;
      if (backedUpCurrent) rmSync(backupCurrent, { recursive: true, force: true });
      if (backedUpMetadata) rmSync(backupMetadata, { force: true });
      return { name, digest, description: prepared.description, path: current, source };
    } catch (error) {
      if (publishedMetadata) rmSync(metadata, { force: true });
      if (backedUpMetadata && optionalLstat(backupMetadata) !== null) renameSync(backupMetadata, metadata);
      if (publishedCurrent) rmSync(current, { recursive: true, force: true });
      if (backedUpCurrent && optionalLstat(backupCurrent) !== null) renameSync(backupCurrent, current);
      throw error;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  remove(agentId: string, name: string, selected: readonly AgentSkillRef[] = []): void {
    const id = idSchema.parse(agentId).toLowerCase();
    const canonicalName = assertCanonicalName(name);
    const selectedRefs = agentSkillsSchema.parse([...selected]);
    if (selectedRefs.some((ref) => ref.name === canonicalName)) {
      throw new Error(`Agent Skill ${canonicalName} is currently selected`);
    }
    const agentRoot = join(this.#dataDir, "agents", id);
    const current = join(agentRoot, "skills", canonicalName);
    const metadata = join(agentRoot, "skill-metadata", `${canonicalName}.json`);
    if (optionalLstat(current) === null) throw new Error(`Agent Skill ${canonicalName} is not installed`);
    assertSafeExisting(current, "directory");
    if (optionalLstat(metadata) !== null) assertSafeExisting(metadata, "file");
    rmSync(current, { recursive: true });
    rmSync(metadata, { force: true });
  }

  select(agentId: string, names: readonly string[]): AgentSkillRef[] {
    idSchema.parse(agentId);
    const canonicalNames = names.map(assertCanonicalName);
    if (new Set(canonicalNames).size !== canonicalNames.length) {
      throw new Error("Agent Skill selection contains duplicate names");
    }
    const installed = new Map(this.list(agentId).map((item) => [item.name, item]));
    const selected = canonicalNames.map((name) => {
      const found = installed.get(name);
      if (found === undefined) throw new Error(`Agent Skill ${name} is missing`);
      return { name: found.name, digest: found.digest };
    });
    this.scope(agentId, selected);
    return selected;
  }

  scope(
    agentId: string,
    refs: readonly AgentSkillRef[],
  ): { schema_version: "flyclaw.runtime.skill-scope.v1"; roots: string[] } {
    const id = idSchema.parse(agentId).toLowerCase();
    const selected = agentSkillsSchema.parse([...refs]);
    const roots: string[] = [];
    const expectedRuntimeSkills: Array<{ name: string; path: string }> = [];
    for (const ref of selected) {
      const digestRoot = join(this.#dataDir, "agents", id, "skill-snapshots", ref.digest);
      const snapshot = join(digestRoot, ref.name);
      if (optionalLstat(snapshot) === null) {
        throw new Error(`Agent Skill snapshot is missing for ${ref.name}@${ref.digest}`);
      }
      const inspection = inspectPackage(snapshot);
      if (inspection.name !== ref.name || inspection.digest !== ref.digest) {
        throw new Error(`Agent Skill snapshot digest mismatch for ${ref.name}`);
      }
      expectedRuntimeSkills.push({ name: ref.name, path: snapshot });
      if (!roots.includes(digestRoot)) roots.push(digestRoot);
    }
    validateRuntimeScope(roots, expectedRuntimeSkills);
    return { schema_version: "flyclaw.runtime.skill-scope.v1", roots };
  }

  #ensureRoot(): void {
    const stat = optionalLstat(this.#dataDir);
    if (stat === null) mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    assertSafeExisting(this.#dataDir, "directory");
    ensureDirectory(this.#dataDir, join(this.#dataDir, "agents"));
  }
}
