import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  utimesSync,
  readSync,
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
import { builtinSkillIndex } from "./host-skills.ts";
import {
  assertOverrideAcknowledged, composeSkillAccess, SkillAccessDeclarationError, declaredSkillAccess, detectSkillAccess, isSkillAccessLevel,
  type SkillAccess, type SkillAccessCheckInput, type SkillAccessCheckOptions, type SkillAccessLevel, type SkillStoredAccess,
} from "./skill-access.ts";

export const MAX_FILES = 1024;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const MAX_DEPTH = 32;
const RESERVED_BUILTIN_NAMES = new Set(builtinSkillIndex().map(skill => skill.name));

export type AgentSkillPackage = AgentSkillRef & {
  description: string;
  path: string;
  source: string;
  /** Declared / detected / override and the effective level; `level` is `access.effective`. */
  access: SkillAccess;
  level: SkillAccessLevel;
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
  size: number;
}

export interface AgentSkillInspection {
  /** The package author's optional, explicitly public instructions. */
  publicGuidance?: string;
  name: string;
  description: string;
  digest: string;
  source: string;
  totalBytes: number;
  /** Declaration plus static-check result (no override: that belongs to an installed copy). */
  access: SkillStoredAccess;
}

export interface AgentSkillInspectionOptions extends SkillAccessCheckOptions {
  maxTotalBytes?: number | undefined;
  maxDepth?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Server-side authorization, rechecked before every resource access. Never cached. */
  validatePath?: ((path: string) => void) | undefined;
  /** Reserve BEFORE reading an entry; release the reservation only on EOF. */
  reserveEntry?: (() => (() => void)) | undefined;
}

export type AgentSkillInspectionErrorCode =
  | "invalid" | "denied" | "unreadable" | "changed"
  | "byte-limit" | "entry-limit" | "depth-limit" | "cancelled";

export class AgentSkillInspectionError extends Error {
  constructor(readonly code: AgentSkillInspectionErrorCode, readonly inspectedBytes: number, readonly detail?: string) {
    super({
      invalid: "Invalid SKILL.md manifest or package resources",
      denied: "Skill package path is not allowed",
      unreadable: "Skill package is unreadable",
      changed: "Skill source changed during inspection",
      "byte-limit": "Skill inspection byte budget exceeded",
      "entry-limit": "Skill inspection entry limit exceeded",
      "depth-limit": "Skill inspection depth limit exceeded",
      cancelled: "Skill inspection cancelled",
    }[code]);
    this.name = "AgentSkillInspectionError";
  }
}

function inspectionErrorCode(error: unknown): AgentSkillInspectionErrorCode {
  if (error instanceof AgentSkillInspectionError) return error.code;
  const code = (error as { code?: string } | null)?.code;
  if (code === "denied" || code === "unreadable" || code === "changed") return code;
  if (["missing", "EACCES", "EPERM", "EIO", "ENOENT", "ENOTDIR"].includes(code ?? "")) return "unreadable";
  if (code === "ELOOP") return "denied";
  return "invalid";
}

function sameInspectionIdentity(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function readOnlyStat(path: string): Stats {
  // Reject ambiguous separators before canonicalization: Bun's realpath and
  // lstat do not agree on literal backslash filenames on every platform.
  if (path.includes("\\") || path.includes("\0")) throw new AgentSkillInspectionError("invalid", 0);
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || realpathSync(path) !== resolve(path)) {
    throw new AgentSkillInspectionError("denied", 0);
  }
  return stat;
}

interface PackageInspection {
  name: string;
  description: string;
  declared: SkillAccessLevel | null;
  digest: string;
  files: PackageFile[];
  totalBytes: number;
  accessInput: SkillAccessCheckInput;
}

interface PackageMetadata {
  schemaVersion: 1;
  digest: string;
  source: string;
  access?: SkillStoredAccess | undefined;
}

const MAX_REFERENCE_TEXT_BYTES = 256 * 1024;
const MAX_REFERENCE_TEXTS = 64;

function storedAccessOf(inspection: PackageInspection, options: SkillAccessCheckOptions | undefined): SkillStoredAccess {
  return { declared: inspection.declared, detected: detectSkillAccess(inspection.accessInput, options) };
}

interface AccessOverrideRecord { level: SkillAccessLevel; at: number }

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

export function canonicalDataDirectory(value: string): string {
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

function assertUserSkillName(name: string): string {
  const canonical = assertCanonicalName(name);
  if (RESERVED_BUILTIN_NAMES.has(canonical)) {
    throw new Error(`Agent Skill ${canonical} uses a reserved builtin name`);
  }
  return canonical;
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

function parseManifest(content: string): {
  name: string; description: string; declared: SkillAccessLevel | null; frontmatter: Record<string, unknown>; body: string;
} {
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
  const declared = declaredSkillAccess(record);
  return { name, description, declared, frontmatter: record, body: lines.slice(end + 1).join("\n") };
}

// One validator and digest recipe: store callers drain synchronously; read-only
// callers yield between steps and impose request-wide authorization/budgets.
// Identity pins and O_NOFOLLOW handles detect observed changes, not an atomic
// filesystem snapshot or protection from arbitrary ancestor-swap/ABA races.
function* inspectPackageSteps(
  directory: string,
  options?: AgentSkillInspectionOptions,
): Generator<void, PackageInspection> {
  const files: PackageFile[] = [];
  let totalBytes = 0;
  let declaredBytes = 0;
  let entries = 0;
  const pins = new Map<string, Stats>();
  const pin = (path: string): Stats => {
    const stat = readOnlyStat(path);
    const previous = pins.get(path);
    if (previous && !sameInspectionIdentity(previous, stat)) throw new AgentSkillInspectionError("changed", totalBytes);
    pins.set(path, stat);
    return stat;
  };
  const check = (path: string): void => {
    if (options?.signal?.aborted) throw new AgentSkillInspectionError("cancelled", totalBytes);
    options?.validatePath?.(path);
    if (options !== undefined) {
      if (!pin(directory).isDirectory()) throw new AgentSkillInspectionError("changed", totalBytes);
      let current = path;
      for (;;) {
        pin(current);
        if (current === directory) break;
        const parent = dirname(current);
        assertInside(directory, parent);
        current = parent;
      }
    }
  };
  function* list(current: string): Generator<void, string[]> {
    check(current);
    assertSafeExisting(current, "directory");
    if (options === undefined) return readdirSync(current).sort((a, b) => a.localeCompare(b, "en"));
    const names: string[] = [];
    const directoryHandle = opendirSync(current, { bufferSize: 1 });
    try {
      check(current);
      for (;;) {
        yield;
        check(current);
        if (entries >= MAX_FILES * 2) throw new AgentSkillInspectionError("entry-limit", totalBytes);
        const release = options.reserveEntry?.();
        const entry = directoryHandle.readSync();
        check(current); // Never use a name from a mismatched directory listing.
        if (entry === null) { release?.(); break; }
        entries++;
        check(join(current, entry.name));
        names.push(entry.name);
      }
    } finally { directoryHandle.closeSync(); }
    return names.sort((a, b) => a.localeCompare(b, "en"));
  }
  function* walk(current: string, prefix: string, depth: number): Generator<void, void> {
    if (depth > (options?.maxDepth ?? MAX_DEPTH)) {
      if (options !== undefined) throw new AgentSkillInspectionError("depth-limit", totalBytes);
      throw new Error(`Agent Skill package depth exceeds ${MAX_DEPTH}`);
    }
    for (const name of yield* list(current)) {
      yield;
      const absolute = join(current, name);
      const path = prefix === "" ? name : `${prefix}/${name}`;
      check(absolute);
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`Agent Skill package contains a symbolic link: ${path}`);
      if (stat.isDirectory()) {
        yield* walk(absolute, path, depth + 1);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Agent Skill package contains a special file: ${path}`);
      if (stat.size > MAX_FILE_BYTES) throw new Error(`Agent Skill file is too large: ${path}`);
      declaredBytes += stat.size;
      if (declaredBytes > MAX_TOTAL_BYTES) throw new Error("Agent Skill package total size is too large");
      files.push({ absolute, relative: path, mode: stat.mode & 0o777, size: stat.size });
      if (files.length > MAX_FILES) throw new Error("Agent Skill package contains too many files");
    }
  }
  function* read(file: PackageFile): Generator<void, Buffer> {
    check(file.absolute);
    if (options === undefined) {
      const content = readFileSync(file.absolute);
      totalBytes += content.byteLength;
      return content;
    }
    const before = assertSafeExisting(file.absolute, "file");
    const fd = openSync(file.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const verifyHandle = (): Stats => {
        check(file.absolute);
        const stat = fstatSync(fd);
        if (!stat.isFile() || !sameInspectionIdentity(before, stat) ||
          !sameInspectionIdentity(stat, readOnlyStat(file.absolute))) {
          throw new AgentSkillInspectionError("changed", totalBytes);
        }
        return stat;
      };
      const stat = verifyHandle();
      if ((stat.mode & 0o111) !== (file.mode & 0o111) || stat.size > MAX_FILE_BYTES) {
        throw new AgentSkillInspectionError("changed", totalBytes);
      }
      if (totalBytes + stat.size > (options.maxTotalBytes ?? MAX_TOTAL_BYTES)) {
        throw new AgentSkillInspectionError("byte-limit", totalBytes);
      }
      const content = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < content.length) {
        yield;
        verifyHandle();
        const count = readSync(fd, content, offset, Math.min(256 * 1024, content.length - offset), offset);
        totalBytes += count;
        offset += count;
        verifyHandle();
        if (count === 0) throw new AgentSkillInspectionError("changed", totalBytes);
      }
      verifyHandle();
      return content;
    } finally { closeSync(fd); }
  }
  try {
    check(directory);
    assertSafeExisting(directory, "directory");
    yield* walk(directory, "", 0);
    files.sort((a, b) => a.relative.localeCompare(b.relative, "en"));
    const manifestFile = files.find((file) => file.relative === "SKILL.md");
    if (manifestFile === undefined) throw new Error("Agent Skill package must contain SKILL.md");
    const manifestContent = yield* read(manifestFile);
    const manifestText = manifestContent.toString("utf8");
    const manifest = parseManifest(manifestText);
    if (options !== undefined) {
      assertUserSkillName(manifest.name);
      // Pure Runtime preflight over caller-observed input: no sibling discovery,
      // filesystem rereads, or unaccounted inspection work.
      const runtime = skillSystem.validateSkillPackageInput({
        manifest: manifestText,
        directoryName: manifest.name,
        resources: files.map(file => ({ relativePath: file.relative, size: file.size })),
      });
      // Agent names are already canonical lowercase kebab-case; Runtime's
      // normalization of this restricted alphabet changes only hyphens to dots.
      if (runtime.skill_id !== manifest.name.replaceAll("-", ".")) {
        throw new AgentSkillInspectionError("invalid", totalBytes);
      }
    }
    const digest = createHash("sha256");
    const referenceTexts: string[] = [];
    for (const file of files) {
      const content = file === manifestFile ? manifestContent : yield* read(file);
      if (file !== manifestFile && referenceTexts.length < MAX_REFERENCE_TEXTS && /^references\/.+\.md$/iu.test(file.relative) &&
        content.byteLength <= MAX_REFERENCE_TEXT_BYTES) referenceTexts.push(content.toString("utf8"));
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
    if (options !== undefined) {
      for (const path of pins.keys()) { yield; check(path); }
    }
    check(directory);
    const { frontmatter, body, ...identity } = manifest;
    return {
      ...identity, digest: digest.digest("hex"), files, totalBytes,
      accessInput: {
        frontmatter, body, referenceTexts,
        hasScriptsDir: files.some((file) => file.relative.startsWith("scripts/")),
        execFiles: files.filter((file) => (file.mode & 0o111) !== 0).map((file) => file.relative),
      },
    };
  } catch (error) {
    if (options === undefined) throw error;
    throw new AgentSkillInspectionError(inspectionErrorCode(error), totalBytes,
      error instanceof SkillAccessDeclarationError ? error.message : undefined);
  }
}

function inspectPackage(directory: string): PackageInspection {
  const steps = inspectPackageSteps(directory);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Read and hash a source only. Does not instantiate a store or create snapshots. */
export async function inspectAgentSkillPackage(
  source: string,
  options: AgentSkillInspectionOptions = {},
): Promise<AgentSkillInspection> {
  const limit = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const depth = options.maxDepth ?? MAX_DEPTH;
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_TOTAL_BYTES ||
    !Number.isSafeInteger(depth) || depth < 0 || depth > MAX_DEPTH) {
    throw new Error("Invalid Skill inspection limit");
  }
  let directory: string;
  try {
    if (options.signal?.aborted) throw new AgentSkillInspectionError("cancelled", 0);
    const requested = resolve(source);
    const stat = readOnlyStat(requested);
    assertSafeExisting(requested, stat.isDirectory() ? "directory" : "file");
    directory = sourceDirectory(requested);
  } catch (error) {
    throw new AgentSkillInspectionError(inspectionErrorCode(error), 0);
  }
  const steps = inspectPackageSteps(directory, options);
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) {
        const { name, description, digest, totalBytes } = step.value;
        const metadata = step.value.accessInput.frontmatter.metadata;
        const publicGuidance = typeof metadata === "object" && metadata !== null && "voxloom-public-guidance" in metadata
          ? metadata["voxloom-public-guidance"] : undefined;
        return { name, description, digest, source: directory, totalBytes, access: storedAccessOf(step.value, options),
          ...(typeof publicGuidance === "string" && publicGuidance.trim() && publicGuidance.length <= 2_048 ? { publicGuidance } : {}) };
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  } finally { steps.return(undefined as never); }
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
  return { schemaVersion: 1, digest, source: record.source, access: storedAccessFromJson(record.access) };
}

function storedAccessFromJson(value: unknown): SkillStoredAccess | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { declared?: unknown; detected?: { level?: unknown; evidence?: unknown } | null };
  const detected = raw.detected;
  if (detected === null || typeof detected !== "object" || !isSkillAccessLevel(detected.level) || !Array.isArray(detected.evidence) ||
    !detected.evidence.every((line) => typeof line === "string")) return undefined;
  if (raw.declared !== null && !isSkillAccessLevel(raw.declared)) return undefined;
  return { declared: raw.declared, detected: { level: detected.level, evidence: [...detected.evidence] } };
}

function readOverride(path: string): AccessOverrideRecord | null {
  if (optionalLstat(path) === null) return null;
  const stat = assertSafeExisting(path, "file");
  if (stat.size > 4096) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { level?: unknown; at?: unknown };
    return isSkillAccessLevel(parsed.level) ? { level: parsed.level, at: typeof parsed.at === "number" ? parsed.at : 0 } : null;
  } catch { return null; }
}

/** Directory layout of one skill collection. `boundary` is the trusted ancestor every component is verified from. */
export interface SkillStoreLayout {
  boundary: string;
  root: string;
  skills: string;
  metadata: string;
  snapshots: string;
  staging: string;
  /** Runs before a stage creates directories (for example creating the boundary itself). */
  prepare?: (() => void) | undefined;
}

/** Generic store over one skill collection directory; AgentSkillStore and SkillLibrary are thin layouts of it. */
export class SkillStore {
  readonly #layout: SkillStoreLayout;
  readonly #check: SkillAccessCheckOptions;

  constructor(layout: SkillStoreLayout, check: SkillAccessCheckOptions = {}) {
    this.#layout = layout;
    this.#check = check;
  }

  list(): AgentSkillPackage[] {
    const { skills: skillsRoot, metadata: metadataRoot } = this.#layout;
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
      let stored = metadata.access;
      if (stored === undefined) {
        // Packages installed before access levels: compute once, keep the metadata file's mtime (it is the install time).
        stored = storedAccessOf(inspection, this.#check);
        this.#persistAccess(name, metadata, stored);
      }
      const access = composeSkillAccess(stored, readOverride(join(metadataRoot, `${name}.override.json`)));
      packages.push({
        name,
        digest: inspection.digest,
        description: inspection.description,
        path,
        source: metadata.source,
        access,
        level: access.effective,
      });
    }
    return packages;
  }

  #persistAccess(name: string, metadata: PackageMetadata, access: SkillStoredAccess): void {
    const path = join(this.#layout.metadata, `${name}.json`);
    try {
      const before = lstatSync(path);
      const temporary = join(this.#layout.metadata, `.${name}.${randomUUID()}.tmp`);
      writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, digest: metadata.digest, source: metadata.source, access })}\n`, { flag: "wx", mode: 0o600 });
      utimesSync(temporary, before.atime, before.mtime);
      renameSync(temporary, path);
    } catch { /* best effort: it is recomputed on the next list */ }
  }

  /**
   * Sets or clears (`null`) the user's level override. Raising needs nothing; lowering below what the declaration and
   * the check agree on needs `skill_level:<name>` in `acknowledged`. Stored apart from the package metadata so
   * reinstalling or updating the skill keeps it.
   */
  setAccessOverride(name: string, level: SkillAccessLevel | null, options: { acknowledged?: readonly string[] | undefined } = {}): AgentSkillPackage {
    const canonical = assertCanonicalName(name);
    const current = this.list().find((item) => item.name === canonical);
    if (current === undefined) throw new Error(`Agent Skill ${canonical} is not installed`);
    assertOverrideAcknowledged(canonical, current.access, level, options.acknowledged);
    const path = join(this.#layout.metadata, `${canonical}.override.json`);
    if (optionalLstat(path) !== null) assertSafeExisting(path, "file");
    if (level === null) rmSync(path, { force: true });
    else {
      const temporary = join(this.#layout.metadata, `.${canonical}.${randomUUID()}.tmp`);
      writeFileSync(temporary, `${JSON.stringify({ level, at: Date.now() })}\n`, { flag: "wx", mode: 0o600 });
      renameSync(temporary, path);
    }
    return this.list().find((item) => item.name === canonical)!;
  }

  install(
    source: string,
    options: { name?: string | undefined; force?: boolean | undefined; recordedSource?: string | undefined } = {},
  ): AgentSkillPackage {
    const prepared = this.stage(source, { name: options.name });
    return this.installPrepared(prepared, {
      force: options.force,
      ...(options.recordedSource === undefined ? {} : { source: options.recordedSource }),
    });
  }

  stage(
    source: string,
    options: { name?: string | undefined } = {},
  ): AgentSkillPreparedInstall {
    const { boundary, snapshots: snapshotsRoot, staging: stagingRoot } = this.#layout;
    const canonicalSource = sourceDirectory(source);
    const sourceInspection = inspectPackage(canonicalSource);
    const name = assertUserSkillName(options.name ?? sourceInspection.name);
    if (name !== sourceInspection.name) {
      throw new Error(`Agent Skill manifest name ${sourceInspection.name} does not match requested name ${name}`);
    }

    this.#layout.prepare?.();
    for (const path of this.#ownedDirectories()) ensureDirectory(boundary, path);

    const staging = join(stagingRoot, randomUUID());
    ensureDirectory(boundary, staging);
    const stagedCatalog = join(staging, "catalog");
    const stagedSource = join(stagedCatalog, name);
    try {
      ensureDirectory(boundary, stagedCatalog);
      copyPackage(sourceInspection, stagedSource);
      const stagedInspection = inspectPackage(stagedSource);
      if (stagedInspection.name !== name) throw new Error("Agent Skill manifest changed while staging");
      validateRuntimeCatalog(stagedCatalog, name, stagedSource);

      const digestRoot = join(snapshotsRoot, stagedInspection.digest);
      ensureDirectory(boundary, digestRoot);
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
    prepared: AgentSkillPreparedInstall,
    options: {
      force?: boolean | undefined;
      replay?: boolean | undefined;
      source?: string | undefined;
    } = {},
  ): AgentSkillPackage {
    const { boundary, skills: skillsRoot, metadata: metadataRoot, snapshots: snapshotsRoot, staging: stagingRoot } = this.#layout;
    const name = assertUserSkillName(prepared.name);
    const digest = agentSkillRefSchema.shape.digest.parse(prepared.digest);
    const source = options.source ?? prepared.source;
    if (typeof source !== "string" || source.trim() === "" || source.includes("\0")) {
      throw new Error("Agent Skill source description is required");
    }
    for (const path of this.#ownedDirectories()) ensureDirectory(boundary, path);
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
    ensureDirectory(boundary, staging);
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
      const metadataValue: PackageMetadata = { schemaVersion: 1, digest, source, access: storedAccessOf(snapshotInspection, this.#check) };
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
      const access = composeSkillAccess(metadataValue.access!, readOverride(join(metadataRoot, `${name}.override.json`)));
      return { name, digest, description: prepared.description, path: current, source, access, level: access.effective };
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

  remove(name: string, selected: readonly AgentSkillRef[] = []): void {
    const canonicalName = assertCanonicalName(name);
    const selectedRefs = agentSkillsSchema.parse([...selected]);
    if (selectedRefs.some((ref) => ref.name === canonicalName)) {
      throw new Error(`Agent Skill ${canonicalName} is currently selected`);
    }
    const current = join(this.#layout.skills, canonicalName);
    const metadata = join(this.#layout.metadata, `${canonicalName}.json`);
    if (optionalLstat(current) === null) throw new Error(`Agent Skill ${canonicalName} is not installed`);
    assertSafeExisting(current, "directory");
    if (optionalLstat(metadata) !== null) assertSafeExisting(metadata, "file");
    rmSync(current, { recursive: true });
    rmSync(metadata, { force: true });
    rmSync(join(this.#layout.metadata, `${canonicalName}.override.json`), { force: true });
  }

  select(names: readonly string[]): AgentSkillRef[] {
    const canonicalNames = names.map(assertUserSkillName);
    if (new Set(canonicalNames).size !== canonicalNames.length) {
      throw new Error("Agent Skill selection contains duplicate names");
    }
    const installed = new Map(this.list().map((item) => [item.name, item]));
    const selected = canonicalNames.map((name) => {
      const found = installed.get(name);
      if (found === undefined) throw new Error(`Agent Skill ${name} is missing`);
      return { name: found.name, digest: found.digest };
    });
    this.scope(selected);
    return selected;
  }

  scope(
    refs: readonly AgentSkillRef[],
  ): { schema_version: "flyclaw.runtime.skill-scope.v1"; roots: string[] } {
    const selected = agentSkillsSchema.parse([...refs]);
    for (const ref of selected) assertUserSkillName(ref.name);
    const roots: string[] = [];
    const expectedRuntimeSkills: Array<{ name: string; path: string }> = [];
    for (const ref of selected) {
      const digestRoot = join(this.#layout.snapshots, ref.digest);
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

  #ownedDirectories(): string[] {
    const l = this.#layout;
    return [l.root, l.skills, l.metadata, l.snapshots, l.staging];
  }
}

export class AgentSkillStore {
  readonly #dataDir: string;
  readonly #check: SkillAccessCheckOptions;

  constructor(dataDir: string, check: SkillAccessCheckOptions = {}) {
    this.#dataDir = canonicalDataDirectory(dataDir);
    this.#check = check;
  }

  #store(agentId: string): SkillStore {
    const id = idSchema.parse(agentId).toLowerCase();
    const root = join(this.#dataDir, "agents", id);
    return new SkillStore({
      boundary: this.#dataDir,
      root,
      skills: join(root, "skills"),
      metadata: join(root, "skill-metadata"),
      snapshots: join(root, "skill-snapshots"),
      staging: join(root, ".skill-staging"),
      prepare: () => this.#ensureRoot(),
    }, this.#check);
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
    return this.#store(agentId).list();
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
    return this.#store(agentId).stage(source, options);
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
    return this.#store(agentId).installPrepared(prepared, options);
  }

  remove(agentId: string, name: string, selected: readonly AgentSkillRef[] = []): void {
    this.#store(agentId).remove(name, selected);
  }

  setAccessOverride(
    agentId: string, name: string, level: SkillAccessLevel | null, options: { acknowledged?: readonly string[] | undefined } = {},
  ): AgentSkillPackage {
    return this.#store(agentId).setAccessOverride(name, level, options);
  }

  select(agentId: string, names: readonly string[]): AgentSkillRef[] {
    return this.#store(agentId).select(names);
  }

  scope(
    agentId: string,
    refs: readonly AgentSkillRef[],
  ): { schema_version: "flyclaw.runtime.skill-scope.v1"; roots: string[] } {
    return this.#store(agentId).scope(refs);
  }

  #ensureRoot(): void {
    const stat = optionalLstat(this.#dataDir);
    if (stat === null) mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    assertSafeExisting(this.#dataDir, "directory");
    ensureDirectory(this.#dataDir, join(this.#dataDir, "agents"));
  }
}
