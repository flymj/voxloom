// `voxloom my memory|conversation|account|operator`: thin CLI over the control-plane MCP tools.
// Each verb sends exactly one tools/call; confirmations for destructive operator verbs are server-side proposals.
import { CONFIRMATION_REQUIRED_EXIT_CODE } from "../../agent-config-cli.ts";
import { parseOptions, required, success, type CliResult, type ParsedOptions } from "../../cli-support.ts";
import { McpClient, McpError } from "../../mcp/client.ts";

export interface ControlDeps {
  json: boolean;
  server: (options: ParsedOptions) => string;
  open: (origin: string) => Promise<McpClient>;
  /** Terminal prompt; null when there is no TTY. */
  prompt: (label: string) => Promise<string | null>;
}

type Rest = readonly string[];
type Args = Record<string, unknown>;

function revision(options: ParsedOptions, name = "--revision", mandatory = true): number | undefined {
  const raw = mandatory ? required(options, name) : options.values.get(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

function limit(options: ParsedOptions): number | undefined {
  const raw = options.values.get("--limit");
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("--limit must be a positive integer");
  return value;
}

function csv(raw: string | undefined, name: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "none") return [];
  const items = trimmed.split(",").map((item) => item.trim()).filter(Boolean);
  if (items.length === 0) throw new Error(`${name} must not be empty; use none to clear`);
  return items;
}

function bool(raw: string, name: string): boolean {
  if (raw !== "true" && raw !== "false") throw new Error(`${name} must be true or false`);
  return raw === "true";
}

const defined = (args: Args): Args => Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
const optional = (options: ParsedOptions, name: string): string | undefined => {
  const value = options.values.get(name)?.trim();
  return value === undefined || value === "" ? undefined : value;
};

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Compact lines: arrays become one line of scalar fields per item, objects become `key: value` lines. */
export function renderPayload(payload: unknown): string {
  if (payload === null || typeof payload !== "object") return scalar(payload);
  const line = (item: unknown): string => item !== null && typeof item === "object"
    ? Object.entries(item as Record<string, unknown>).map(([key, value]) => `${key}=${scalar(value)}`).join("  ")
    : scalar(item);
  if (Array.isArray(payload)) return payload.length === 0 ? "(none)" : payload.map(line).join("\n");
  const lines: string[] = [];
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (Array.isArray(value)) lines.push(`${key}:`, ...(value.length === 0 ? ["  (none)"] : value.map((item) => `  ${line(item)}`)));
    else if (value !== null && typeof value === "object") lines.push(`${key}: ${JSON.stringify(value)}`);
    else lines.push(`${key}: ${scalar(value)}`);
  }
  return lines.join("\n");
}

function toolFailure(error: McpError, json: boolean): CliResult {
  let code: string | undefined;
  let message = error.message;
  let extra: Record<string, unknown> = {};
  try {
    const body = JSON.parse(error.message) as unknown;
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      extra = body as Record<string, unknown>;
      if (typeof extra.code === "string") code = extra.code;
      if (typeof extra.message === "string") message = extra.message;
    }
  } catch { /* plain-text error */ }
  if (code === undefined) code = /confirmation_required/u.test(error.message) ? "confirmation_required" : undefined;
  const exit = code === "confirmation_required" ? CONFIRMATION_REQUIRED_EXIT_CODE : 2;
  const text = code === undefined || message.includes(code) ? message : `${code}: ${message}`;
  return { code: exit, stdout: json ? JSON.stringify({ ...extra, ...(code === undefined ? {} : { code }), message }) : "", stderr: json ? "" : text };
}

/** One tools/call. Tool errors keep their code/message and a non-zero exit; payloads print verbatim in --json. */
async function invoke(deps: ControlDeps, options: ParsedOptions, tool: string, args: Args, render?: (payload: any) => string): Promise<CliResult> {
  const mcp = await deps.open(deps.server(options));
  try {
    const result = await mcp.callTool(tool, args);
    let payload: unknown;
    try { payload = JSON.parse(result.text); } catch { throw new Error("服务返回的不是有效 JSON"); }
    if (deps.json) return success(payload, true);
    return success(render === undefined ? renderPayload(payload) : render(payload), false);
  } catch (error) {
    if (error instanceof McpError && error.code === "tool_error") return toolFailure(error, deps.json);
    throw error;
  } finally { await mcp.close().catch(() => undefined); }
}

// ---------- memory ----------

export async function memoryCommand(action: string | undefined, rest: Rest, deps: ControlDeps): Promise<CliResult> {
  const usage = "用法：voxloom my memory list|get|remember|recall|retire|restore|forget --agent ID ...";
  const base = ["--server", "--agent"];
  if (action === "list") {
    const options = parseOptions(rest, [...base, "--status", "--limit"]);
    const status = optional(options, "--status");
    if (status !== undefined && !["active", "pending", "all"].includes(status)) throw new Error("--status must be active, pending or all");
    return invoke(deps, options, "list_memories", defined({ agentId: required(options, "--agent"), status, limit: limit(options) }));
  }
  if (action === "get" || action === "restore") {
    const options = parseOptions(rest, [...base, "--candidate"]);
    return invoke(deps, options, action === "get" ? "get_memory" : "restore_memory", { agentId: required(options, "--agent"), candidateId: required(options, "--candidate") });
  }
  if (action === "remember") {
    const options = parseOptions(rest, [...base, "--text", "--idempotency-key"]);
    return invoke(deps, options, "remember", { agentId: required(options, "--agent"), text: required(options, "--text"), idempotencyKey: optional(options, "--idempotency-key") ?? crypto.randomUUID() });
  }
  if (action === "recall") {
    const options = parseOptions(rest, [...base, "--query", "--limit"]);
    return invoke(deps, options, "recall_memory", defined({ agentId: required(options, "--agent"), query: required(options, "--query"), limit: limit(options) }));
  }
  if (action === "retire") {
    const options = parseOptions(rest, [...base, "--candidate", "--revision"]);
    return invoke(deps, options, "retire_memory", { agentId: required(options, "--agent"), candidateId: required(options, "--candidate"), expectedRevision: revision(options) });
  }
  if (action === "forget") {
    const options = parseOptions(rest, [...base, "--candidate", "--revision"], ["--yes"]);
    const args = { agentId: required(options, "--agent"), candidateId: required(options, "--candidate"), expectedRevision: revision(options) };
    if (!options.flags.has("--yes")) {
      const answer = await deps.prompt(`永久遗忘记忆 ${args.candidateId}（不可恢复）。输入 yes 继续: `);
      if (answer === null) return { code: CONFIRMATION_REQUIRED_EXIT_CODE, stdout: deps.json ? JSON.stringify({ code: "confirmation_required", written: false }) : "", stderr: deps.json ? "" : "遗忘不可恢复，非交互终端请加 --yes 确认" };
      if (answer.trim().toLowerCase() !== "yes") throw new Error("已取消");
    }
    return invoke(deps, options, "forget_memory", args);
  }
  throw new Error(usage);
}

// ---------- conversation ----------

export async function conversationCommand(action: string | undefined, rest: Rest, deps: ControlDeps): Promise<CliResult> {
  if (action === "list") return invoke(deps, parseOptions(rest, ["--server"]), "list_conversations", {});
  if (action === "open") {
    const options = parseOptions(rest, ["--server", "--agent"]);
    return invoke(deps, options, "open_conversation", { agentId: required(options, "--agent") });
  }
  if (action === "state") {
    const options = parseOptions(rest, ["--server", "--installation", "--revision", "--action"]);
    const act = required(options, "--action");
    if (!["pause", "resume", "unbind"].includes(act)) throw new Error("--action must be pause, resume or unbind");
    return invoke(deps, options, "set_conversation_state", { installationId: required(options, "--installation"), expectedRevision: revision(options), action: act });
  }
  if (action === "mode") {
    const options = parseOptions(rest, ["--server", "--installation", "--revision", "--task-mode", "--reply-mode"]);
    const taskMode = optional(options, "--task-mode"), replyMode = optional(options, "--reply-mode");
    if (taskMode === undefined && replyMode === undefined) throw new Error("至少给出 --task-mode 或 --reply-mode");
    return invoke(deps, options, "set_conversation_mode", defined({ installationId: required(options, "--installation"), expectedRevision: revision(options), taskMode, replyMode }));
  }
  throw new Error("用法：voxloom my conversation list|open --agent ID|state --installation ID --revision N --action pause|resume|unbind|mode --installation ID --revision N [--task-mode M] [--reply-mode M]");
}

// ---------- account connection (MCP-backed; `accounts` stays the cookie-based group) ----------

export async function accountCommand(action: string | undefined, rest: Rest, deps: ControlDeps): Promise<CliResult> {
  if (action !== "connect" && action !== "check" && action !== "revoke") throw new Error("用法：voxloom my account connect|check|revoke --provider dws|a1|github  （`accounts` 仍是基于 cookie 的旧命令组）");
  const options = parseOptions(rest, ["--server", "--provider"]);
  const provider = required(options, "--provider");
  if (!["dws", "a1", "github"].includes(provider)) throw new Error("--provider must be dws, a1 or github");
  return invoke(deps, options, "connect_account", { provider, action: action === "connect" ? "begin" : action }, (payload) => {
    const step = (payload?.step ?? payload) as Record<string, unknown>;
    const lines = [`${provider}  ${scalar(payload?.status ?? payload?.state ?? "unknown")}`];
    if (typeof step?.authorizationUrl === "string") lines.push(`打开：${step.authorizationUrl}`);
    if (typeof step?.verificationUrl === "string") lines.push(`打开：${step.verificationUrl}`);
    if (typeof step?.userCode === "string") lines.push(`验证码：${step.userCode}`);
    if (action === "connect") lines.push(`完成后运行：voxloom my account check --provider ${provider}`);
    return lines.join("\n");
  });
}

// ---------- operator (personal MCP profile of an operator ACCOUNT) ----------

export const OPERATOR_USAGE = [
  "用法：voxloom my operator <group> <verb>（账号须列在平台 operatorAccounts 中；危险操作由服务端返回确认提案，原样输出）",
  "  users list | enable|disable --user ID [--revision N] | channel-task --user ID --allowed true|false",
  "  groups list | create --name N [--description D] | update --group ID [--name N] [--description D] [--members a,b|none] [--agent-refs a,b|none] | delete --group ID",
  "  channels list | enable|disable --connection ID --revision N | default-agent --connection ID --revision N --agent ID",
  "  installations list | bind --connection ID --conversation ID --agent ID [--revision N] | state --installation ID --revision N --action ACTION | mode --installation ID --revision N [--task-mode M] [--reply-mode M]",
  "  agent-exports list [--state submitted|imported|withdrawn|rejected] | import --export ID [--model-id M] [--name N] | reject --export ID [--reason R]",
  "  settings get | default-model set [--provider ID] [--model M] | operator-accounts set --accounts a,b",
].join("\n");

export async function operatorCommand(group: string | undefined, verb: string | undefined, rest: Rest, deps: ControlDeps): Promise<CliResult> {
  const S = "--server";
  const bad = (): never => { throw new Error(OPERATOR_USAGE); };
  if (group === "users") {
    if (verb === "list") return invoke(deps, parseOptions(rest, [S]), "list_users", {});
    if (verb === "enable" || verb === "disable") {
      const options = parseOptions(rest, [S, "--user", "--revision"]);
      return invoke(deps, options, "set_user_enabled", defined({ userId: required(options, "--user"), enabled: verb === "enable", expectedRevision: revision(options, "--revision", false) }));
    }
    if (verb === "channel-task") {
      const options = parseOptions(rest, [S, "--user", "--allowed"]);
      return invoke(deps, options, "set_channel_task_permission", { userId: required(options, "--user"), allowed: bool(required(options, "--allowed"), "--allowed") });
    }
    return bad();
  }
  if (group === "groups") {
    if (verb === "list") return invoke(deps, parseOptions(rest, [S]), "list_groups", {});
    if (verb === "create") {
      const options = parseOptions(rest, [S, "--name", "--description"]);
      return invoke(deps, options, "create_group", defined({ name: required(options, "--name"), description: optional(options, "--description") }));
    }
    if (verb === "update") {
      const options = parseOptions(rest, [S, "--group", "--name", "--description", "--members", "--agent-refs"]);
      const args = defined({ groupId: required(options, "--group"), name: optional(options, "--name"), description: optional(options, "--description"), memberIds: csv(options.values.get("--members"), "--members"), agentRefs: csv(options.values.get("--agent-refs"), "--agent-refs") });
      if (Object.keys(args).length === 1) throw new Error("至少给出 --name、--description、--members 或 --agent-refs 之一");
      return invoke(deps, options, "update_group", args);
    }
    if (verb === "delete") {
      const options = parseOptions(rest, [S, "--group"]);
      return invoke(deps, options, "delete_group", { groupId: required(options, "--group") });
    }
    return bad();
  }
  if (group === "channels") {
    if (verb === "list") return invoke(deps, parseOptions(rest, [S]), "list_channels", {});
    if (verb === "enable" || verb === "disable") {
      const options = parseOptions(rest, [S, "--connection", "--revision"]);
      return invoke(deps, options, "set_channel_enabled", { connectionId: required(options, "--connection"), expectedRevision: revision(options), enabled: verb === "enable" });
    }
    if (verb === "default-agent") {
      const options = parseOptions(rest, [S, "--connection", "--revision", "--agent"]);
      return invoke(deps, options, "set_channel_default_agent", { connectionId: required(options, "--connection"), expectedRevision: revision(options), defaultAgentId: required(options, "--agent") });
    }
    return bad();
  }
  if (group === "installations") {
    if (verb === "list") return invoke(deps, parseOptions(rest, [S]), "list_installations", {});
    if (verb === "bind") {
      const options = parseOptions(rest, [S, "--connection", "--conversation", "--agent", "--revision"]);
      return invoke(deps, options, "bind_installation", defined({ connectionId: required(options, "--connection"), conversationId: required(options, "--conversation"), agentId: required(options, "--agent"), expectedRevision: revision(options, "--revision", false) }));
    }
    if (verb === "state") {
      const options = parseOptions(rest, [S, "--installation", "--revision", "--action"]);
      return invoke(deps, options, "set_installation_state", { installationId: required(options, "--installation"), expectedRevision: revision(options), action: required(options, "--action") });
    }
    if (verb === "mode") {
      const options = parseOptions(rest, [S, "--installation", "--revision", "--task-mode", "--reply-mode"]);
      const taskMode = optional(options, "--task-mode"), replyMode = optional(options, "--reply-mode");
      if (taskMode === undefined && replyMode === undefined) throw new Error("至少给出 --task-mode 或 --reply-mode");
      return invoke(deps, options, "set_installation_mode", defined({ installationId: required(options, "--installation"), expectedRevision: revision(options), taskMode, replyMode }));
    }
    return bad();
  }
  if (group === "agent-exports") {
    if (verb === "list") {
      const options = parseOptions(rest, [S, "--state"]);
      return invoke(deps, options, "list_submitted_agent_exports", defined({ state: optional(options, "--state") }));
    }
    if (verb === "import") {
      const options = parseOptions(rest, [S, "--export", "--model-id", "--name"]);
      return invoke(deps, options, "import_agent_export", defined({ exportId: required(options, "--export"), modelId: optional(options, "--model-id"), displayName: optional(options, "--name") }));
    }
    if (verb === "reject") {
      const options = parseOptions(rest, [S, "--export", "--reason"]);
      return invoke(deps, options, "reject_agent_export", defined({ exportId: required(options, "--export"), reason: optional(options, "--reason") }));
    }
    return bad();
  }
  if (group === "settings" && verb === "get") return invoke(deps, parseOptions(rest, [S]), "get_platform_settings", {});
  if (group === "default-model" && verb === "set") {
    const options = parseOptions(rest, [S, "--provider", "--model"]);
    return invoke(deps, options, "set_default_model", defined({ providerId: optional(options, "--provider"), model: optional(options, "--model") }));
  }
  if (group === "operator-accounts" && verb === "set") {
    const options = parseOptions(rest, [S, "--accounts"]);
    const accountIds = csv(required(options, "--accounts"), "--accounts") as string[];
    return invoke(deps, options, "set_operator_accounts", { accountIds });
  }
  return bad();
}
