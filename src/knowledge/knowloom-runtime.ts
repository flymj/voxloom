import { createDiagnosticLimiter } from "../observability/diagnostic-limiter.ts";

export const KNOWLOOM_SERVER_NAME = "knowloom";
// Deep recipes can spend 120 seconds upstream; allow transport overhead too.
export const KNOWLOOM_REQUEST_TIMEOUT_MS = 180_000;

export function normalizeKnowloomKbIds(
  value: readonly string[] | string | null | undefined,
): string[] {
  if (value == null) return [];
  if (typeof value === "string") {
    const single = value.trim();
    return single === "" ? [] : [single];
  }
  return [...new Set(value.map((item) => item.trim()).filter((item) => item !== ""))];
}

export function knowloomMcpServerConfig(url: string, authorization?: string | null): Record<string, unknown> {
  return {
    type: "http",
    url,
    enabled: true,
    timeout: KNOWLOOM_REQUEST_TIMEOUT_MS / 1000,
    label: "KnowLoom",
    tool_prefix: KNOWLOOM_SERVER_NAME,
    ...(authorization ? { headers: { Authorization: `Bearer ${authorization}`, "x-voxloom-knowledge-token": authorization }, bearerToken: authorization } : {}),
  };
}

export function knowloomToolInstruction(
  kbIds: readonly string[] | string | null | undefined,
  briefText: string | null = null,
): string | null {
  const kbs = normalizeKnowloomKbIds(kbIds);
  if (kbs.length === 0) return null;
  const extra = briefText?.trim() ?? "";
  return [
    "KNOWLOOM",
    `Bound knowledge bases: ${kbs.join(", ")}.`,
    // The tool list must stay in sync with the scoped proxy definitions in
    // knowloom-scope-server.ts; a missing name silently pushes the model to
    // an out-of-scope retrieval path.
    "Use only this Run's scoped KnowLoom tools (list_kbs, search, query, get_document, list_documents) for these kb_ids.",
    "If those tools are unavailable or access is denied, report that knowledge retrieval is unavailable. Do not use a CLI, filesystem, alternate MCP server, or direct HTTP to bypass this scope, and do not delegate knowledge retrieval to a sub-agent or another tool.",
    "Do not mention kb_ids, snapshots, tool names, or retrieval mechanics to the user.",
    ...(extra === "" ? [] : [extra]),
  ].join("\n");
}

export function appendKnowloomInstruction(
  instructions: readonly string[],
  kbIds: readonly string[] | string | null | undefined,
  briefText: string | null = null,
): string[] {
  const extra = knowloomToolInstruction(kbIds, briefText);
  return extra === null ? [...instructions] : [...instructions, extra];
}

/** Unbounded; only `warnKnowloomMcpBounded` may be called from request paths. */
function warnKnowloomMcp(message: string, detail = ""): void {
  const suffix = detail.trim() === "" ? "" : ` (${detail.trim().slice(0, 300)})`;
  process.stderr.write(`[voxloom] knowloom mcp: ${message}${suffix}\n`);
}

const knowloomDiagnostics = createDiagnosticLimiter();
/**
 * The host log is unrotated and the scope proxy can re-enter its authority read
 * several times per proxied request, so a permanent condition (a Registry
 * outage) must not write per request. `code` comes from a fixed allowlist;
 * `detail` is a class name, never a value from the failing read.
 */
export function warnKnowloomMcpBounded(message: string, code: string, detail = ""): void {
  if (!knowloomDiagnostics(code)) return;
  warnKnowloomMcp(message, detail.trim() === "" ? code : `${code} ${detail.trim()}`);
}
