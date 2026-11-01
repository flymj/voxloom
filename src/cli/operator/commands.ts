// `voxloom operator ...`: platform-operator commands against a running service, authenticated with a Bearer token
// (never the `voxloom my` cookie) and gated by an exact Origin.
import { parseOptions, success, type CliResult } from "../../cli-support.ts";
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
  /** Reads all of stdin (for --token-stdin). */
  stdin?: () => Promise<string>;
  fetch?: FetchLike;
}

const USAGE = "用法：voxloom operator login --server URL --token-stdin|status|logout|provisions list|models list|users list|agents list|health";

const READ_PATHS: Record<string, string> = {
  provisions: "/api/admin/v1/provisions",
  models: "/api/admin/v1/models",
  users: "/api/admin/v1/users",
  agents: "/api/admin/v1/agents",
  health: "/api/admin/v1/platform/health",
};

export async function runOperator(args: readonly string[], context: OperatorContext): Promise<CliResult> {
  let secrets: string[] = [];
  // `--json` is normally consumed by runCli; direct callers may still pass it through, so honour it here too.
  const effective = { ...context, json: context.json || args.includes("--json") };
  try {
    secrets = operatorSessionSecrets(context.paths);
    return await dispatch(args.filter((token) => token !== "--json"), effective);
  } catch (error) {
    const redactions = [...secrets, ...operatorSecretsSafe(context.paths)];
    if (error instanceof OperatorError) return failure(error, effective.json, redactions);
    const text = String(redact(error instanceof Error ? error.message : String(error), redactions));
    return { code: 2, stdout: "", stderr: effective.json ? JSON.stringify({ code: "invalid_request", message: text }) : text };
  }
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
  if (group !== undefined && Object.hasOwn(READ_PATHS, group)) {
    if (action !== "list" || tail.length > 0) throw new Error(USAGE);
    return read(group, server, context);
  }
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
  const health = value ?? {};
  const exceptions: any[] = Array.isArray(health.exceptions) ? health.exceptions : [];
  const unknown: any[] = Array.isArray(health.unknown) ? health.unknown : [];
  return [
    `平台健康：${health.accounts ?? 0} 个账号，${exceptions.length} 个异常，${unknown.length} 个未知`,
    ...exceptions.map((item) => `  异常 [${item.kind}] ${item.accountDisplayName ?? item.accountId ?? ""} ${item.label ?? ""}`),
    ...unknown.map((item) => `  未知 ${item.accountId ?? ""} ${item.reason ?? ""}`),
  ].join("\n");
}
