import { accountJson, type AccountHttp } from "../../accounts/http.ts";
import { ApiError, type KbCreateService } from "./service.ts";
import { LIMITS } from "./spool.ts";

export const KB_CREATE_PREFIX = "/api/admin/v1/knowledge/create-jobs";
export const DINGTALK_PREVIEW_PATH = "/api/admin/v1/knowledge/dingtalk/preview";
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const MAX_JSON = 4 * 1024 * 1024; // 5000 paths of up to 1 KiB would not fit the Console's usual 128 KiB cap
const UUID_PATTERN = new RegExp(`^${UUID}$`, "u");
const ROUTE = new RegExp(`^${KB_CREATE_PREFIX}(?:/(${UUID})(?:/(start|retry|cancel|discard|bindings)|/files/(${UUID}))?)?$`, "u");

export function isKbCreatePath(path: string): boolean {
  return path === KB_CREATE_PREFIX || path.startsWith(`${KB_CREATE_PREFIX}/`) || path === DINGTALK_PREVIEW_PATH;
}

const failure = (status: number, code: string, extra: Record<string, unknown> = {}) => accountJson(status, { code, ...extra });

async function readBody(request: Request, maximum: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^[0-9]{1,10}$/u.test(declared) || Number(declared) > maximum)) throw new ApiError(413, "body_too_large");
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maximum) { void reader.cancel().catch(() => {}); throw new ApiError(413, "body_too_large"); }
      chunks.push(item.value);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "invalid_request");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function readJson(request: Request): Promise<unknown> {
  if (!/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) throw new ApiError(415, "json_required");
  const bytes = await readBody(request, MAX_JSON);
  if (bytes.length === 0) return {};
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ApiError(400, "invalid_request"); }
}

/**
 * Root-only cookie routes for the one-click knowledge base wizard. Same guards as the managed gateway: no
 * authorization header, x-voxloom-account-id must equal the signed-in account, Origin checked on every mutation.
 * The caller must route account workers and operator/bearer requests to a 403 before reaching this function.
 */
export async function handleKbCreateRequest(request: Request, options: { auth: AccountHttp; origin: string; service: KbCreateService }): Promise<Response> {
  try {
    if (request.headers.has("authorization")) return failure(403, "personal_account_required");
    const user = options.auth.user(request);
    if (user === null) return failure(401, "unauthorized");
    const owner = user.userId;
    if (request.headers.get("x-voxloom-account-id") !== owner) return failure(409, "account_changed");
    const url = new URL(request.url);
    const mutation = request.method !== "GET";
    if (mutation && request.headers.get("origin") !== options.origin) return failure(403, "origin_rejected");
    const service = options.service;

    if (url.pathname === DINGTALK_PREVIEW_PATH) {
      if (request.method !== "POST") return failure(404, "not_found");
      return accountJson(200, await service.preview(owner, await readJson(request), request.signal));
    }
    const match = ROUTE.exec(url.pathname);
    if (match === null) return failure(404, "not_found");
    const [, jobId, action, fileId] = match;
    const method = request.method;
    if (jobId === undefined) {
      if (method === "POST") return accountJson(201, service.create(owner, await readJson(request)));
      if (method === "GET") return accountJson(200, service.list(owner));
      return failure(404, "not_found");
    }
    if (fileId !== undefined) {
      if (method !== "PUT") return failure(404, "not_found");
      if (!/^application\/octet-stream(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) return failure(415, "octet_stream_required");
      const digest = request.headers.get("x-content-sha256") ?? "";
      if (!/^[0-9a-f]{64}$/u.test(digest)) return failure(400, "invalid_request");
      const offset = url.searchParams.get("offset") ?? "";
      if (!/^[0-9]{1,12}$/u.test(offset) || url.search !== `?offset=${offset}`) return failure(400, "invalid_request");
      const bytes = await readBody(request, LIMITS.chunkBytes);
      return accountJson(200, service.uploadChunk(owner, jobId, fileId, Number(offset), bytes, digest));
    }
    if (!UUID_PATTERN.test(jobId)) return failure(404, "not_found");
    if (action === undefined) return method === "GET" ? accountJson(200, service.get(owner, jobId)) : failure(404, "not_found");
    if (method !== "POST") return failure(404, "not_found");
    const body = action === "bindings" ? await readJson(request) : undefined;
    if (action === "start") return accountJson(200, service.startJob(owner, jobId));
    if (action === "retry") return accountJson(200, service.retry(owner, jobId));
    if (action === "cancel") return accountJson(200, await service.cancel(owner, jobId));
    if (action === "discard") return accountJson(200, await service.discard(owner, jobId));
    return accountJson(200, service.bind(owner, jobId, body));
  } catch (error) {
    if (error instanceof ApiError) {
      const { code, ...rest } = error.extra as Record<string, unknown> & { code?: never };
      void code;
      return failure(error.status, error.code, rest);
    }
    return failure(500, "internal_error");
  }
}
