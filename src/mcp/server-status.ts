import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { McpServerConfig } from "../config/settings.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { testMcpConfig, type McpServiceOptions, type McpTestResult } from "./servers.ts";

export type McpStatusState =
  | "connected" | "missing_credential" | "unauthorized" | "unreachable" | "invalid" | "no_tools" | "unchecked";
import { mcpCredentialView, type McpCredentialState } from "./credential-view.ts";
import { mcpSecretFileDigest } from "./secret-files.ts";
export type { McpCredentialState };

/** read / write / high are disjoint visible counts (a high-risk tool is counted under `high` only); denied is hidden. */
export interface McpStatusCounts { read: number; write: number; high: number; denied: number }
export interface McpStatusResult {
  ok: boolean;
  reason?: string;
  serverInfo?: { name: string; version: string };
  counts: McpStatusCounts;
}
export interface McpStatusEntry { serverId: string; checkedAt: number; fingerprint: string; result: McpStatusResult }
export interface McpServerStatus { state: McpStatusState; checkedAt: number | null; counts: McpStatusCounts | null }

/** Decision 6: opening the page only re-probes entries unchecked or older than this. */
export const MCP_STATUS_STALE_MS = 10 * 60_000;
export const MCP_STATUS_PROBE_TIMEOUT_MS = 8_000;
export const MCP_STATUS_CONCURRENCY = 4;

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

/** Per-scope persisted probe results: `<root>/control/mcp-status/<serverId>.json` (dir 0700, files 0600, temp + rename). */
export class McpStatusStore {
  readonly #dir: string;
  constructor(root: string) { this.#dir = join(root, "control", "mcp-status"); }

  #file(serverId: string): string | null { return SAFE_ID.test(serverId) ? join(this.#dir, `${serverId}.json`) : null; }

  read(serverId: string): McpStatusEntry | null {
    const file = this.#file(serverId);
    if (file === null) return null;
    try {
      const value = JSON.parse(readFileSync(file, "utf8")) as Partial<McpStatusEntry>;
      const counts = value.result?.counts;
      if (value.serverId !== serverId || !Number.isFinite(value.checkedAt) || typeof value.fingerprint !== "string"
        || typeof value.result?.ok !== "boolean" || counts === undefined
        || ![counts.read, counts.write, counts.denied].every(Number.isSafeInteger)) return null;
      if (!Number.isSafeInteger(counts.high)) counts.high = 0;
      return value as McpStatusEntry;
    } catch { return null; }
  }

  write(entry: McpStatusEntry): void {
    const file = this.#file(entry.serverId);
    if (file === null) return;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}`;
    try {
      writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600 });
      renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  }

  remove(serverId: string): void {
    const file = this.#file(serverId);
    if (file !== null) rmSync(file, { force: true });
    const declared = this.#declaredFile(serverId);
    if (declared !== null) rmSync(declared, { force: true });
  }

  #declaredFile(serverId: string): string | null { return SAFE_ID.test(serverId) ? join(this.#dir, `${serverId}.declared.json`) : null; }

  /** Upstream declaration (`level:reason`) of each user-overridden tool as first seen; used to flag a later change. */
  readDeclared(serverId: string): Record<string, string> {
    const file = this.#declaredFile(serverId);
    if (file === null) return {};
    try {
      const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch { return {}; }
  }

  writeDeclared(serverId: string, declared: Record<string, string>): void {
    const file = this.#declaredFile(serverId);
    if (file === null) return;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}`;
    try {
      writeFileSync(temporary, JSON.stringify(declared), { mode: 0o600 });
      renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  }
}

/** U2 state derived from the credential view: a partial credential (some secret parts missing) counts as missing. */
export function credentialStateOf(config: McpServerConfig, store: CredentialStore): "not_needed" | "configured" | "missing" {
  const state = mcpCredentialView(config, store.getMcpCredential(config.serverId)).state;
  return state === "partial" ? "missing" : state;
}

/**
 * Identity of everything a probe depends on: URL, auth kind, header names and a hash of the stored credential
 * (refresh token for OAuth, so a routine token rotation does not invalidate the result). Never reversible.
 */
export function mcpFingerprint(config: McpServerConfig, store: CredentialStore): string {
  const secretEnvNames = config.transport === "stdio" ? (config.secretEnvNames ?? []) : [];
  const hasSecret = config.auth.kind !== "none"
    || (config.transport === "streamable-http" && (config.secretHeaderNames?.length ?? 0) > 0)
    || secretEnvNames.length > 0 || (config.transport === "stdio" && (config.secretFiles?.length ?? 0) > 0);
  const credential = !hasSecret ? null : store.getMcpCredential(config.serverId);
  const secret = credential === null ? "" : credential.kind === "oauth" ? (credential.refreshToken ?? credential.accessToken)
    : credential.kind === "bearer" ? credential.accessToken : "";
  const secretHeaders = credential?.kind !== "env"
    ? Object.entries(credential?.headers ?? {}).sort(([left], [right]) => (left < right ? -1 : 1))
    : [];
  const secretEnv = credential?.kind === "env"
    ? Object.entries(credential.env).sort(([left], [right]) => (left < right ? -1 : 1))
    : [];
  const hash = createHash("sha256");
  if (config.transport === "stdio") {
    hash.update(JSON.stringify([
      "stdio", config.command, config.args, config.cwd ?? null, Object.entries(config.env ?? {}).sort(),
      config.readOnly, config.tools ?? null,
      ...(secretEnvNames.length === 0 ? [] : [[...secretEnvNames].sort(), secretEnv]),
      ...((config.secretFiles?.length ?? 0) === 0 ? [] : [config.secretFiles!.map(file => [file.name, file.env, mcpSecretFileDigest(store.directory(), config.serverId, file.name)]).sort()]),
    ]));
  } else {
    hash.update(JSON.stringify([config.url, config.auth.kind, Object.keys(config.headers ?? {}).sort(), config.readOnly, config.tools ?? null, secret,
      ...(secretHeaders.length === 0 ? [] : [[...(config.secretHeaderNames ?? [])].sort(), secretHeaders]),
    ]));
  }
  return hash.digest("hex").slice(0, 32);
}

/** Tier counts as the run-time mount would apply them. */
export function countTools(config: Pick<McpServerConfig, "readOnly">, tools: ReadonlyArray<{ allowed: boolean; confirm: boolean; level?: "read" | "write" | "high" }>): McpStatusCounts {
  const counts = { read: 0, write: 0, high: 0, denied: 0 };
  for (const tool of tools) {
    if (!tool.allowed || (config.readOnly && tool.confirm)) counts.denied += 1;
    else if (tool.level === "high") counts.high += 1;
    else if (tool.confirm) counts.write += 1;
    else counts.read += 1;
  }
  return counts;
}

export function resultOf(config: McpServerConfig, tested: McpTestResult): McpStatusResult {
  if (tested.ok) {
    return { ok: true, ...(tested.serverInfo === null ? {} : { serverInfo: tested.serverInfo }), counts: countTools(config, tested.tools) };
  }
  return { ok: false, reason: tested.reason, counts: { read: 0, write: 0, high: 0, denied: 0 } };
}

function stateOfResult(result: McpStatusResult): McpStatusState {
  if (result.ok) return result.counts.read + result.counts.write + result.counts.denied === 0 ? "no_tools" : "connected";
  if (result.reason === "unauthorized") return "unauthorized";
  if (result.reason === "unreachable") return "unreachable";
  if (result.reason === "not_authenticated") return "missing_credential";
  return "invalid";
}

/** The status shown for one server from the cache alone (no probe). A missing credential never needs a probe. */
export function statusOf(config: McpServerConfig, store: CredentialStore, cache: McpStatusStore): McpServerStatus {
  if (credentialStateOf(config, store) === "missing") return { state: "missing_credential", checkedAt: null, counts: null };
  const entry = cache.read(config.serverId);
  if (entry === null || entry.fingerprint !== mcpFingerprint(config, store)) return { state: "unchecked", checkedAt: null, counts: null };
  return { state: stateOfResult(entry.result), checkedAt: entry.checkedAt, counts: entry.result.counts };
}

export function needsProbe(config: McpServerConfig, store: CredentialStore, cache: McpStatusStore, now: number, policy: "stale" | "all"): boolean {
  if (credentialStateOf(config, store) === "missing") return false;
  if (policy === "all") return true;
  const entry = cache.read(config.serverId);
  return entry === null || entry.fingerprint !== mcpFingerprint(config, store) || now - entry.checkedAt > MCP_STATUS_STALE_MS;
}

export interface ProbeDeps {
  store: CredentialStore;
  cache: McpStatusStore;
  now: () => number;
  service?: McpServiceOptions | undefined;
  timeoutMs?: number | undefined;
}

/** Probe one saved server (8 s cap) and persist the outcome. A timeout is recorded as `unreachable`. */
export async function probeAndRecord(config: McpServerConfig, deps: ProbeDeps): Promise<{ tested: McpTestResult; status: McpServerStatus }> {
  const fingerprint = mcpFingerprint(config, deps.store);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = deps.timeoutMs ?? MCP_STATUS_PROBE_TIMEOUT_MS;
  const tested = await Promise.race([
    testMcpConfig(config, deps.store, deps.service ?? {}),
    new Promise<McpTestResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, serverInfo: null, tools: [], reason: "unreachable", detail: "probe timed out" }), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
  const result = resultOf(config, tested);
  const checkedAt = deps.now();
  deps.cache.write({ serverId: config.serverId, checkedAt, fingerprint, result });
  return { tested, status: { state: stateOfResult(result), checkedAt, counts: result.counts } };
}

/** Probe `configs` with at most `limit` in flight; one entry's failure never affects the others. */
export async function probeMany(configs: readonly McpServerConfig[], deps: ProbeDeps, limit = MCP_STATUS_CONCURRENCY): Promise<void> {
  const queue = [...configs];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      try { await probeAndRecord(next, deps); } catch { /* status_probe_failed: the entry stays as it was */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}
