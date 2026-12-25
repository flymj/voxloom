/**
 * What an A2A caller's run may look up or do through MCP (the mount of a2a-tool-grants.ts and the run's knowledge scope), inside a run that has no local workspace. The Runtime registers MCP
 * servers per repository, so such a run cannot mount them; giving it a workspace would open this computer's files to the caller instead. The
 * executor therefore calls the same per-run endpoints itself and offers it as two host operations. Which tools exist,
 * what they may be called with and whether the grant still stands is decided by those endpoints on every call; nothing is decided here.
 */
import { inProcess } from "@aerie/agent-core";
import { z } from "zod";
import { McpClient, McpError, type McpToolResult, type McpTransportClient } from "../mcp/client.ts";
import type { PersonalKnowledgeGrant } from "./knowledge.ts";
import { MCP_MOUNT_TIMEOUT_SECONDS, type McpRunGrant } from "./mcp-mount.ts";

export const GRANTED_TOOLS_PROVIDER_ID = "voxloom.granted-tools";
export const GRANTED_TOOLS_NAMESPACE = "granted_tools";
export const GRANTED_TOOLS_OPERATIONS = ["list", "call"] as const;
/** Below the Runtime's 64 KiB limit for a host capability result, with room for the envelope. */
const RESULT_MAX_BYTES = 60 * 1024;
const LIST_SCHEMAS_MAX_BYTES = 32 * 1024;
const DESCRIPTION_MAX = 300;
/** Tool names of the knowledge scope get this prefix. */
const KNOWLEDGE_PREFIX = "voxloom-knowledge__";

export type GrantedToolsErrorCode = "granted_tools_unavailable" | "granted_tools_invalid_input" | "granted_tools_cancelled" | "granted_tools_timed_out" | "granted_tools_failed";

const name = z.string().min(1).max(320);
const argsSchemas = {
  list: z.object({ tools: z.array(name).min(1).max(10).optional() }).strict(),
  call: z.object({ tool: name, arguments: z.record(z.string(), z.unknown()).optional() }).strict(),
} as const;

const OPERATIONS = {
  list: {
    description: "列出本轮可用的查询与授权工具及其参数格式。工具较多时先只给名称和说明，再用 tools 指定名称取参数格式。",
    parameters: { type: "object", additionalProperties: false, properties: {
      tools: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1, maxLength: 320 }, description: "可选：只看这些工具的完整参数格式。" },
    } },
  },
  call: {
    description: "调用一个已列出的工具。tool 用 list 给出的完整名称（<serverId>__<工具名>），arguments 按它的参数格式填写。",
    parameters: { type: "object", additionalProperties: false, required: ["tool"], properties: {
      tool: { type: "string", minLength: 1, maxLength: 320 },
      arguments: { type: "object", additionalProperties: true },
    } },
  },
};

export interface GrantedToolsCapabilityRun {
  personal: unknown | null;
  /** Set only on a chat-only run: any other run mounts its MCP servers in the Runtime. */
  chatOnly: boolean;
  mcp: McpRunGrant | null;
  knowledge: PersonalKnowledgeGrant | null;
  grantedToolsBinding: inProcess.HostCapabilityBinding | null;
  final: boolean;
  cancelled: boolean;
  deadlineAt: number | null;
}

export function grantedToolsBindingForDispatch(input: { enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number }): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    subject_id: `voxloom.personal:${input.clientRequestId}`,
    subject_revision: input.instructionRevision,
    grants: [{ provider_id: GRANTED_TOOLS_PROVIDER_ID, operations: [...GRANTED_TOOLS_OPERATIONS] }],
  };
}

/** The instruction paragraph: which tools there are and how they are reached in this run. */
export function grantedToolsInstruction(grant: McpRunGrant | null, knowledge: PersonalKnowledgeGrant | null): string {
  return [
    "GRANTED TOOLS",
    "本轮可以使用下列工具，名称为 <serverId>__<工具名>。先用 granted_tools.list 看参数格式，再用 granted_tools.call 调用；调用会直接执行，不再请主人确认。",
    ...(knowledge === null ? [] : [`- 知识库（只读，${knowledge.kbIds.length} 个）：${KNOWLEDGE_PREFIX}query、${KNOWLEDGE_PREFIX}search、${KNOWLEDGE_PREFIX}get_document、${KNOWLEDGE_PREFIX}list_documents、${KNOWLEDGE_PREFIX}list_kbs`]),
    ...(grant?.servers ?? []).map(server => {
      if (server.tools === undefined) return `- ${server.serverId}（${server.label}）：工具清单暂时无法获取，以 granted_tools.list 的结果为准。`;
      const more = (server.more ?? 0) > 0 ? `…等 ${server.more} 个` : "";
      return `- ${server.serverId}（${server.label}）：${server.tools.map(tool => `${server.serverId}__${tool.name}${(tool.level ?? tool.tier) === "read" ? "" : "（写）"}`).join("、") || "（当前没有可用的工具）"}${more}`;
    }),
    "部分工具只接受主人限定的参数值，工具说明里会写明；被拒绝时如实告诉对方，不要换其他途径绕过。",
  ].join("\n");
}

const refusal = (code: GrantedToolsErrorCode, message: string = code) => new inProcess.HostCapabilityError(code, message);
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

/** Cuts text to `max` UTF-8 bytes on a character boundary. */
function cut(text: string, max: number): string {
  const encoded = Buffer.from(text, "utf8");
  return encoded.byteLength <= max ? text : encoded.subarray(0, Math.max(0, max)).toString("utf8").replace(/\uFFFD+$/u, "");
}

function resultOf(result: McpToolResult): Record<string, unknown> {
  const full = { content: result.text, ...(result.structuredContent === undefined || result.text.trim() !== "" ? {} : { structured: result.structuredContent }) };
  if (bytes(full) <= RESULT_MAX_BYTES) return full;
  // JSON escapes can double a text: shrink until the envelope fits.
  const source = result.text.trim() === "" ? JSON.stringify(result.structuredContent) : result.text;
  let limit = RESULT_MAX_BYTES - 1024;
  for (;;) {
    const cutDown = { content: cut(source, limit), truncated: true, note: "结果过长，已截断；请用工具自己的分页或范围参数读取其余部分。" };
    if (bytes(cutDown) <= RESULT_MAX_BYTES) return cutDown;
    limit = Math.floor(limit * 0.7);
  }
}

export function createGrantedToolsCapabilityProvider(options: {
  runForClientRequestId(id: string): GrantedToolsCapabilityRun | undefined;
  /** Replaced in tests. */
  client?: (grant: { url: string; token: string }) => McpTransportClient;
}): inProcess.HostCapabilityProvider {
  const connect = options.client ?? ((grant: { url: string; token: string }) => new McpClient({
    url: grant.url, timeoutMs: MCP_MOUNT_TIMEOUT_SECONDS * 1000, tokenProvider: { header: async () => `Bearer ${grant.token}` },
  }));
  return {
    provider_id: GRANTED_TOOLS_PROVIDER_ID,
    revision: "1",
    namespace: GRANTED_TOOLS_NAMESPACE,
    operations: OPERATIONS,
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("granted_tools_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const origin = options.runForClientRequestId(context.origin_client_request_id || context.client_request_id);
      const run = origin ?? current;
      const binding = run?.grantedToolsBinding ?? null;
      if (run === undefined || origin === undefined || (current !== undefined && current !== origin) || context.provider_id !== GRANTED_TOOLS_PROVIDER_ID
        || run.personal === null || !run.chatOnly || (run.mcp === null && run.knowledge === null) || run.final || binding === null
        || binding.subject_id !== context.subject_id || binding.subject_revision !== context.subject_revision) throw refusal("granted_tools_unavailable");
      if (run.cancelled) throw refusal("granted_tools_cancelled");
      const left = run.deadlineAt === null ? null : run.deadlineAt - Date.now();
      if (left !== null && left <= 0) throw refusal("granted_tools_timed_out");
      const signal = left === null ? context.signal : AbortSignal.any([context.signal, AbortSignal.timeout(left)]);
      const parsed = operation === "list" ? argsSchemas.list.safeParse(args) : operation === "call" ? argsSchemas.call.safeParse(args) : null;
      if (parsed === null || !parsed.success) throw refusal("granted_tools_invalid_input");
      const clients: McpTransportClient[] = [];
      const open = (endpoint: { url: string; token: string }) => { const client = connect(endpoint); clients.push(client); return client; };
      try {
        if ("tool" in parsed.data) {
          const knowledge = parsed.data.tool.startsWith(KNOWLEDGE_PREFIX), endpoint = knowledge ? run.knowledge : run.mcp;
          if (endpoint === null) throw refusal("granted_tools_failed", "unknown tool");
          return resultOf(await open(endpoint).callTool(knowledge ? parsed.data.tool.slice(KNOWLEDGE_PREFIX.length) : parsed.data.tool, parsed.data.arguments ?? {}, { signal }));
        }
        const wanted = (parsed.data as { tools?: string[] }).tools;
        const all = [
          ...(run.knowledge === null ? [] : (await open(run.knowledge).listTools({ signal })).map(tool => ({ ...tool, name: `${KNOWLEDGE_PREFIX}${tool.name}` }))),
          ...(run.mcp === null ? [] : await open(run.mcp).listTools({ signal })),
        ];
        const tools = all.filter(tool => wanted === undefined || wanted.includes(tool.name));
        const brief = tools.map(tool => ({ name: tool.name, description: tool.description.slice(0, DESCRIPTION_MAX) }));
        const full = tools.map(tool => ({ name: tool.name, description: tool.description.slice(0, wanted === undefined ? DESCRIPTION_MAX : 4_000), parameters: tool.inputSchema }));
        if (bytes(full) <= (wanted === undefined ? LIST_SCHEMAS_MAX_BYTES : RESULT_MAX_BYTES)) return { tools: full };
        const note = "参数格式没有全部列出；用 tools 指定更少的工具名称获取。";
        while (bytes({ tools: brief, note }) > RESULT_MAX_BYTES) brief.pop();
        return { tools: brief, note };
      } catch (error) {
        if (error instanceof inProcess.HostCapabilityError) throw error;
        if (context.signal.aborted || run.cancelled) throw refusal("granted_tools_cancelled");
        if (signal.aborted) throw refusal("granted_tools_timed_out");
        // The mount's refusals and upstream errors are already scrubbed; the model needs them to say what happened.
        throw refusal("granted_tools_failed", error instanceof McpError && error.code === "tool_error" ? error.message.slice(0, 900) : "granted_tools_failed");
      } finally {
        await Promise.all(clients.map(client => client.close().catch(() => {})));
      }
    },
  };
}
