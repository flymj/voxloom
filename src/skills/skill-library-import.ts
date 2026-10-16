import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import type { AgentSkillSourceResolver } from "./agent-skill-manager.ts";
import { extractSkillArchive, SkillArchiveError } from "./skill-archive.ts";
import { createRemoteRefLister } from "./agent-skill-source.ts";
import { resolveSkillLink } from "./skill-link.ts";
import { SkillLibrary, SkillLibraryError, type SkillLibraryEntry, type SkillLibrarySource } from "./skill-library.ts";

export interface SkillImportResult { entries: SkillLibraryEntry[]; failures: { name: string; message: string; code?: string }[] }
function importFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("SKILL.md frontmatter name is required")) return "SKILL.md 缺少 name，请补全技能名称。";
  if (message.includes("canonical lowercase kebab-case")) return "SKILL.md 的 name 格式无效，请使用小写字母、数字和连字符。";
  if (message.includes("SKILL.md frontmatter description is required")) return "SKILL.md 缺少 description，请补全技能说明。";
  return message;
}
interface InstallOptions { actor: string; force?: boolean; origin?: string; beforeInstall?: () => void }
function packages(root: string): string[] {
  const found: string[] = []; let visited = 0;
  const walk = (directory: string, depth: number): void => {
    if (++visited > 4096 || depth > 32) throw new SkillLibraryError("skill_invalid", "Skill 集合超过目录或数量限制。");
    if (!lstatSync(directory).isDirectory()) throw new SkillLibraryError("skill_invalid", "Skill 来源必须是普通目录。");
    const manifest = join(directory, "SKILL.md");
    if (existsSync(manifest)) {
      if (!lstatSync(manifest).isFile()) throw new SkillLibraryError("skill_invalid", "SKILL.md 必须是普通文件。");
      if (found.length >= 64) throw new SkillLibraryError("skill_invalid", "一次最多导入 64 个 Skill，请选择子目录分批导入。");
      found.push(directory); return;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "__MACOSX") continue;
      if (entry.isSymbolicLink()) throw new SkillLibraryError("skill_invalid", "Skill 集合不能包含符号链接。");
      if (entry.isDirectory()) walk(join(directory, entry.name), depth + 1);
    }
  };
  walk(root, 0);
  if (!found.length) throw new SkillLibraryError("skill_invalid", "来源中未找到 SKILL.md，请检查链接或子目录。");
  return found;
}
export async function installLibrarySource(library: SkillLibrary, source: SkillLibrarySource, options: InstallOptions): Promise<SkillImportResult> {
  let temporary: string | undefined;
  try {
    let root: string;
    if (source.kind === "path") root = source.path;
    else {
      const staging = join(library.root, ".staging"); mkdirSync(staging, { recursive: true, mode: 0o700 });
      temporary = mkdtempSync(join(staging, "collection-")); root = join(temporary, "package");
      try { extractSkillArchive(source.file, root, { allowCollection: true }); }
      catch (error) { if (error instanceof SkillArchiveError) throw new SkillLibraryError("skill_archive_invalid", error.message); throw error; }
    }
    const directories = packages(root), result: SkillImportResult = { entries: [], failures: [] };
    for (const directory of directories) {
      options.beforeInstall?.();
      try { result.entries.push(library.install({ kind: "path", path: directory }, options)); }
      catch (error) { result.failures.push({ name: relative(root, directory) || "SKILL.md", message: importFailureMessage(error), ...(error instanceof SkillLibraryError ? { code: error.code } : {}) }); }
    }
    return result;
  } finally { if (temporary) rmSync(temporary, { recursive: true, force: true }); }
}
export async function importLibraryLink(library: SkillLibrary, resolver: AgentSkillSourceResolver, args: { source: string; ref?: string | undefined; subdirectory?: string | undefined; force?: boolean | undefined; subjectId?: string }, options: InstallOptions & { signal: AbortSignal; allowedHosts?: readonly string[] | undefined; listRemoteRefs?: ((repoUrl: string, signal?: AbortSignal) => Promise<string[]>) | undefined }): Promise<SkillImportResult> {
  const lister = options.listRemoteRefs ?? resolver.listRemoteRefs ?? createRemoteRefLister();
  const link = await resolveSkillLink(args, { allowedHosts: options.allowedHosts ?? resolver.allowedHosts?.(), listRemoteRefs: repo => lister(repo, options.signal) });
  const request = link.kind === "git"
    ? { source: link.repo, ...(link.ref ? { ref: link.ref } : {}), ...(link.subdirectory ? { subdirectory: link.subdirectory } : {}), ...(link.fallbackSkillMd ? { fallbackSkillMd: link.fallbackSkillMd } : {}) }
    : { source: link.url, ...(link.kind === "archive" && args.subdirectory ? { subdirectory: args.subdirectory } : {}) };
  const resolved = await resolver.resolve({ ...request, subjectId: args.subjectId ?? randomUUID(), signal: options.signal });
  try {
    const provenance = resolved.provenance;
    const origin = provenance.kind === "git" ? `git:${provenance.source}@${provenance.commit}` : provenance.kind === "archive" ? `archive:${provenance.source}#sha256=${provenance.sha256}` : provenance.kind === "raw" ? `raw:${provenance.source}#sha256=${provenance.sha256}` : provenance.source;
    return await installLibrarySource(library, { kind: "path", path: resolved.path }, { ...options, force: args.force ?? false, origin, beforeInstall: () => { options.signal.throwIfAborted(); options.beforeInstall?.(); } });
  } finally { await resolved.cleanup?.(); }
}
