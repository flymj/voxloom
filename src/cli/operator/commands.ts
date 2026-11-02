// `voxloom operator ...`: platform-operator commands against a running service, authenticated with a Bearer token
// (never the `voxloom my` cookie) and gated by an exact Origin.
import { readFileSync } from "node:fs";
import { parseOptions, required, success, type CliResult } from "../../cli-support.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { redact } from "../../secrets/credential-store.ts";
import { OperatorClient, OperatorError, type FetchLike } from "./client.ts";
import {
  canonicalOrigin, deleteOperatorSession, listOperatorSessions, loadOperatorSession, NO_SESSION_HINT,
  operatorSessionSecrets, readLastOrigin, resolveOperatorSession, saveOperatorSession, type OperatorSession,
} from "./session.ts";

export interface OperatorContext {
  paths: VoxLoomPaths;
  json: boolean;
  /** Reads all of stdin (for --token-stdin / --api-key-stdin / --password-stdin). */
  stdin?: () => Promise<string>;
  fetch?: FetchLike;
  /** Mutable per-invocation redaction list: secrets read from stdin are appended so no output can echo them. */
  secrets?: string[];
}

const USAGE = [
  "用法：voxloom operator login --server URL --token-stdin|status|logout",
  "  provisions list|add-provider|share|set-default-model|clear-default-model|remove-provider",
  "  models list|users list|enable|disable|reset-password|agents list|show|create|update|delete|enable|disable|health",
  "  groups list|show --group ID|create --name NAME [--description TEXT]|update --group ID [--name NAME] [--description TEXT]|delete --group ID|members --group ID --users ID,ID|agents --group ID --agents OWNER/AGENT,OWNER/AGENT",
  "[--server URL] [--json]",
].join(" ");

const READ_PATHS: Record<string, string> = {
  provisions: "/api/admin/v1/provisions",
  models: "/api/admin/v1/models",
  users: "/api/admin/v1/users",
  agents: "/api/admin/v1/agents",
  groups: "/api/admin/v1/groups",
  health: "/api/admin/v1/platform/health",
};

export async function runOperator(args: readonly string[], context: OperatorContext): Promise<CliResult> {
  let secrets: string[] = [];
  const collected = context.secrets === undefined ? [] : [...context.secrets];
  // `--json` is normally consumed by runCli; direct callers may still pass it through, so honour it here too.
  const effective = { ...context, json: context.json || args.includes("--json"), secrets: collected };
  try {
    secrets = operatorSessionSecrets(context.paths);
    const result = await dispatch(args.filter((token) => token !== "--json"), effective);
    return redactResult(result, [...secrets, ...collected]);
  } catch (error) {
    const redactions = [...secrets, ...collected, ...operatorSecretsSafe(context.paths)];
    if (error instanceof OperatorError) return failure(error, effective.json, redactions);
    const text = String(redact(error instanceof Error ? error.message : String(error), redactions));
    return { code: 2, stdout: "", stderr: effective.json ? JSON.stringify({ code: "invalid_request", message: text }) : text };
  }
}

function redactResult(result: CliResult, secrets: string[]): CliResult {
  const known = secrets.filter((secret) => secret !== "");
  if (known.length === 0) return result;
  return { ...result, stdout: String(redact(result.stdout, known)), stderr: String(redact(result.stderr, known)) };
}

function operatorSecretsSafe(paths: VoxLoomPaths): string[] {
  try { return operatorSessionSecrets(paths); } catch { return []; }
}

function failure(error: OperatorError, json: boolean, secrets: string[]): CliResult {
  const message = String(redact(error.message, secrets));
  return {
    code: 2,
    stdout: "",
    stderr: json
      ? JSON.stringify({ code: error.code, message, status: error.status })
      : message,
  };
}

/** `--server` may appear anywhere (before or after the command); it is consumed here so every handler sees it. */
function extractServer(args: readonly string[]): { rest: string[]; server: string | undefined } {
  const rest: string[] = [];
  let server: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token !== "--server" && !token.startsWith("--server=")) {
      rest.push(token);
      continue;
    }
    if (server !== undefined) throw new Error("duplicate option --server");
    const value = token === "--server" ? args[++index] : token.slice("--server=".length);
    if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--server requires a value");
    server = value;
  }
  return { rest, server };
}

function clientFor(context: OperatorContext, server: string | undefined): OperatorClient {
  return new OperatorClient(resolveOperatorSession(context.paths, server), context.fetch);
}

async function dispatch(args: readonly string[], context: OperatorContext): Promise<CliResult> {
  const { rest, server } = extractServer(args);
  const [group, action, ...tail] = rest;
  if (group === "login") return login(action === undefined ? tail : [action, ...tail], server, context);
  if (group === "status") return status(action === undefined ? tail : [action, ...tail], server, context);
  if (group === "logout") return logout(action === undefined ? tail : [action, ...tail], server, context);
  if (group === "health") {
    if (action !== undefined) throw new Error(USAGE);
    return read("health", server, context);
  }
  if (group === "provisions") return provisions(action === undefined ? tail : [action, ...tail], server, context);
  if (group === "users") return users(action === undefined ? tail : [action, ...tail], server, context);
  if (group === "groups") return groups(action === undefined ? tail : [action, ...tail], server, context);
  if (group === "models") {
    if (action !== "list" || tail.length > 0) throw new Error(USAGE);
    return read(group, server, context);
  }
  if (group === "agents") return agents(action, tail, server, context);
  throw new Error(USAGE);
}

async function login(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  if (args.some((token) => token === "--token" || token.startsWith("--token="))) {
    throw new Error("不接受 --token（会泄露到进程列表）；请通过 --token-stdin 从标准输入读取");
  }
  const options = parseOptions(args, [], ["--token-stdin"]);
  if (server === undefined) throw new Error("需要 --server URL");
  const origin = canonicalOrigin(server);
  if (!options.flags.has("--token-stdin")) throw new Error("需要 --token-stdin（从标准输入读取 operator token）");
  const token = (await (context.stdin ?? (() => Bun.stdin.text()))()).trim();
  if (token === "") throw new Error("operator token 不能为空");
  const session: OperatorSession = { schemaVersion: 1, origin, token };
  // Verify before storing: an invalid token must leave no credential behind.
  await new OperatorClient(session, context.fetch).request("GET", "/api/admin/v1/session");
  const { schemaVersion: _version, ...stored } = session;
  saveOperatorSession(context.paths, stored);
  return success(context.json ? { origin, operator: true } : `已登录 operator @ ${origin}`, context.json);
}

async function status(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  parseOptions(args, []);
  const sessions = server === undefined
    ? listOperatorSessions(context.paths)
    : [loadOperatorSession(context.paths, canonicalOrigin(server))].filter((item): item is OperatorSession => item !== null);
  if (sessions.length === 0) throw new Error(NO_SESSION_HINT);
  const last = readLastOrigin(context.paths);
  const rows = [];
  for (const session of sessions) {
    let state: "valid" | "expired" | "unreachable" = "valid";
    try { await new OperatorClient(session, context.fetch).request("GET", "/api/admin/v1/session"); }
    catch (error) { state = error instanceof OperatorError && error.code === "operator_token_invalid" ? "expired" : "unreachable"; }
    rows.push({ origin: session.origin, state, default: session.origin === last });
  }
  const label = { valid: "有效", expired: "已过期或失效（凭据已保留，请重新 login）", unreachable: "无法连接服务" } as const;
  return success(context.json
    ? rows
    : rows.map((row) => `${row.default ? "*" : " "} operator @ ${row.origin}  ${label[row.state]}`).join("\n"), context.json);
}

async function logout(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  parseOptions(args, []);
  const session = resolveOperatorSession(context.paths, server);
  deleteOperatorSession(context.paths, session.origin);
  return success(context.json ? { loggedOut: true, origin: session.origin } : `已注销 operator @ ${session.origin}`, context.json);
}

const DEFAULT_MODEL_PATH = "/api/admin/v1/provisions/default-model";

function optionPresent(args: readonly string[], name: string): boolean {
  return args.some((token) => token === name || token.startsWith(`${name}=`));
}

/** Reads a stdin secret and drops only the trailing line break(s), never interior characters. */
async function readStdinSecret(context: OperatorContext): Promise<string> {
  const text = await (context.stdin ?? (() => Bun.stdin.text()))();
  return text.replace(/(?:\r\n|\n|\r)+$/u, "");
}

function parseList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return [...new Set(value.split(",").map((item) => item.trim()).filter((item) => item !== ""))];
}

function provisionSuccess(verb: string, payload: any, context: OperatorContext): CliResult {
  const revision = typeof payload?.revision === "number" ? payload.revision : "?";
  return success(context.json ? payload : `${verb}，revision ${revision}`, context.json);
}

async function provisions(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  const [action, ...tail] = args;
  if (action === "list") {
    if (tail.length > 0) throw new Error(USAGE);
    return read("provisions", server, context);
  }
  if (action === "add-provider") return addProvider(tail, server, context);
  if (action === "share") return shareProvider(tail, server, context);
  if (action === "set-default-model") return setDefaultModel(tail, server, context, false);
  if (action === "clear-default-model") return setDefaultModel(tail, server, context, true);
  if (action === "remove-provider") return removeProvider(tail, server, context);
  throw new Error(USAGE);
}

async function addProvider(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  if (optionPresent(args, "--api-key")) {
    throw new Error("不接受 --api-key（会泄露到进程列表）；请通过 --api-key-stdin 从标准输入读取");
  }
  const options = parseOptions(
    args,
    ["--provider", "--label", "--base-url", "--format", "--models", "--shared-models"],
    ["--api-key-stdin", "--no-share"],
  );
  const providerId = required(options, "--provider");
  const label = required(options, "--label");
  const baseUrl = required(options, "--base-url");
  const apiFormat = options.values.get("--format") ?? "openai";
  if (!["openai", "openai-responses", "anthropic"].includes(apiFormat)) {
    throw new Error("--format 必须是 openai、openai-responses 或 anthropic");
  }
  const models = parseList(options.values.get("--models"));
  const sharedOption = options.values.get("--shared-models");
  if (options.flags.has("--no-share") && sharedOption !== undefined) {
    throw new Error("--no-share 与 --shared-models 不能同时使用");
  }
  const sharedModels = options.flags.has("--no-share") ? [] : sharedOption === undefined ? undefined : parseList(sharedOption);
  let apiKey: string | undefined;
  if (options.flags.has("--api-key-stdin")) {
    apiKey = await readStdinSecret(context);
    if (apiKey === "") throw new Error("API key 不能为空");
    context.secrets?.push(apiKey);
  }
  const payload = await clientFor(context, server).request<any>("POST", "/api/admin/v1/provisions/providers", {
    body: {
      providerId, label, baseUrl, apiFormat, models,
      ...(sharedModels === undefined ? {} : { sharedModels }),
      ...(apiKey === undefined ? {} : { apiKey }),
    },
  });
  return provisionSuccess(`已添加 provider ${providerId}`, payload, context);
}

async function shareProvider(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  const options = parseOptions(args, ["--provider", "--models"]);
  const providerId = required(options, "--provider");
  const client = clientFor(context, server);
  const explicit = options.values.get("--models");
  let models: string[];
  if (explicit === undefined) {
    // Omitting --models means sharing every model currently registered on the provider.
    const current = await client.request<any>("GET", "/api/admin/v1/provisions");
    const provider = (Array.isArray(current?.providers) ? current.providers : []).find((item: any) => item?.providerId === providerId);
    if (provider === undefined) throw new Error(`未找到 provider ${providerId}`);
    models = Array.isArray(provider.models) ? [...provider.models] : [];
  } else {
    models = parseList(explicit);
  }
  const payload = await client.request<any>("POST",
    `/api/admin/v1/provisions/providers/${encodeURIComponent(providerId)}/share`, { body: { models } });
  return provisionSuccess(`已共享 provider ${providerId} 的 ${models.length} 个模型`, payload, context);
}

async function setDefaultModel(
  args: readonly string[],
  server: string | undefined,
  context: OperatorContext,
  clear: boolean,
): Promise<CliResult> {
  const options = parseOptions(args, clear ? [] : ["--provider", "--model"]);
  const selection = clear ? null : { providerId: required(options, "--provider"), model: required(options, "--model") };
  let payload: any;
  try {
    payload = await clientFor(context, server).request<any>("POST", DEFAULT_MODEL_PATH, {
      // Both fields omitted clears the default; the server rejects a half-specified selection.
      body: selection ?? {},
    });
  } catch (error) {
    // The service has no default-model route yet (its fallback is a plain 404 not_found).
    // Report that gap explicitly instead of pretending the change landed or writing around the API.
    if (error instanceof OperatorError && error.status === 404 && error.code === "not_found") {
      throw new OperatorError(
        "server_gap",
        `服务端缺少 default-model 路由（POST ${DEFAULT_MODEL_PATH}），无法${clear ? "清除" : "设置"}平台默认模型；CLI 未伪造成功，请先补齐服务端路由`,
        404,
      );
    }
    throw error;
  }
  return provisionSuccess(clear ? "已清除平台默认模型" : `已设置平台默认模型 ${selection!.providerId}/${selection!.model}`, payload, context);
}

async function removeProvider(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  const options = parseOptions(args, ["--provider"]);
  const providerId = required(options, "--provider");
  const payload = await clientFor(context, server).request<any>("POST",
    `/api/admin/v1/provisions/providers/${encodeURIComponent(providerId)}/delete`, { body: {} });
  return provisionSuccess(`已移除 provider ${providerId}`, payload, context);
}

async function users(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  const [action, ...tail] = args;
  if (action === "list") {
    if (tail.length > 0) throw new Error(USAGE);
    return read("users", server, context);
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(tail, ["--user"]);
    const userId = required(options, "--user");
    const value = await clientFor(context, server).request<any>("POST",
      `/api/admin/v1/users/${encodeURIComponent(userId)}/${action}`, { body: {} });
    if (context.json) return success({ ...(value ?? {}), userId }, true);
    return success(`已${action === "enable" ? "启用" : "停用"}用户 ${userId}`, false);
  }
  if (action === "reset-password") {
    if (optionPresent(tail, "--password")) {
      throw new Error("不接受 --password（会泄露到进程列表）；请通过 --password-stdin 从标准输入读取");
    }
    const options = parseOptions(tail, ["--user"], ["--password-stdin"]);
    const userId = required(options, "--user");
    if (!options.flags.has("--password-stdin")) throw new Error("需要 --password-stdin（从标准输入读取新密码）");
    const password = await readStdinSecret(context);
    if (password === "") throw new Error("密码不能为空");
    if (password.length < 10) throw new Error("密码至少 10 个字符");
    context.secrets?.push(password);
    await clientFor(context, server).request("POST", `/api/admin/v1/users/${encodeURIComponent(userId)}/reset-password`, { body: { password } });
    return success(context.json ? { userId, reset: true } : `已重置用户 ${userId} 的密码`, context.json);
  }
  throw new Error(USAGE);
}

async function agents(action: string | undefined, tail: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  if (action === "list") {
    parseOptions(tail, []);
    return read("agents", server, context);
  }
  if (action === "show") {
    const options = parseOptions(tail, ["--agent"]);
    const agentId = required(options, "--agent");
    const rows = await clientFor(context, server).request<any[]>("GET", "/api/admin/v1/agents");
    const value = (Array.isArray(rows) ? rows : []).find(row => row.agentId === agentId);
    if (value === undefined) throw new Error(`找不到 Agent ${agentId}`);
    return success(context.json ? value : `${value.agentId}  ${value.displayName ?? value.name ?? ""}  版本 ${value.revision ?? "?"}  ${value.enabled === false ? "停用" : "启用"}`, context.json);
  }
  if (action === "create") {
    const options = parseOptions(tail, ["--name", "--model", "--instructions", "--instructions-file", "--access"]);
    const instructionsFile = options.values.get("--instructions-file");
    if (options.values.get("--instructions") !== undefined && instructionsFile !== undefined) throw new Error("--instructions 与 --instructions-file 只能给一个");
    const body = {
      displayName: required(options, "--name"),
      ...(options.values.get("--model") === undefined ? {} : { modelId: options.values.get("--model")! }),
      ...(options.values.get("--access") === undefined ? {} : { pzoneAccess: options.values.get("--access")! }),
      ...(instructionsFile !== undefined ? { instructions: readFileSync(instructionsFile, "utf8") }
        : options.values.get("--instructions") === undefined ? {} : { instructions: options.values.get("--instructions")! }),
    };
    const value = await clientFor(context, server).request<any>("POST", "/api/admin/v1/agents", { body });
    return success(context.json ? value : `已创建 Agent ${value.agentId}：${value.displayName ?? body.displayName}`, context.json);
  }
  const options = parseOptions(tail, ["--agent", "--expected-revision", "--name", "--model", "--instructions", "--instructions-file", "--access"]);
  const agentId = required(options, "--agent");
  const expectedRevision = Number(required(options, "--expected-revision"));
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("--expected-revision 必须是正整数");
  const path = `/api/admin/v1/agents/${encodeURIComponent(agentId)}`;
  if (action === "enable" || action === "disable") {
    const value = await clientFor(context, server).request<any>("POST", `${path}/${action}`, { body: { expectedRevision } });
    return success(context.json ? value : `已${action === "enable" ? "启用" : "停用"} Agent ${agentId}`, context.json);
  }
  if (action === "delete") {
    await clientFor(context, server).request("DELETE", path, { body: { expectedRevision } });
    return success(context.json ? { deleted: true, agentId } : `已删除 Agent ${agentId}`, context.json);
  }
  if (action === "update") {
    const body: Record<string, unknown> = { expectedRevision };
    if (options.values.get("--name") !== undefined) body.displayName = options.values.get("--name");
    if (options.values.get("--model") !== undefined) body.modelId = options.values.get("--model");
    const instructionsFile = options.values.get("--instructions-file");
    if (options.values.get("--instructions") !== undefined && instructionsFile !== undefined) throw new Error("--instructions 与 --instructions-file 只能给一个");
    if (instructionsFile !== undefined) body.instructions = readFileSync(instructionsFile, "utf8");
    else if (options.values.get("--instructions") !== undefined) body.instructions = options.values.get("--instructions");
    if (options.values.get("--access") !== undefined) body.pzoneAccess = options.values.get("--access");
    if (Object.keys(body).length === 1) throw new Error("update 至少需要 --name、--model、--instructions/--instructions-file 或 --access");
    const value = await clientFor(context, server).request<any>("PATCH", path, { body });
    return success(context.json ? value : `已更新 Agent ${agentId}，版本 ${value.revision ?? "?"}`, context.json);
  }
  throw new Error(USAGE);
}

async function groups(args: readonly string[], server: string | undefined, context: OperatorContext): Promise<CliResult> {
  const [action, ...tail] = args;
  if (action === "list") {
    parseOptions(tail, []);
    return read("groups", server, context);
  }
  if (action === "update") {
    const options = parseOptions(tail, ["--group", "--name", "--description"]);
    const groupId = required(options, "--group");
    const body = {
      ...(options.values.get("--name") === undefined ? {} : { name: options.values.get("--name")! }),
      ...(options.values.get("--description") === undefined ? {} : { description: options.values.get("--description")! }),
    };
    if (Object.keys(body).length === 0) throw new Error("update 至少需要 --name 或 --description");
    const value = await clientFor(context, server).request<Record<string, unknown>>("PATCH", `/api/admin/v1/groups/${encodeURIComponent(groupId)}`, { body });
    return success(context.json ? value : `已更新群组 ${groupId}`, context.json);
  }
  if (action === "delete") {
    const options = parseOptions(tail, ["--group"]);
    const groupId = required(options, "--group");
    await clientFor(context, server).request("DELETE", `/api/admin/v1/groups/${encodeURIComponent(groupId)}`, { body: {} });
    return success(context.json ? { deleted: true, groupId } : `已删除群组 ${groupId}`, context.json);
  }
  if (action === "show") {
    const options = parseOptions(tail, ["--group"]);
    const groupId = required(options, "--group");
    const value = await clientFor(context, server).request<Record<string, unknown>>("GET", `/api/admin/v1/groups/${encodeURIComponent(groupId)}`);
    return success(context.json ? value : renderGroup(value), context.json);
  }
  if (action === "create") {
    const options = parseOptions(tail, ["--name", "--description"]);
    const body = {
      name: required(options, "--name"),
      ...(options.values.get("--description") === undefined ? {} : { description: options.values.get("--description")! }),
    };
    const value = await clientFor(context, server).request<Record<string, unknown>>("POST", "/api/admin/v1/groups", { body });
    return success(context.json ? value : `已创建群组 ${String(value.id ?? "")}：${String(value.name ?? body.name)}`, context.json);
  }
  if (action === "members") {
    const options = parseOptions(tail, ["--group", "--users"], [], ["--users"]);
    const groupId = required(options, "--group");
    const users = options.values.get("--users");
    if (users === undefined) throw new Error('需要 --users；传空字符串 "" 可清空全部成员');
    const userIds = parseList(users);
    const value = await clientFor(context, server).request<Record<string, unknown>>("PUT", `/api/admin/v1/groups/${encodeURIComponent(groupId)}/members`, { body: { userIds } });
    return success(context.json ? value : `群组 ${groupId} 现有 ${userIds.length} 名成员`, context.json);
  }
  if (action === "agents") {
    const options = parseOptions(tail, ["--group", "--agents"], [], ["--agents"]);
    const groupId = required(options, "--group");
    const refs = options.values.get("--agents");
    if (refs === undefined) throw new Error('需要 --agents；传空字符串 "" 可清空全部 Agent 授权');
    const agents = parseList(refs).map((ref) => {
      const slash = ref.indexOf("/");
      if (slash <= 0 || slash === ref.length - 1) throw new Error(`Agent 引用必须是 ownerAccountId/agentId：${ref}`);
      return { ownerAccountId: ref.slice(0, slash), agentId: ref.slice(slash + 1) };
    });
    const value = await clientFor(context, server).request<Record<string, unknown>>("PUT", `/api/admin/v1/groups/${encodeURIComponent(groupId)}/agents`, { body: { agents } });
    return success(context.json ? value : `群组 ${groupId} 现可使用 ${agents.length} 个 Agent`, context.json);
  }
  throw new Error(USAGE);
}

function renderGroup(value: Record<string, unknown>): string {
  const agents: any[] = Array.isArray(value.agents) ? value.agents : [];
  const members: string[] = Array.isArray(value.memberIds) ? value.memberIds as string[]
    : Array.isArray(value.userIds) ? value.userIds as string[] : [];
  return [
    `群组 ${String(value.groupId ?? value.id ?? "")}  ${String(value.name ?? "")}`,
    `成员 ${members.length}：${members.join("、") || "无"}`,
    `Agent ${agents.length}：${agents.map((agent: any) => `${agent.ownerAccountId}/${agent.agentId}${agent.missing ? "（已失效）" : ""}`).join("、") || "无"}`,
  ].join("\n");
}

async function read(group: string, server: string | undefined, context: OperatorContext): Promise<CliResult> {
  const value = await clientFor(context, server).request<unknown>("GET", READ_PATHS[group]!);
  if (context.json) return success(value, true);
  return success(render(group, value), false);
}

function render(group: string, value: any): string {
  if (group === "provisions") {
    const providers: any[] = Array.isArray(value?.providers) ? value.providers : [];
    return [`平台供给 版本 ${value?.revision ?? "?"}`, ...providers.map((provider) => `  ${provider.providerId}  ${provider.label ?? ""}  ${(provider.models ?? []).length} 个模型`)].join("\n");
  }
  if (group === "models") {
    const catalog = value?.catalog ?? {};
    const entries = Object.entries(catalog).map(([id, entry]: [string, any]) => `  ${id}  ${entry?.provider ?? ""}/${entry?.model ?? ""}`);
    return [`共享模型目录（${entries.length}）`, ...entries].join("\n");
  }
  if (group === "users") {
    const users: any[] = Array.isArray(value) ? value : [];
    if (users.length === 0) return "还没有账号";
    return users.map((user) => `${user.userId}  ${user.username}  ${user.enabled === false ? "停用" : "启用"}`).join("\n");
  }
  if (group === "agents") {
    const agents: any[] = Array.isArray(value) ? value : [];
    if (agents.length === 0) return "还没有 Agent";
    return agents.map((agent) => `${agent.agentId}  ${agent.displayName ?? agent.name ?? ""}  版本 ${agent.revision}`).join("\n");
  }
  if (group === "groups") {
    const rows: any[] = Array.isArray(value) ? value : [];
    if (rows.length === 0) return "还没有用户组";
    return rows.map((row) => `${row.groupId}  ${row.name}  ${typeof row.memberCount === "number" ? `${row.memberCount} 名成员` : ""}`).join("\n");
  }
  const health = value ?? {};
  const exceptions: any[] = Array.isArray(health.exceptions) ? health.exceptions : [];
  const unknown: any[] = Array.isArray(health.unknown) ? health.unknown : [];
  return [
    `平台健康：${health.accounts ?? 0} 个账号，${exceptions.length} 个异常，${unknown.length} 个未知`,
    ...exceptions.map((item) => `  异常 [${item.kind}] ${item.accountDisplayName ?? item.accountId ?? ""} ${item.label ?? ""}`),
    ...unknown.map((item) => `  未知 ${item.accountId ?? ""} ${item.reason ?? ""}`),
  ].join("\n");
}
