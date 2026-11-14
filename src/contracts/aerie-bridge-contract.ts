/**
 * Executable VoxLoom <-> Aerie bridge contract (spec 2026-11-05-voxloom-aerie-call-path-fixes-design.md, section 1.5).
 *
 * Pure builder: reads source files (static scans) and imports constants; no writes, no network. The committed JSON
 * `docs/contracts/voxloom-aerie-bridge.v1.json` must equal its output (tests/aerie-bridge-contract.test.ts).
 */
import { MCP_INBOUND_PATH, MCP_INBOUND_PROTOCOL_VERSION, MCP_INBOUND_SERVER_NAME, MCP_TOOLS, taskPayload } from "../control/catalog.ts";

export interface AerieBridgeContract {
  version: 1;
  bridge: { errorCodes: string[]; reloginCodes: string[]; safeCodes: string[] };
  chat: {
    agentRowKeys: string[];
    errorCodes: string[];
    path: string;
    runTimeoutSeconds: number;
    sessionCapabilityKeys: string[];
  };
  mcp: {
    longPoll: { maxWaitSeconds: number; tools: string[] };
    path: string;
    protocolVersion: string;
    serverName: string;
    submitTaskFiles: { maxFileBytes: number; maxFiles: number; maxTotalBytes: number };
    taskPayloadKeys: string[];
    terminalStatuses: string[];
    toolErrorCodes: string[];
    toolNames: string[];
  };
}

/** Declared constants; implemented in src/chat/http.ts (CHAT_RUN_TIMEOUT_MS) and src/control/execute.ts (get_task/task_events/submit_task). */
export const CHAT_RUN_TIMEOUT_SECONDS = 600;
export const MCP_LONG_POLL = { tools: ["get_task", "task_events"], maxWaitSeconds: 60 } as const;
export const MCP_SUBMIT_TASK_FILES = { maxFiles: 8, maxFileBytes: 524_288, maxTotalBytes: 2_097_152 } as const;
const TERMINAL_STATUSES = ["completed", "failed", "cancelled"];
/** Codes the MCP HTTP layer returns for auth refusals; the authenticator lives in src/admin/console-server.ts. */
const MCP_AUTH_REFUSAL_CODES = ["unauthorized"];
/** Codes the bridge itself emits (src/cli/mcp-bridge/stdio.ts) in addition to the scanned bridge_* names. */
const BRIDGE_FIXED_CODES = ["relogin_required", "response_too_large"];

const root = new URL("../../", import.meta.url);
const read = (path: string): Promise<string> => Bun.file(new URL(path, root)).text();
const uniq = (values: Iterable<string>): string[] => [...new Set(values)].sort();

function scan(source: string, pattern: RegExp): string[] {
  return [...source.matchAll(pattern)].map(match => match[1]!);
}

async function controlSources(): Promise<string[]> {
  const files: string[] = [];
  for await (const path of new Bun.Glob("src/control/*.ts").scan({ cwd: root.pathname })) files.push(path);
  return files.sort();
}

function setLiteral(source: string, name: string): string[] {
  const body = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]`).exec(source)?.[1] ?? "";
  return scan(body, /"([a-z_]+)"/gu);
}

/** Object-literal keys of `capabilities: {` in the chat /session handler (fallback when the export is absent). */
function scanCapabilityKeys(source: string): string[] {
  const body = /capabilities: \{([^}]*)\}/u.exec(source)?.[1] ?? "";
  return scan(body, /^\s*([A-Za-z]+):/gmu);
}

function scanAgentRowKeys(source: string): string[] {
  const body = /(?:interface|type) ChatAgent\b[^{]*\{([^}]*)\}/u.exec(source)?.[1] ?? "";
  return scan(body, /^\s*(?:readonly\s+)?([A-Za-z]+)\??:/gmu);
}

async function chatExport(name: "CHAT_SESSION_CAPABILITY_KEYS" | "CHAT_AGENT_ROW_KEYS"): Promise<string[] | null> {
  try {
    const mod = (await import("../chat/http.ts")) as Record<string, unknown>;
    const value = mod[name];
    return Array.isArray(value) && value.every(item => typeof item === "string") ? value as string[] : null;
  } catch { return null; }
}

export function taskPayloadKeys(): string[] {
  const agent = { ownerAccountId: "o", agentId: "a", revision: 1 };
  const view = {
    request: { requestId: "t", revision: 1, agent, createdAt: 0, revokedAt: null, team: null },
    status: "queued", title: "", input: "", question: null, result: null, attention: null, approvals: [],
  };
  return uniq(Object.keys(taskPayload(view as never)));
}

export function sortKeys<T>(value: T): T {
  if (Array.isArray(value) || value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, sortKeys(item)])) as T;
}

export async function buildAerieBridgeContract(): Promise<AerieBridgeContract> {
  const toolErrorCodes = new Set<string>(MCP_AUTH_REFUSAL_CODES);
  for (const path of [...await controlSources(), "src/mcp/inbound/http.ts"]) {
    const source = await read(path);
    for (const code of [...scan(source, /toolError\(\s*"([a-z_]+)"/gu), ...scan(source, /McpToolError\(\s*"([a-z_]+)"/gu)]) toolErrorCodes.add(code);
  }
  const mcpHttp = await read("src/mcp/inbound/http.ts");
  for (const code of scan(mcpHttp, /\bcode: "([a-z_]+)"/gu)) toolErrorCodes.add(code);
  // execute.ts mapControlError() literal mappings are covered by the toolError scan above.

  const stdio = await read("src/cli/mcp-bridge/stdio.ts");
  const safeCodes = uniq(setLiteral(stdio, "SAFE_CODES"));
  const reloginCodes = uniq(setLiteral(stdio, "RELOGIN_CODES"));

  const chatSources = await Promise.all(["src/chat/http.ts", "src/chat/store.ts", "src/chat/directory.ts"].map(read));
  const chatCodes = chatSources.flatMap(source => scan(source, /new ChatError\(\s*\d+,\s*"([a-z_]+)"/gu));
  const sessionKeys = await chatExport("CHAT_SESSION_CAPABILITY_KEYS") ?? scanCapabilityKeys(chatSources[0]!);
  const agentKeys = await chatExport("CHAT_AGENT_ROW_KEYS") ?? scanAgentRowKeys(await read("src/chat/model.ts"));

  return sortKeys({
    version: 1,
    bridge: {
      errorCodes: uniq([...BRIDGE_FIXED_CODES, ...scan(stdio, /"(bridge_[a-z_]+)"/gu)]),
      reloginCodes,
      safeCodes,
    },
    chat: {
      agentRowKeys: uniq(agentKeys),
      errorCodes: uniq(chatCodes),
      path: "/api/chat/v1",
      runTimeoutSeconds: CHAT_RUN_TIMEOUT_SECONDS,
      sessionCapabilityKeys: uniq(sessionKeys),
    },
    mcp: {
      longPoll: { maxWaitSeconds: MCP_LONG_POLL.maxWaitSeconds, tools: [...MCP_LONG_POLL.tools].sort() },
      path: MCP_INBOUND_PATH,
      protocolVersion: MCP_INBOUND_PROTOCOL_VERSION,
      serverName: MCP_INBOUND_SERVER_NAME,
      submitTaskFiles: { ...MCP_SUBMIT_TASK_FILES },
      taskPayloadKeys: taskPayloadKeys(),
      terminalStatuses: [...TERMINAL_STATUSES].sort(),
      toolErrorCodes: uniq(toolErrorCodes),
      toolNames: uniq(MCP_TOOLS.map(tool => tool.name)),
    },
  } satisfies AerieBridgeContract);
}
