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
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import type { VoxLoomPaths } from "../config/paths.ts";
import { effectiveSkillSourceHosts } from "../config/skill-source-hosts.ts";
import { baselineLevel, type SkillAccessLevel } from "./skill-access.ts";
import { AgentSkillStore, inspectAgentSkillPackage } from "./agent-skill-store.ts";
import { createAgentSkillSourceResolver } from "./agent-skill-source.ts";
import { builtinSkillIndex } from "./host-skills.ts";
import { collectionPackages, recordProvenance, resolveLibraryLink } from "./skill-library-import.ts";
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
