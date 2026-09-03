import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { KnowLoomBridge, type KnowLoomToolDescriptor } from "./knowloom-bridge.ts";

const MCP_INTEGRATION_SCHEMA = "flyclaw.coding.mcp.v1";
const KNOWLOOM_SERVER_NAME = "knowloom";
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

export const KNOWLOOM_PROBE_REUSE_MS = 60_000;

// Mirrors agent-core mcp-integrations.ts normalizeServer() HTTP branch
// (id/label/timeout/tool_prefix/default_risk_level + transport/url/headers)
// plus the post-probe status/tools fields that upsert persists.
export const KNOWLOOM_HTTP_SERVER_KEYS = [
  "id",
  "label",
  "enabled",
  "timeout",
  "tool_prefix",
  "default_risk_level",
  "status",
  "error",
  "tools",
  "resources",
  "resource_templates",
  "transport",
  "url",
  "headers",
] as const;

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

export function knowloomMcpServerConfig(url: string): Record<string, unknown> {
  return {
    type: "http",
    url,
    enabled: true,
    timeout: 30,
    label: "KnowLoom",
    tool_prefix: KNOWLOOM_SERVER_NAME,
  };
}

export function knowloomToolInstruction(
  kbIds: readonly string[] | string | null | undefined,
): string | null {
  const kbs = normalizeKnowloomKbIds(kbIds);
  if (kbs.length === 0) return null;
  return [
    "KNOWLOOM",
    `Bound knowledge bases: ${kbs.join(", ")}.`,
    "Use KnowLoom tools (list_kbs, search, query, get_document) scoped to these kb_ids.",
    "If those tools are unavailable, `knowloom query --kb <kb_id>` is an allowed fallback.",
    "Do not mention kb_ids, snapshots, tool names, or retrieval mechanics to the user.",
  ].join("\n");
}

export function appendKnowloomInstruction(
  instructions: readonly string[],
  kbIds: readonly string[] | string | null | undefined,
): string[] {
  const extra = knowloomToolInstruction(kbIds);
  return extra === null ? [...instructions] : [...instructions, extra];
}

export function aerieRepositoryId(canonicalRoot: string): string {
  return `repo_${createHash("sha256").update(canonicalRoot, "utf8").digest("hex").slice(0, 20)}`;
}

export function warnKnowloomMcp(message: string, detail = ""): void {
  const suffix = detail.trim() === "" ? "" : ` (${detail.trim().slice(0, 300)})`;
  process.stderr.write(`[voxloom] knowloom mcp: ${message}${suffix}\n`);
}

export function canonicalAerieDataDir(dataDir: string): string {
  const trimmed = dataDir.trim();
  if (trimmed === "") return trimmed;
  mkdirSync(trimmed, { recursive: true, mode: 0o700 });
  return realpathSync(trimmed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function shouldReuseKnowloomProbe(input: {
  previous: unknown;
  url: string;
  now?: number;
  reuseMs?: number;
}): boolean {
  if (!isRecord(input.previous)) return false;
  if (String(input.previous.url ?? "") !== input.url) return false;
  if (
    input.previous.status === "connected" &&
    Array.isArray(input.previous.tools) &&
    input.previous.tools.length > 0
  ) {
    return true;
  }
  if (input.previous.status !== "failed") return false;
  const probedAt = Number(input.previous.probed_at ?? 0);
  if (!Number.isFinite(probedAt) || probedAt <= 0) return false;
  const now = input.now ?? Date.now();
  const reuseMs = input.reuseMs ?? KNOWLOOM_PROBE_REUSE_MS;
  return now - probedAt < reuseMs;
}

function knowloomServerRecord(
  url: string,
  tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>,
  status: "connected" | "failed",
  error: string,
  probedAt: number,
): Record<string, unknown> {
  return {
    id: KNOWLOOM_SERVER_NAME,
    label: "KnowLoom",
    enabled: true,
    timeout: 30,
    tool_prefix: KNOWLOOM_SERVER_NAME,
    default_risk_level: "medium",
    status,
    error,
    tools,
    resources: [],
    resource_templates: [],
    transport: "streamable_http",
    url,
    headers: {},
    probed_at: probedAt,
  };
}

function removeStaleLock(lockPath: string): void {
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // Missing lock is the success path.
  }
}

async function withMcpIntegrationsLock(
  directory: string,
  body: () => Promise<void>,
): Promise<void> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, ".mcp-integrations.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      removeStaleLock(lockPath);
      if (Date.now() >= deadline) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      await Bun.sleep(25);
    }
  }
  try {
    await body();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

export async function persistAerieKnowloomMcp(input: {
  dataDir: string;
  repositoryId: string;
  url: string;
  listTools?: () => Promise<KnowLoomToolDescriptor[]>;
  now?: () => number;
}): Promise<"unchanged" | "connected" | "failed" | "skipped"> {
  const url = input.url.trim();
  const repositoryId = input.repositoryId.trim();
  if (url === "" || repositoryId === "") return "skipped";
  const dataDir = canonicalAerieDataDir(input.dataDir);
  const path = join(dataDir, "coding", "mcp-integrations.json");
  let outcome: "unchanged" | "connected" | "failed" | "skipped" = "skipped";

  await withMcpIntegrationsLock(dirname(path), async () => {
    let payload: {
      schema_version: string;
      repositories: Record<string, { servers: Record<string, Record<string, unknown>> }>;
    } = { schema_version: MCP_INTEGRATION_SCHEMA, repositories: {} };
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (isRecord(parsed) && isRecord(parsed.repositories)) {
          const repositories: Record<string, { servers: Record<string, Record<string, unknown>> }> = {};
          for (const [repoId, record] of Object.entries(parsed.repositories)) {
            if (!isRecord(record) || !isRecord(record.servers)) continue;
            const servers: Record<string, Record<string, unknown>> = {};
            for (const [name, server] of Object.entries(record.servers)) {
              if (isRecord(server)) servers[name] = server;
            }
            repositories[repoId] = { servers };
          }
          payload = { schema_version: MCP_INTEGRATION_SCHEMA, repositories };
        }
      } catch {
        payload = { schema_version: MCP_INTEGRATION_SCHEMA, repositories: {} };
      }
    }
    const existing = payload.repositories[repositoryId] ?? { servers: {} };
    const previous = existing.servers[KNOWLOOM_SERVER_NAME];
    if (
      input.listTools === undefined &&
      shouldReuseKnowloomProbe({
        previous,
        url,
        ...(input.now === undefined ? {} : { now: input.now() }),
      })
    ) {
      outcome = "unchanged";
      return;
    }

    let tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }> = [];
    let status: "connected" | "failed" = "failed";
    let error = "";
    try {
      const listed = input.listTools === undefined
        ? await new KnowLoomBridge({ endpoint: url, timeoutMs: 2_500 }).listTools()
        : await input.listTools();
      tools = listed.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }));
      status = "connected";
    } catch (cause) {
      error = (cause instanceof Error ? cause.message : String(cause)).slice(0, 2_000);
      warnKnowloomMcp("probe failed", error);
    }
    existing.servers[KNOWLOOM_SERVER_NAME] = knowloomServerRecord(
      url,
      tools,
      status,
      error,
      input.now?.() ?? Date.now(),
    );
    payload.repositories[repositoryId] = existing;

    const temporary = join(dirname(path), `.mcp-integrations.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, path);
      chmodSync(path, 0o600);
    } finally {
      rmSync(temporary, { force: true });
    }
    outcome = status;
  });
  return outcome;
}
