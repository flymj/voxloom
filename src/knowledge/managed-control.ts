import { fetchDirectLoopback } from "@aerie/agent-core";
import { accountJson, type AccountHttp } from "../accounts/http.ts";
import type { ManagedKnowledgeDeletion } from "./managed-deletion.ts";
import { sealedSecret } from "../config/shell-secrets.ts";

export const MANAGED_KNOWLEDGE_PREFIX = "/api/admin/v1/knowledge/manage";
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UUID_PATTERN = new RegExp(`^${UUID}$`, "u");
const KB = "kb_[0-9a-f]{32}";
const JOB = "job_[0-9a-f]{32}";
const JOB_EVENTS = new RegExp(`^/jobs/${JOB}/events$`, "u");
const UPLOAD_LIST = new RegExp(`^/kbs/${KB}/uploads$`, "u");
const UPLOAD_STATES = new Set(["active", "open", "sealed", "importing", "imported", "failed", "aborted"]);
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/u;
const MAX_REQUEST = 128 * 1024;
const MAX_DESCRIPTOR = 16 * 1024;
const MAX_JSON = 1024 * 1024;
const MAX_ORIGINAL = 16 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

// Authority: KnowLoom server/managed_control.py, including core-backed managed
// jobs/publication. No Studio or arbitrary path/query passthrough. IDs are
// already canonical, never decoded.
const ROUTES: ReadonlyArray<readonly [string, RegExp]> = [
  ["GET", /^\/(?:health|capabilities|kbs)$/u],
  ["POST", /^\/(?:kbs|uploads)$/u],
  ["GET", new RegExp(`^/kbs/${KB}(?:/documents(?:/${UUID}(?:/history|/originals/${UUID})?)?)?$`, "u")],
  ["GET", new RegExp(`^/uploads/${UUID}$`, "u")],
  ["POST", new RegExp(`^/uploads/${UUID}/(?:begin|seal|import|abort)$`, "u")],
  ["PUT", new RegExp(`^/uploads/${UUID}/chunks/${UUID}$`, "u")],
  ["POST", new RegExp(`^/kbs/${KB}/(?:builds|activate)$`, "u")],
  ["GET", new RegExp(`^/kbs/${KB}/(?:jobs|publication|candidates(?:/${UUID})?)$`, "u")],
  ["POST", new RegExp(`^/kbs/${KB}/(?:sources/${UUID}/disable|documents/${UUID}/revoke)$`, "u")],
  ["DELETE", new RegExp(`^/kbs/${KB}$`, "u")],
  ["GET", new RegExp(`^/jobs/${JOB}(?:/events)?$`, "u")],
  ["POST", new RegExp(`^/jobs/${JOB}/(?:cancel|retry)$`, "u")],
  ["GET", UPLOAD_LIST],
];

export function isManagedKnowledgePath(path: string): boolean {
  return path === MANAGED_KNOWLEDGE_PREFIX || path.startsWith(`${MANAGED_KNOWLEDGE_PREFIX}/`);
}

export class GatewayError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
const fail = (status: number, code: string): never => { throw new GatewayError(status, code); };
const failure = (status: number, code: string) => accountJson(status, { code });

function managedQuery(request: Request, suffix: string): string {
  if (request.url.includes("#")) return fail(400, "invalid_request");
  const delimiter = request.url.indexOf("?");
  if (delimiter === -1) return "";
  const uploads = UPLOAD_LIST.test(suffix);
  if (request.method !== "GET" || (!uploads && !JOB_EVENTS.test(suffix))) return fail(400, "invalid_request");
  const raw = request.url.slice(delimiter + 1);
  // Parse the original spelling instead of URLSearchParams' forgiving decoder:
  // no dangling separators, malformed UTF-8/escapes, or duplicate decoded keys.
  // Upload cursors may contain 1024 characters, each percent-encoded on input.
  if (raw.length === 0 || raw.length > (uploads ? 4096 : 256)) return fail(400, "invalid_request");
  const keys = uploads ? ["after", "limit", "state"] : ["after", "limit"];
  const values = new Map<string, string>();
  for (const part of raw.split("&")) {
    const pair = part.split("=");
    if (pair.length !== 2) return fail(400, "invalid_request");
    let key: string;
    let value: string;
    try { key = decodeURIComponent(pair[0]!); value = decodeURIComponent(pair[1]!); }
    catch { return fail(400, "invalid_request"); }
    if (!keys.includes(key) || values.has(key)) return fail(400, "invalid_request");
    if (uploads) {
      // Cursor contents and owner/KB/filter binding remain K's authority.
      if (key === "after" && !/^[A-Za-z0-9_-]{1,1024}$/u.test(value)) return fail(400, "invalid_request");
      if (key === "limit" && (!/^[1-9][0-9]{0,2}$/u.test(value) || Number(value) > 100)) return fail(400, "invalid_request");
      if (key === "state" && !UPLOAD_STATES.has(value)) return fail(400, "invalid_request");
    } else {
      if (!/^[0-9]{1,19}$/u.test(value)) return fail(400, "invalid_request");
      const counter = BigInt(value);
      if (key === "after" ? counter > 9223372036854775807n : counter < 1n || counter > 200n) return fail(400, "invalid_request");
      value = String(counter);
    }
    values.set(key, value);
  }
  // Preserve opaque upload cursors and exact int64 event cursors. Leave absent
  // parameters absent so K owns defaults (uploads limit=50; events limit=100).
  return "?" + keys.filter(key => values.has(key)).map(key => `${key}=${values.get(key)}`).join("&");
}

export function supervisorConfig(): { origin: string; token: string } {
  const raw = (process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL ?? "").trim();
  const token = (sealedSecret("VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN") ?? "").trim();
  const match = /^http:\/\/127\.0\.0\.1(?::([1-9][0-9]{0,4}))?\/?$/u.exec(raw);
  if (match === null || Number(match[1] ?? 80) > 65535 || !/^[A-Za-z0-9_-]{32,}$/u.test(token)) {
    return fail(503, "managed_supervisor_unavailable");
  }
  return { origin: new URL(raw).origin, token };
}

export function parseJson(bytes: Uint8Array, status: number, code: string): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return fail(status, code); }
}

export function connection(value: unknown, accountId: string): { url: string; token: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail(502, "managed_descriptor_invalid");
  const dto = value as Record<string, unknown>;
  const keys = ["schema_version", "account_id", "generation", "management_url", "token"];
  if (Object.keys(dto).length !== keys.length || !keys.every(key => Object.hasOwn(dto, key)) ||
      dto.schema_version !== "knowloom.managed-connection.v1" || dto.account_id !== accountId ||
      typeof dto.generation !== "string" || !UUID_PATTERN.test(dto.generation) ||
      typeof dto.token !== "string" || !TOKEN.test(dto.token) || typeof dto.management_url !== "string") {
    return fail(502, "managed_descriptor_invalid");
  }
  // Validate the original spelling too: URL alone normalizes alternate IP forms,
  // dot segments, default ports and empty ?/# delimiters before validation.
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/api\/managed\/v1$/u.exec(dto.management_url);
  if (match === null || Number(match[1]) > 65535) return fail(502, "managed_descriptor_invalid");
  return { url: dto.management_url, token: dto.token };
}

export function jsonContent(response: Response): boolean {
  return /^application\/json(?:\s*;[^\r\n]*)?$/iu.test(response.headers.get("content-type") ?? "");
}

export const MANAGED_MAX_DESCRIPTOR = MAX_DESCRIPTOR;

/** The one supervisor call that mints a managed connection descriptor for an account. */
export function fetchManagedDescriptor(config: { origin: string; token: string }, owner: string, signal: AbortSignal): Promise<Response> {
  return fetchDirectLoopback(`${config.origin}/v1/tenants/${owner}/management`, {
    method: "POST", headers: { "X-KnowLoom-Supervise-Token": config.token }, signal, redirect: "error",
  });
}

function upstreamFailure(status: number): Response {
  // Child errors are status-only; never forward arbitrary codes, exceptions,
  // validation details, paths or bootstrap credentials from either service.
  const codes: Record<number, string> = {
    400: "invalid_request", 403: "read_denied", 404: "not_found", 409: "conflict",
    413: "body_too_large", 415: "json_required", 422: "invalid_request", 429: "rate_limited",
  };
  if (status === 401) return failure(503, "managed_connection_stale");
  if (codes[status] !== undefined) return failure(status, codes[status]);
  return failure(status >= 500 ? 503 : 502, "managed_unavailable");
}

function originalHeaders(response: Response, secrets: string[]): Headers {
  const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const type = response.headers.get("content-type") ?? "";
  headers.set("content-type", /^(?:application\/(?:octet-stream|pdf)|text\/plain)(?:; charset=utf-8)?$/iu.test(type)
    ? type : "application/octet-stream");
  const disposition = response.headers.get("content-disposition") ?? "";
  const safe = disposition.length <= 1024 && !secrets.some(secret => disposition.includes(secret)) &&
    /^attachment(?:; filename="[\x20-\x21\x23-\x2e\x30-\x5b\x5d-\x7e]+"|; filename\*=UTF-8''(?:[A-Za-z0-9!#$&+.^_`|~-]|%[0-9A-Fa-f]{2})+)?$/u.test(disposition);
  headers.set("content-disposition", safe ? disposition : "attachment");
  return headers;
}

/** Root-only cookie gateway. The caller must never invoke this in an account
 * worker or in the operator-authorized route. No worker/model receives the
 * authenticated owner, browser headers or either host-to-host credential. */
export async function proxyManagedKnowledgeRequest(request: Request, options: {
  auth: AccountHttp;
  origin: string;
  /** Host/test deadline override; cannot extend the 60s hard ceiling. */
  timeoutMs?: number;
  deletion?: Pick<ManagedKnowledgeDeletion, "preview" | "confirm" | "resume" | "complete">;
}): Promise<Response> {
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  request.signal.addEventListener("abort", onAbort, { once: true });
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.min(TIMEOUT_MS, options.timeoutMs!)) : TIMEOUT_MS;
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  let owner: string | undefined;
  let phase: "request" | "supervisor" | "managed" = "request";
  const mutation = request.method !== "GET";
  const requireSession = () => {
    if (owner !== undefined && options.auth.user(request)?.userId !== owner) fail(401, "unauthorized");
    if (request.signal.aborted) fail(499, "managed_request_aborted");
  };
  const checkpoint = () => {
    requireSession();
    if (abort.signal.aborted) fail(504, phase === "managed" && mutation ? "managed_outcome_unknown" : "managed_timeout");
  };
  const wait = async <T>(pending: Promise<T>): Promise<T> => {
    try { return await pending; } finally { checkpoint(); }
  };
  const read = async (message: Request | Response, maximum: number, status: number, code: string): Promise<Uint8Array> => {
    const declared = message.headers.get("content-length");
    if (declared !== null && (!/^[0-9]{1,10}$/u.test(declared) || Number(declared) > maximum)) fail(status, code);
    if (message.body === null) return new Uint8Array();
    const reader = message.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    abort.signal.addEventListener("abort", cancel, { once: true });
    try {
      checkpoint();
      for (;;) {
        const item = await wait(reader.read());
        checkpoint();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > maximum) fail(status, code);
        chunks.push(item.value);
      }
    } finally {
      abort.signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  };
  try {
    // Defense in depth for callers other than console-server's auth split.
    if (request.headers.has("authorization")) return failure(403, "personal_account_required");
    const user = options.auth.user(request);
    if (user === null) return failure(401, "unauthorized");
    owner = user.userId;
    checkpoint();
    if (!UUID_PATTERN.test(owner)) return failure(401, "unauthorized");
    if (request.headers.get("x-voxloom-account-id") !== owner) return failure(409, "account_changed");
    if (request.url.includes("#")) return failure(400, "invalid_request");
    const url = new URL(request.url);
    const suffix = url.pathname.slice(MANAGED_KNOWLEDGE_PREFIX.length);
    const preview = request.method === "GET" && new RegExp(`^/kbs/${KB}/deletion-impact$`, "u").test(suffix);
    const deleting = request.method === "DELETE" && new RegExp(`^/kbs/${KB}$`, "u").test(suffix);
    if (isManagedKnowledgePath(url.pathname) && preview && options.deletion !== undefined) {
      if (url.search) return failure(400, "invalid_request");
      return accountJson(200, options.deletion.preview(owner, suffix.split("/")[2]!));
    }
    if (!isManagedKnowledgePath(url.pathname) || !ROUTES.some(([method, pattern]) => method === request.method && pattern.test(suffix))) {
      return failure(404, "not_found");
    }
    const impact = deleting && options.deletion !== undefined ? url.searchParams.get("impact") ?? "" : "";
    if (deleting && options.deletion !== undefined && url.search && !/^\?impact=[a-f0-9]{64}$/u.test(url.search)) return failure(400, "invalid_request");
    const query = deleting && options.deletion !== undefined ? "" : managedQuery(request, suffix);
    let deletionCommand: string | undefined;
    const deletionKb = suffix.split("/")[2]!;
    let body: Uint8Array | undefined;
    if (mutation) {
      if (request.headers.get("origin") !== options.origin) return failure(403, "origin_rejected");
      if (!/^application\/json(?:;|$)/iu.test(request.headers.get("content-type") ?? "")) return failure(415, "json_required");
      body = await wait(read(request, MAX_REQUEST, 413, "body_too_large"));
      checkpoint();
      // Validate syntax/UTF-8 but forward ORIGINAL bytes. In particular, never
      // erase duplicate object keys before the child's strict JSON validator.
      parseJson(body, 400, "invalid_request");
    }
    if (deleting && options.deletion !== undefined) {
      // The host handles this command locally on receipt replay. Keep the
      // upstream's exact one-field schema strict, including duplicate keys.
      if (!new RegExp(`^\\s*\\{\\s*"command_id"\\s*:\\s*"${UUID}"\\s*\\}\\s*$`, "u").test(new TextDecoder().decode(body))) return failure(400, "invalid_request");
      const input = parseJson(body!, 400, "invalid_request") as { command_id?: unknown } | null;
      if (!input || typeof input.command_id !== "string" || !UUID_PATTERN.test(input.command_id)) return failure(400, "invalid_request");
      deletionCommand = input.command_id;
      if (!impact) return failure(409, "conflict");
      let resumed: unknown;
      try { resumed = await options.deletion.resume(owner, deletionKb, deletionCommand, impact); }
      catch (error) { if (error instanceof GatewayError) throw error; return failure(503, "managed_outcome_unknown"); }
      checkpoint();
      if (resumed !== undefined) return accountJson(200, resumed);
      options.deletion.confirm(owner, deletionKb, impact);
    }
    const config = supervisorConfig();
    phase = "supervisor";
    const descriptor = await wait(fetchManagedDescriptor(config, owner, abort.signal));
    checkpoint();
    if (descriptor.status !== 200) { void descriptor.body?.cancel().catch(() => {}); return failure(503, "managed_supervisor_unavailable"); }
    if (!jsonContent(descriptor)) fail(502, "managed_descriptor_invalid");
    const descriptorBytes = await wait(read(descriptor, MAX_DESCRIPTOR, 502, "managed_descriptor_invalid"));
    checkpoint();
    const target = connection(parseJson(descriptorBytes, 502, "managed_descriptor_invalid"), owner);
    phase = "managed";
    // Exactly once. A stale credential or ambiguous write outcome is not a
    // license to refresh/replay a mutation; the caller must inspect its command.
    let response = await wait(fetchDirectLoopback(target.url + suffix + query, {
      method: request.method,
      headers: { "X-KnowLoom-Managed-Token": target.token, ...(mutation ? { "content-type": "application/json" } : {}) },
      ...(body === undefined ? {} : { body }), signal: abort.signal, redirect: "error",
    }));
    checkpoint();
    if (!response.ok && deleting && response.status === 409) {
      void response.body?.cancel().catch(() => {});
      // A failed/abandoned folder import can leave an open or sealed stage that blocks KnowLoom's delete_kb.
      // Abort stale open/sealed stages (never an actively importing stage) and retry the delete once.
      const stagesRes = await wait(fetchDirectLoopback(`${target.url}/kbs/${deletionKb}/uploads`, {
        method: "GET", headers: { "X-KnowLoom-Managed-Token": target.token }, signal: abort.signal, redirect: "error",
      })).catch(() => null);
      checkpoint();
      if (stagesRes?.ok && jsonContent(stagesRes)) {
        const stagesBody = parseJson(await wait(read(stagesRes, MAX_JSON, 502, "managed_response_invalid")), 502, "managed_response_invalid") as { stages?: Array<{ stage_id?: unknown; state?: unknown }> } | null;
        const stages = Array.isArray(stagesBody?.stages) ? stagesBody.stages : [];
        const hasImporting = stages.some(s => s?.state === "importing");
        const abortable = !hasImporting ? stages.filter(s => (s?.state === "open" || s?.state === "sealed") && typeof s.stage_id === "string" && UUID_PATTERN.test(s.stage_id)) : [];
        if (abortable.length > 0) {
          for (const stage of abortable) {
            const aborted = await wait(fetchDirectLoopback(`${target.url}/uploads/${stage.stage_id}/abort`, {
              method: "POST", headers: { "X-KnowLoom-Managed-Token": target.token, "content-type": "application/json" },
              body: "{}", signal: abort.signal, redirect: "error",
            })).catch(() => null);
            void aborted?.body?.cancel().catch(() => {});
          }
          checkpoint();
          response = await wait(fetchDirectLoopback(target.url + suffix + query, {
            method: request.method,
            headers: { "X-KnowLoom-Managed-Token": target.token, "content-type": "application/json" },
            ...(body === undefined ? {} : { body }), signal: abort.signal, redirect: "error",
          }));
          checkpoint();
        }
      } else {
        void stagesRes?.body?.cancel().catch(() => {});
      }
    }
    if (!response.ok) { void response.body?.cancel().catch(() => {}); return upstreamFailure(response.status); }
    const original = suffix.includes("/originals/");
    const bytes = await wait(read(response, original ? MAX_ORIGINAL : MAX_JSON, 502, "managed_response_too_large"));
    checkpoint();
    if (original) return new Response(bytes, { status: response.status, headers: originalHeaders(response, [config.token, target.token]) });
    if (!jsonContent(response)) fail(502, "managed_response_invalid");
    const value = parseJson(bytes, 502, "managed_response_invalid");
    const normalized = JSON.stringify(value);
    if ([target.token, config.token].some(secret => normalized.includes(secret))) fail(502, "managed_response_invalid");
    if (deleting && options.deletion !== undefined && deletionCommand !== undefined) {
      if (value === null || typeof value !== "object" || (value as { kb_id?: unknown }).kb_id !== deletionKb) fail(502, "managed_response_invalid");
      try { await options.deletion.complete(owner, deletionKb, deletionCommand, impact, value); }
      catch { return failure(503, "managed_outcome_unknown"); }
      checkpoint();
    }
    return accountJson(response.status, value);
  } catch (error) {
    try { checkpoint(); } catch (invalid) { error = invalid; }
    if (error instanceof GatewayError) return failure(error.status, error.code);
    return failure(phase === "managed" ? 502 : 503,
      phase === "managed" ? (mutation ? "managed_outcome_unknown" : "managed_unavailable") : "managed_supervisor_unavailable");
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onAbort);
    abort.abort();
  }
}
