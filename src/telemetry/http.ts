import { statSync } from "node:fs";
import { join } from "node:path";
import {
  TelemetryQuery,
  TelemetryQueryError,
  type TelemetryDetail,
  type TelemetryDetailOptions,
  type TelemetryOverview,
  type TelemetryRunsOptions,
  type TelemetryRunsPage,
  type TelemetryWindow,
} from "./query.ts";
import { TelemetryStore } from "./store.ts";
import { assertSafeTelemetryDatabase, TelemetryDeliveryReader } from "./delivery.ts";

const schemaVersion = "voxloom.telemetry.v1";
const prefix = "/api/admin/v1/telemetry";
const DAY_MS = 86_400_000;
type QueryResult = TelemetryOverview | TelemetryRunsPage | TelemetryDetail;
type TelemetryBody = { schemaVersion: typeof schemaVersion } & (
  | { availability: "available"; data: QueryResult }
  | { availability: "unavailable"; reason: "not_collected"; data: null }
  | { code: "invalid_request" | "not_found" | "telemetry_unavailable"; message: string }
);
interface TelemetryHttpResult { status: number; body: TelemetryBody }
type QueryRequest =
  | { kind: "overview"; options: TelemetryWindow }
  | { kind: "runs"; options: TelemetryRunsOptions }
  | { kind: "detail"; traceId: string; options: TelemetryDetailOptions };
class InvalidRequest extends Error {}

function integer(params: URLSearchParams, name: string, fallback: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  const value = params.get(name);
  if (value === null) return fallback;
  if (!/^\d+$/u.test(value)) throw new InvalidRequest();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) throw new InvalidRequest();
  return parsed;
}
function parameters(params: URLSearchParams, allowed: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.includes(key) || seen.has(key)) throw new InvalidRequest();
    seen.add(key);
  }
}
function window(params: URLSearchParams): TelemetryWindow {
  const to = integer(params, "to", Date.now());
  const from = integer(params, "from", Math.max(0, to - 7 * DAY_MS));
  if (from >= to || to - from > 366 * DAY_MS) throw new InvalidRequest();
  const agentId = params.get("agentId");
  if (agentId === null) return { from, to };
  if (!agentId || agentId.length > 512 || agentId.trim() !== agentId || /[\u0000-\u001f\u007f]/u.test(agentId)) throw new InvalidRequest();
  return { from, to, agentId };
}
function parse(url: URL): QueryRequest | null {
  const params = url.searchParams;
  if (url.pathname === `${prefix}/overview`) {
    parameters(params, ["from", "to", "agentId"]);
    return { kind: "overview", options: window(params) };
  }
  if (url.pathname === `${prefix}/runs`) {
    parameters(params, ["from", "to", "agentId", "limit", "offset"]);
    return { kind: "runs", options: { ...window(params), limit: integer(params, "limit", 50, 1, 100), offset: integer(params, "offset", 0) } };
  }
  const match = url.pathname.match(/^\/api\/admin\/v1\/telemetry\/runs\/([^/]+)$/u);
  if (match === null) return null;
  parameters(params, ["limit", "after"]);
  // Trace IDs are opaque lowercase hashes, not filesystem paths or raw run IDs.
  const traceId = match[1]!;
  if (!/^[a-f0-9]{64}$/u.test(traceId)) throw new InvalidRequest();
  const limit = integer(params, "limit", 100, 1, 200), after = params.get("after");
  if (after !== null && (after.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(after))) throw new InvalidRequest();
  return { kind: "detail", traceId, options: { limit, ...(after === null ? {} : { after }) } };
}
function failure(status: number, code: "invalid_request" | "not_found" | "telemetry_unavailable", message: string): TelemetryHttpResult {
  return { status, body: { schemaVersion, code, message } };
}
/** Maps a thrown error to its wire failure. Status keys on the query layer's stable
 * error codes (TelemetryQueryError.code), never on message text, so rewording a message
 * in query.ts cannot silently turn a 400/404 into a 503. Exception text never reaches
 * the client. Exported for boundary tests. */
export function telemetryFailure(error: unknown): TelemetryHttpResult {
  if (error instanceof InvalidRequest) return failure(400, "invalid_request", "Invalid telemetry request.");
  if (error instanceof TelemetryQueryError) {
    if (error.code === "invalid_cursor" || error.code === "invalid_trace_target") return failure(400, "invalid_request", "Invalid telemetry request.");
    if (error.code === "unknown_trace" || error.code === "unknown_agent") return failure(404, "not_found", "Telemetry target not found.");
  }
  return failure(503, "telemetry_unavailable", "Telemetry is unavailable.");
}

/** Called only after console authentication and personal-account proxying.
 * dataRoot is the serving account's paths.root, never a request or platform override.
 */
export function handleTelemetryRequest(request: Request, url: URL, dataRoot: string): TelemetryHttpResult | null {
  if (request.method !== "GET") return null;
  try {
    const input = parse(url);
    if (input === null) return null;
    const path = join(dataRoot, "telemetry.sqlite");
    try {
      if (!statSync(path).isFile()) throw new Error("Unavailable telemetry storage");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: 200, body: { schemaVersion, availability: "unavailable", reason: "not_collected", data: null } };
      }
      throw error;
    }
    let store: TelemetryStore | undefined;
    try {
      // Open the validated resolved target, not the pre-validation path: the checked
      // real path is exactly what the readonly connection must see (TOCTOU hardening).
      const target = assertSafeTelemetryDatabase(dataRoot, path);
      store = new TelemetryStore(target, { readonly: true });
      const query = new TelemetryQuery(store, input.kind === "detail" ? new TelemetryDeliveryReader(dataRoot) : undefined);
      const data = input.kind === "overview" ? query.overview(input.options)
        : input.kind === "runs" ? query.runs(input.options) : query.detail(input.traceId, input.options);
      return { status: 200, body: { schemaVersion, availability: "available", data } };
    } finally {
      store?.close();
    }
  } catch (error) {
    return telemetryFailure(error);
  }
}

/** Version boundary errors too, but only after the existing auth/proxy flow returns.
 * Successful query DTOs already carry the version and are not reprojected here.
 * A non-JSON error body (for example bytes and content-type proxied verbatim from an
 * account worker leaf) is reconstructed unchanged instead of throwing: an upstream
 * failure must never be replaced by an opaque platform-side parse error.
 */
export async function versionTelemetryErrorResponse(request: Request, response: Response): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (response.ok || response.body === null || !(path === prefix || path.startsWith(`${prefix}/`))) return response;
  const bytes = await response.arrayBuffer();
  const passthrough = () => new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { return passthrough(); }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return passthrough();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return Response.json({ ...(body as Record<string, unknown>), schemaVersion }, { status: response.status, headers });
}
