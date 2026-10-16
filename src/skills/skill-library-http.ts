import { z } from "zod";
import { resolvePaths } from "../config/paths.ts";
import { effectiveSkillSourceHosts } from "../config/skill-source-hosts.ts";
import { createAgentSkillSourceResolver } from "./agent-skill-source.ts";
import type { AgentSkillSourceResolver } from "./agent-skill-manager.ts";
import { importLibraryLink, installLibrarySource, type SkillImportResult } from "./skill-library-import.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { accountJson, readAccountJson, AccountHttpError } from "../accounts/http.ts";
import { prepareAccountTenant } from "../accounts/tenant-layout.ts";
import type { VoxLoomPaths } from "../config/paths.ts";
import { skillArchiveKind } from "./skill-archive.ts";
import { SkillLibrary, SkillLibraryError, type SkillLibrarySource } from "./skill-library.ts";

/** One uploaded package (archive, folder or SKILL.md) is at most this large. */
export const SKILL_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
/** Request cap for the upload route: the package plus multipart framing. */
export const SKILL_UPLOAD_BODY_LIMIT = SKILL_UPLOAD_MAX_BYTES + 1024 * 1024;
const MAX_UPLOAD_FILES = 2048;
const PREFIX = "/api/admin/v1/skill-library";
const UPLOAD_PATH = `${PREFIX}/upload`;

export const isSkillLibraryPath = (pathname: string): boolean => pathname === PREFIX || pathname.startsWith(`${PREFIX}/`);
/** The only route that takes multipart instead of JSON. */
export const isSkillLibraryUploadRequest = (request: Request): boolean =>
  request.method === "POST" && new URL(request.url).pathname === UPLOAD_PATH;

export type SkillLibraryHttpOptions = (
  | { kind: "root"; paths: VoxLoomPaths; accountExists: (accountId: string) => boolean }
  | { kind: "worker"; root: string; accountId: string }) & { sourceResolver?: AgentSkillSourceResolver };

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const STATUS: Record<string, number> = {
  skill_invalid: 400, skill_exists: 409, skill_source_denied: 403, skill_archive_invalid: 400, skill_not_found: 404,
  skill_link_invalid: 400, skill_ref_not_found: 404, skill_link_not_skill_md: 400, skill_source_unreachable: 502,
};

function failure(error: unknown): Response {
  if (error instanceof HttpError || error instanceof AccountHttpError) return accountJson(error.status, { code: error.code, message: error.message });
  if (error instanceof SkillLibraryError) return accountJson(STATUS[error.code] ?? 400, { code: error.code, message: error.message });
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

/** `/api/admin/v1/skill-library*`: operator picks the owner on the root console; a worker is always its own account. */
export function createSkillLibraryHandler(options: SkillLibraryHttpOptions): (request: Request) => Promise<Response | null> {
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
  return async (request) => {
    const url = new URL(request.url);
    if (!isSkillLibraryPath(url.pathname)) return null;
    try {
      const { owner, root, actor } = resolveOwner(request);
      const library = SkillLibrary.open(root);
      const rest = url.pathname.slice(PREFIX.length);
      if (rest === "" && request.method === "GET") {
        return accountJson(200, { owner, entries: library.list(), audit: library.audit().slice(-20).reverse() });
      }
      if (rest === "/upload" && request.method === "POST") {
        const force = url.searchParams.get("force") === "true";
        const staged = await stage(request, library.root);
        try {
          const result = await installLibrarySource(library, staged.source, { force, actor, origin: staged.origin });
          return importResponse(owner, result);
        } finally {
          rmSync(staged.cleanup, { recursive: true, force: true });
        }
      }
      if (rest === "/import" && request.method === "POST") {
        let body: unknown;
        try { body = await readAccountJson(request, 8192); } catch (error) { if (error instanceof AccountHttpError) throw error; throw new HttpError(400, "invalid_request", "无法读取 JSON 请求。"); }
        const parsed = z.object({ source: z.string().min(1).max(4096), ref: z.string().min(1).max(256).optional(), subdirectory: z.string().min(1).max(1024).optional(), force: z.boolean().optional() }).strict().safeParse(body);
        if (!parsed.success) throw new HttpError(400, "skill_invalid", "请填写有效的仓库或压缩包链接。");
        const resolver = options.sourceResolver ?? createAgentSkillSourceResolver(resolvePaths(root), { allowCollection: true, allowedHosts: () => effectiveSkillSourceHosts(resolvePaths(root)) });
        try {
          const result = await importLibraryLink(library, resolver, parsed.data, { actor, signal: request.signal });
          return importResponse(owner, result);
        } catch (error) {
          if (error instanceof SkillLibraryError) throw error;
          throw new HttpError(400, "skill_source_unavailable", "无法读取来源，请确认链接、分支、子目录及服务器的仓库访问权限；也可以上传压缩包。");
        }
      }
      const named = /^\/([^/]+)$/u.exec(rest);
      if (named !== null && request.method === "DELETE") {
        const name = decodeURIComponent(named[1]!);
        library.remove(name, actor);
        return accountJson(200, { owner, removed: { name } });
      }
      throw new HttpError(405, "method_not_allowed", "Method not allowed.");
    } catch (error) {
      return failure(error);
    }
  };
}
