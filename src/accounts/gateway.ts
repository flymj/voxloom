import { AccountHttpError, accountFailure, accountJson, readAccountJson, type AccountHttp } from "./http.ts";
import { enabledFeatures } from "../config/features.ts";
import type { AccountWorkerPool } from "./worker-manager.ts";
import { isSkillLibraryUploadRequest, SKILL_UPLOAD_BODY_LIMIT } from "../skills/skill-library-http.ts";

interface ProxyOptions {
  auth: AccountHttp;
  workers: AccountWorkerPool;
  kind: "console" | "serve";
  /** The platform DB owns group grants; a tenant cannot prove their absence. */
  agentHasGroupGrant?: ((ownerAccountId: string, agentId: string) => boolean) | undefined;
}

async function boundedResponseBody(response: Response): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > 16 * 1024 * 1024) {
        await reader.cancel();
        throw new AccountHttpError(502, "worker_response_too_large", "Account service response is too large.");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function accountStream(response: Response, allowed: () => boolean, abort: AbortController, cleanup: () => void): ReadableStream<Uint8Array> {
  const reader = response.body!.getReader();
  let closed = false;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let timer: ReturnType<typeof setInterval>;
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    cleanup();
    abort.abort();
    void reader.cancel().catch(() => {});
  };
  const close = () => {
    if (closed) return;
    finish();
    try { controller.close(); } catch {}
  };
  return new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      timer = setInterval(() => { if (!allowed()) close(); }, 1000);
      timer.unref?.();
      if (!allowed()) close();
    },
    async pull(value) {
      if (closed) return;
      if (!allowed()) { close(); return; }
      try {
        const item = await reader.read();
        if (closed) return;
        if (!allowed() || item.done) { close(); return; }
        value.enqueue(item.value);
      } catch {
        close();
      }
    },
    cancel: finish,
  });
}

/** Multipart upload body for the skill library route, bounded; the worker re-parses it. */
async function readUploadBytes(request: Request): Promise<Uint8Array> {
  if (!/^multipart\/form-data;/iu.test(request.headers.get("content-type") ?? "")) {
    throw new AccountHttpError(415, "multipart_required", "Multipart form data is required.");
  }
  const tooLarge = () => new AccountHttpError(413, "payload_too_large", "Upload is too large.");
  if (Number(request.headers.get("content-length") ?? "0") > SKILL_UPLOAD_BODY_LIMIT) throw tooLarge();
  if (request.body === null) throw new AccountHttpError(400, "invalid_request", "A body is required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > SKILL_UPLOAD_BODY_LIMIT) { await reader.cancel(); throw tooLarge(); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export async function proxyAccountRequest(request: Request, options: ProxyOptions): Promise<Response> {
  let cleanup = () => {};
  let streaming = false;
  try {
    const user = options.auth.user(request);
    if (user === null) return accountJson(401, { code: "unauthorized", message: "Sign in to continue." });
    const allowed = () => !request.signal.aborted && options.auth.user(request)?.userId === user.userId;
    const requireUser = () => {
      if (!allowed()) throw new AccountHttpError(401, "unauthorized", "Sign in to continue.");
    };
    const url = new URL(request.url);
    const prefix = options.kind === "console" ? "/api/admin/v1" : "/api/workbench/v1";
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      return accountJson(404, { code: "not_found", message: "Not found." });
    }
    if (options.kind === "console" && url.pathname === "/api/admin/v1/settings/skill-roots/browse") {
      return accountJson(403, { code: "operator_required", message: "Directory browsing requires operator access." });
    }
    if (options.kind === "console" && /^\/api\/admin\/v1\/(users|groups|agent-catalog|platform|provisions|knowledge\/catalog)(?:\/|$)/u.test(decodeURIComponent(url.pathname))) {
      return accountJson(403, { code: "operator_required", message: "Platform administration requires operator access." });
    }
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      return accountJson(405, { code: "method_not_allowed", message: "Method not allowed." });
    }
    const mutation = request.method !== "GET" && request.method !== "HEAD";
    const expectedAccount = request.headers.get("x-voxloom-account-id");
    const bootstrap = request.method === "GET" && url.pathname === `${prefix}/session`;
    if ((!bootstrap || expectedAccount !== null) && expectedAccount !== user.userId) {
      throw new AccountHttpError(409, "account_changed", "The active account changed. Reload before continuing.");
    }
    const upload = options.kind === "console" && isSkillLibraryUploadRequest(request);
    let body: string | Uint8Array | undefined;
    if (mutation) {
      body = upload ? await readUploadBytes(request) : JSON.stringify(await readAccountJson(request));
      requireUser();
    }
    if (options.kind === "console" && request.method === "GET" && url.pathname === "/api/admin/v1/session") {
      return accountJson(200, { user, operator: false, features: enabledFeatures() });
    }
    const worker = await options.workers.ensure(user.userId);
    requireUser();
    const deletedAgent = options.kind === "console" && request.method === "DELETE" ? /^\/api\/admin\/v1\/agents\/([^/]+)$/u.exec(url.pathname) : null;
    if (deletedAgent !== null && options.agentHasGroupGrant !== undefined) {
      let referenced: boolean;
      try { referenced = options.agentHasGroupGrant(user.userId, decodeURIComponent(deletedAgent[1]!)); }
      catch { throw new AccountHttpError(503, "unavailable", "Agent references could not be checked; deletion was not performed."); }
      if (referenced) throw new AccountHttpError(409, "agent_referenced", "The Agent is still granted to a group; remove that grant before deleting it.");
    }
    const target = new URL(worker.origin);
    if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.port === "" ||
        target.username !== "" || target.password !== "" || target.pathname !== "/" || target.search !== "" || target.hash !== "") {
      throw new AccountHttpError(503, "account_service_unavailable", "Account service is unavailable.");
    }
    target.pathname = url.pathname;
    target.search = url.search;
    const abort = new AbortController();
    const clientAbort = () => abort.abort();
    request.signal.addEventListener("abort", clientAbort, { once: true });
    const timeout = setTimeout(() => abort.abort(), upload ? 300_000 : 60_000);
    timeout.unref?.();
    cleanup = () => { clearTimeout(timeout); request.signal.removeEventListener("abort", clientAbort); abort.abort(); };
    if (request.signal.aborted) abort.abort();
    const response = await fetch(target, {
      method: request.method,
      headers: {
        authorization: `Bearer ${worker.token}`,
        origin: worker.origin,
        accept: request.headers.get("accept") ?? "application/json",
        ...(mutation ? { "content-type": upload ? request.headers.get("content-type")! : "application/json" } : {}),
      },
      ...(body === undefined ? {} : { body }),
      signal: abort.signal,
      redirect: "manual",
    });
    requireUser();
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new AccountHttpError(502, "worker_redirect_rejected", "Account service returned an unexpected redirect.");
    }
    const contentType = response.headers.get("content-type") ?? "application/json";
    if (contentType.startsWith("text/event-stream") && response.body !== null) {
      clearTimeout(timeout);
      streaming = true;
      return new Response(accountStream(response, allowed, abort, cleanup), {
        status: response.status,
        headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    }
    const bytes = await boundedResponseBody(response);
    requireUser();
    if (options.kind === "serve" && url.pathname === "/api/workbench/v1/session" && response.ok && request.method === "GET") {
      const payload = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      return accountJson(response.status, { ...payload, user, operator: false });
    }
    return new Response(request.method === "HEAD" || response.status === 204 || response.status === 304 ? null : bytes, {
      status: response.status,
      headers: { "content-type": contentType, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" },
    });
  } catch (error) {
    if (error instanceof AccountHttpError) return accountFailure(error);
    return accountJson(503, { code: "account_service_unavailable", message: "Account service is unavailable. Try again shortly." });
  } finally {
    if (!streaming) cleanup();
  }
}
