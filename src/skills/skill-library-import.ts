import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import type { AgentSkillSourceResolver } from "./agent-skill-manager.ts";
import { extractSkillArchive, SkillArchiveError } from "./skill-archive.ts";
import { createRemoteRefLister } from "./agent-skill-source.ts";
import { resolveSkillLink } from "./skill-link.ts";
import { SkillProvenance, type SkillProvenanceRecord } from "./skill-library-provenance.ts";
import { SkillLibrary, SkillLibraryError, type SkillLibraryEntry, type SkillLibrarySource } from "./skill-library.ts";

export interface SkillImportResult { entries: SkillLibraryEntry[]; failures: { name: string; message: string; code?: string }[] }
export function importFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("SKILL.md frontmatter name is required")) return "SKILL.md 缺少 name，请补全技能名称。";
  if (message.includes("canonical lowercase kebab-case")) return "SKILL.md 的 name 格式无效，请使用小写字母、数字和连字符。";
  if (message.includes("SKILL.md frontmatter description is required")) return "SKILL.md 缺少 description，请补全技能说明。";
  return message;
}
interface InstallOptions { actor: string; force?: boolean; origin?: string; beforeInstall?: () => void; /** Called per installed skill with its directory relative to the collection root. */ afterInstall?: (entry: SkillLibraryEntry, relativePath: string) => void }
export function collectionPackages(root: string): string[] {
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
    const directories = collectionPackages(root), result: SkillImportResult = { entries: [], failures: [] };
    for (const directory of directories) {
      options.beforeInstall?.();
      try { const entry = library.install({ kind: "path", path: directory }, options); result.entries.push(entry); options.afterInstall?.(entry, relative(root, directory) || "."); }
      catch (error) { result.failures.push({ name: relative(root, directory) || "SKILL.md", message: importFailureMessage(error), ...(error instanceof SkillLibraryError ? { code: error.code } : {}) }); }
    }
    return result;
  } finally { if (temporary) rmSync(temporary, { recursive: true, force: true }); }
}
export interface ResolvedLibraryLink {
  resolved: Awaited<ReturnType<AgentSkillSourceResolver["resolve"]>>;
  /** The provenance string recorded with each installed skill. */
  origin: string;
  input: { source: string; ref?: string; subdirectory?: string };
}
type LinkArgs = { source: string; ref?: string | undefined; subdirectory?: string | undefined; subjectId?: string };
type LinkOptions = { signal: AbortSignal; allowedHosts?: readonly string[] | undefined; listRemoteRefs?: ((repoUrl: string, signal?: AbortSignal) => Promise<string[]>) | undefined };
export function originOf(provenance: ResolvedLibraryLink["resolved"]["provenance"]): string {
  return provenance.kind === "git" ? `git:${provenance.source}@${provenance.commit}` : provenance.kind === "archive" ? `archive:${provenance.source}#sha256=${provenance.sha256}` : provenance.kind === "raw" ? `raw:${provenance.source}#sha256=${provenance.sha256}` : provenance.source;
}
/** Resolve a link and download it to a temporary directory; the caller must `resolved.cleanup()`. */
export async function resolveLibraryLink(resolver: AgentSkillSourceResolver, args: LinkArgs, options: LinkOptions): Promise<ResolvedLibraryLink> {
  const lister = options.listRemoteRefs ?? resolver.listRemoteRefs ?? createRemoteRefLister();
  const link = await resolveSkillLink(args, { allowedHosts: options.allowedHosts ?? resolver.allowedHosts?.(), listRemoteRefs: repo => lister(repo, options.signal) });
  const request = link.kind === "git"
    ? { source: link.repo, ...(link.ref ? { ref: link.ref } : {}), ...(link.subdirectory ? { subdirectory: link.subdirectory } : {}), ...(link.fallbackSkillMd ? { fallbackSkillMd: link.fallbackSkillMd } : {}) }
    : { source: link.url, ...(link.kind === "archive" && args.subdirectory ? { subdirectory: args.subdirectory } : {}) };
  const resolved = await resolver.resolve({ ...request, subjectId: args.subjectId ?? randomUUID(), signal: options.signal });
  return { resolved, origin: originOf(resolved.provenance), input: { source: args.source, ...(args.ref ? { ref: args.ref } : {}), ...(args.subdirectory ? { subdirectory: args.subdirectory } : {}) } };
}
/** Remember where an installed skill came from (git, archive and raw sources only) so it can be checked for updates. */
export function recordProvenance(library: SkillLibrary, entry: SkillLibraryEntry, relativePath: string, link: Pick<ResolvedLibraryLink, "input"> & { provenance: ResolvedLibraryLink["resolved"]["provenance"] }): void {
  const p = link.provenance;
  if (p.kind === "local") return;
  new SkillProvenance(library.root).set(entry.name, {
    digest: entry.digest, path: relativePath, input: link.input,
    provenance: { kind: p.kind, source: p.source, ...(p.kind === "git" ? { ref: p.ref, commit: p.commit } : {}), ...(p.kind !== "git" ? { sha256: p.sha256 } : {}) } as SkillProvenanceRecord["provenance"],
  });
}
export async function importLibraryLink(library: SkillLibrary, resolver: AgentSkillSourceResolver, args: { source: string; ref?: string | undefined; subdirectory?: string | undefined; force?: boolean | undefined; subjectId?: string }, options: InstallOptions & { signal: AbortSignal; allowedHosts?: readonly string[] | undefined; listRemoteRefs?: ((repoUrl: string, signal?: AbortSignal) => Promise<string[]>) | undefined }): Promise<SkillImportResult> {
  const link = await resolveLibraryLink(resolver, args, options);
  try {
    return await installLibrarySource(library, { kind: "path", path: link.resolved.path }, { ...options, force: args.force ?? false, origin: link.origin,
      beforeInstall: () => { options.signal.throwIfAborted(); options.beforeInstall?.(); },
      afterInstall: (entry, rel) => { try { recordProvenance(library, entry, rel, { input: link.input, provenance: link.resolved.provenance }); } catch { /* provenance is advisory */ } options.afterInstall?.(entry, rel); } });
  } finally { await link.resolved.cleanup?.(); }
}
