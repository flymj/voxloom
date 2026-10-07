/**
 * Operator read-only windows onto one account (operator spec §4.4). The tenant comes from the route path only. The read is
 * served by that account's own worker through its existing GET handlers, so credential redaction and workspace stores stay
 * where they already live; the parent never opens a workspace store itself. Only the GET paths below are reachable.
 */
import { accountJson } from "./http.ts";
import type { AccountWorkerPool } from "./worker-manager.ts";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ID = "[A-Za-z0-9._:%-]{1,200}";
const ALLOWED: RegExp[] = [
  /^agents$/, /^installations$/, /^tasks$/, new RegExp(`^tasks/${ID}$`),
  /^telemetry\/overview$/, /^telemetry\/runs$/, new RegExp(`^telemetry/runs/${ID}$`),
  /^routines$/, /^routines\/targets$/, new RegExp(`^routines/${UUID}$`), new RegExp(`^routines/${UUID}/jobs$`), new RegExp(`^routine-jobs/${UUID}$`),
  /^announcements$/, /^announcements\/targets$/, new RegExp(`^announcements/${ID}$`),
];
export interface PlatformReadTarget { path: string; search: string; sanitize: "agents" | null }

/** Null unless the sub-path is one of the exact read paths and the query is short and plain. */
export function platformReadTarget(subpath: string, search: string): PlatformReadTarget | null {
  if (search.length > 512 || /[\u0000-\u001f\u007f#]/u.test(search)) return null;
  if (!ALLOWED.some(pattern => pattern.test(subpath))) return null;
  return { path: "/api/admin/v1/" + subpath, search, sanitize: subpath === "agents" ? "agents" : null };
}

const MAX_BODY = 4 * 1024 * 1024;
export async function readThroughWorker(workers: AccountWorkerPool, accountId: string, target: PlatformReadTarget, signal: AbortSignal): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30_000);
  timer.unref?.();
  const cancel = () => abort.abort();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const worker = await workers.ensure(accountId);
    const url = new URL(worker.origin);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port === "" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
      return accountJson(503, { code: "unavailable", message: "Account view is unavailable." });
    }
    url.pathname = target.path; url.search = target.search;
    const response = await fetch(url, { method: "GET", headers: { authorization: `Bearer ${worker.token}`, origin: worker.origin, accept: "application/json" }, signal: abort.signal, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); return accountJson(502, { code: "unavailable", message: "Account view is unavailable." }); }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader !== undefined) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_BODY) { await reader.cancel(); return accountJson(502, { code: "too_large", message: "Account view is too large." }); }
      chunks.push(item.value);
    }
    let body: unknown = Buffer.concat(chunks).toString("utf8");
    if (response.ok) {
      try { body = JSON.parse(body as string); } catch { return accountJson(502, { code: "unavailable", message: "Account view is unavailable." }); }
      // The Agent list is for pickers only: names and state, never instructions, model or skills.
      if (target.sanitize === "agents" && Array.isArray(body)) {
        body = (body as Array<Record<string, unknown>>).map(agent => ({ agentId: agent.agentId, displayName: agent.displayName, enabled: agent.enabled, kind: agent.kind, revision: agent.revision }));
      }
      return accountJson(200, body);
    }
    return accountJson(response.status === 404 ? 404 : response.status === 400 ? 400 : 502, { code: response.status === 404 ? "not_found" : response.status === 400 ? "invalid_request" : "unavailable", message: "Account view is unavailable." });
  } catch {
    return accountJson(503, { code: "unavailable", message: "Account view is unavailable." });
  } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
}
