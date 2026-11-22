/**
 * Wire contract and eligibility of `voxloom_admin`: the in-conversation entry to the control plane. Pure; the parent
 * port (admin-port.ts) executes, the executor capability (src/executor/admin-capability.ts) only relays.
 */
import { z } from "zod";
import type { RunAuthority } from "../run-authority.ts";
import { requesterAccountId } from "../run-authority.ts";
import type { PersonalRequestSource } from "./model.ts";

export type AdminOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; code: string; message: string; details?: Record<string, unknown> | undefined };

/** A payload past this size is replaced by `result_too_large` by the parent, never truncated. */
export const ADMIN_RESULT_MAX_BYTES = 65_536;
const boundedPayload = z.record(z.string(), z.unknown()).refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= ADMIN_RESULT_MAX_BYTES, "admin_result_too_large");
export const adminOutcomeSchema = z.union([
  z.object({ ok: z.literal(true), payload: boundedPayload }).strict(),
  z.object({ ok: z.literal(false), code: z.string().min(1).max(128), message: z.string().max(2_000), details: z.record(z.string(), z.unknown()).optional() }).strict(),
]);
/** Fixed link-level errors (thrown, not returned); everything else is an {@link AdminOutcome}. */
export const ADMIN_LINK_CODES = ["admin_unavailable", "admin_cancelled", "admin_timed_out"] as const;

export interface AdminExecutionPort {
  invoke(name: string, args: Record<string, unknown>, context: { signal: AbortSignal; deadlineAt: number | null }): Promise<AdminOutcome>;
}

export type AdminRefusal = "scheduled_run" | "delegated_run" | "not_account_owner" | "shared_group_run" | "rehearsal" | "unavailable";
export const ADMIN_REFUSAL_REASONS: Record<AdminRefusal, string> = {
  scheduled_run: "定时触发的运行不能管理账号。",
  delegated_run: "由其他 Agent 或外部调用方发起的运行不能管理账号。",
  not_account_owner: "本次运行不是以发起人本人的账号进行（例如群共享身份）。",
  shared_group_run: "使用群共享身份的运行不能管理账号。",
  rehearsal: "演练模式下不能管理账号。",
  unavailable: "此部署暂未开放账号管理。",
};
/** The `SELF_ERROR_CODES` entry that reports a refusal in describe and the 关于你自己 section. */
export const adminRefusalCode = (refusal: AdminRefusal): `admin_${AdminRefusal}` => `admin_${refusal}`;

/** Who may use voxloom_admin: the account itself, in a run it started (an MCP-provider run only when the Agent API door recorded management), outside scheduled, delegated, shared-group and rehearsal runs. */
export function adminRefusal(input: {
  provider: PersonalRequestSource["provider"];
  /** The source's server-written marker: admitted through the Agent API door with a management credential that asked for it (`source.agentApi.management`). */
  agentApiManagement: boolean;
  /** The run is the owner's own Agent API conversation (api: thread): owner-interactive even without the management marker. Absent: false. */
  ownerInteractive?: boolean;
  authority: RunAuthority; delegated: boolean; sharedPlugins: boolean; rehearsal: boolean; wired: boolean;
}): AdminRefusal | null {
  if (input.provider === "routine") return "scheduled_run";
  if (input.provider === "agent" || input.provider === "a2a" || input.provider === "digital_twin") return "delegated_run";
  // A remote MCP run is delegated; the owner's own Agent API conversation is not, marker or no marker.
  if (input.provider === "mcp" && !input.agentApiManagement && !input.ownerInteractive) return "delegated_run";
  if (input.delegated) return "delegated_run";
  const { principal } = input.authority;
  if (principal.kind !== "account" || requesterAccountId(input.authority) !== principal.accountId) return "not_account_owner";
  if (input.sharedPlugins) return "shared_group_run";
  if (input.rehearsal) return "rehearsal";
  if (!input.wired) return "unavailable";
  return null;
}

/**
 * The chat surface of update_agent covers the configurable Agent fields, plus enabled/dryRun. Widening keys
 * stay gated by the owner's confirmation; skills, access and provenance-only fields stay on their own tools/CLI.
 */
export const CHAT_UPDATE_AGENT_KEYS: ReadonlySet<string> = new Set([
  "ref", "expectedRevision", "name", "model", "instructions", "serviceProfile", "thinkingEffort",
  "knowloomKbs", "mcpServers", "workspaceDirectories", "limits", "continuousTask", "a2aPublished",
  "enabled", "dryRun",
]);
export const CHAT_UPDATE_AGENT_REFUSAL = "对话里只能修改名称、模型、指令、服务简介、思考强度、知识库、MCP 挂载、工作目录、额度、持续任务和 A2A 发布开关；技能、访问范围和来源只读字段请在对应工具或应用/CLI 修改。";
/** Chat key -> AgentDefinition field, for the frozen patch of an owner approval. */
export const CHAT_UPDATE_TO_AGENT_FIELD = {
  name: "displayName", model: "modelId", instructions: "instructions", serviceProfile: "serviceProfile",
  thinkingEffort: "thinkingEffort", knowloomKbs: "knowloomKbs", mcpServers: "mcpServers",
  workspaceDirectories: "workspaceDirectories", limits: "limits", continuousTask: "continuousTask", a2aPublished: "a2aPublished",
} as const;
