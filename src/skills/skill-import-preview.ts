import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { baselineLevel, type SkillAccessLevel, type SkillStoredAccess } from "./skill-access.ts";
import { AgentSkillInspectionError, inspectAgentSkillPackage } from "./agent-skill-store.ts";
import { builtinSkillIndex } from "./host-skills.ts";
import { extractSkillArchive, SkillArchiveError } from "./skill-archive.ts";
import { collectionPackages, importFailureMessage, recordProvenance, type SkillImportResult } from "./skill-library-import.ts";
import type { SkillProvenanceRecord } from "./skill-library-provenance.ts";
import { SkillLibrary, SkillLibraryError } from "./skill-library.ts";

export const PREVIEW_TTL_MS = 5 * 60_000;
const MAX_LIVE_PREVIEWS = 8;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const PREFIX = "preview-";

/** A preview token that expired / never existed (410) or whose package changed on disk since it was shown (409). */
export class PreviewError extends Error {
  constructor(readonly code: "preview_expired" | "preview_changed", message: string) { super(message); this.name = "PreviewError"; }
}

export interface PreviewSourceInfo { kind: "git" | "archive" | "raw" | "upload" | "path"; repo?: string; url?: string; ref?: string; commit?: string; sha256?: string }
export interface PreviewConflict { where: string; digest: string }
export interface PreviewSkill {
  path: string; name: string; digest: string; description: string; sizeBytes: number; files: number;
  valid: boolean; problem?: string; conflict: PreviewConflict | null;
  /** Declaration and static check; `level` is max(declared or write, detected), before any override. */
  access?: SkillStoredAccess; level?: SkillAccessLevel;
}
export interface PreviewResult { token: string; expiresAt: string; source: PreviewSourceInfo; skills: PreviewSkill[] }

interface PreviewMeta {
  token: string; expiresAt: number; source: PreviewSourceInfo; origin: string;
  /** Present for link sources: what an installed skill records for update checks. */
  link?: { input: SkillProvenanceRecord["input"]; provenance: SkillProvenanceRecord["provenance"] & { kind: "git" | "archive" | "raw" } };
  skills: Array<{ path: string; name: string; digest: string; valid: boolean }>;
}

/** Where the package to preview currently is. `dir` is a directory tree (collection root); `file` an archive or a bare SKILL.md. */
export type PreviewInput = {
  from: { kind: "dir"; path: string } | { kind: "file"; path: string };
  source: PreviewSourceInfo; origin: string; link?: PreviewMeta["link"];
};

export interface PreviewDeps {
  library: SkillLibrary;
  now: () => number;
  /** Another Agent-level skill of that name (agent id and digest), for conflict reporting. */
  agentConflict?: ((name: string) => PreviewConflict | null) | undefined;
  /** Prices MCP tool refs found in a skill; unknown refs count as write. */
  toolLevelOf?: ((ref: string) => SkillAccessLevel | null) | undefined;
}

function problemOf(error: unknown): string {
  if (error instanceof AgentSkillInspectionError) {
    if (error.detail !== undefined) return error.detail;
    return error.code === "invalid" ? "SKILL.md 无效：请检查 name、description 是否齐全，名称是否为小写字母、数字和连字符。"
      : error.code === "denied" ? "技能目录包含不允许的文件（例如符号链接）。"
        : error.code === "byte-limit" || error.code === "entry-limit" || error.code === "depth-limit" ? "技能目录超过大小或文件数量限制。"
          : "技能目录无法读取。";
  }
  return importFailureMessage(error);
}

const dirOf = (library: SkillLibrary, token: string): string => join(library.root, ".staging", `${PREFIX}${token}`);

function countFiles(directory: string): number {
  let count = 0;
  const walk = (current: string, depth: number): void => {
    if (depth > 32 || count > 4096) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(current, entry.name), depth + 1);
      else if (++count > 4096) return;
    }
  };
  walk(directory, 0);
  return count;
}

function readMeta(library: SkillLibrary, token: string): PreviewMeta | null {
  if (!TOKEN.test(token)) return null;
  try { return JSON.parse(readFileSync(join(dirOf(library, token), "meta.json"), "utf8")) as PreviewMeta; } catch { return null; }
}

/** Remove expired previews (all of them with `all`, which is what a restart means). Never throws. */
export function sweepPreviews(library: SkillLibrary, now: number, all = false): void {
  const staging = join(library.root, ".staging");
  let names: string[];
  try { names = readdirSync(staging).filter((name) => name.startsWith(PREFIX)); } catch { return; }
  for (const name of names) {
    const token = name.slice(PREFIX.length);
    const meta = readMeta(library, token);
    if (all || meta === null || meta.expiresAt <= now) rmSync(join(staging, name), { recursive: true, force: true });
  }
}

export async function createPreview(deps: PreviewDeps, input: PreviewInput): Promise<PreviewResult> {
  const { library } = deps;
  sweepPreviews(library, deps.now());
  const staging = join(library.root, ".staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const live = readdirSync(staging).filter((name) => name.startsWith(PREFIX));
  if (live.length >= MAX_LIVE_PREVIEWS) {
    const oldest = live.map((name) => ({ name, at: readMeta(library, name.slice(PREFIX.length))?.expiresAt ?? 0 })).sort((a, b) => a.at - b.at)[0]!;
    rmSync(join(staging, oldest.name), { recursive: true, force: true });
  }
  const token = randomBytes(32).toString("base64url");
  const directory = dirOf(library, token);
  const root = join(directory, "package");
  mkdirSync(directory, { mode: 0o700 });
  try {
    if (input.from.kind === "dir") cpSync(input.from.path, root, { recursive: true, verbatimSymlinks: true });
    else {
      try { extractSkillArchive(input.from.path, root, { allowCollection: true }); }
      catch (error) { if (error instanceof SkillArchiveError) throw new SkillLibraryError("skill_archive_invalid", error.message); throw error; }
    }
    const builtin = new Set(builtinSkillIndex().map((skill) => skill.name));
    const installed = new Map(library.list().map((entry) => [entry.name, entry]));
    const seen = new Set<string>();
    const skills: PreviewSkill[] = [];
    for (const dir of collectionPackages(root)) {
      const path = relative(root, dir) || ".";
      try {
        const inspected = await inspectAgentSkillPackage(dir, { toolLevelOf: deps.toolLevelOf });
        let problem: string | undefined;
        if (builtin.has(inspected.name)) problem = "名称与内置技能冲突，请改名后再导入。";
        else if (seen.has(inspected.name)) problem = "来源中有同名技能，只能导入其中一个。";
        seen.add(inspected.name);
        const inLibrary = installed.get(inspected.name);
        const agent = inLibrary === undefined ? deps.agentConflict?.(inspected.name) ?? null : null;
        skills.push({
          path, name: inspected.name, digest: inspected.digest, description: inspected.description,
          sizeBytes: inspected.totalBytes, files: countFiles(dir), valid: problem === undefined, ...(problem === undefined ? {} : { problem }),
          conflict: inLibrary !== undefined ? { where: "library", digest: inLibrary.digest } : agent,
          access: inspected.access, level: baselineLevel(inspected.access),
        });
      } catch (error) {
        skills.push({
          path, name: path === "." ? "(根目录)" : path.split("/").at(-1)!, digest: "", description: "", sizeBytes: 0, files: countFiles(dir),
          valid: false, problem: problemOf(error), conflict: null,
        });
      }
    }
    const expiresAt = deps.now() + PREVIEW_TTL_MS;
    const meta: PreviewMeta = {
      token, expiresAt, source: input.source, origin: input.origin, ...(input.link === undefined ? {} : { link: input.link }),
      skills: skills.map(({ path, name, digest, valid }) => ({ path, name, digest, valid })),
    };
    const temporary = join(directory, "meta.json.tmp");
    writeFileSync(temporary, JSON.stringify(meta), { mode: 0o600 });
    renameSync(temporary, join(directory, "meta.json"));
    return { token, expiresAt: new Date(expiresAt).toISOString(), source: input.source, skills };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export interface InstallPreviewInput { token: string; select: ReadonlyArray<{ path: string; overwrite?: boolean | undefined }>; actor: string }

/** Install exactly the selected skills of a live preview, after re-checking each digest. The preview is consumed either way. */
export async function installPreview(deps: PreviewDeps, input: InstallPreviewInput): Promise<SkillImportResult> {
  const { library } = deps;
  const meta = readMeta(library, input.token);
  if (meta === null || meta.expiresAt <= deps.now()) {
    if (TOKEN.test(input.token)) rmSync(dirOf(library, input.token), { recursive: true, force: true });
    throw new PreviewError("preview_expired", "预览已过期，请重新解析链接或重新上传。");
  }
  const directory = dirOf(library, input.token);
  const root = join(directory, "package");
  try {
    const chosen: Array<{ item: PreviewMeta["skills"][number]; dir: string; overwrite: boolean }> = [];
    for (const selection of input.select) {
      const item = meta.skills.find((skill) => skill.path === selection.path);
      if (item === undefined) throw new SkillLibraryError("skill_invalid", "所选条目不在预览结果中，请重新预览。");
      if (chosen.some((entry) => entry.item === item)) continue;
      const dir = item.path === "." ? root : join(root, item.path);
      if (item.valid) {
        let digest: string | null = null;
        try { digest = (await inspectAgentSkillPackage(dir)).digest; } catch { /* treated as changed */ }
        if (digest !== item.digest) throw new PreviewError("preview_changed", "来源内容与预览不一致，请重新预览后再安装。");
      }
      chosen.push({ item, dir, overwrite: selection.overwrite === true });
    }
    const result: SkillImportResult = { entries: [], failures: [] };
    for (const { item, dir, overwrite } of chosen) {
      if (!item.valid) { result.failures.push({ name: item.name, message: "该技能未通过检查，无法安装。", code: "skill_invalid" }); continue; }
      try {
        const entry = library.install({ kind: "path", path: dir }, { actor: input.actor, force: overwrite, origin: meta.origin });
        result.entries.push(entry);
        if (meta.link !== undefined) {
          try { recordProvenance(library, entry, item.path, { input: meta.link.input, provenance: meta.link.provenance as never }); } catch { /* advisory */ }
        }
      } catch (error) {
        result.failures.push({ name: item.name, message: importFailureMessage(error), ...(error instanceof SkillLibraryError ? { code: error.code } : {}) });
      }
    }
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

