import { z } from "zod";
import { updateAvailableOf } from "./skill-library-provenance.ts";
import { resolvePaths } from "../config/paths.ts";
import { effectiveSkillSourceHosts } from "../config/skill-source-hosts.ts";
import { createAgentSkillSourceResolver } from "./agent-skill-source.ts";
import type { AgentSkillSourceResolver } from "./agent-skill-manager.ts";
import { importLibraryLink, installLibrarySource, resolveLibraryLink, type SkillImportResult } from "./skill-library-import.ts";
import { createPreview, installPreview, PreviewError, sweepPreviews, type PreviewDeps, type PreviewInput } from "./skill-import-preview.ts";
import { buildSkillOverview, type SkillOverviewContext } from "./skill-overview.ts";
import { SkillProvenance, type SkillProvenanceRecord } from "./skill-library-provenance.ts";
import { publicSkillSource } from "./skill-source-display.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { accountJson, readAccountJson, AccountHttpError } from "../accounts/http.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { skillArchiveKind } from "./skill-archive.ts";
import { MAX_TOTAL_BYTES } from "./agent-skill-store.ts";
import { SkillLibrary, SkillLibraryError, type SkillLibrarySource } from "./skill-library.ts";

/** One uploaded package (archive, folder or SKILL.md) is at most this large. */
export const SKILL_UPLOAD_MAX_BYTES = MAX_TOTAL_BYTES;
/** Request cap for the upload route: the package plus multipart framing. */
export const SKILL_UPLOAD_BODY_LIMIT = SKILL_UPLOAD_MAX_BYTES + 1024 * 1024;
const MAX_UPLOAD_FILES = 2048;
const PREFIX = "/api/admin/v1/skill-library";
const UPLOAD_PATH = `${PREFIX}/upload`;

export const isSkillLibraryPath = (pathname: string): boolean => pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
/** The only route that takes multipart instead of JSON. */
export const isSkillLibraryUploadRequest = (request: Request): boolean => {
  if (request.method !== "POST") return false;
  const pathname = new URL(request.url).pathname;
  return pathname === UPLOAD_PATH
    || (pathname === `${PREFIX}/import/preview` && /^multipart\/form-data;/iu.test(request.headers.get("content-type") ?? ""));
};

export type SkillLibraryHttpOptions = (
  | { kind: "root"; paths: VoxLoomPaths; accountExists: (accountId: string) => boolean }
  | { kind: "worker"; root: string; accountId: string }) & {
  sourceResolver?: AgentSkillSourceResolver;
  /** Agents and grants, for the overview and for conflict reporting; absent in tests that do not need them. */
  overview?: SkillOverviewContext | undefined;
  /** Another Agent-level skill of that name, for preview conflicts. */
  agentConflict?: ((owner: string, name: string) => { where: string; digest: string } | null) | undefined;
  now?: (() => number) | undefined;
  /** Current level of an MCP tool ref for the owner's static skill check; unknown refs count as write. */
  toolLevelOf?: ((owner: string, ref: string) => "read" | "write" | "high" | null) | undefined;
};

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const STATUS: Record<string, number> = {
  skill_invalid: 400, skill_exists: 409, skill_source_denied: 403, skill_archive_invalid: 400, skill_not_found: 404,
  skill_link_invalid: 400, skill_ref_not_found: 404, skill_link_not_skill_md: 400, skill_source_unreachable: 502,
  preview_expired: 410, preview_changed: 409, skill_update_unavailable: 409, confirmation_required: 409,
};

function failure(error: unknown): Response {
  if (error instanceof HttpError || error instanceof AccountHttpError) return accountJson(error.status, { code: error.code, message: error.message });
  if (error instanceof PreviewError) return accountJson(STATUS[error.code]!, { code: error.code, message: error.message });
  if (error instanceof SkillLibraryError) {
    return accountJson(STATUS[error.code] ?? 400, { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) });
  }
  return accountJson(500, { code: "internal_error", message: "The request could not be completed." });
}

/** Normalize one relative path from a directory upload; null when it could escape or is malformed. */
function relativePath(raw: string): string[] | null {
  if (raw === "" || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) return null;
  const parts = raw.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return parts;
}

interface Staged { source: SkillLibrarySource; origin: string; cleanup: string }

/**
 * Multipart contract for `POST /skill-library/upload`; exactly one mode per request:
 *  - `archive`: one .zip / .tar.gz / .tgz file;
 *  - `skill_md`: one SKILL.md file;
 *  - `files`: many files of a folder (browser webkitdirectory), with a parallel `paths` text field per file giving
 *    its relative path ("my-skill/SKILL.md"); without `paths` the file's own name is used. A single shared top-level
 *    folder name is stripped, so SKILL.md must end up at the package root.
 */
async function stage(request: Request, libraryRoot: string): Promise<Staged> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data;/iu.test(type)) throw new HttpError(415, "multipart_required", "Multipart form data is required.");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > SKILL_UPLOAD_BODY_LIMIT) throw new HttpError(413, "payload_too_large", "Upload is too large.");
  let form: { getAll(name: string): unknown[] };
  try { form = await request.formData(); } catch { throw new HttpError(400, "upload_invalid", "The upload could not be read."); }
  const archive = form.getAll("archive"), skillMd = form.getAll("skill_md"), files = form.getAll("files"), paths = form.getAll("paths");
  const modes = [archive.length > 0, skillMd.length > 0, files.length > 0].filter(Boolean).length;
  if (modes !== 1) throw new HttpError(400, "upload_invalid", "Send exactly one of archive, skill_md or files.");
  const isFile = (value: unknown): value is File => typeof value === "object" && value !== null && typeof (value as File).arrayBuffer === "function";
  const staging = join(libraryRoot, ".staging");
  const cleanup = join(staging, `upload-${randomUUID()}`);
  mkdirSync(cleanup, { recursive: true, mode: 0o700 });
  try {
    const size = [...archive, ...skillMd, ...files].reduce<number>((sum, item) => sum + (isFile(item) ? item.size : 0), 0);
    if (size > SKILL_UPLOAD_MAX_BYTES) throw new HttpError(413, "payload_too_large", "Upload is too large.");
    if (archive.length > 0 || skillMd.length > 0) {
      const list = archive.length > 0 ? archive : skillMd;
      const file = list[0];
      if (list.length !== 1 || !isFile(file)) throw new HttpError(400, "upload_invalid", "Send exactly one file.");
      if (skillMd.length > 0) {
        const target = join(cleanup, "SKILL.md");
        writeFileSync(target, new Uint8Array(await file.arrayBuffer()), { mode: 0o600 });
        return { source: { kind: "skill_md", file: target }, origin: "upload:SKILL.md", cleanup };
      }
      const name = basename(file.name.replaceAll("\\", "/"));
      const target = join(cleanup, `package-${name.toLowerCase().endsWith(".zip") ? "upload.zip" : "upload.tgz"}`);
      if (skillArchiveKind(name) !== "zip" && skillArchiveKind(name) !== "tar.gz") {
        throw new SkillLibraryError("skill_archive_invalid", "Archive must be a .zip, .tar.gz or .tgz file");
      }
      writeFileSync(target, new Uint8Array(await file.arrayBuffer()), { mode: 0o600 });
      return { source: { kind: "archive", file: target }, origin: `upload:${name.slice(0, 120)}`, cleanup };
    }
    if (files.length > MAX_UPLOAD_FILES) throw new HttpError(413, "payload_too_large", "The folder has too many files.");
    if (paths.length !== 0 && paths.length !== files.length) throw new HttpError(400, "upload_invalid", "paths must match files one to one.");
    const entries = files.map((file, index) => {
      if (!isFile(file)) throw new HttpError(400, "upload_invalid", "files must be file parts.");
      const raw = paths.length === 0 ? file.name : paths[index];
      const parts = typeof raw === "string" ? relativePath(raw) : null;
      if (parts === null) throw new HttpError(400, "upload_invalid", "A file path is not a safe relative path.");
      return { file, parts };
    });
    const top = entries[0]!.parts[0]!;
    const stripped = entries.every((entry) => entry.parts.length > 1 && entry.parts[0] === top);
    const seen = new Set<string>();
    const root = join(cleanup, "package");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const { file, parts } of entries) {
      const relative = (stripped ? parts.slice(1) : parts).join("/");
      if (seen.has(relative)) throw new HttpError(400, "upload_invalid", `Duplicate file path ${relative}`);
      seen.add(relative);
      const target = join(root, relative);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, new Uint8Array(await file.arrayBuffer()), { mode: 0o600 });
    }
    return { source: { kind: "path", path: root }, origin: `upload:folder:${(stripped ? top : "files").slice(0, 120)}`, cleanup };
  } catch (error) {
    rmSync(cleanup, { recursive: true, force: true });
    throw error;
  }
}

function importResponse(owner: string, result: SkillImportResult): Response {
  if (!result.entries.length && result.failures.length) {
    const first = result.failures[0]!;
    return accountJson(STATUS[first.code ?? ""] ?? 400, { owner, ...result, code: first.code ?? "skill_invalid", message: first.message });
  }
  return accountJson(result.failures.length ? 207 : 201, { owner, ...result, entry: result.entries[0] });
}

const installBodySchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  select: z.array(z.object({ path: z.string().min(1).max(1024), overwrite: z.boolean().optional() }).strict()).min(1).max(64),
}).strict();
const linkBodySchema = z.object({ source: z.string().min(1).max(4096), ref: z.string().min(1).max(256).optional(), subdirectory: z.string().min(1).max(1024).optional() }).strict();
const UNAVAILABLE = "无法读取来源，请确认链接、分支、子目录及服务器的仓库访问权限；也可以上传压缩包。";
const CHECK_CONCURRENCY = 4;
const CHECK_TIMEOUT_MS = 20_000;

const accessBodySchema = z.object({
  override: z.enum(["read", "write", "high"]).nullable(),
  acknowledged: z.array(z.string().max(200)).max(20).optional(),
}).strict();

/** The listing shape clients already parse, minus absolute server paths. */
function publicEntry<T extends { source: string }>(entry: T): T { return { ...entry, source: publicSkillSource(entry.source) }; }

/** `/api/admin/v1/skill-library*`: operator picks the owner on the root console; a worker is always its own account. */
export function createSkillLibraryHandler(options: SkillLibraryHttpOptions): (request: Request) => Promise<Response | null> {
  const now = options.now ?? Date.now;
  /** Libraries whose leftover previews were swept: the first request after this handler was built stands for "process start". */
  const started = new Set<string>();
  const resolveOwner = (request: Request): { owner: string; root: string; actor: string } => {
    const raw = new URL(request.url).searchParams.get("owner");
    if (options.kind === "worker") {
      const own = `account:${options.accountId}`;
      if (raw !== null && raw !== own) throw new HttpError(403, "owner_forbidden", "You can only manage your own skill library.");
      return { owner: own, root: options.root, actor: own };
    }
    if (raw === null || raw === "platform") return { owner: "platform", root: options.paths.root, actor: "operator" };
    const id = /^account:(.+)$/u.exec(raw)?.[1];
    if (id === undefined) throw new HttpError(400, "owner_invalid", "owner must be platform or account:<id>.");
    if (!options.accountExists(id)) throw new HttpError(404, "not_found", "The account does not exist.");
    return { owner: raw, root: prepareAccountTenant(options.paths, id).paths.root, actor: "operator" };
  };
  const readJson = async (request: Request, limit = 8192): Promise<unknown> => {
    try { return await readAccountJson(request, limit); } catch (error) { if (error instanceof AccountHttpError) throw error; throw new HttpError(400, "invalid_request", "无法读取 JSON 请求。"); }
  };
  const resolverFor = (root: string): AgentSkillSourceResolver =>
    options.sourceResolver ?? createAgentSkillSourceResolver(resolvePaths(root), { allowCollection: true, allowedHosts: () => effectiveSkillSourceHosts(resolvePaths(root)) });

  const sourceInfoOf = (provenance: { kind: string; source: string; ref?: string; commit?: string; sha256?: string }): PreviewInput["source"] =>
    provenance.kind === "git" ? { kind: "git", repo: provenance.source, ...(provenance.ref ? { ref: provenance.ref } : {}), ...(provenance.commit ? { commit: provenance.commit } : {}) }
      : { kind: provenance.kind === "raw" ? "raw" : "archive", url: provenance.source, ...(provenance.sha256 ? { sha256: provenance.sha256 } : {}) };

  /** Resolve a link into a preview (the package is copied into the library's preview staging directory). */
  async function previewLink(deps: PreviewDeps, root: string, args: z.infer<typeof linkBodySchema>, signal: AbortSignal) {
    let link: Awaited<ReturnType<typeof resolveLibraryLink>>;
    try { link = await resolveLibraryLink(resolverFor(root), args, { signal }); }
    catch (error) {
      if (error instanceof SkillLibraryError) throw error;
      throw new HttpError(400, "skill_source_unavailable", UNAVAILABLE);
    }
    try {
      const p = link.resolved.provenance;
      return await createPreview(deps, {
        from: { kind: "dir", path: link.resolved.path }, source: p.kind === "local" ? { kind: "path" } : sourceInfoOf(p), origin: link.origin,
        ...(p.kind === "local" ? {} : { link: { input: link.input, provenance: { kind: p.kind, source: p.source, ...(p.kind === "git" ? { ref: p.ref, commit: p.commit } : { sha256: p.sha256 }) } as never } }),
      });
    } finally { await link.resolved.cleanup?.(); }
  }

  async function checkUpdates(library: SkillLibrary, root: string, owner: string, signal: AbortSignal): Promise<Response> {
    const resolver = resolverFor(root);
    const provenance = new SkillProvenance(library.root);
    const entries = library.list();
    const results = new Map<string, { updateAvailable: boolean | null; error?: string }>();
    const queue = entries.flatMap((entry) => {
      const record = provenance.get(entry.name, entry.digest);
      return record === null ? [] : [{ entry, record }];
    });
    for (const entry of entries) results.set(entry.name, { updateAvailable: null });
    const probe = async ({ entry, record }: (typeof queue)[number]): Promise<void> => {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
      const latest: NonNullable<SkillProvenanceRecord["latest"]> = { checkedAt: now() };
      try {
        if (record.provenance.kind === "git") {
          if (resolver.remoteCommit === undefined) return;
          const ref = record.provenance.ref === "HEAD" ? undefined : record.provenance.ref;
          const commit = await resolver.remoteCommit(record.provenance.source, ref, timeout);
          if (commit === null) { results.set(entry.name, { updateAvailable: null, error: "skill_ref_not_found" }); return; }
          latest.commit = commit;
        } else if (record.provenance.kind === "raw") {
          // A raw SKILL.md is a single file within the package file cap: fetching it gives a real digest.
          const fetched = await resolver.resolve({ subjectId: randomUUID(), source: record.provenance.source, signal: timeout });
          try { const sha = fetched.provenance.kind === "raw" ? fetched.provenance.sha256 : undefined; if (sha !== undefined) latest.sha256 = sha; } finally { await fetched.cleanup?.(); }
        } else return; // Archives can be large; their update state stays unknown (null).
        provenance.set(entry.name, { ...record, latest });
        results.set(entry.name, { updateAvailable: updateAvailableOf({ ...record, latest }) });
      } catch (error) {
        results.set(entry.name, { updateAvailable: null, error: error instanceof SkillLibraryError ? error.code : "skill_source_unreachable" });
      }
    };
    const pending = [...queue];
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, pending.length) }, async () => {
      for (let next = pending.shift(); next !== undefined; next = pending.shift()) await probe(next);
    }));
    return accountJson(200, { owner, checkedAt: new Date(now()).toISOString(), entries: entries.map((entry) => ({ name: entry.name, digest: entry.digest, ...results.get(entry.name)! })) });
  }

  /**
   * Re-import one skill from its recorded source through the same preview and install path as a new import, overwriting
   * the library entry. Only the library changes: Agent revisions that pinned the old digest keep their immutable snapshot,
   * and tasks already running keep the scope they started with; the new digest applies to runs that start afterwards.
   */
  async function update(library: SkillLibrary, root: string, owner: string, actor: string, name: string, signal: AbortSignal, deps: PreviewDeps): Promise<Response> {
    const entry = library.list().find((item) => item.name === name);
    if (entry === undefined) throw new SkillLibraryError("skill_not_found", `Skill ${name} is not in the library`);
    const provenance = new SkillProvenance(library.root);
    const record = provenance.get(name, entry.digest);
    if (record === null) throw new HttpError(409, "skill_update_unavailable", "这个技能不是从链接导入的，没有可更新的来源；请重新导入或上传。");
    const preview = await previewLink(deps, root, record.input, signal);
    const found = preview.skills.find((skill) => skill.path === record.path && skill.name === name);
    if (found === undefined) {
      await installPreview(deps, { token: preview.token, select: [], actor }).catch(() => undefined);
      throw new HttpError(409, "skill_update_unavailable", "来源中已找不到这个技能（路径或名称已变化），请重新导入。");
    }
    const result = await installPreview(deps, { token: preview.token, select: [{ path: found.path, overwrite: true }], actor });
    const updated = result.entries[0];
    if (updated === undefined) {
      const failure = result.failures[0];
      throw new SkillLibraryError((failure?.code as never) ?? "skill_invalid", failure?.message ?? "更新失败。");
    }
    const fresh = provenance.get(name, updated.digest);
    if (fresh !== null) {
      const latest = { ...(fresh.provenance.commit ? { commit: fresh.provenance.commit } : {}), ...(fresh.provenance.sha256 ? { sha256: fresh.provenance.sha256 } : {}), checkedAt: now() };
      provenance.set(name, { ...fresh, latest });
    }
    return accountJson(200, { owner, entry: publicEntry(updated), previous: { digest: entry.digest }, changed: updated.digest !== entry.digest });
  }

  return async (request) => {
    const url = new URL(request.url);
    if (!isSkillLibraryPath(url.pathname)) return null;
    try {
      const { owner, root, actor } = resolveOwner(request);
      const toolLevelOf = options.toolLevelOf === undefined ? undefined : (ref: string) => options.toolLevelOf!(owner, ref);
      const library = SkillLibrary.open(root, { toolLevelOf });
      if (!started.has(library.root)) { started.add(library.root); sweepPreviews(library, now(), true); }
      const previewDeps: PreviewDeps = { library, now, toolLevelOf, agentConflict: (name) => options.agentConflict?.(owner, name) ?? null };
      const provenance = new SkillProvenance(library.root);
      const rest = url.pathname.slice(PREFIX.length);
      const isJson = /^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "");
      const installByToken = async (body?: unknown): Promise<Response> => {
        const parsed = installBodySchema.safeParse(body ?? await readJson(request, 65536));
        if (!parsed.success) throw new HttpError(400, "invalid_request", "请选择要安装的技能。");
        return importResponse(owner, await installPreview(previewDeps, { ...parsed.data, actor }));
      };
      if (rest === "" && request.method === "GET") {
        const entries = library.list().map((entry) => ({
          ...publicEntry(entry), updateAvailable: updateAvailableOf(provenance.get(entry.name, entry.digest)),
        }));
        return accountJson(200, { owner, entries, audit: library.audit().slice(-20).reverse().map(publicEntry) });
      }
      if (rest === "/overview" && request.method === "GET") {
        return accountJson(200, buildSkillOverview(library, owner, options.overview));
      }
      if (rest === "/upload" && request.method === "POST") {
        if (isJson) {
          const body = await readJson(request, 65536);
          if (typeof body === "object" && body !== null && "token" in body) return await installByToken(body);
          throw new HttpError(415, "multipart_required", "Multipart form data is required.");
        }
        const force = url.searchParams.get("force") === "true";
        const staged = await stage(request, library.root);
        try {
          if (url.searchParams.get("preview") === "1") return accountJson(200, await previewUpload(previewDeps, staged));
          const result = await installLibrarySource(library, staged.source, { force, actor, origin: staged.origin });
          return importResponse(owner, result);
        } finally {
          rmSync(staged.cleanup, { recursive: true, force: true });
        }
      }
      if (rest === "/import/preview" && request.method === "POST") {
        if (!isJson) {
          const staged = await stage(request, library.root);
          try { return accountJson(200, await previewUpload(previewDeps, staged)); } finally { rmSync(staged.cleanup, { recursive: true, force: true }); }
        }
        const parsed = linkBodySchema.safeParse(await readJson(request));
        if (!parsed.success) throw new HttpError(400, "skill_invalid", "请填写有效的仓库或压缩包链接。");
        return accountJson(200, await previewLink(previewDeps, root, parsed.data, request.signal));
      }
      if (rest === "/import" && request.method === "POST") {
        // A `{token, select}` body may list up to 64 skills; a link body keeps the small limit it always had.
        const body = await readJson(request, 65536);
        if (typeof body === "object" && body !== null && "token" in body) {
          return await installByToken(body);
        }
        if (Buffer.byteLength(JSON.stringify(body) ?? "") > 8192) throw new HttpError(413, "payload_too_large", "Request is too large.");
        const parsed = linkBodySchema.extend({ force: z.boolean().optional() }).strict().safeParse(body);
        if (!parsed.success) throw new HttpError(400, "skill_invalid", "请填写有效的仓库或压缩包链接。");
        try {
          const result = await importLibraryLink(library, resolverFor(root), parsed.data, { actor, signal: request.signal });
          return importResponse(owner, result);
        } catch (error) {
          if (error instanceof SkillLibraryError) throw error;
          throw new HttpError(400, "skill_source_unavailable", UNAVAILABLE);
        }
      }
      if (rest === "/check-updates" && request.method === "POST") return await checkUpdates(library, root, owner, request.signal);
      const updating = /^\/([^/]+)\/update$/u.exec(rest);
      if (updating !== null && request.method === "POST") return await update(library, root, owner, actor, decodeURIComponent(updating[1]!), request.signal, previewDeps);
      const access = /^\/([^/]+)\/access$/u.exec(rest);
      if (access !== null && request.method === "PUT") {
        const parsed = accessBodySchema.safeParse(await readJson(request, 4096));
        if (!parsed.success) throw new HttpError(400, "invalid_request", "override 必须是 read、write、high 或 null。");
        const entry = library.setAccessOverride(decodeURIComponent(access[1]!), parsed.data.override, { actor, acknowledged: parsed.data.acknowledged });
        return accountJson(200, { owner, entry: publicEntry(entry) });
      }
      const named = /^\/([^/]+)$/u.exec(rest);
      if (named !== null && request.method === "DELETE") {
        const name = decodeURIComponent(named[1]!);
        library.remove(name, actor);
        provenance.remove(name);
        return accountJson(200, { owner, removed: { name } });
      }
      throw new HttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return failure(error);
    }
  };

  async function previewUpload(deps: PreviewDeps, staged: Staged) {
    return await createPreview(deps, {
      from: staged.source.kind === "path" ? { kind: "dir", path: staged.source.path } : { kind: "file", path: staged.source.file },
      source: { kind: "upload" }, origin: staged.origin,
    });
  }
}
