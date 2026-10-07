/**
 * Default host-provided Skills shipped inside the binary. The embedded text is materialized under
 * `<dataRoot>/host-skills/<name>/` (digest checked) and merged into the skill scope of personal runs only.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { inProcess } from "@aerie/agent-core";
import skillText from "../../skills/voxloom-self-management/SKILL.md" with { type: "text" };
import receiptsText from "../../skills/voxloom-self-management/references/receipts.md" with { type: "text" };

export const HOST_SKILL_NAME = "voxloom-self-management";
/** Provider whose grant marks a trusted personal run (kept literal to avoid importing the executor). */
const PERSONAL_RUN_PROVIDER_ID = "voxloom.agent-self";

export interface HostSkillFile { path: string; content: string }

export function embeddedHostSkillFiles(): HostSkillFile[] {
  return [{ path: "SKILL.md", content: skillText }, { path: "references/receipts.md", content: receiptsText }];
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
  const read: HostSkillFile[] = [];
  for (const file of files) {
    const path = join(dir, file.path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    read.push({ path: file.path, content: readFileSync(path, "utf8") });
  }
  return read;
}

/** Idempotent. Rewrites the skill directory when any file is missing or its digest differs from the embedded one. */
export function materializeHostSkills(dataRoot: string): { root: string; digest: string; rewritten: boolean } {
  const root = hostSkillsDir(dataRoot);
  const files = embeddedHostSkillFiles();
  const target = join(root, HOST_SKILL_NAME);
  const current = onDisk(target, files);
  if (current !== null && digestOf(current) === HOST_SKILL_DIGEST) return { root, digest: HOST_SKILL_DIGEST, rewritten: false };
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const staging = join(root, `.${HOST_SKILL_NAME}.${process.pid}.tmp`);
  rmSync(staging, { recursive: true, force: true });
  for (const file of files) {
    const path = join(staging, file.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    writeFileSync(path, file.content, { mode: 0o644 });
    chmodSync(path, 0o644);
  }
  rmSync(target, { recursive: true, force: true });
  renameSync(staging, target);
  return { root, digest: HOST_SKILL_DIGEST, rewritten: true };
}

/** Skill roots to merge for this run: only a run holding the personal self-management grant gets them. */
export function hostSkillScopeRoots(dataRoot: string, binding: inProcess.HostCapabilityBinding | undefined): string[] {
  if (!binding?.grants.some(grant => grant.provider_id === PERSONAL_RUN_PROVIDER_ID)) return [];
  return [materializeHostSkills(dataRoot).root];
}
