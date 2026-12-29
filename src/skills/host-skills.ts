/**
 * Internal host Skills shipped inside the binary, separate from user-installed Agent Skills.
 * Discovery receives one exact package container per builtin; documentation never grants tool authority.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { inProcess } from "@aerie/agent-core";
import skillText from "../../skills/voxloom-self-management/SKILL.md" with { type: "text" };
import receiptsText from "../../skills/voxloom-self-management/references/receipts.md" with { type: "text" };
import productText from "../../skills/voxloom-product-guide/SKILL.md" with { type: "text" };
import configurationText from "../../skills/voxloom-product-guide/references/configuration.md" with { type: "text" };
import schedulesText from "../../skills/voxloom-product-guide/references/schedules.md" with { type: "text" };
import accountsText from "../../skills/voxloom-connected-accounts/SKILL.md" with { type: "text" };
import codingDeliveryText from "../../skills/voxloom-coding-delivery/SKILL.md" with { type: "text" };
import dingtalkRobotsText from "../../skills/dingtalk-robots/SKILL.md" with { type: "text" };
import friendsText from "../../skills/voxloom-friends/SKILL.md" with { type: "text" };
import connectServicesText from "../../skills/voxloom-connect-services/SKILL.md" with { type: "text" };
import botDesignerText from "../../skills/bot-designer/SKILL.md" with { type: "text" };
import { ensureOpenArtifactsSettings, OPEN_ARTIFACTS_FILES, OPEN_ARTIFACTS_SKILL_NAME, openArtifactsEnabled } from "./open-artifacts-builtin.ts";

export const HOST_SKILL_NAME = "voxloom-self-management";
export interface HostSkillFile { path: string; content: string }

const BUILTINS = [
  { name: HOST_SKILL_NAME, files: [{ path: "SKILL.md", content: skillText }, { path: "references/receipts.md", content: receiptsText }] },
  { name: "voxloom-product-guide", files: [{ path: "SKILL.md", content: productText }, { path: "references/configuration.md", content: configurationText }, { path: "references/schedules.md", content: schedulesText }] },
  { name: "voxloom-connected-accounts", files: [{ path: "SKILL.md", content: accountsText }] },
  { name: "voxloom-coding-delivery", files: [{ path: "SKILL.md", content: codingDeliveryText }] },
  { name: "bot-designer", files: [{ path: "SKILL.md", content: botDesignerText }] },
  { name: "dingtalk-robots", files: [{ path: "SKILL.md", content: dingtalkRobotsText }] },
  { name: "voxloom-friends", files: [{ path: "SKILL.md", content: friendsText }] },
  { name: "voxloom-connect-services", files: [{ path: "SKILL.md", content: connectServicesText }] },
  { name: OPEN_ARTIFACTS_SKILL_NAME, files: OPEN_ARTIFACTS_FILES },
] as const;

const BUILTIN_INDEX = Object.freeze(BUILTINS.map(skill => {
  const raw = /^description: (.+)$/mu.exec(skill.files[0].content)?.[1];
  if (raw === undefined) throw new Error(`Builtin Skill has no description: ${skill.name}`);
  // The Runtime's frontmatter reader unquotes a quoted scalar; the index must agree with discovery.
  const description = raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
    ? raw.slice(1, -1)
    : raw;
  return Object.freeze({ name: skill.name, description });
}));

export function builtinSkillIndex(): readonly { name: string; description: string }[] {
  return BUILTIN_INDEX;
}

/** Pure embedded lookup: no normalization, filesystem access or caller-supplied resource roots. */
export function readBuiltinSkill(name: string, path = "SKILL.md"): string | null {
  const skill = BUILTINS.find(skill => skill.name === name);
  return skill?.files.find(file => file.path === path)?.content ?? null;
}

/** Embedded SKILL.md body without its frontmatter; null for an unknown builtin. */
export function builtinSkillBody(name: string): string | null {
  const text = readBuiltinSkill(name);
  return text === null ? null : text.replace(/^---\n[\s\S]*?\n---\n+/u, "").trim();
}

/** Compatibility projection of the original self-management package. */
export function embeddedHostSkillFiles(): HostSkillFile[] {
  return BUILTINS[0].files.map(file => ({ ...file }));
}
function digestOf(files: readonly HostSkillFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`${file.path}\0${Buffer.byteLength(file.content)}\0`).update(file.content).update("\0");
  }
  return hash.digest("hex");
}
export const HOST_SKILL_DIGEST = digestOf(embeddedHostSkillFiles());

export function hostSkillsDir(dataRoot: string): string { return join(dataRoot, "host-skills"); }

function onDisk(dir: string, files: readonly HostSkillFile[]): HostSkillFile[] | null {
  // Check exact inventories before content reads. Extra packages/resources and directory links must not
  // become native Runtime documentation, even when every expected embedded file is still intact.
  const directories = new Map<string, Set<string>>([["", new Set()]]);
  for (const file of files) {
    const parts = file.path.split("/");
    let relative = "";
    for (let index = 0; index < parts.length; index += 1) {
      directories.get(relative)!.add(parts[index]!);
      if (index < parts.length - 1) {
        relative = relative === "" ? parts[index]! : `${relative}/${parts[index]!}`;
        if (!directories.has(relative)) directories.set(relative, new Set());
      }
    }
  }
  for (const [relative, allowed] of directories) {
    const path = join(dir, relative);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return null;
    const names = readdirSync(path);
    if (names.length !== allowed.size || names.some(name => !allowed.has(name))) return null;
  }
  const read: HostSkillFile[] = [];
  for (const file of files) {
    const path = join(dir, file.path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== Buffer.byteLength(file.content)) return null;
    read.push({ path: file.path, content: readFileSync(path, "utf8") });
  }
  return read;
}

function materializeFiles(target: string, files: readonly HostSkillFile[]): boolean {
  const current = onDisk(target, files);
  if (current !== null && digestOf(current) === digestOf(files)) return false;
  mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
  const staging = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  for (const file of files) {
    const path = join(staging, file.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    writeFileSync(path, file.content, { mode: 0o644 });
    chmodSync(path, 0o644);
  }
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  return true;
}

function discoveryRoot(root: string, name: string): string {
  return join(root, ".scopes", name);
}

/** Keep the original root/digest projection while materializing all known packages and exact discovery containers.
 * Open Artifacts is gated: disabled means no package, no discovery container, and stale copies are removed. */
export function materializeHostSkills(dataRoot: string): { root: string; digest: string; rewritten: boolean } {
  const root = hostSkillsDir(dataRoot);
  const artifactsEnabled = openArtifactsEnabled(dataRoot);
  let rewritten = false;
  for (const skill of BUILTINS) {
    if (skill.name === OPEN_ARTIFACTS_SKILL_NAME && !artifactsEnabled) {
      for (const stale of [join(root, skill.name), discoveryRoot(root, skill.name)]) {
        if (lstatSync(stale, { throwIfNoEntry: false }) !== undefined) {
          rmSync(stale, { recursive: true, force: true });
          rewritten = true;
        }
      }
      continue;
    }
    // Preserve the original host-skills/<name> package location for callers of this compatibility export.
    rewritten = materializeFiles(join(root, skill.name), skill.files) || rewritten;
    // Runtime discovers children of each root, so each container admits exactly one embedded package.
    const scopedFiles = skill.files.map(file => ({ path: `${skill.name}/${file.path}`, content: file.content }));
    rewritten = materializeFiles(discoveryRoot(root, skill.name), scopedFiles) || rewritten;
  }
  if (artifactsEnabled) ensureOpenArtifactsSettings(dataRoot);
  return { root, digest: HOST_SKILL_DIGEST, rewritten };
}

/** Builtin knowledge is common to runs; this function does not create or widen management bindings. */
export function hostSkillScopeRoots(dataRoot: string, _binding?: inProcess.HostCapabilityBinding): string[] {
  const { root } = materializeHostSkills(dataRoot);
  const artifactsEnabled = openArtifactsEnabled(dataRoot);
  return BUILTINS.filter(skill => skill.name !== OPEN_ARTIFACTS_SKILL_NAME || artifactsEnabled)
    .map(skill => discoveryRoot(root, skill.name));
}
