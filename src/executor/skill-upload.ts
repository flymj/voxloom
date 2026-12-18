/**
 * host_skills.install from a folder in the run's own workspace, on an executor. The account worker that installs Skills
 * cannot read the executor's files (it may be another process, user or machine), so the executor reads the folder here,
 * inside the run's workspace only, and sends its files over the link as `package`. The worker validates and stages the
 * package exactly like any other source (SKILL.md, size, file count); this side only bounds what it is willing to send.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostSkillCallError } from "./skills-forward.ts";

import { SKILL_UPLOAD_MAX_BYTES, SKILL_UPLOAD_MAX_FILES } from "../skills/workspace-upload-limits.ts";
export { SKILL_UPLOAD_MAX_BYTES, SKILL_UPLOAD_MAX_FILES };
const MAX_DEPTH = 16;

export interface SkillUploadPackage {
  kind: "workspace";
  /** The folder relative to the run's workspace, for the installed Skill's provenance. Never an absolute path. */
  path: string;
  sha256: string;
  files: Array<{ path: string; executable: boolean; data: string }>;
}

/** A Git or archive link is resolved by the worker; anything else is a path in this run's workspace. */
export function isRemoteSkillSource(source: string): boolean {
  return /^(https?|ssh|git):\/\//iu.test(source) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:/u.test(source);
}

const inside = (root: string, candidate: string): boolean => {
  const suffix = relative(root, candidate);
  return suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix));
};

function resolveTarget(workspaceDir: string, source: string, subdirectory?: string): { root: string; target: string } {
  const root = realpathSync(workspaceDir);
  const requested = resolve(root, source, subdirectory ?? ".");
  if (!inside(root, requested)) throw new HostSkillCallError("self_skill_path_not_found");
  let target: string;
  try { target = realpathSync(requested); } catch { throw new HostSkillCallError("self_skill_path_not_found"); }
  if (!inside(root, target)) throw new HostSkillCallError("self_skill_path_not_found");
  let stat = lstatSync(target);
  if (stat.isFile() && target.endsWith(`${sep}SKILL.md`)) { target = resolve(target, ".."); stat = lstatSync(target); }
  if (!stat.isDirectory()) throw new HostSkillCallError("self_skill_invalid");
  return { root, target };
}

/** Regular files under `dir` (relative, `/`-separated), refusing links and special files. `skip` names relative folders to leave out. */
function readTree(dir: string, skip: (relativePath: string) => boolean = () => false): Array<{ path: string; executable: boolean; bytes: Buffer }> {
  const out: Array<{ path: string; executable: boolean; bytes: Buffer }> = [];
  let total = 0;
  const walk = (current: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new HostSkillCallError("self_skill_invalid");
    for (const name of readdirSync(current).sort()) {
      if (name === ".git") continue;
      const full = join(current, name);
      const rel = relative(dir, full).split(sep).join("/");
      if (skip(rel)) continue;
      const entry = lstatSync(full);
      if (entry.isSymbolicLink()) throw new HostSkillCallError("self_skill_invalid");
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) throw new HostSkillCallError("self_skill_invalid");
      total += entry.size;
      checkSize(out.length + 1, total);
      out.push({ path: rel, executable: (entry.mode & 0o111) !== 0, bytes: readFileSync(full) });
    }
  };
  walk(dir, 0);
  return out;
}

function toPackage(root: string, folder: string, files: Array<{ path: string; executable: boolean; bytes: Buffer }>): SkillUploadPackage {
  checkSize(files.length, files.reduce((sum, file) => sum + file.bytes.length, 0));
  if (!files.some(file => file.path === "SKILL.md")) throw new HostSkillCallError("self_skill_invalid");
  const encoded = files.map(file => ({ path: file.path, executable: file.executable, data: file.bytes.toString("base64") }));
  const digest = createHash("sha256");
  for (const file of encoded) digest.update(`${file.path}\0${file.executable ? 1 : 0}\0${file.data}\0`);
  return { kind: "workspace", path: relative(root, folder).split(sep).join("/") || ".", sha256: digest.digest("hex"), files: encoded };
}

/**
 * Reads `source` (optionally `subdirectory` under it) from `workspaceDir`. Relative paths resolve against the workspace;
 * an absolute path must lie inside it. A SKILL.md file stands for its folder. Symbolic links, special files and `.git`
 * are refused or skipped; nothing outside the workspace is read.
 */
export function packWorkspaceSkill(workspaceDir: string, source: string, subdirectory?: string): SkillUploadPackage {
  const { root, target } = resolveTarget(workspaceDir, source, subdirectory);
  return toPackage(root, target, readTree(target));
}

/** At most this many skills from one folder (a plugin, a marketplace checkout or any folder of skills) in one install call. */
export const SKILL_COLLECTION_MAX = 16;

function checkSize(count: number, bytes: number): void {
  if (count <= SKILL_UPLOAD_MAX_FILES && bytes <= SKILL_UPLOAD_MAX_BYTES) return;
  const error = new HostSkillCallError("self_skill_too_large");
  error.message += ` 已统计 ${count} 个文件，共 ${bytes} 字节。`;
  throw error;
}
/** A Claude Code plugin's skills reach the plugin's own files through this variable; it is rewritten to the bundled copy. */
const PLUGIN_ROOT_VARIABLE = /\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/gu;
/** Where a skill's copy of its plugin's shared files goes (skill-relative). */
export const PLUGIN_ROOT_FOLDER = "plugin-root";
const TEXT_FILE = /\.(md|markdown|txt|ya?ml|json|toml|sh|bash|py|js|mjs|ts)$/iu;

export interface SkillCollectionPackage { package: SkillUploadPackage; name: string; pluginRootFiles: number }

/**
 * A folder without its own SKILL.md: every skill below it (a Claude Code plugin's `skills/<name>/`, a marketplace checkout with
 * `plugins/` and `skills/`, or any folder of skills), each as its own package. When a skill uses `${CLAUDE_PLUGIN_ROOT}`, the shared
 * files of the plugin it belongs to (the nearest folder with `.claude-plugin/plugin.json`, minus its `skills/` and `.claude-plugin/`)
 * are bundled into the skill under `plugin-root/`, and the variable in its text files is rewritten to that skill-relative folder.
 * Nothing above the requested folder is read.
 */
export function packWorkspaceSkillCollection(workspaceDir: string, source: string, subdirectory?: string): SkillCollectionPackage[] {
  const { root, target } = resolveTarget(workspaceDir, source, subdirectory);
  const skills: string[] = [];
  const find = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (existsSync(join(dir, "SKILL.md"))) { skills.push(dir); return; }
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git" || name === "node_modules") continue;
      const full = join(dir, name);
      if (lstatSync(full).isDirectory()) find(full, depth + 1);
    }
  };
  find(target, 0);
  if (skills.length === 0) throw new HostSkillCallError("self_skill_invalid");
  if (skills.length > SKILL_COLLECTION_MAX) throw new HostSkillCallError("self_skill_too_large");
  return skills.map(skillDir => {
    const files = readTree(skillDir);
    const usesRoot = files.some(file => TEXT_FILE.test(file.path) && /\$\{?CLAUDE_PLUGIN_ROOT\b/u.test(file.bytes.toString("utf8")));
    let pluginRoot: string | null = null;
    for (let dir = resolve(skillDir, ".."); inside(target, dir); dir = resolve(dir, "..")) {
      if (existsSync(join(dir, ".claude-plugin", "plugin.json"))) { pluginRoot = dir; break; }
      if (dir === target) break;
    }
    let shared: typeof files = [];
    if (usesRoot && pluginRoot !== null) {
      shared = readTree(pluginRoot, rel => rel === "skills" || rel === ".claude-plugin" || rel === "node_modules")
        .map(file => ({ ...file, path: `${PLUGIN_ROOT_FOLDER}/${file.path}` }));
    }
    const rewritten = usesRoot && pluginRoot !== null
      ? files.map(file => TEXT_FILE.test(file.path) ? { ...file, bytes: Buffer.from(file.bytes.toString("utf8").replace(PLUGIN_ROOT_VARIABLE, PLUGIN_ROOT_FOLDER)) } : file)
      : files;
    const pack = toPackage(root, skillDir, [...rewritten, ...shared]);
    const name = /^name:\s*["']?([^"'\n]+)/mu.exec(rewritten.find(file => file.path === "SKILL.md")!.bytes.toString("utf8"))?.[1]?.trim() ?? relative(target, skillDir);
    return { package: pack, name, pluginRootFiles: shared.length };
  });
}

/** Whether a workspace source is a single skill (SKILL.md at its root) rather than a folder of skills. */
export function isSingleWorkspaceSkill(workspaceDir: string, source: string, subdirectory?: string): boolean {
  const { target } = resolveTarget(workspaceDir, source, subdirectory);
  return existsSync(join(target, "SKILL.md"));
}
