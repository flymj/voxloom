/**
 * The account's skill library from a conversation (`install_library_skill`, `remove_library_skill`). Every Agent of the account
 * sees the library, so an install is proposed first: the proposal lists the skills a source holds with their access levels and
 * content digests, and the approved call installs exactly those digests or nothing (`LibraryChangedError`). The source is
 * resolved again on approval, so nothing is kept between the two steps.
 *
 * A source is a Git/archive/SKILL.md link (resolved by the same code as the Console's link import) or a skill already installed
 * on one of the account's Agents (for example one the Agent installed for itself from its workspace with host_skills.install).
 */
import { randomUUID } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import { effectiveSkillSourceHosts } from "../config/skill-source-hosts.ts";
import { baselineLevel, type SkillAccessLevel } from "./skill-access.ts";
import { AgentSkillStore, inspectAgentSkillPackage } from "./agent-skill-store.ts";
import { createAgentSkillSourceResolver } from "./agent-skill-source.ts";
import { builtinSkillIndex } from "./host-skills.ts";
import { collectionPackages, recordProvenance, resolveLibraryLink } from "./skill-library-import.ts";
import { SkillProvenance } from "./skill-library-provenance.ts";
import { SkillLibrary, SkillLibraryError, type SkillLibraryEntry } from "./skill-library.ts";

/** One skill a source holds, as the owner is shown it. Never a path. */
export interface LibraryCandidate {
  name: string; description: string; digest: string; level: SkillAccessLevel;
  /** The library already holds a skill of this name (installing replaces it, and needs `force`). */
  replaces: boolean;
}
export interface LibraryLinkArgs { source: string; ref?: string | undefined; subdirectory?: string | undefined }

/** The source no longer holds what the owner approved (a skill changed, vanished or appeared). Nothing was installed. */
export class LibraryChangedError extends Error {
  constructor() { super("The skill source changed after it was shown to the owner."); this.name = "LibraryChangedError"; }
}

/** At most this many skills from one link in one proposal; a larger collection is narrowed with `subdirectory`. */
export const LIBRARY_LINK_MAX_SKILLS = 16;

const resolverFor = (paths: VoxLoomPaths) => createAgentSkillSourceResolver(paths, { allowCollection: true, allowedHosts: () => effectiveSkillSourceHosts(paths) });

async function inspectAll(root: string, library: SkillLibrary): Promise<Array<LibraryCandidate & { dir: string }>> {
  const builtin = new Set(builtinSkillIndex().map(skill => skill.name));
  const existing = new Set(library.list().map(entry => entry.name));
  const found: Array<LibraryCandidate & { dir: string }> = [];
  for (const dir of collectionPackages(root)) {
    const inspected = await inspectAgentSkillPackage(dir);
    if (builtin.has(inspected.name)) throw new SkillLibraryError("skill_invalid", `The name ${inspected.name} is reserved for a built-in skill.`);
    if (found.some(item => item.name === inspected.name)) throw new SkillLibraryError("skill_invalid", `The source holds two skills named ${inspected.name}.`);
    found.push({ dir, name: inspected.name, description: inspected.description.slice(0, 500), digest: inspected.digest, level: baselineLevel(inspected.access), replaces: existing.has(inspected.name) });
    if (found.length > LIBRARY_LINK_MAX_SKILLS) throw new SkillLibraryError("skill_invalid", `The source holds more than ${LIBRARY_LINK_MAX_SKILLS} skills; name one with subdirectory.`);
  }
  if (found.length === 0) throw new SkillLibraryError("skill_invalid", "The source holds no SKILL.md.");
  return found;
}

const view = ({ dir: _dir, ...candidate }: LibraryCandidate & { dir: string }): LibraryCandidate => candidate;

/** What a link would install, without installing anything. */
export async function previewLibraryLink(paths: VoxLoomPaths, args: LibraryLinkArgs, signal: AbortSignal): Promise<LibraryCandidate[]> {
  const library = SkillLibrary.open(paths.root);
  const link = await resolveLibraryLink(resolverFor(paths), args, { signal });
  try { return (await inspectAll(link.resolved.path, library)).map(view); } finally { await link.resolved.cleanup?.(); }
}

/** Installs exactly the approved skills (`expect`: name -> digest) from the link, or nothing. */
export async function installLibraryLink(paths: VoxLoomPaths, args: LibraryLinkArgs, expect: Readonly<Record<string, string>>, options: { force: boolean; actor: string; signal: AbortSignal }): Promise<SkillLibraryEntry[]> {
  const library = SkillLibrary.open(paths.root);
  const link = await resolveLibraryLink(resolverFor(paths), args, { signal: options.signal });
  // The resolver's checkout may sit in service state the library will not read in place: install from the library's own staging copy.
  const staging = join(library.root, ".staging", `link-${randomUUID()}`);
  try {
    mkdirSync(join(library.root, ".staging"), { recursive: true, mode: 0o700 });
    cpSync(link.resolved.path, staging, { recursive: true, verbatimSymlinks: true });
    const found = await inspectAll(staging, library);
    const names = Object.keys(expect);
    if (found.length !== names.length || found.some(item => expect[item.name] !== item.digest)) throw new LibraryChangedError();
    const installed: SkillLibraryEntry[] = [];
    for (const item of found) {
      options.signal.throwIfAborted();
      const entry = library.install({ kind: "path", path: item.dir }, { force: options.force, actor: options.actor, origin: link.origin });
      try { recordProvenance(library, entry, relative(staging, item.dir) || ".", { input: link.input, provenance: link.resolved.provenance }); } catch { /* provenance is advisory (update checks) */ }
      installed.push(entry);
    }
    return installed;
  } finally { rmSync(staging, { recursive: true, force: true }); await link.resolved.cleanup?.(); }
}

const agentSkillDir = (paths: VoxLoomPaths, agentId: string, name: string): string => join(new AgentSkillStore(paths.root).locations(agentId).skillsDir, name);

/** One skill installed on an owned Agent, as it would enter the library. */
export async function previewAgentSkill(paths: VoxLoomPaths, agentId: string, name: string): Promise<LibraryCandidate> {
  const library = SkillLibrary.open(paths.root);
  const installed = new AgentSkillStore(paths.root).list(agentId).find(item => item.name === name);
  if (installed === undefined) throw new SkillLibraryError("skill_not_found", `The Agent has no installed skill named ${name}.`);
  const [found] = await inspectAll(agentSkillDir(paths, agentId, name), library);
  return view(found!);
}

/**
 * Copies an Agent's installed skill into the library when it still has the approved digest. The Agent's folder is private state
 * the library will not read in place, so it is copied into the library's own staging folder first.
 */
export async function installLibraryFromAgent(paths: VoxLoomPaths, agentId: string, name: string, digest: string, options: { force: boolean; actor: string }): Promise<SkillLibraryEntry> {
  const library = SkillLibrary.open(paths.root);
  const current = await previewAgentSkill(paths, agentId, name).catch((error: unknown) => { if (error instanceof SkillLibraryError && error.code === "skill_not_found") throw new LibraryChangedError(); throw error; });
  if (current.digest !== digest) throw new LibraryChangedError();
  const staging = join(library.root, ".staging", `agent-${randomUUID()}`);
  mkdirSync(join(library.root, ".staging"), { recursive: true, mode: 0o700 });
  try {
    cpSync(agentSkillDir(paths, agentId, name), join(staging, name), { recursive: true, verbatimSymlinks: true });
    const entry = library.install({ kind: "path", path: join(staging, name) }, { force: options.force, actor: options.actor, origin: `agent:${agentId}/${name}` });
    return entry;
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

export function removeLibrarySkill(paths: VoxLoomPaths, name: string, actor: string): void {
  const library = SkillLibrary.open(paths.root);
  if (!library.list().some(entry => entry.name === name)) throw new SkillLibraryError("skill_not_found", `The skill library has no skill named ${name}.`);
  library.remove(name, actor);
}

export function inspectLibrarySkill(paths: VoxLoomPaths, name: string) {
  const library = SkillLibrary.open(paths.root);
  const inspected = library.inspect(name);
  if (inspected === null) throw new SkillLibraryError("skill_not_found", `The skill library has no skill named ${name}.`);
  return inspected;
}

const LOCAL_SKILL_MAX_BYTES = 4 * 1024 * 1024;
const LOCAL_SKILL_MAX_FILES = 512;

function isInsideDir(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix));
}

function resolveHostLocalSkillDir(paths: VoxLoomPaths, rawLocalPath: string): string {
  const trimmed = rawLocalPath.trim();
  if (trimmed === "" || trimmed.length > 2048 || /[\0\r\n]/u.test(trimmed)) {
    throw new SkillLibraryError("skill_source_denied", "localPath must be a valid local directory path.");
  }
  const expanded = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  if (!isAbsolute(expanded)) {
    throw new SkillLibraryError("skill_source_denied", "localPath must be an absolute path (or start with ~/).");
  }
  const resolved = resolve(expanded);
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(resolved); } catch {
    throw new SkillLibraryError("skill_invalid", `Local skill path does not exist: ${trimmed}`);
  }
  if (stat.isSymbolicLink()) throw new SkillLibraryError("skill_source_denied", "localPath must not be a symbolic link.");
  if (!stat.isDirectory()) throw new SkillLibraryError("skill_invalid", "localPath must be a directory containing SKILL.md (or skill subdirectories).");
  const canonical = realpathSync(resolved);
  let canonicalDataRoot = paths.root;
  try { canonicalDataRoot = realpathSync(paths.root); } catch { /* paths.root may not exist in minimal tests */ }
  if (isInsideDir(canonicalDataRoot, canonical) && !isInsideDir(join(canonicalDataRoot, "projects"), canonical)) {
    throw new SkillLibraryError("skill_source_denied", "localPath cannot point inside VoxLoom internal service data.");
  }
  // Recursively verify zero nested symlinks and enforce file-count / byte limits before reading packages.
  validateLocalSkillTreeSync(canonical);
  return canonical;
}

function validateLocalSkillTreeSync(root: string): void {
  let files = 0;
  let bytes = 0;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new SkillLibraryError("skill_source_denied", "Local skill directory must not contain symbolic links.");
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        files += 1;
        bytes += st.size;
        if (files > LOCAL_SKILL_MAX_FILES || bytes > LOCAL_SKILL_MAX_BYTES) {
          throw new SkillLibraryError("skill_invalid", `Local skill folder exceeds limits (max ${LOCAL_SKILL_MAX_FILES} files / ${LOCAL_SKILL_MAX_BYTES} bytes).`);
        }
      } else {
        throw new SkillLibraryError("skill_source_denied", "Local skill directory contains an unsupported entry type.");
      }
    }
  };
  walk(root);
}

export async function previewLibraryLocalPath(
  paths: VoxLoomPaths,
  rawLocalPath: string,
): Promise<{ canonicalPath: string; candidates: LibraryCandidate[] }> {
  const canonicalPath = resolveHostLocalSkillDir(paths, rawLocalPath);
  const library = SkillLibrary.open(paths.root);
  const candidates = (await inspectAll(canonicalPath, library)).map(view);
  return { canonicalPath, candidates };
}

export async function installLibraryLocalPath(
  paths: VoxLoomPaths,
  rawLocalPath: string,
  expect: Readonly<Record<string, string>>,
  options: { force: boolean; actor: string },
): Promise<{ canonicalPath: string; entries: SkillLibraryEntry[] }> {
  const canonicalPath = resolveHostLocalSkillDir(paths, rawLocalPath);
  const library = SkillLibrary.open(paths.root);
  const staging = join(library.root, ".staging", `local-${randomUUID()}`);
  try {
    mkdirSync(join(library.root, ".staging"), { recursive: true, mode: 0o700 });
    cpSync(canonicalPath, staging, { recursive: true, dereference: false });
    const found = await inspectAll(staging, library);
    const wanted = new Set(Object.keys(expect));
    if (wanted.size === 0) throw new LibraryChangedError();
    for (const item of found) {
      if (wanted.has(item.name) && expect[item.name] !== item.digest) throw new LibraryChangedError();
    }
    for (const [name, digest] of Object.entries(expect)) {
      if (!found.some(item => item.name === name && item.digest === digest)) throw new LibraryChangedError();
    }
    const targets = found.filter(item => wanted.has(item.name));
    const entries: SkillLibraryEntry[] = [];
    const provenance = new SkillProvenance(library.root);
    for (const item of targets) {
      const entry = library.install({ kind: "path", path: item.dir }, { force: options.force, actor: options.actor, origin: `local:${canonicalPath}` });
      try {
        provenance.set(entry.name, {
          digest: entry.digest,
          path: relative(staging, item.dir) || ".",
          input: { source: `local:${canonicalPath}`, localPath: canonicalPath },
          provenance: { kind: "local", source: canonicalPath },
        });
      } catch { /* provenance is advisory */ }
      entries.push(entry);
    }
    return { canonicalPath, entries };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export interface LibraryUpdateSource {
  source?: string | undefined;
  ref?: string | undefined;
  subdirectory?: string | undefined;
  fromAgent?: { agentId: string; ref: string; displayName: string; skill: string } | undefined;
  localPath?: string | undefined;
}

export async function previewLibrarySkillUpdate(
  paths: VoxLoomPaths,
  name: string,
  input: LibraryUpdateSource,
  options: { allowLocalPath: boolean; signal: AbortSignal },
): Promise<{
  current: SkillLibraryEntry;
  candidate: LibraryCandidate;
  sourceSummary: string;
  resolved: LibraryUpdateSource;
}> {
  const library = SkillLibrary.open(paths.root);
  const current = library.list().find(item => item.name === name);
  if (current === undefined) throw new SkillLibraryError("skill_not_found", `The skill library has no skill named ${name}.`);

  let resolved: LibraryUpdateSource = input;
  const hasExplicit = input.source !== undefined || input.fromAgent !== undefined || input.localPath !== undefined;
  if (!hasExplicit) {
    const prov = new SkillProvenance(library.root).get(name, current.digest);
    if (prov === null) {
      throw new SkillLibraryError("skill_link_invalid", `Skill ${name} has no saved source provenance; specify source, fromAgent, or localPath.`);
    }
    if (prov.provenance.kind === "local" || prov.input.localPath !== undefined) {
      resolved = { localPath: prov.input.localPath ?? prov.provenance.source };
    } else {
      resolved = {
        source: prov.input.source,
        ...(prov.input.ref === undefined ? {} : { ref: prov.input.ref }),
        ...(prov.input.subdirectory === undefined ? {} : { subdirectory: prov.input.subdirectory }),
      };
    }
  }

  if (resolved.localPath !== undefined) {
    if (!options.allowLocalPath) {
      throw new SkillLibraryError("skill_source_denied", "Updating library skills from localPath is only available in personal host-env mode.");
    }
    const { canonicalPath, candidates } = await previewLibraryLocalPath(paths, resolved.localPath);
    const match = candidates.find(item => item.name === name);
    if (match === undefined) throw new SkillLibraryError("skill_not_found", `Local path does not contain skill ${name}.`);
    return { current, candidate: match, sourceSummary: `本机目录 ${canonicalPath}`, resolved: { localPath: canonicalPath } };
  }
  if (resolved.fromAgent !== undefined) {
    const candidate = await previewAgentSkill(paths, resolved.fromAgent.agentId, resolved.fromAgent.skill);
    if (candidate.name !== name) throw new SkillLibraryError("skill_invalid", `Agent skill ${resolved.fromAgent.skill} does not match ${name}.`);
    return { current, candidate, sourceSummary: `Agent ${resolved.fromAgent.displayName} 的技能 ${resolved.fromAgent.skill}`, resolved };
  }
  const link: LibraryLinkArgs = {
    source: resolved.source!,
    ...(resolved.ref === undefined ? {} : { ref: resolved.ref }),
    ...(resolved.subdirectory === undefined ? {} : { subdirectory: resolved.subdirectory }),
  };
  const candidates = await previewLibraryLink(paths, link, options.signal);
  const match = candidates.find(item => item.name === name);
  if (match === undefined) throw new SkillLibraryError("skill_not_found", `Source does not contain skill ${name}.`);
  return { current, candidate: match, sourceSummary: link.source, resolved: link };
}

export async function applyLibrarySkillUpdate(
  paths: VoxLoomPaths,
  name: string,
  digest: string,
  resolved: LibraryUpdateSource,
  options: { allowLocalPath: boolean; actor: string; signal: AbortSignal },
): Promise<SkillLibraryEntry> {
  const library = SkillLibrary.open(paths.root);
  if (!library.list().some(item => item.name === name)) throw new SkillLibraryError("skill_not_found", `The skill library has no skill named ${name}.`);
  if (resolved.localPath !== undefined) {
    if (!options.allowLocalPath) throw new SkillLibraryError("skill_source_denied", "Updating library skills from localPath is only available in personal host-env mode.");
    const installed = await installLibraryLocalPath(paths, resolved.localPath, { [name]: digest }, { force: true, actor: options.actor });
    return installed.entries[0]!;
  }
  if (resolved.fromAgent !== undefined) {
    return await installLibraryFromAgent(paths, resolved.fromAgent.agentId, resolved.fromAgent.skill, digest, { force: true, actor: options.actor });
  }
  // Install ONLY the named skill from the resolved link with force=true so updating one skill never alters siblings.
  const linkArgs: LibraryLinkArgs = {
    source: resolved.source!,
    ...(resolved.ref === undefined ? {} : { ref: resolved.ref }),
    ...(resolved.subdirectory === undefined ? {} : { subdirectory: resolved.subdirectory }),
  };
  const link = await resolveLibraryLink(
    createAgentSkillSourceResolver(paths, { allowedHosts: () => effectiveSkillSourceHosts(paths) }),
    linkArgs,
    { signal: options.signal },
  );
  const staging = join(library.root, ".staging", `update-${randomUUID()}`);
  try {
    mkdirSync(join(library.root, ".staging"), { recursive: true, mode: 0o700 });
    cpSync(link.resolved.path, staging, { recursive: true, dereference: false });
    const found = await inspectAll(staging, library);
    const target = found.find(item => item.name === name);
    if (target === undefined || target.digest !== digest) throw new LibraryChangedError();
    const entry = library.install({ kind: "path", path: target.dir }, { force: true, actor: options.actor, origin: link.origin });
    try { recordProvenance(library, entry, relative(staging, target.dir) || ".", { input: link.input, provenance: link.resolved.provenance }); } catch { /* advisory */ }
    return entry;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    await link.resolved.cleanup?.();
  }
}
