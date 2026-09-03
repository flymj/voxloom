import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { KnowLoomBridge, type KnowLoomToolDescriptor } from "./knowloom-bridge.ts";

const MCP_INTEGRATION_SCHEMA = "flyclaw.coding.mcp.v1";
const KNOWLOOM_SERVER_NAME = "knowloom";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function knowloomServerRecord(
  url: string,
  tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>,
  status: "connected" | "failed",
  error: string,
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
  };
}

export async function persistAerieKnowloomMcp(input: {
  dataDir: string;
  repositoryId: string;
  url: string;
  listTools?: () => Promise<KnowLoomToolDescriptor[]>;
}): Promise<void> {
  const url = input.url.trim();
  const repositoryId = input.repositoryId.trim();
  if (url === "" || repositoryId === "") return;

  const path = join(input.dataDir, "coding", "mcp-integrations.json");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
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
    isRecord(previous) &&
    previous.url === url &&
    previous.status === "connected" &&
    Array.isArray(previous.tools) &&
    previous.tools.length > 0
  ) {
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
  }
  existing.servers[KNOWLOOM_SERVER_NAME] = knowloomServerRecord(url, tools, status, error);
  payload.repositories[repositoryId] = existing;

  const temporary = join(dirname(path), `.mcp-integrations.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } finally {
    rmSync(temporary, { force: true });
  }
}
