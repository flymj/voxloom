// `voxloom my ...`: signed-in personal commands against a running service. Teams, agents and tasks are dispatched
// through TEAM_ACTIONS / TASK_ACTIONS below.
import { FEATURE_DISABLED_MESSAGE, featureEnabled } from "../../config/features.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { skillArchiveKind } from "../../skills/skill-archive.ts";
import { autoRoleName, CAPABILITY_MISSING_TEXT, publicCapabilitySummary } from "../../accounts/agent-capability.ts";
import { extractAcks, CONFIRMATION_REQUIRED_EXIT_CODE } from "../../agent-config-cli.ts";
import { parseOptions, required, success, type CliResult, type ParsedOptions } from "../../cli-support.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { CredentialStore, redact } from "../../secrets/credential-store.ts";
import { readMaskedSecret } from "../prompt.ts";
import { MyClient, MyError, toMyError, type FetchLike } from "./client.ts";
import { establishMcpSession } from "../mcp-bridge/login.ts";
import { encodeMcpSession, parseMcpSession, parseProfileCookie, readMcpSession, validatePersonalProfile } from "../mcp-bridge/session.ts";
import { McpClient } from "../../mcp/client.ts";
import { accountCommand, conversationCommand, memoryCommand, operatorCommand, type ControlDeps } from "./control-commands.ts";
import {
  canonicalOrigin, listSessions, loadSession, NO_SESSION_HINT, readLastOrigin,
  resolveSession, savePersonalSession, sessionSecrets, type CliSession,
} from "./session.ts";

export interface MyContext {
  paths: VoxLoomPaths;
  json: boolean;
  /** Reads all of stdin (for --password-stdin). */
  stdin?: () => Promise<string>;
  /** Masked interactive prompt; null when there is no TTY. */
  prompt?: (label: string) => Promise<string | null>;
  fetch?: FetchLike;
}

interface Ref { ownerAccountId: string; agentId: string }
interface TeamView {
  teamId: string; name: string; description?: string; enabled: boolean; revision: number;
  coordinator: Ref; members: Array<Record<string, any>>;
  policy?: Record<string, unknown>; instructionsAddendum?: string;
}
interface ChangeItem { key: string; field: string; tier: string; before: unknown; after: unknown }

const PORTABLE_MEMBER_FIELDS = ["role", "brief", "whenToCall", "expectedOutputs", "suggestedWaitSeconds"] as const;

export async function runMy(args: readonly string[], context: MyContext): Promise<CliResult> {
  let secrets: string[] = [];
  // `--json` is normally consumed by runCli; direct callers may still pass it through, so honour it here too.
  const effective = { ...context, json: context.json || args.includes("--json") };
  try {
    secrets = sessionSecrets(context.paths);
    return await dispatch(args.filter((token) => token !== "--json"), effective);
  } catch (error) {
    const redactions = [...secrets, ...sessionSecretsSafe(context.paths)];
    if (error instanceof MyError) return failure(error, effective.json, redactions);
    return { code: 2, stdout: "", stderr: String(redact(error instanceof Error ? error.message : String(error), redactions)) };
  }
}

function sessionSecretsSafe(paths: VoxLoomPaths): string[] {
  try { return sessionSecrets(paths); } catch { return []; }
}

function failure(error: MyError, json: boolean, secrets: string[]): CliResult {
  const message = String(redact(error.message, secrets));
  if (error.code === "confirmation_required") {
    const items = (Array.isArray(error.body.items) ? error.body.items : []) as ChangeItem[];
    const lines = ["此变更需要确认，未写入。逐项确认后重试：", ...items.filter((item) => item.tier === "confirm").map((item) => `  --ack ${item.key}   # ${item.field}: ${brief(item.before)} → ${brief(item.after)}`)];
    return { code: CONFIRMATION_REQUIRED_EXIT_CODE, stdout: json ? JSON.stringify({ code: error.code, items }) : "", stderr: json ? "" : lines.join("\n") };
  }
  let text = message;
  if (error.code === "revision_conflict") {
    const current = error.body.currentRevision;
    text = `版本冲突：对象已被修改${typeof current === "number" ? `（当前版本 ${current}）` : ""}。请重新读取后再提交，未自动重试。`;
  }
  return { code: 2, stdout: "", stderr: json ? JSON.stringify({ code: error.code, message: text, status: error.status, ...(error.body.currentRevision === undefined ? {} : { currentRevision: error.body.currentRevision }) }) : text };
}

function brief(value: unknown): string {
  if (value === null || value === undefined) return "（空）";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

async function dispatch(args: readonly string[], context: MyContext): Promise<CliResult> {
  const [group, action, ...rest] = args;
  if (group === "login") return login(action === undefined ? [] : [action, ...rest], context);
  if (group === "register") return register(action === undefined ? [] : [action, ...rest], context);
  if (group === "status") return status(action === undefined ? [] : [action, ...rest], context);
  if (group === "logout") return logout(action === undefined ? [] : [action, ...rest], context);
  if (group === "team") {
    if (!featureEnabled("teams")) return { code: 2, stdout: "", stderr: FEATURE_DISABLED_MESSAGE };
    return team(action, rest, context);
  }
  if (group === "agent") return agent(action, rest, context);
  if (group === "discover") return discover(action === undefined ? [] : [action, ...rest], context);
  if (group === "knowledge") return knowledge(action === undefined ? [] : [action, ...rest], context);
  if (group === "accounts") return accounts(action, rest, context);
  if (group === "memory" || group === "conversation" || group === "account" || group === "operator") {
    const deps: ControlDeps = {
      json: context.json,
      server: (options) => resolveSession(context.paths, options.values.get("--server")).origin,
      open: (origin) => openPersonalMcp(origin, context),
      prompt: (label) => (context.prompt ?? readMaskedSecret)(label),
    };
    if (group === "memory") return memoryCommand(action, rest, deps);
    if (group === "conversation") return conversationCommand(action, rest, deps);
    if (group === "account") return accountCommand(action, rest, deps);
    return operatorCommand(action, rest[0], rest.slice(1), deps);
  }
  if (group === "receipt") return receipt(action, rest, context);
  if (group === "models" || group === "model") return models(action, rest, context);
  if (group === "task") return task(action, rest, context);
  if (group === "loop") return loops(action, rest, context);
  if (group === "mcp") return mcpServers(action, rest, context);
  if (group === "capability-shares") return capabilityShares(action, rest, context);
  if (group === "grants") return grants(action, rest, context);
  if (group === "skill-library") return skillLibrary(action, rest, context);
  throw new Error("用法：voxloom my login|register|status|logout|team|agent|discover|knowledge|accounts|receipt|task|loop|mcp|capability-shares|grants|skill-library|memory|conversation|account|operator ...");
}

function rejectPassword(args: readonly string[]): void {
  if (args.some((token) => token === "--password" || token.startsWith("--password="))) {
    throw new Error("不接受 --password（会泄露到进程列表）；请使用 --password-stdin 或交互输入");
  }
}

function clientFor(context: MyContext, options: ParsedOptions): MyClient {
  return new MyClient(resolveSession(context.paths, options.values.get("--server")), context.fetch);
}

async function login(args: string[], context: MyContext): Promise<CliResult> {
  rejectPassword(args);
  const options = parseOptions(args, ["--server", "--username"], ["--password-stdin"]);
  const origin = canonicalOrigin(required(options, "--server"));
  const username = required(options, "--username");
  const before = CredentialStore.readPersonalProfile(context.paths.credentialsFile, origin);
  let password: string | null;
  if (options.flags.has("--password-stdin")) {
    const text = await (context.stdin ?? (() => Bun.stdin.text()))();
    password = text.replace(/\r?\n$/u, "");
  } else {
    password = await (context.prompt ?? readMaskedSecret)("密码: ");
  }
  if (password === null) throw new Error("需要 --password-stdin 或交互终端");
  if (password === "") throw new Error("密码不能为空");
  const fetcher = context.fetch ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await fetcher(`${origin}/api/auth/v1/login`, {
      method: "POST", redirect: "error", cache: "no-store",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    } as RequestInit);
  } catch (error) {
    throw new Error(`无法连接 ${origin}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const failed = await toMyError(response, origin);
    if (response.status === 401 && failed.code !== "origin_rejected") throw new MyError("invalid_credentials", "用户名或密码错误", 401);
    if (failed.code === "rate_limited") throw new MyError("rate_limited", "尝试次数过多，请稍后再试", 429);
    throw failed;
  }
  return installPersonalSession(response, origin, username, context, before, "登录");
}

async function register(args: string[], context: MyContext): Promise<CliResult> {
  rejectPassword(args);
  const options = parseOptions(args, ["--server", "--username", "--display-name"], ["--password-stdin"]);
  const origin = canonicalOrigin(required(options, "--server"));
  const username = required(options, "--username").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/u.test(username)) {
    throw new Error("用户名需为 3-64 个字符，以字母或数字开头，可包含字母、数字、下划线、点和短横线");
  }
  const displayName = options.values.get("--display-name")?.trim();
  if (displayName !== undefined && (displayName === "" || displayName.length > 120)) throw new Error("显示名称需为 1-120 个字符");
  let password: string | null;
  if (options.flags.has("--password-stdin")) {
    const text = await (context.stdin ?? (() => Bun.stdin.text()))();
    password = text.replace(/\r?\n$/u, "");
  } else {
    password = await (context.prompt ?? readMaskedSecret)("设置密码: ");
    if (password !== null && password !== "") {
      const confirmation = await (context.prompt ?? readMaskedSecret)("确认密码: ");
      if (confirmation === null) throw new Error("需要 --password-stdin 或交互终端");
      if (confirmation !== password) throw new Error("两次输入的密码不一致");
    }
  }
  if (password === null) throw new Error("需要 --password-stdin 或交互终端");
  if (password.length < 10) throw new Error("密码至少 10 个字符");
  if (password.length > 256) throw new Error("密码不能超过 256 个字符");
  const before = CredentialStore.readPersonalProfile(context.paths.credentialsFile, origin);
  const fetcher = context.fetch ?? ((input, init) => fetch(input, init));
  let response: Response;
  try {
    response = await fetcher(`${origin}/api/auth/v1/register`, {
      method: "POST", redirect: "error", cache: "no-store",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ username, password, ...(displayName === undefined ? {} : { displayName }) }),
    } as RequestInit);
  } catch (error) {
    throw new Error(`无法连接 ${origin}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const failed = await toMyError(response, origin);
    if (response.status === 409) throw new MyError("username_taken", "用户名已被使用，请换一个用户名或直接登录", 409);
    if (failed.code === "rate_limited") throw new MyError("rate_limited", "尝试次数过多，请稍后再试", 429);
    throw failed;
  }
  return installPersonalSession(response, origin, username, context, before, "注册");
}

/** Install one authenticated response as the active local profile; the cookie and MCP token stay one identity. */
async function installPersonalSession(
  response: Response,
  origin: string,
  username: string,
  context: MyContext,
  before: ReturnType<typeof CredentialStore.readPersonalProfile>,
  action: "登录" | "注册",
): Promise<CliResult> {
  let session: CliSession;
  let warning: string | undefined;
  try {
    const cookie = /(?:^|[,;\s])voxloom_session=([^;,\s]+)/u.exec(response.headers.get("set-cookie") ?? "");
    const maxAge = /Max-Age=(\d+)/iu.exec(response.headers.get("set-cookie") ?? "");
    const body = await response.json() as { user?: { userId?: string; username?: string } };
    if (cookie === null || body.user?.userId === undefined) throw new Error(`服务没有返回会话，${action}失败`);
    session = {
      schemaVersion: 1, origin, accountId: body.user.userId, username: body.user.username ?? username,
      expiresAt: Date.now() + Number(maxAge?.[1] ?? 0) * 1000, secret: cookie[1]!,
    };
    if (parseProfileCookie(JSON.stringify(session), origin) === null || session.expiresAt <= Date.now()) throw new Error("服务返回的会话无效");
    const client = new MyClient(session, context.fetch);
    const verified = await client.request<{ user?: { userId?: string } }>("GET", "/api/auth/v1/me");
    if (verified?.user?.userId !== session.accountId) throw new Error(`${action}后会话身份验证失败`);
    try {
      const mcp = await establishMcpSession(client, context.paths, origin, value => {
        savePersonalSession(context.paths, session, encodeMcpSession(origin, value), before);
      });
      warning = mcp.warning;
    } catch {
      // Inbound MCP is optional: keep the verified cookie session instead of failing the whole login.
      const previous = parseMcpSession(before.mcp, origin);
      const reusable = previous !== null && previous.accountId === session.accountId
        && (previous.expiresAt === undefined || previous.expiresAt > Date.now());
      savePersonalSession(context.paths, session, reusable ? before.mcp : null, before);
      warning = reusable
        ? "新 MCP 凭据签发失败，已沿用原有 MCP 凭据；若 MCP 功能异常请重新 voxloom login。"
        : "MCP 凭据未签发（服务可能未启用入站 MCP），MCP 相关功能暂不可用；需要时请重新 voxloom login。";
    }
  } catch {
    // Authentication succeeded, but a complete new profile could not be installed. Never fall back
    // to the previous person. CAS preserves any newer concurrent login, even during remote failure.
    const cleared = CredentialStore.open(context.paths.credentialsFile).replacePersonalProfile(origin, before, { cookie: null, mcp: null });
    throw new Error(`${action}未完成：会话验证或本地凭据保存失败，${cleared ? "旧本地身份已禁用" : "本地身份已由另一登录更换，未删除"}；请重新 voxloom ${action === "注册" ? "register" : "login"}。`);
  }
  const until = new Date(session.expiresAt).toLocaleString("zh-CN", { hour12: false });
  const what = action === "注册" ? "已注册并登录" : "已登录";
  const result = success(context.json ? { origin, accountId: session.accountId, username: session.username, expiresAt: session.expiresAt } : `${what} ${session.username} @ ${origin}，有效期至 ${until}`, context.json);
  return warning === undefined ? result : { ...result, stderr: warning };
}

async function status(args: string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(args, ["--server"]);
  const server = options.values.get("--server");
  const sessions = existsCredentials(context) ? (server === undefined ? listSessions(context.paths) : [loadSession(context.paths, canonicalOrigin(server))].filter((item): item is CliSession => item !== null)) : [];
  if (sessions.length === 0) throw new Error(NO_SESSION_HINT);
  const last = readLastOrigin(context.paths);
  const rows = [];
  for (const session of sessions) {
    validatePersonalProfile(session.origin, CredentialStore.readPersonalProfile(context.paths.credentialsFile, session.origin));
    let state: "valid" | "expired" | "unreachable" = "valid";
    try { await new MyClient(session, context.fetch).request("GET", "/api/auth/v1/me"); }
    catch (error) { state = error instanceof MyError && error.code === "unauthorized" ? "expired" : "unreachable"; }
    rows.push({ origin: session.origin, username: session.username, accountId: session.accountId, expiresAt: session.expiresAt, state, default: session.origin === last });
  }
  const label = { valid: "有效", expired: "已过期或失效（凭据已保留，请重新 login）", unreachable: "无法连接服务" } as const;
  return success(context.json ? rows : rows.map((row) => `${row.default ? "*" : " "} ${row.username} @ ${row.origin}  ${label[row.state]}  有效期至 ${new Date(row.expiresAt).toLocaleString("zh-CN", { hour12: false })}`).join("\n"), context.json);
}

function existsCredentials(context: MyContext): boolean {
  return existsSync(context.paths.credentialsFile);
}

async function logout(args: string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(args, ["--server"]);
  const requested = options.values.get("--server") ?? readLastOrigin(context.paths);
  if (!requested) throw new Error(NO_SESSION_HINT);
  const origin = canonicalOrigin(requested);
  const before = CredentialStore.readPersonalProfile(context.paths.credentialsFile, origin);
  if (before.cookie === null && before.mcp === null) throw new Error(NO_SESSION_HINT);
  const session = parseProfileCookie(before.cookie, origin), mcp = parseMcpSession(before.mcp, origin);
  // Remove locally BEFORE any network await. A later relogin must never be removed by this logout.
  if (!CredentialStore.open(context.paths.credentialsFile).replacePersonalProfile(origin, before, { cookie: null, mcp: null })) {
    return { code: 1, stdout: "", stderr: "本地 profile 已更换，未清除新的登录，请重试注销。" };
  }
  let revoked = false, cookieRevoked = before.cookie === null;
  if (session !== null) {
    const client = new MyClient(session, context.fetch);
    if (mcp?.tokenId !== undefined && mcp.accountId === session.accountId) {
      try { await client.request("DELETE", `/api/auth/v1/tokens/${encodeURIComponent(mcp.tokenId)}`); revoked = true; }
      catch { /* Offline, 401 and 404 do not prove remote revocation. */ }
    }
    try { await client.request("POST", "/api/auth/v1/logout", { body: {} }); cookieRevoked = true; }
    catch { /* Local logout is complete regardless of remote availability. */ }
  }
  const remoteConfirmed = cookieRevoked && (before.mcp === null || revoked);
  const result = success(context.json ? { loggedOut: true, origin, revoked, remoteConfirmed } : `已注销本地登录 @ ${origin}`, context.json);
  return remoteConfirmed ? result : { ...result, code: 1, stderr: "本地已退出；远端会话/MCP 凭据吊销未确认，远端凭据可能仍有效。" };
}

// ---------- teams ----------

function extractMembers(args: readonly string[]): { rest: string[]; members: string[] } {
  const rest: string[] = [];
  const members: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--member" || token.startsWith("--member=")) {
      const value = token === "--member" ? args[++index] : token.slice("--member=".length);
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--member requires a value");
      members.push(value);
    } else rest.push(token);
  }
  return { rest, members };
}

function optionalRevision(options: ParsedOptions): number | undefined {
  const raw = options.values.get("--expected-revision");
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw) || Number(raw) < 1) throw new Error("--expected-revision 必须是正整数");
  return Number(raw);
}

function parseRef(text: string, accountId: string): Ref {
  const slash = text.indexOf("/");
  return slash < 0 ? { ownerAccountId: accountId, agentId: text } : { ownerAccountId: text.slice(0, slash), agentId: text.slice(slash + 1) };
}

function portableTeam(team: TeamView): Record<string, unknown> {
  return {
    name: team.name, description: team.description ?? "", enabled: team.enabled, coordinator: team.coordinator,
    members: team.members.map((member) => ({
      ref: member.ref ?? { ownerAccountId: member.ownerAccountId, agentId: member.agentId },
      ...Object.fromEntries(PORTABLE_MEMBER_FIELDS.filter((field) => member[field] !== undefined).map((field) => [field, member[field]])),
    })),
    policy: team.policy, instructionsAddendum: team.instructionsAddendum ?? "",
    teamId: team.teamId, revision: team.revision,
  };
}

function teamLine(team: TeamView): string {
  return `${team.teamId}  ${team.name}  ${team.enabled ? "启用" : "停用"}  版本 ${team.revision}  成员 ${team.members.length}`;
}

function renderTeam(team: TeamView): string {
  const ref = (value: Ref) => `${value.ownerAccountId}/${value.agentId}`;
  return [
    teamLine(team),
    `协调者：${ref(team.coordinator)}`,
    ...team.members.map((member) => `  成员 ${member.role ?? ""}：${ref(member.ref ?? (member as unknown as Ref))}${member.brief ? ` — ${member.brief}` : ""}`),
    ...(team.policy === undefined ? [] : [`策略：${JSON.stringify(team.policy)}`]),
  ].join("\n");
}

function renderDryRun(result: { before?: unknown; after?: unknown; items?: ChangeItem[] }): string {
  const items = result.items ?? [];
  return ["预演（未写入）：", ...(items.length === 0 ? ["  无变更"] : items.map((item) => `  [${item.tier === "confirm" ? "需确认 --ack " + item.key : "直接生效"}] ${item.field}: ${brief(item.before)} → ${brief(item.after)}`))].join("\n");
}

const TEAM_ACTIONS = ["list", "show", "add", "export", "apply", "enable", "disable", "delete", "check", "preview", "run", "runs", "limits"] as const;

async function team(action: string | undefined, rawArgs: readonly string[], context: MyContext): Promise<CliResult> {
  if (action === undefined || !(TEAM_ACTIONS as readonly string[]).includes(action)) throw new Error(`用法：voxloom my team ${TEAM_ACTIONS.join("|")} ...`);
  const { rest: noAcks, acks } = extractAcks(rawArgs);
  const { rest, members } = extractMembers(noAcks);
  if (members.length > 0 && action !== "add") throw new Error("--member 只用于 team add");
  if (acks.length > 0 && !["add", "apply", "enable", "disable"].includes(action)) throw new Error("--ack 不适用于该命令");
  const json = context.json;
  const ackBody = acks.length === 0 ? {} : { acknowledged: acks };

  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const teams = await clientFor(context, options).request<TeamView[]>("GET", "/api/admin/v1/teams");
    return success(json ? teams : teams.length === 0 ? "还没有团队" : teams.map(teamLine).join("\n"), json);
  }
  const options = parseOptions(rest, ["--server", "--team", "--coordinator", "--name", "--file", "--expected-revision", "--revision", "--input", "--idempotency-key", "--limit"], ["--dry-run"]);
  const client = clientFor(context, options);
  if (["check", "preview", "run", "runs", "limits"].includes(action)) return teamPersonal(action, options, client, context);
  const dryRun = options.flags.has("--dry-run");
  const query = dryRun ? { dryRun: "1" } : undefined;
  const writeResult = (result: any, okText: string): CliResult => {
    if (dryRun) return success(json ? result : renderDryRun(result), json);
    return success(json ? result : okText.replace("{rev}", String(result?.revision ?? "")), json);
  };
  const readRevision = async (teamId: string): Promise<number> =>
    optionalRevision(options) ?? (await client.request<TeamView>("GET", `/api/admin/v1/teams/${encodeURIComponent(teamId)}`)).revision;

  if (action === "show" || action === "export") {
    const teamId = required(options, "--team");
    const found = await client.request<TeamView>("GET", `/api/admin/v1/teams/${encodeURIComponent(teamId)}`);
    if (action === "export") return success(portableTeam(found), json);
    return success(json ? found : renderTeam(found), json);
  }
  if (action === "add") {
    const session = resolveSession(context.paths, options.values.get("--server"));
    const agents = await client.request<any>("GET", "/api/auth/v1/agents");
    const list: Array<Ref & { name: string }> = Array.isArray(agents) ? agents : agents.agents ?? [];
    const lookup = (ref: Ref) => list.find((item) => item.ownerAccountId === ref.ownerAccountId && item.agentId === ref.agentId)
      ?? (() => { throw new Error(`找不到 Agent ${ref.ownerAccountId}/${ref.agentId}（只能引用你拥有或被授权的 Agent）`); })();
    const coordinator = parseRef(required(options, "--coordinator"), session.accountId);
    const coordinatorAgent = lookup(coordinator);
    const taken: string[] = [];
    const memberBodies = members.map((text) => {
      const ref = parseRef(text, session.accountId);
      const role = autoRoleName(lookup(ref).name, taken);
      taken.push(role);
      return { ref, role };
    });
    const body = {
      name: options.values.get("--name") ?? `${coordinatorAgent.name}的团队`,
      enabled: memberBodies.length >= 1, coordinator, members: memberBodies, ...ackBody,
    };
    return writeResult(await client.request("POST", "/api/admin/v1/teams", { body, ...(query === undefined ? {} : { query }) }), "已创建团队，版本 {rev}");
  }
  if (action === "apply") {
    const file = JSON.parse(readFileSync(required(options, "--file"), "utf8")) as Record<string, unknown>;
    const { teamId: fileTeamId, revision: _revision, ...portable } = file;
    const target = options.values.get("--team") ?? (typeof fileTeamId === "string" ? fileTeamId : undefined);
    if (target === undefined) {
      return writeResult(await client.request("POST", "/api/admin/v1/teams", { body: { ...portable, ...ackBody }, ...(query === undefined ? {} : { query }) }), "已创建团队，版本 {rev}");
    }
    const expectedRevision = await readRevision(target);
    // Whole replace: every portable field is sent, nothing is retried on conflict.
    return writeResult(await client.request("PATCH", `/api/admin/v1/teams/${encodeURIComponent(target)}`, { body: { ...portable, expectedRevision, ...ackBody }, ...(query === undefined ? {} : { query }) }), "已更新团队，版本 {rev}");
  }
  const teamId = required(options, "--team");
  if (action === "enable" || action === "disable") {
    const expectedRevision = await readRevision(teamId);
    return writeResult(await client.request("PATCH", `/api/admin/v1/teams/${encodeURIComponent(teamId)}`, { body: { expectedRevision, enabled: action === "enable", ...ackBody }, ...(query === undefined ? {} : { query }) }), `已${action === "enable" ? "启用" : "停用"}团队，版本 {rev}`);
  }
  // delete
  if (dryRun) throw new Error("team delete 不支持 --dry-run");
  const expectedRevision = await readRevision(teamId);
  await client.request("DELETE", `/api/admin/v1/teams/${encodeURIComponent(teamId)}`, { body: { expectedRevision } });
  return success(json ? { deleted: true, teamId } : `已删除团队 ${teamId}`, json);
}

const STATUS_TEXT: Record<string, string> = {
  waiting_for_account: "等待绑定账号", waiting_for_approval: "等待授权", waiting_for_input: "等待补充信息", queued: "排队中", running: "运行中",
  completed: "已完成", failed: "失败", cancelled: "已取消", unknown: "未知", unavailable: "未知",
};

function positiveInt(options: ParsedOptions, flag: string): number | undefined {
  const raw = options.values.get(flag);
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw) || Number(raw) < 1) throw new Error(`${flag} 必须是正整数`);
  return Number(raw);
}

function targetText(target: any): string {
  if (target?.kind === "member") return `成员 ${target.ref?.agentId ?? ""}`;
  if (target?.kind === "field") return `字段 ${target.field}${target.ref ? `（${target.ref.agentId}）` : ""}`;
  return "团队";
}

/** check / preview / run / runs / limits: the team commands that go through the signed-in personal routes. */
async function teamPersonal(action: string, options: ParsedOptions, client: MyClient, context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "limits") {
    const limits = await client.request<any>("GET", "/api/auth/v1/teams/limits");
    return success(json ? limits : [`每任务子调用数：${limits.maxChildrenPerTask}（上限 ${limits.ceilings?.maxChildrenPerTask}）`, `调用深度：${limits.maxDepth}（上限 ${limits.ceilings?.maxDepth}）`, `成员数上限：${limits.maxMembers}`].join("\n"), json);
  }
  const teamId = required(options, "--team");
  const id = encodeURIComponent(teamId);
  const readTeam = () => client.request<TeamView>("GET", `/api/admin/v1/teams/${id}`);
  if (action === "check") {
    const result = await client.request<any>("GET", `/api/auth/v1/teams/${id}/check`);
    const code = result.status === "ready" ? 0 : 1;
    if (json) return { code, stdout: JSON.stringify(result, null, 2), stderr: "" };
    const label = { ready: "就绪", blocked: "被阻断", disabled: "已停用" } as Record<string, string>;
    const lines = [`团队 ${teamId} 版本 ${result.revision}：${label[result.status] ?? result.status}`,
      ...(result.blocking ?? []).map((item: any) => `  阻断 [${targetText(item.target)}] ${item.message}`),
      ...(result.warnings ?? []).map((item: any) => `  提醒 [${targetText(item.target)}] ${item.message}`)];
    return { code, stdout: lines.join("\n"), stderr: "" };
  }
  if (action === "preview") {
    const revision = positiveInt(options, "--revision") ?? (await readTeam()).revision;
    const preview = await client.request<any>("GET", `/api/auth/v1/teams/${id}/preview`, { query: { revision: String(revision) } });
    if (json) return success(preview, true);
    return success([`团队 ${teamId} 版本 ${preview.revision} 的指令预览`, "", `== 协调者 ${preview.coordinator.ref.agentId} ==`, preview.coordinator.text,
      ...preview.members.flatMap((member: any) => ["", `== 成员 ${member.role}（${member.ref.agentId}）==`, member.text])].join("\n"), false);
  }
  if (action === "runs") {
    const limit = positiveInt(options, "--limit") ?? 10;
    const rows = await client.request<any[]>("GET", "/api/auth/v1/personal-tasks", { query: { teamId, limit: String(limit) } });
    if (json) return success(rows, true);
    if (rows.length === 0) return success("还没有运行记录", false);
    return success(rows.map((row) => `${row.request.requestId}  ${STATUS_TEXT[row.status] ?? row.status}  ${new Date(row.request.createdAt).toLocaleString("zh-CN", { hour12: false })}  团队版本 ${row.request.team?.revision ?? "-"}`).join("\n"), false);
  }
  // run
  const input = required(options, "--input");
  const found = await readTeam();
  const teamRevision = optionalRevision(options) ?? found.revision;
  const agents = await client.request<any>("GET", "/api/auth/v1/agents");
  const list: any[] = Array.isArray(agents) ? agents : agents.agents ?? [];
  const coordinator = list.find((item) => item.ownerAccountId === found.coordinator.ownerAccountId && item.agentId === found.coordinator.agentId);
  if (coordinator === undefined) throw new Error(`协调者 ${found.coordinator.ownerAccountId}/${found.coordinator.agentId} 当前不可用`);
  const created = await client.request<any>("POST", "/api/auth/v1/personal-tasks", {
    body: {
      agent: { ownerAccountId: coordinator.ownerAccountId, agentId: coordinator.agentId, revision: coordinator.revision },
      input, idempotencyKey: options.values.get("--idempotency-key") ?? crypto.randomUUID(), team: { teamId, revision: teamRevision },
    },
  });
  const requestId = created.request.requestId as string;
  const link = `${client.origin}/#tasks/${requestId}/collab`;
  return success(json ? { ...created, consoleUrl: link } : [`已提交运行 ${requestId}`, `团队版本：${created.request.team?.revision ?? teamRevision}`, `控制台：${link}`].join("\n"), json);
}

// ---------- models ----------

/**
 * The same sanitized catalog the MCP `list_models` tool returns: model id, label, provider,
 * capabilities and a shared marker. Endpoints and credentials never cross this boundary.
 */
async function models(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  if (action !== "list") throw new Error("用法：voxloom my models list [--server URL] [--json]");
  const options = parseOptions(rest, ["--server"]);
  const result = await clientFor(context, options).request<any>("GET", "/api/auth/v1/models");
  const rows: any[] = Array.isArray(result?.models) ? result.models : [];
  if (context.json) return success(rows, true);
  if (rows.length === 0) return success("没有可用模型", false);
  return success(rows.map((row) => `${row.modelId}  ${row.label ?? ""}  ${row.providerId ?? ""}${row.shared === true ? "（共享）" : ""}`).join("\n"), false);
}

// ---------- discovery ----------

/**
 * One read-only, machine-readable directory for hosts such as Aerie. It uses the same MCP directory and
 * published-entry rules as an Agent call, instead of merging the administrator projection or the old advisor.
 */
async function discover(args: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(args, ["--server", "--query"]);
  const requested = options.values.get("--server") ?? readLastOrigin(context.paths);
  if (requested === undefined || requested === null) throw new Error(NO_SESSION_HINT);
  const origin = canonicalOrigin(requested);
  if (origin === null) throw new Error("--server 必须是规范的服务地址");
  const session = readMcpSession(context.paths, origin);
  if (session === null) throw new Error(`尚未登录或 MCP 凭据不可用，请运行 voxloom login --server ${origin}`);
  const client = new McpClient({
    url: `${origin}/api/mcp/v1`,
    tokenProvider: { header: async () => `Bearer ${session.token}` },
    clientInfo: { name: "voxloom-cli-discover", version: "1" },
    networkDetail: true,
  });
  try {
    const [agentsResult, entriesResult] = await Promise.all([
      client.callTool("list_agents"), client.callTool("list_agent_entries"),
    ]);
    const agents = toolJson(agentsResult) as { agents?: unknown };
    const entries = toolJson(entriesResult) as { entries?: unknown };
    if (!Array.isArray(agents.agents) || !Array.isArray(entries.entries)) throw new Error("服务返回的 Agent 目录格式无效");
    const query = options.values.get("--query")?.trim().toLowerCase();
    const rows = agents.agents.flatMap(item => {
      if (item === null || typeof item !== "object") return [];
      const row = item as Record<string, any>;
      const ownerLabel = typeof row.ownerLabel === "string" && row.ownerLabel !== "" ? row.ownerLabel : null;
      const name = typeof row.name === "string" ? row.name : "";
      const handle = ownerLabel !== null && /^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/u.test(ownerLabel)
        && name !== "" && !/[\s:@/]/u.test(name) ? `@${ownerLabel}:${name}` : null;
      const serviceProfile = row.serviceProfile !== null && typeof row.serviceProfile === "object" ? row.serviceProfile : null;
      const summary = serviceProfile !== null && typeof serviceProfile.tagline === "string" && serviceProfile.tagline !== ""
        ? serviceProfile.tagline : serviceProfile !== null && typeof serviceProfile.intro === "string" ? serviceProfile.intro : "";
      const entry = row.entry !== null && typeof row.entry === "object" ? {
        entryId: row.entry.entryId, audience: row.entry.audience, anonymousExecution: row.entry.anonymousExecution === true,
        revision: row.entry.revision, capabilities: row.entry.capabilities, knowledge: row.entry.knowledge,
      } : null;
      const ref = typeof row.ref === "string" ? row.ref : null;
      return [{ handle, ref, ownerAccountId: row.ownerAccountId, ownerLabel, agentId: row.agentId, name, summary,
        enabled: row.enabled === true, access: row.access, kind: row.kind,
        callable: row.callable !== null && typeof row.callable === "object" ? row.callable : null, entry }];
    }).filter(row => row.ref !== null)
      .filter(row => query === undefined || [row.handle ?? "", row.name, row.ownerLabel ?? "", row.summary].some(value => value.toLowerCase().includes(query)));
    return success(context.json ? { origin, agents: rows, entries: entries.entries } : rows.length === 0 ? "没有可见的 Agent" : rows.map(row => `${row.handle ?? `${row.ownerLabel ?? "?"}:${row.name}`}  ${row.ref}  ${row.entry === null ? "本人/授权" : `${row.entry.audience}${row.entry.anonymousExecution ? "·匿名" : ""}`}  ${row.summary}`).join("\n"), context.json);
  } finally {
    await client.close().catch(() => undefined);
  }
}

function toolJson(result: { text: string }): unknown {
  try { return JSON.parse(result.text); } catch { throw new Error("服务返回的不是有效 JSON"); }
}

// ---------- personal accounts ----------

const ACCOUNT_PROVIDERS = ["a1", "dws", "github"] as const;

async function accounts(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  const usage = "用法：voxloom my accounts list|authorize --provider a1|dws|github|check --provider ...|revoke --provider ...";
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const rows = await clientFor(context, options).request<any[]>("GET", "/api/auth/v1/personal-accounts");
    if (json) return success(rows, true);
    return success(rows.length === 0 ? "没有个人账号" : rows.map(row =>
      `${row.provider}  ${row.state}  ${row.identity?.displayName ?? ""}${row.identity?.organizationId ? ` @ ${row.identity.organizationId}` : ""}  ${row.capabilities?.map((cap: any) => `${cap.id}:${cap.ready ? "ready" : cap.reason ?? "not_ready"}`).join(",") ?? ""}`
    ).join("\n"), false);
  }
  if (action !== "authorize" && action !== "check" && action !== "revoke") throw new Error(usage);
  const options = parseOptions(rest, ["--server", "--provider"]);
  const provider = required(options, "--provider");
  if (!(ACCOUNT_PROVIDERS as readonly string[]).includes(provider)) throw new Error("--provider 必须是 a1、dws 或 github");
  const client = clientFor(context, options);
  const path = `/api/auth/v1/personal-accounts/${provider}`;
  let value: any;
  if (action === "authorize") value = await client.request<any>("POST", `${path}/authorize`, { body: {} });
  else if (action === "check") value = await client.request<any>("POST", `${path}/check`, { body: {} });
  else { await client.request("DELETE", path); value = { provider, revoked: true }; }
  if (json) return success(value, true);
  if (action === "revoke") return success(`已撤销 ${provider}`, false);
  const step = value?.step ?? null;
  return success([
    `${provider}  ${value?.status ?? "unknown"}`,
    ...(step?.authorizationUrl ? [`打开：${step.authorizationUrl}`] : []),
    ...(step?.verificationUrl ? [`打开：${step.verificationUrl}`] : []),
    ...(step?.userCode ? [`验证码：${step.userCode}`] : []),
    "完成后运行：voxloom my accounts check --provider " + provider,
  ].join("\n"), false);
}

// ---------- anonymous receipts ----------

async function receipt(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  if (action !== "forget" && action !== "revoke") throw new Error("用法：voxloom my receipt revoke|forget --task ID [--server URL] [--json]");
  const options = parseOptions(rest, ["--server", "--task"]);
  const taskId = required(options, "--task");
  const origin = canonicalOrigin(options.values.get("--server") ?? readLastOrigin(context.paths) ?? "");
  if (origin === null) throw new Error(NO_SESSION_HINT);
  const store = CredentialStore.open(context.paths.credentialsFile);
  if (action === "revoke") {
    const local = store.getMcpGuestReceipt(origin, taskId);
    if (local === null) throw new Error(`本地没有 ${taskId} 的匿名回执；只能撤回本机持有的回执`);
    const mcp = new McpClient({ url: `${origin}/api/mcp/v1`, clientInfo: { name: "voxloom-cli-receipt", version: "1" }, networkDetail: true });
    try { await mcp.callTool("revoke_task_receipt", { receipt: local }); }
    finally { await mcp.close().catch(() => undefined); }
    store.deleteMcpGuestReceipt(origin, taskId);
    return success(context.json ? { origin, taskId, revoked: true } : `已撤销任务回执 ${taskId}`, context.json);
  }
  store.deleteMcpGuestReceipt(origin, taskId);
  return success(context.json ? { origin, taskId, localReceiptForgotten: true } : `已遗忘本地任务回执 ${taskId}；服务端匿名凭据仍受会话有效期约束`, context.json);
}

// ---------- agents ----------

/** `--instructions` or `--instructions-file`: at most one, and the file's contents are read once. */
function instructionText(options: ParsedOptions): string | undefined {
  const inline = options.values.get("--instructions");
  const file = options.values.get("--instructions-file");
  if (inline !== undefined && file !== undefined) throw new Error("需要且只能给出 --instructions 或 --instructions-file 之一");
  if (file !== undefined) return readFileSync(file, "utf8");
  return inline;
}

/** Human wording for the persisted selection; the sentinel is not an executor model id. */
function modelLabel(row: any): string {
  const modelId = row?.modelId ?? row?.effectiveModelId;
  if (modelId !== "platform:default") return String(modelId ?? "未设置");
  return row?.effectiveModelId && row.effectiveModelId !== "platform:default"
    ? `跟随平台默认（当前 ${row.effectiveModelId}）` : "跟随平台默认";
}

async function agent(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "inspect") return agentInspect(rest, context);
  if (action === "skills") return agentSkills(rest, context);
  if (action === "skill") return agentSkill(rest, context);
  if (action === "configure") return agentConfigure(rest, context);
  if (action === "export" || action === "exports" || action === "export-withdraw") return agentExport(action, rest, context);
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const client = clientFor(context, options);
    // The personal projection carries access and capability text; the admin list carries the definition
    // (displayName, modelId, instructions), so merge it in by Agent id when it is available.
    const [result, definitions] = await Promise.all([
      client.request<any>("GET", "/api/auth/v1/agents"),
      client.request<any[]>("GET", "/api/admin/v1/agents").catch(() => [] as any[]),
    ]);
    const list: any[] = Array.isArray(result) ? result : result.agents ?? [];
    const detail = new Map<string, any>();
    for (const item of Array.isArray(definitions) ? definitions : []) detail.set(item.agentId, item);
    const rows = list.map((item) => ({
      ...(detail.get(item.agentId) ?? {}), ...item,
      publicCapabilitySummary: publicCapabilitySummary(item.serviceProfile),
    }));
    return success(json ? rows : rows.length === 0 ? "没有可用的 Agent" : rows.map((row) => `${row.ownerAccountId}/${row.agentId}  ${row.name}  — ${row.publicCapabilitySummary || CAPABILITY_MISSING_TEXT}  模型 ${modelLabel(row)}`).join("\n"), json);
  }
  if (action === "entries") {
    const options = parseOptions(rest, ["--server"]);
    const value = await clientFor(context, options).request<any>("GET", "/api/auth/v1/agent-entries");
    const rows: any[] = Array.isArray(value) ? value : value.entries ?? [];
    return success(json ? rows : rows.length === 0 ? "没有已发布入口" : rows.map(row =>
      `${row.ownerAccountId}/${row.agentId}  入口 ${row.entryId}  版本 ${row.revision}  ${row.audience}${row.anonymousExecution ? "（匿名执行）" : ""}  插件 ${row.capabilities?.plugins?.map((item: any) => `${item.pluginId}:${item.level}`).join(",") || "无"}  MCP ${row.capabilities?.mcp?.map((item: any) => item.serverId).join(",") || "无"}  知识库 ${row.knowledge?.join(",") || "无"}`
    ).join("\n"), json);
  }
  if (action === "publish" || action === "unpublish") {
    const options = parseOptions(rest, ["--server", "--agent", "--expected-revision", "--audience", "--plugins", "--mcp", "--knowledge"], ["--anonymous-execution"]);
    const client = clientFor(context, options);
    const agentId = required(options, "--agent");
    const path = `/api/auth/v1/agent-entries/${encodeURIComponent(agentId)}`;
    if (action === "unpublish") {
      const expectedRevision = Number(required(options, "--expected-revision"));
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("--expected-revision 必须是正整数");
      const value = await client.request<any>("DELETE", path, { body: { expectedRevision } });
      return success(json ? value : `已撤销入口 ${value.entryId}，版本 ${value.revision}`, json);
    }
    const expectedRevision = Number(required(options, "--expected-revision"));
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("--expected-revision 必须是正整数");
    const audience = required(options, "--audience");
    if (!["granted", "registered", "public"].includes(audience)) throw new Error("--audience 必须是 granted|registered|public");
    const anonymous = options.flags.has("--anonymous-execution");
    // Opening an Agent to everyone (or to anonymous execution) is an owner decision, never something a
    // non-interactive shell can pass on the owner's behalf.
    if (audience === "public" || anonymous) {
      await confirmInTerminal(context, `将 ${agentId} 发布为 ${audience}${anonymous ? " 并允许匿名执行" : ""}。输入 yes 继续: `, "已取消发布");
    }
    const plugins = (options.values.get("--plugins") ?? "").split(",").filter(Boolean).map((item) => {
      const [pluginId, level] = item.split(":");
      if (!pluginId || !["read", "write", "high"].includes(level ?? "")) throw new Error(`--plugins 项必须是 pluginId:read|write|high：${item}`);
      return { pluginId, level: level as "read" | "write" | "high" };
    });
    const mcp = new Map<string, Array<{ name: string; level: "read" | "write" | "high" }>>();
    for (const item of (options.values.get("--mcp") ?? "").split(",").filter(Boolean)) {
      const [serverId, name, level] = item.split(":");
      if (!serverId || !name || !["read", "write", "high"].includes(level ?? "")) throw new Error(`--mcp 项必须是 serverId:tool:read|write|high：${item}`);
      const tools = mcp.get(serverId) ?? [];
      tools.push({ name, level: level as "read" | "write" | "high" });
      mcp.set(serverId, tools);
    }
    const value = await client.request<any>("PUT", path, { body: {
      expectedRevision, audience, anonymousExecution: anonymous,
      capabilities: { plugins, mcp: [...mcp].map(([serverId, tools]) => ({ serverId, tools })) },
      knowledge: (options.values.get("--knowledge") ?? "").split(",").map(item => item.trim()).filter(Boolean),
    } });
    return success(json ? value : `已发布入口 ${value.entryId}，版本 ${value.revision}，受众 ${value.audience}`, json);
  }
  if (action === "create") {
    const options = parseOptions(
      rest,
      ["--server", "--name", "--model", "--instructions", "--instructions-file", "--access"],
      ["--a2a-published", "--no-a2a-published"],
    );
    const name = required(options, "--name");
    const instructions = instructionText(options);
    const model = options.values.get("--model");
    const access = options.values.get("--access");
    if (access !== undefined && !["off", "registered", "public"].includes(access)) throw new Error("--access 必须是 off|registered|public");
    const published = options.flags.has("--a2a-published") ? true : options.flags.has("--no-a2a-published") ? false : undefined;
    if (options.flags.has("--a2a-published") && options.flags.has("--no-a2a-published")) throw new Error("--a2a-published 与 --no-a2a-published 只能给一个");
    // No model guessed here: the server resolves the platform default shared model and reports the actual one.
    const created = await clientFor(context, options).request<any>("POST", "/api/admin/v1/agents", {
      body: {
        displayName: name,
        ...(model === undefined ? {} : { modelId: model }),
        ...(instructions === undefined ? {} : { instructions }),
        ...(access === undefined ? {} : { pzoneAccess: access }),
        ...(published === undefined ? {} : { a2aPublished: published }),
      },
    });
    const row = { ...created, name: created.displayName ?? created.name, defaultModel: model === undefined };
    return success(json ? row : `已创建 Agent ${row.agentId}：${row.name}，模型 ${modelLabel(row)}`, json);
  }
  if (action === "delete") {
    const options = parseOptions(rest, ["--server", "--agent", "--expected-revision"]);
    const client = clientFor(context, options);
    const agentId = required(options, "--agent");
    const own = await client.request<any[]>("GET", "/api/admin/v1/agents");
    const current = own.find((item) => item.agentId === agentId);
    if (current === undefined) throw new Error(`找不到你拥有的 Agent ${agentId}`);
    const expectedRevision = optionalRevision(options) ?? current.revision;
    await client.request("DELETE", `/api/admin/v1/agents/${encodeURIComponent(agentId)}`, { body: { expectedRevision } });
    return success(json ? { deleted: true, agentId } : `已删除 Agent ${agentId}`, json);
  }
  if (action === "show" || action === "update") {
    const options = action === "show"
      ? parseOptions(rest, ["--server", "--agent"])
      : parseOptions(rest, ["--server", "--agent", "--ability", "--profile-file", "--expected-revision", "--name", "--model", "--instructions", "--instructions-file", "--access"], ["--a2a-published", "--no-a2a-published", "--enable", "--disable"]);
    const client = clientFor(context, options);
    const agentId = required(options, "--agent");
    const path = `/api/admin/v1/agents/${encodeURIComponent(agentId)}`;
    // There is no GET /agents/:id route in the admin tree, so the own-Agent list is the read path.
    const own = await client.request<any[]>("GET", "/api/admin/v1/agents");
    const current = own.find((item) => item.agentId === agentId);
    if (current === undefined) throw new Error(`找不到你拥有的 Agent ${agentId}`);
    if (action === "show") {
      const summary = publicCapabilitySummary(current.serviceProfile);
      return success(json ? { ...current, publicCapabilitySummary: summary } : `${current.agentId}  ${current.displayName ?? current.name}  版本 ${current.revision}  模型 ${modelLabel(current)}\n能力说明：${summary || CAPABILITY_MISSING_TEXT}`, json);
    }
    const ability = options.values.get("--ability");
    const profileFile = options.values.get("--profile-file");
    const name = options.values.get("--name");
    const model = options.values.get("--model");
    const instructions = instructionText(options);
    const access = options.values.get("--access");
    if (access !== undefined && !["off", "registered", "public"].includes(access)) throw new Error("--access 必须是 off|registered|public");
    const published = options.flags.has("--a2a-published") ? true : options.flags.has("--no-a2a-published") ? false : undefined;
    if (published !== undefined && options.flags.has("--a2a-published") && options.flags.has("--no-a2a-published")) throw new Error("--a2a-published 与 --no-a2a-published 只能给一个");
    const toggle = options.flags.has("--enable") ? "enable" : options.flags.has("--disable") ? "disable" : undefined;
    if (options.flags.has("--enable") && options.flags.has("--disable")) throw new Error("--enable 与 --disable 只能给一个");
    if (toggle !== undefined) {
      if (name !== undefined || model !== undefined || instructions !== undefined || access !== undefined || published !== undefined || ability !== undefined || profileFile !== undefined) {
        throw new Error("--enable/--disable 必须单独使用");
      }
      const expectedRevision = optionalRevision(options) ?? current.revision;
      const toggled = await client.request<any>("POST", `${path}/${toggle}`, { body: { expectedRevision } });
      return success(json ? toggled : `已${toggle === "enable" ? "启用" : "停用"} Agent ${agentId}，版本 ${toggled.revision}`, json);
    }
    if (ability === undefined && profileFile === undefined && name === undefined && model === undefined && instructions === undefined && access === undefined && published === undefined) {
      throw new Error("至少给出 --name、--model、--instructions、--instructions-file、--access、--a2a-published/--no-a2a-published、--ability 或 --profile-file 之一");
    }
    if (ability !== undefined || profileFile !== undefined) {
      if ((ability === undefined) === (profileFile === undefined)) throw new Error("需要且只能给出 --ability 或 --profile-file 之一");
      if (name !== undefined || model !== undefined || instructions !== undefined || access !== undefined || published !== undefined) throw new Error("--ability/--profile-file 不能与其他配置选项同时使用");
      const overlay = ability !== undefined ? { intro: ability } : JSON.parse(readFileSync(profileFile!, "utf8")) as Record<string, unknown>;
      // serviceProfile is strict with all five fields, so merge over the current one.
      const serviceProfile = { ...(current.serviceProfile ?? { portrait: "robot", specialty: "", tagline: "", intro: "", example: "" }), ...overlay };
      const expectedRevision = optionalRevision(options) ?? current.revision;
      const updated = await client.request<any>("PATCH", path, { body: { expectedRevision, serviceProfile } });
      return success(json ? updated : `已更新 ${agentId} 的能力说明，版本 ${updated.revision}`, json);
    }
    // Read the current revision once, then PATCH; a conflict is reported, never retried.
    const expectedRevision = optionalRevision(options) ?? current.revision;
    const updated = await client.request<any>("PATCH", path, {
      body: {
        expectedRevision,
        ...(name === undefined ? {} : { displayName: name }),
        ...(model === undefined ? {} : { modelId: model }),
        ...(instructions === undefined ? {} : { instructions }),
        ...(access === undefined ? {} : { pzoneAccess: access }),
        ...(published === undefined ? {} : { a2aPublished: published }),
      },
    });
    return success(json ? updated : `已更新 Agent ${agentId}，版本 ${updated.revision}，模型 ${modelLabel({ ...updated, modelId: model ?? current.modelId })}`, json);
  }
  throw new Error("用法：voxloom my agent list|create|export AGENT_ID [--kb KB[,KB...]] [--note TEXT]|exports|export-withdraw --export ID|inspect --agent ID|skills --agent ID|skill install --agent ID --name NAME|configure --agent ID [--knowledge KB[,KB...]|none] [--mcp-server ID[,ID...]|none] [--skill NAME[,NAME...]|none] [--continuous-task true|false] [--dry-run] [--ack KEY] [--expected-revision N]|show --agent ID|update --agent ID ...|delete --agent ID [--expected-revision N]");
}

/** `my agent export|exports|export-withdraw`: hand a snapshot of an Agent to the platform operator (E1). Knowledge bases travel only when named with --kb. */
async function agentExport(action: "export" | "exports" | "export-withdraw", rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  const API = "/api/auth/v1/agent-exports";
  const line = (row: any): string => `${row.exportId}  ${row.displayName}  ${row.state}${row.platformAgentId ? `  平台 Agent ${row.platformAgentId}` : ""}${row.missing?.length ? `  缺项 ${row.missing.map((item: any) => `${item.kind}:${item.id}`).join(",")}` : ""}${row.knowledge?.length ? `  知识库 ${row.knowledge.map((item: any) => item.kbId).join(",")}` : ""}${row.reason ? `  原因 ${row.reason}` : ""}`;
  if (action === "exports") {
    const options = parseOptions(rest, ["--server"]);
    const value = await clientFor(context, options).request<any>("GET", API);
    const rows: any[] = value?.exports ?? [];
    return success(json ? rows : rows.length === 0 ? "没有导出记录" : rows.map(line).join("\n"), json);
  }
  if (action === "export-withdraw") {
    const options = parseOptions(rest, ["--server", "--export"]);
    const value = await clientFor(context, options).request<any>("POST", `${API}/${encodeURIComponent(required(options, "--export"))}/withdraw`, { body: {} });
    return success(json ? value.export : `已撤回导出 ${value.export.exportId}`, json);
  }
  const positional = rest[0] !== undefined && !rest[0].startsWith("--") ? rest[0] : undefined;
  const options = parseOptions(positional === undefined ? rest : rest.slice(1), ["--server", "--agent", "--kb", "--note"]);
  const agentId = positional ?? required(options, "--agent");
  const kb = options.values.get("--kb");
  const knowledgeKbIds = kb === undefined ? [] : kb.split(",").map(item => item.trim()).filter(Boolean);
  if (kb !== undefined && knowledgeKbIds.length === 0) throw new Error("--kb 需要至少一个知识库 ID（不带知识库时省略 --kb）");
  const note = options.values.get("--note")?.trim();
  const value = await clientFor(context, options).request<any>("POST", API, { body: { agentId, knowledgeKbIds, ...(note ? { note } : {}) } });
  const row = value.export;
  const lines = [`已提交导出 ${row.exportId}（${row.displayName}）`, ...(row.missing?.length ? [`operator 导入时还需要：${row.missing.map((item: any) => `${item.kind}:${item.id}`).join("、")}`] : []), row.knowledge?.length ? `已向平台开放只读检索：${row.knowledge.map((item: any) => item.kbId).join("、")}` : "未带知识库"];
  return success(json ? row : lines.join("\n"), json);
}

/** Install one account-library skill onto an Agent, then select it through configure. */
async function agentSkill(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const [action, ...tail] = rest;
  if (action !== "install") throw new Error("用法：voxloom my agent skill install --agent ID --name NAME [--force] [--json]");
  const options = parseOptions(tail, ["--server", "--agent", "--name"], ["--force"]);
  const session = resolveSession(context.paths, options.values.get("--server"));
  const ref = parseRef(required(options, "--agent"), session.accountId);
  const name = required(options, "--name");
  const value = await clientFor(context, options).request<any>("POST", `/api/admin/v1/agents/${encodeURIComponent(ref.agentId)}/skills/from-library`, {
    body: { name, force: options.flags.has("--force") },
  });
  if (context.json) return success(value, true);
  return success(`已从技能库安装 ${value?.installed?.name ?? name} 到 ${ref.agentId}；用 my agent configure --skill ${value?.installed?.name ?? name} 选择它`, false);
}

/** Installed Agent skills, not the account skill library; only installed names can be selected. */
async function agentSkills(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(rest, ["--server", "--agent"]);
  const session = resolveSession(context.paths, options.values.get("--server"));
  const ref = parseRef(required(options, "--agent"), session.accountId);
  const value = await clientFor(context, options).request<any>("GET", `/api/admin/v1/agents/${encodeURIComponent(ref.agentId)}/skills`);
  const installed: any[] = Array.isArray(value?.skills) ? value.skills : [];
  const selected: any[] = Array.isArray(value?.selected) ? value.selected : [];
  if (context.json) return success({ installed, selected }, true);
  return success([
    `已安装技能：${installed.length === 0 ? "无" : ""}`,
    ...installed.map(skill => `  ${skill.name}  ${String(skill.digest).slice(0, 12)}  ${skill.description ?? ""}`),
    `当前选中：${selected.length === 0 ? "无" : selected.map(skill => skill.name).join(", ")}`,
  ].join("\n"), false);
}

/** Owner-facing resources come from the MCP get_agent contract, not the administrator list. */
async function agentInspect(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(rest, ["--server", "--agent"]);
  const session = resolveSession(context.paths, options.values.get("--server"));
  const ref = parseRef(required(options, "--agent"), session.accountId);
  const mcp = await openPersonalMcp(session.origin, context);
  try {
    const value = toolJson(await mcp.callTool("get_agent", { ref: `${ref.ownerAccountId}/${ref.agentId}` })) as Record<string, any>;
    if (context.json) return success(value, true);
    const definition = value.definition !== null && typeof value.definition === "object" ? value.definition : null;
    if (definition === null) throw new Error("只能检查自己拥有的 Agent 的完整资源");
    const resources = definition as Record<string, any>;
    const skills: any[] = Array.isArray(resources.skills) ? resources.skills : [];
    return success([
      `${value.agentId ?? ref.agentId}  ${value.name ?? ""}  版本 ${value.revision ?? "?"}  ${value.enabled === false ? "已停用" : "启用"}`,
      `模型：${value.modelSource === "platform_default" || resources.modelId === "platform:default" ? "跟随平台默认" : resources.modelId ?? "未知"}`,
      `知识库：${Array.isArray(resources.knowloomKbs) && resources.knowloomKbs.length > 0 ? resources.knowloomKbs.join(", ") : "未绑定"}`,
      `MCP：${Array.isArray(resources.mcpServers) && resources.mcpServers.length > 0 ? resources.mcpServers.join(", ") : "未绑定"}`,
      `Skills：${skills.length > 0 ? skills.map(skill => skill.name ?? skill.digest?.slice(0, 12)).join(", ") : "未绑定"}`,
      `持续任务：${resources.continuousTask?.enabled === true ? "开启" : "关闭"}`,
      ...(value.entry === undefined ? [] : [`发布入口：${value.entry.entryId}  ${value.entry.audience}  版本 ${value.entry.revision}`]),
    ].join("\n"), false);
  } finally { await mcp.close().catch(() => undefined); }
}

/** Confirm in the person's terminal. `readMaskedSecret` returns null without a TTY, so this also gates non-interactive shells. */
async function confirmInTerminal(context: MyContext, label: string, cancelled = "已取消"): Promise<void> {
  const answer = await (context.prompt ?? readMaskedSecret)(label);
  if (answer === null) throw new Error("确认变更需要交互终端；请在终端中运行，或在控制台完成");
  if (answer.trim().toLowerCase() !== "yes") throw new Error(cancelled);
}

function listFlag(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "none") return [];
  const items = trimmed.split(",").map(item => item.trim()).filter(Boolean);
  if (items.length === 0) throw new Error("列表不能为空；清空请填写 none");
  if (new Set(items).size !== items.length) throw new Error("列表中有重复项");
  return items;
}

async function agentConfigure(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const { rest: withoutAcks, acks } = extractAcks(rest);
  const options = parseOptions(withoutAcks, [
    "--server", "--agent", "--expected-revision", "--knowledge", "--mcp-server", "--skill", "--continuous-task",
  ], ["--dry-run"]);
  const session = resolveSession(context.paths, options.values.get("--server"));
  const ref = parseRef(required(options, "--agent"), session.accountId);
  const mcp = await openPersonalMcp(session.origin, context);
  try {
    const current = toolJson(await mcp.callTool("get_agent", { ref: `${ref.ownerAccountId}/${ref.agentId}` })) as Record<string, any>;
    if (current.definition === undefined || current.definition === null) throw new Error("只能配置自己拥有的 Agent");
    const expectedRevision = optionalRevision(options) ?? Number(current.revision);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error("无法确认 Agent 版本；请用 --expected-revision 指定");
    const patch: Record<string, unknown> = {};
    const knowledge = listFlag(options.values.get("--knowledge"));
    if (knowledge !== undefined) patch.knowloomKbs = knowledge;
    const servers = listFlag(options.values.get("--mcp-server"));
    if (servers !== undefined) patch.mcpServers = servers;
    const skillNames = listFlag(options.values.get("--skill"));
    if (skillNames !== undefined) {
      if (skillNames.length === 0) patch.skills = [];
      else {
        // update_agent accepts only skills already installed on this Agent. The account library is not the same store.
        const installed = await clientFor(context, options).request<any>("GET", `/api/admin/v1/agents/${encodeURIComponent(ref.agentId)}/skills`);
        const entries: any[] = Array.isArray(installed?.skills) ? installed.skills : [];
        const byName = new Map(entries.map(entry => [entry.name, entry]));
        patch.skills = skillNames.map(name => {
          const entry = byName.get(name);
          if (entry === undefined) throw new Error(`${name} 尚未安装到该 Agent；先运行 voxloom my agent skills --agent ${ref.agentId} 查看，再从 Agent 技能源安装`);
          return { name, digest: entry.digest };
        });
      }
    }
    const continuous = options.values.get("--continuous-task");
    if (continuous !== undefined) {
      if (continuous !== "true" && continuous !== "false") throw new Error("--continuous-task 必须是 true 或 false");
      patch.continuousTask = { enabled: continuous === "true" };
    }
    if (Object.keys(patch).length === 0) throw new Error("至少给出 --knowledge、--mcp-server、--skill 或 --continuous-task 之一");
    // Capability-widening edits are an owner decision. A non-interactive shell (including an Agent-run command)
    // may preview them but never acknowledge them on the owner's behalf.
    if (!options.flags.has("--dry-run") && acks.length > 0) {
      await confirmInTerminal(context, "确认写入这些 Agent 配置变更？输入 yes: ");
    }
    let response: Record<string, any>;
    try {
      response = await clientFor(context, options).request<Record<string, any>>(
        "POST", `/api/admin/v1/agents/${encodeURIComponent(ref.agentId)}/owner-apply`,
        { body: { expectedRevision, patch, acknowledged: acks, ...(options.flags.has("--dry-run") ? { dryRun: true } : {}) } },
      );
    } catch (error) {
      if (error instanceof MyError && error.code === "confirmation_required") {
        const items = (Array.isArray(error.body.items) ? error.body.items : []) as ChangeItem[];
        const requiredAcks = items.filter(item => item.tier === "confirm").map(item => item.key);
        const lines = ["此变更需要确认，未写入。逐项确认后重试：",
          ...items.filter(item => item.tier === "confirm").map(item => `  --ack ${item.key}   # ${item.field}: ${brief(item.before)} → ${brief(item.after)}`)];
        return { code: CONFIRMATION_REQUIRED_EXIT_CODE, stdout: context.json ? JSON.stringify({
          code: error.code, written: false, confirmationRequired: true, items, requiredAcks,
          rerunWith: requiredAcks.map(key => `--ack ${key}`),
        }) : "", stderr: context.json ? "" : lines.join("\n") };
      }
      throw error;
    }
    if (context.json) return success(response, true);
    if (options.flags.has("--dry-run")) return success(`变更预览（未写入）：\n${JSON.stringify(response, null, 2)}`, false);
    const updated = (response.agent ?? response) as Record<string, any>;
    return success(`已配置 ${ref.agentId}，版本 ${updated.revision ?? "?"}；知识库 ${updated.knowloomKbs?.join(", ") || "无"}，MCP ${updated.mcpServers?.join(", ") || "无"}，Skills ${updated.skills?.map((skill: any) => skill.name).join(", ") || "无"}，持续任务 ${updated.continuousTask?.enabled === true ? "开启" : "关闭"}`, false);
  } finally { await mcp.close().catch(() => undefined); }
}

// ---------- capability shares ----------

async function capabilityShares(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const result = await clientFor(context, options).request<any>("GET", "/api/auth/v1/capability-shares");
    const shares: any[] = result?.shares ?? [];
    const line = (share: any): string => {
      const what = share.mode === "account"
        ? `插件 ${share.pluginIds.join("、") || "（无）"}`
        : `MCP ${share.sharedMcp.map((entry: any) => `${entry.serverId}[${entry.tools.map((tool: any) => `${tool.name}:${tool.access}`).join(",")}]`).join("；") || "（未选工具）"}`;
      const change = share.lastChange === null ? "" : `  最近配置 ${share.lastChange.by} ${new Date(share.lastChange.at).toLocaleString("zh-CN", { hour12: false })}`;
      return `${share.installationId}  ${share.conversationName}  Agent ${share.agentName}  ${share.mode}  ${what}${change}`;
    };
    return success(json ? shares : shares.length === 0 ? "没有群在使用你的能力" : shares.map(line).join("\n"), json);
  }
  if (action === "withdraw") {
    const options = parseOptions(rest, ["--server", "--installation"]);
    const installationId = required(options, "--installation");
    await clientFor(context, options).request("POST", `/api/auth/v1/capability-shares/${encodeURIComponent(installationId)}/withdraw`);
    return success(json ? { withdrawn: true, installationId } : `已撤回 ${installationId} 的共享`, json);
  }
  throw new Error("用法：voxloom my capability-shares list|withdraw --installation ID");
}

// ---------- grants ----------

async function grants(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const result = await clientFor(context, options).request<any>("GET", "/api/auth/v1/grants");
    const list: any[] = result?.grants ?? [];
    const line = (grant: any): string => {
      const items = (grant.items as any[]).map((item) => item.kind === "mcp_tool" ? `${item.serverId}/${item.tool}:${item.access}` : item.kind === "plugin" ? item.pluginId : item.kind === "skill" ? item.name : "整个 skill 库").join("、");
      return `${grant.grantId}  ${grant.family}  ${grant.status}  rev=${grant.revision}  ${grant.audienceName ?? grant.audience.ref}  ${items}`;
    };
    return success(json ? list : list.length === 0 ? "没有授予记录" : list.map(line).join("\n"), json);
  }
  if (action === "withdraw") {
    const options = parseOptions(rest, ["--server", "--id"]);
    const id = required(options, "--id");
    await clientFor(context, options).request("POST", `/api/auth/v1/grants/${encodeURIComponent(id)}/withdraw`, { body: {} });
    return success(json ? { withdrawn: true, id } : `已撤回授予 ${id}`, json);
  }
  throw new Error("用法：voxloom my grants list|withdraw --id ID");
}

// ---------- skill library ----------

const UPLOAD_FILE_LIMIT = 2048;

/** Folder upload: every regular file as `files` with a parallel `paths` entry relative to the folder's parent. */
function folderForm(directory: string): FormData {
  const form = new FormData();
  const top = basename(directory);
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const full = join(dir, entry.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`不接受符号链接：${full}`);
      if (stat.isDirectory()) walk(full, `${prefix}/${entry.name}`);
      else if (stat.isFile()) {
        if (form.getAll("files").length >= UPLOAD_FILE_LIMIT) throw new Error(`文件数超过上限 ${UPLOAD_FILE_LIMIT}`);
        form.append("files", new File([readFileSync(full)], entry.name));
        form.append("paths", `${prefix}/${entry.name}`);
      } else throw new Error(`不接受特殊文件：${full}`);
    }
  };
  walk(directory, top);
  return form;
}

function uploadForm(source: string): FormData {
  const path = resolve(source);
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error(`来源不存在：${source}`); }
  if (stat.isSymbolicLink()) throw new Error("来源不能是符号链接");
  if (stat.isDirectory()) return folderForm(path);
  const kind = skillArchiveKind(path);
  if (!stat.isFile() || kind === null) throw new Error("来源必须是目录、.zip、.tar.gz、.tgz 或 SKILL.md");
  const form = new FormData();
  form.append(kind === "skill_md" ? "skill_md" : "archive", new File([readFileSync(path)], basename(path)));
  return form;
}

async function skillLibrary(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  const usage = "用法：voxloom my skill-library list|install SOURCE [--force]|remove NAME";
  if (action !== "list" && action !== "install" && action !== "remove") throw new Error(usage);
  const operand = action === "list" ? undefined : rest[0];
  if (action !== "list" && (operand === undefined || operand.startsWith("--"))) throw new Error(usage);
  const options = parseOptions(action === "list" ? rest : rest.slice(1), ["--server"], ["--force"]);
  if (options.flags.has("--force") && action !== "install") throw new Error("--force 仅用于 install");
  const client = clientFor(context, options);
  const base = "/api/admin/v1/skill-library";
  if (action === "list") {
    const result = await client.request<any>("GET", base);
    const entries: any[] = result?.entries ?? [];
    return success(json ? entries : entries.length === 0 ? "你的 skill 库是空的" : entries.map((entry) => `${entry.name}\t${String(entry.digest).slice(0, 12)}\t${entry.source}\t${entry.description}`).join("\n"), json);
  }
  if (action === "install") {
    const form = uploadForm(operand!);
    const result = await client.request<any>("POST", base + "/upload", { form, query: { force: options.flags.has("--force") ? "true" : "false" } });
    const entry = result?.entry;
    return success(json ? entry : `已安装 ${entry?.name}（${String(entry?.digest).slice(0, 12)}）`, json);
  }
  await client.request("DELETE", `${base}/${encodeURIComponent(operand!)}`, { body: {} });
  return success(json ? { removed: { name: operand } } : `已移除 ${operand}`, json);
}

// ---------- tasks ----------

const TASK_ACTIONS = ["create", "list", "show", "events", "watch", "collaboration", "artifact", "cancel", "reply", "approve", "reject"] as const;
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);
const TASK_FILTERS = ["all", "attention", "running", "done"] as const;

function nonNegativeInt(options: ParsedOptions, flag: string): number | undefined {
  const raw = options.values.get(flag);
  if (raw === undefined) return undefined;
  if (!/^\d+$/u.test(raw)) throw new Error(`${flag} 必须是非负整数`);
  return Number(raw);
}

/** `--input` or `--input-file`: exactly one. */
function taskInput(options: ParsedOptions): string {
  const inline = options.values.get("--input");
  const file = options.values.get("--input-file");
  if (inline !== undefined && file !== undefined) throw new Error("需要且只能给出 --input 或 --input-file 之一");
  if (file !== undefined) return readFileSync(file, "utf8");
  if (inline !== undefined) return inline;
  throw new Error("需要 --input 或 --input-file");
}

async function loops(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const value = await clientFor(context, options).request<any>("GET", "/api/auth/v1/personal-loops");
    const rows: any[] = Array.isArray(value?.loops) ? value.loops : [];
    if (json) return success(value, true);
    if (rows.length === 0) return success("没有连续任务", false);
    return success(rows.map((row) => `${row.loopId}  ${row.status}  版本 ${row.revision}  ${row.goal}`).join("\n"), false);
  }
  if (action === "pause" || action === "resume" || action === "stop") {
    const options = parseOptions(rest, ["--server", "--loop", "--expected-revision"]);
    const loopId = required(options, "--loop");
    const expectedRevision = positiveInt(options, "--expected-revision");
    if (expectedRevision === undefined) throw new Error("--expected-revision 必须是正整数");
    const value = await clientFor(context, options).request<any>("POST", `/api/auth/v1/personal-loops/${encodeURIComponent(loopId)}/${action}`, { body: { expectedRevision } });
    const text = action === "pause" ? "已请求暂停" : action === "resume" ? "已恢复" : "已停止";
    return success(json ? value : `${text}连续任务 ${value.loopId}，状态 ${value.status}，版本 ${value.revision}`, json);
  }
  throw new Error("用法：voxloom my loop list|pause|resume|stop --loop ID --expected-revision N");
}

async function mcpServers(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const value = await clientFor(context, options).request<any>("GET", "/api/auth/v1/mcp-servers");
    const rows: any[] = Array.isArray(value?.servers) ? value.servers : [];
    if (json) return success(value, true);
    if (rows.length === 0) return success("没有已配置的 MCP 服务", false);
    return success(rows.map((row) => `${row.serverId}  ${row.label}${row.readOnly ? "  只读" : ""}`).join("\n"), false);
  }
  if (action === "add") {
    const { rest: withoutAcks, acks } = extractAcks(rest);
    const options = parseOptions(withoutAcks, ["--server", "--id", "--label", "--url", "--auth", "--bearer-file"], ["--allow-write", "--allow-private", "--bearer-stdin"]);
    const serverId = required(options, "--id"), label = required(options, "--label"), url = required(options, "--url");
    const auth = options.values.get("--auth") ?? "none";
    if (auth !== "none" && auth !== "bearer") throw new Error("--auth 必须是 none 或 bearer");
    const bearerFile = options.values.get("--bearer-file");
    const bearerStdin = options.flags.has("--bearer-stdin");
    if (auth !== "bearer" && (bearerFile !== undefined || bearerStdin)) throw new Error("--bearer-file/--bearer-stdin 只用于 --auth bearer");
    if (bearerFile !== undefined && bearerStdin) throw new Error("--bearer-file 与 --bearer-stdin 只能给一个");
    const allowWrite = options.flags.has("--allow-write");
    const allowPrivate = options.flags.has("--allow-private");
    const missing = [...(!allowWrite ? [] : acks.includes("write") ? [] : ["write"]), ...(!allowPrivate ? [] : acks.includes("private") ? [] : ["private"])];
    if (missing.length > 0) {
      const items = missing.map(key => ({ key, field: key === "write" ? "readOnly" : "allowPrivate", tier: "confirm" }));
      return { code: CONFIRMATION_REQUIRED_EXIT_CODE,
        stdout: json ? JSON.stringify({ code: "confirmation_required", items }) : "",
        stderr: json ? "" : `此 MCP 配置需要确认，未写入。重试并添加：${missing.map(key => `--ack ${key}`).join(" ")}` };
    }
    let bearerToken: string | undefined;
    if (auth === "bearer") {
      if (bearerFile !== undefined) {
        try { bearerToken = readFileSync(resolve(bearerFile), "utf8").replace(/\r?\n$/u, ""); }
        catch { throw new Error(`无法读取 bearer 文件：${bearerFile}`); }
      } else if (bearerStdin) {
        bearerToken = (await (context.stdin ?? (() => Bun.stdin.text()))()).replace(/\r?\n$/u, "");
      } else {
        throw new Error("bearer 认证需要 --bearer-stdin 或 --bearer-file（不接受命令参数中的 token）");
      }
      if (bearerToken === "") throw new Error("bearer token 不能为空");
    }
    const value = await clientFor(context, options).request<any>("POST", "/api/auth/v1/mcp-servers", { body: {
      serverId, label, url, auth, readOnly: !allowWrite, allowPrivate, ack: acks,
      ...(bearerToken === undefined ? {} : { bearerToken }),
    } });
    return success(json ? value : `已添加 MCP 服务 ${value.serverId}（${value.label}，${value.readOnly ? "只读" : "可写"}${auth === "bearer" ? "，bearer" : ""}${allowPrivate ? "，私有端点" : ""}）`, json);
  }
  if (action === "remove") {
    const options = parseOptions(rest, ["--server", "--id"]);
    const serverId = required(options, "--id");
    const value = await clientFor(context, options).request<any>("DELETE", `/api/auth/v1/mcp-servers/${encodeURIComponent(serverId)}`);
    return success(json ? value : `已移除 MCP 服务 ${value.serverId}`, json);
  }
  if (action === "test") {
    const options = parseOptions(rest, ["--server", "--id"]);
    const serverId = required(options, "--id");
    const value = await clientFor(context, options).request<any>("POST", `/api/auth/v1/mcp-servers/${encodeURIComponent(serverId)}/test`, { body: {} });
    if (json) return success(value, true);
    const tools: any[] = Array.isArray(value?.tools) ? value.tools : [];
    return success([`${value.serverId}  ${value.label}  可用${value.readOnly ? "（只读）" : ""}`,
      ...tools.map((tool) => `  ${tool.name}  ${tool.level}  ${tool.description ?? ""}`)].join("\n"), false);
  }
  throw new Error("用法：voxloom my mcp list|add --id ID --label TEXT --url URL [--auth none|bearer] [--bearer-stdin|--bearer-file FILE] [--allow-write --ack write] [--allow-private --ack private]|remove --id ID|test --id ID");
}

async function taskCreate(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(rest, ["--server", "--agent", "--input", "--input-file", "--team", "--team-revision", "--idempotency-key"]);
  const json = context.json;
  const session = resolveSession(context.paths, options.values.get("--server"));
  const client = new MyClient(session, context.fetch);
  const requested = required(options, "--agent");
  let team: { teamId: string; revision: number } | undefined;
  const teamId = options.values.get("--team");
  if (teamId !== undefined) {
    const revision = positiveInt(options, "--team-revision")
      ?? (await client.request<any>("GET", `/api/admin/v1/teams/${encodeURIComponent(teamId)}`)).revision;
    team = { teamId, revision };
  } else if (options.values.get("--team-revision") !== undefined) {
    throw new Error("--team-revision 只能与 --team 一起使用");
  }
  const idempotencyKey = options.values.get("--idempotency-key") ?? crypto.randomUUID();
  // Submit through the same MCP tool as an Agent host: published entries win over an ordinary Agent at the same ref,
  // and CLI callers use exactly the authorization the entry declares.
  const mcp = await openPersonalMcp(session.origin, context);
  let created: Record<string, any>;
  try {
    const directory = toolJson(await mcp.callTool("list_agents")) as { agents?: unknown };
    if (!Array.isArray(directory.agents)) throw new Error("服务返回的 Agent 目录格式无效");
    const rows = directory.agents.filter((item): item is Record<string, any> => item !== null && typeof item === "object");
    const target = resolveTaskTarget(requested, rows, session.accountId);
    // The MCP tool owns callability: an entry may be disabled without appearing as a row in list_agents.
    // A CLI-side precheck here would claim a target is callable when submit_task still fails closed.
    created = toolJson(await mcp.callTool("submit_task", {
      agent: target.ref, input: taskInput(options), idempotencyKey,
      ...(team === undefined ? {} : { teamId: team.teamId, teamRevision: team.revision }),
    })) as Record<string, any>;
  } finally {
    await mcp.close().catch(() => undefined);
  }
  const requestId = created?.taskId as string | undefined;
  const consoleUrl = `${session.origin}/#tasks/${requestId}`;
  const row = { ...created, idempotencyKey, consoleUrl };
  if (json) return success(row, true);
  return success([
    `已提交任务 ${requestId ?? ""}`,
    `状态：${STATUS_TEXT[created?.status ?? ""] ?? created?.status ?? "未知"}`,
    `幂等键：${idempotencyKey}（重试使用 --idempotency-key ${idempotencyKey}）`,
    `控制台：${consoleUrl}`,
  ].join("\n"), false);
}

async function openPersonalMcp(origin: string, context: MyContext): Promise<McpClient> {
  const session = readMcpSession(context.paths, origin);
  if (session === null) throw new Error(`尚未登录或 MCP 凭据不可用，请运行 voxloom login --server ${origin}`);
  return new McpClient({
    url: `${origin}/api/mcp/v1`,
    tokenProvider: { header: async () => `Bearer ${session.token}` },
    clientInfo: { name: "voxloom-cli", version: "1" },
    networkDetail: true,
    verbatimToolErrors: true,
  });
}

async function knowledge(args: readonly string[], context: MyContext): Promise<CliResult> {
  const [action] = args;
  if (action !== "list") throw new Error("用法：voxloom my knowledge list [--server URL] [--json]");
  const options = parseOptions(args.slice(1), ["--server"]);
  const origin = resolveSession(context.paths, options.values.get("--server")).origin;
  const mcp = await openPersonalMcp(origin, context);
  try {
    const value = toolJson(await mcp.callTool("list_knowledge_bases")) as Record<string, any>;
    if (context.json) return success(value, true);
    const sources: any[] = Array.isArray(value.sources) ? value.sources : [];
    const kbs: any[] = Array.isArray(value.kbs) ? value.kbs : [];
    if (sources.length === 0 && kbs.length === 0) return success("没有可见的知识库", false);
    return success([
      ...sources.map(source => `来源  ${source.sourceId ?? ""}  ${source.label ?? ""}${source.available === false ? "  不可用" : ""}`),
      ...kbs.map(kb => `知识库  ${kb.ref ?? kb.kbId ?? kb.id ?? ""}  ${kb.name ?? kb.title ?? ""}`),
    ].join("\n"), false);
  } finally { await mcp.close().catch(() => undefined); }
}

/** Accept the stable `<owner>/<agent>` ref or the readable `@username:Agent` handle; ambiguity is refused. */
function resolveTaskTarget(requested: string, rows: Array<Record<string, any>>, selfAccountId: string): Record<string, any> {
  const handle = /^@([^:]+):(.+)$/u.exec(requested);
  const matches = handle === null
    ? rows.filter(row => row.ref === requested || (requested.includes("/") === false && row.agentId === requested && row.ownerAccountId === selfAccountId))
    : rows.filter(row => row.ownerLabel === handle[1] && row.name === handle[2]);
  if (matches.length === 0) throw new Error(`找不到 Agent ${requested}（只能使用你可见且可调用的 Agent；运行 voxloom my discover 查看）`);
  if (matches.length > 1) throw new Error(`引用 ${requested} 匹配多个 Agent，请改用稳定引用：${matches.map(row => row.ref).join(", ")}`);
  return matches[0]!;
}

async function taskList(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(rest, ["--server", "--limit", "--team", "--filter"]);
  const json = context.json;
  const filter = options.values.get("--filter") ?? "all";
  if (!(TASK_FILTERS as readonly string[]).includes(filter)) throw new Error(`--filter 必须是 ${TASK_FILTERS.join("|")}`);
  const limit = positiveInt(options, "--limit") ?? 20;
  const teamId = options.values.get("--team");
  const rows = await clientFor(context, options).request<any[]>("GET", "/api/auth/v1/personal-tasks", {
    query: { limit: String(limit), filter, ...(teamId === undefined ? {} : { teamId }) },
  });
  if (json) return success(rows, true);
  if (rows.length === 0) return success("还没有任务", false);
  return success(rows.map((row) => taskLine(row)).join("\n"), false);
}

function taskLine(row: any): string {
  const request = row.request ?? row;
  const id = request.requestId ?? row.taskId ?? "";
  const status = row.status ?? row.state ?? "unknown";
  const created = typeof request.createdAt === "number" ? `${new Date(request.createdAt).toLocaleString("zh-CN", { hour12: false })}  ` : "";
  const input = typeof row.input === "string" ? `  ${row.input.slice(0, 60)}` : "";
  return `${id}  ${STATUS_TEXT[status] ?? status}  ${created}版本 ${request.revision ?? "-"}${input}`;
}

function eventLine(item: any): string {
  const event = item?.event ?? {};
  const detail = event.code ?? event.status ?? event.state ?? event.kind ?? "";
  const at = typeof item?.at === "number" ? new Date(item.at).toLocaleString("zh-CN", { hour12: false }) : "";
  return `#${item?.readSeq ?? "?"}  ${at}  ${event.kind ?? ""}${detail === "" ? "" : `/${detail}`}`;
}

async function taskEvents(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(rest, ["--server", "--task", "--after", "--limit"]);
  const json = context.json;
  const taskId = required(options, "--task");
  const after = nonNegativeInt(options, "--after");
  const limit = positiveInt(options, "--limit");
  const query: Record<string, string> = {};
  if (after !== undefined) query.after = String(after);
  if (limit !== undefined) query.limit = String(limit);
  const page = await clientFor(context, options).request<any>("GET", `/api/auth/v1/personal-tasks/${encodeURIComponent(taskId)}/events`, {
    ...(Object.keys(query).length === 0 ? {} : { query }),
  });
  if (json) return success(page, true);
  const events: any[] = page?.events ?? [];
  return success(events.length === 0 ? "没有事件" : events.map(eventLine).join("\n"), false);
}

async function taskWatch(rest: readonly string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(rest, ["--server", "--task", "--interval-ms", "--max-seconds"]);
  const json = context.json;
  const taskId = required(options, "--task");
  const intervalMs = positiveInt(options, "--interval-ms") ?? 1000;
  const maxSeconds = nonNegativeInt(options, "--max-seconds") ?? 60;
  const client = clientFor(context, options);
  const base = `/api/auth/v1/personal-tasks/${encodeURIComponent(taskId)}`;
  const deadline = maxSeconds === 0 ? Infinity : Date.now() + maxSeconds * 1000;
  let status = "unknown";
  let lastReadSeq = 0;
  const lines: string[] = [];
  for (;;) {
    // Watching is read-only: status plus the event log, never cancel.
    const view = await client.request<any>("GET", base);
    status = view?.status ?? view?.state ?? (view?.request?.status as string | undefined) ?? "unknown";
    const page = await client.request<any>("GET", `${base}/events`, lastReadSeq === 0 ? {} : { query: { after: String(lastReadSeq) } });
    for (const item of page?.events ?? []) {
      const readSeq = typeof item?.readSeq === "number" ? item.readSeq : lastReadSeq;
      if (readSeq <= lastReadSeq) continue;
      lastReadSeq = readSeq;
      lines.push(eventLine(item));
      if (lines.length > 50) lines.shift();
    }
    const label = STATUS_TEXT[status] ?? status;
    if (TERMINAL_STATES.has(status)) {
      if (json) return success({ taskId, status, timedOut: false, events: lines }, true);
      return success([
        `任务 ${taskId}：${label}`,
        ...(lines.length === 0 ? [] : ["最近事件：", ...lines.map((line) => `  ${line}`)]),
        `查看详情：voxloom my task show --task ${taskId}`,
        "继续等待可加 --max-seconds 0（不限时，轮询直到终态）",
      ].join("\n"), false);
    }
    if (Date.now() >= deadline) {
      if (json) return { code: 1, stdout: JSON.stringify({ taskId, status, timedOut: true, events: lines }), stderr: "" };
      return {
        code: 1, stderr: "",
        stdout: [
          `等待超时（--max-seconds ${maxSeconds}）：任务仍在 ${label}；已停止轮询，任务未取消。`,
          ...(lines.length === 0 ? [] : ["最近事件：", ...lines.map((line) => `  ${line}`)]),
          `继续等待：voxloom my task watch --task ${taskId} --max-seconds 0`,
          `查看详情：voxloom my task show --task ${taskId}`,
        ].join("\n"),
      };
    }
    await Bun.sleep(intervalMs);
  }
}

async function task(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  if (action === undefined || !(TASK_ACTIONS as readonly string[]).includes(action)) throw new Error(`用法：voxloom my task ${TASK_ACTIONS.join("|")} ...`);
  if (action === "create") return taskCreate(rest, context);
  if (action === "list") return taskList(rest, context);
  if (action === "events") return taskEvents(rest, context);
  if (action === "watch") return taskWatch(rest, context);
  const json = context.json;
  const options = parseOptions(rest, ["--server", "--task", "--input", "--approval", "--expected-revision", "--revision", "--out"], ["--force"]);
  const client = clientFor(context, options);
  const taskId = required(options, "--task");
  const base = `/api/auth/v1/personal-tasks/${encodeURIComponent(taskId)}`;
  const revision = async (): Promise<number> => {
    const given = optionalRevision(options);
    if (given !== undefined) return given;
    const current = await client.request<any>("GET", base);
    return current.request?.revision ?? current.revision;
  };
  if (action === "show") {
    const value = await client.request<any>("GET", base);
    return success(json ? value : renderTask(value), json);
  }
  if (action === "collaboration") {
    const value = await client.request<any>("GET", `${base}/collaboration`);
    return success(json ? value : renderCollaboration(value), json);
  }
  if (action === "artifact") {
    const revisionId = required(options, "--revision");
    const out = required(options, "--out");
    if (existsSync(out) && !options.flags.has("--force")) throw new Error(`文件已存在：${out}。确认覆盖请加 --force`);
    const file = await client.download(`${base}/artifacts/${encodeURIComponent(revisionId)}`);
    writeFileSync(out, file.bytes, { mode: 0o600 });
    const summary = { taskId, revisionId, out, sizeBytes: file.bytes.byteLength, mediaType: file.headers.get("content-type") };
    return success(json ? summary : `已下载产物到 ${out}（${file.bytes.byteLength} 字节，${file.headers.get("content-type") ?? "application/octet-stream"}）`, json);
  }
  if (action === "cancel") {
    await client.request("POST", `${base}/cancel`, { body: {} });
    return success(json ? { cancelled: true, taskId } : `已请求取消任务 ${taskId}`, json);
  }
  if (action === "reply") {
    const message = required(options, "--input");
    const value = await client.request<any>("POST", `${base}/reply`, { body: { expectedRevision: await revision(), message } });
    return success(json ? value : renderTask(value), json);
  }
  const approvalId = required(options, "--approval");
  let expectedRevision = optionalRevision(options);
  if (expectedRevision === undefined) {
    const current = await client.request<any>("GET", base);
    const approvals = ["approvals", "selfApprovals", "mcpApprovals"].flatMap(key => Array.isArray(current[key]) ? current[key] : []);
    const selected = approvals.find(row => row?.approvalId === approvalId && row.state === "pending");
    if (!selected || !Number.isSafeInteger(selected.revision) || selected.revision < 1) {
      throw new MyError("approval_unavailable", "该审批不存在或已不再等待确认，请重新读取任务。", 409);
    }
    expectedRevision = selected.revision;
  }
  const value = await client.request<any>("POST", `${base}/approvals/${encodeURIComponent(approvalId)}`, { body: { expectedRevision, decision: action } });
  return success(json ? value : renderTask(value), json);
}

function renderTask(value: any): string {
  const request = value.request ?? value;
  const state = value.state ?? request.state ?? value.status ?? "未知";
  const lines = [`${value.taskId ?? request.requestId ?? request.taskId ?? ""}  ${value.title ?? request.title ?? ""}`.trim(), `状态：${state}  版本 ${request.revision ?? ""}`];
  if (request.revokedAt != null && !["completed", "failed", "cancelled"].includes(state)) lines.push("取消处理中：已撤销执行授权，正在等待执行结束确认。");
  if (request.team) lines.push(`团队：${request.team.name}（${request.team.teamId}，版本 ${request.team.revision}）`);
  if (value.attentionSource) lines.push(`需要处理的子任务：${value.attentionSource.agentName}（任务 ${value.attentionSource.taskId}，深度 ${value.attentionSource.depth}）`);
  if (typeof value.question === "string") lines.push(`待回复：${value.question}`);
  for (const key of ["approvals", "selfApprovals", "mcpApprovals"]) {
    for (const approval of Array.isArray(value[key]) ? value[key] : []) {
      if (approval?.state === "pending") lines.push(`待确认：${approval.approvalId} · revision ${approval.revision} · ${approval.targetSummary ?? approval.tool ?? approval.kind ?? "操作"}`);
    }
  }
  if (typeof value.result?.text === "string") lines.push("结果：", value.result.text);
  return lines.join("\n");
}

const PENDING_TEXT: Record<string, string> = { input_required: "等待补充信息", auth_required: "等待授权" };
const CALL_STATE_TEXT: Record<string, string> = {
  submitted: "已提交", running: "运行中", input_required: "等待补充信息", auth_required: "等待授权",
  completed: "已完成", failed: "失败", cancelled: "已取消", unknown: "未知",
};

function renderCollaboration(detail: any): string {
  const calls: any[] = detail.calls ?? [];
  const artifacts: any[] = detail.artifacts ?? [];
  const children = calls.filter((call) => call.direction === "child");
  const lines: string[] = [];
  if (children.length > 0) {
    // Depth is relative to the calling task, so indentation follows it.
    const base = Math.min(...children.map((call) => call.depth));
    lines.push(...children.map((call) => {
      const pending = PENDING_TEXT[call.state];
      return `${"  ".repeat(Math.max(0, call.depth - base))}- ${call.targetAgentId}  ${CALL_STATE_TEXT[call.state] ?? call.state}${pending === undefined ? "" : `（${pending}）`}  任务 ${call.counterpartRequestId ?? "（尚未创建）"}`;
    }));
  }
  if (artifacts.length > 0) {
    if (lines.length > 0) lines.push("产物：");
    lines.push(...artifacts.map((item) => `  ${item.name}  ${item.mediaType}  ${item.sizeBytes} 字节  版本 ${item.revisionId}  ${item.state === "available" ? "可用" : "已过期"}`));
  }
  return lines.length === 0 ? "没有子任务或产物" : lines.join("\n");
}
