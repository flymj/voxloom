// `voxloom my ...`: signed-in personal commands against a running service. Extension points for the next slice
// (team run|runs|check|preview, task extras): add a case to TEAM_ACTIONS / TASK_ACTIONS below.
import { existsSync, readFileSync } from "node:fs";
import { autoRoleName, CAPABILITY_MISSING_TEXT, publicCapabilitySummary } from "../../accounts/agent-capability.ts";
import { extractAcks, CONFIRMATION_REQUIRED_EXIT_CODE } from "../../agent-config-cli.ts";
import { parseOptions, required, success, type CliResult, type ParsedOptions } from "../../cli-support.ts";
import type { VoxLoomPaths } from "../../config/paths.ts";
import { redact } from "../../secrets/credential-store.ts";
import { readMaskedSecret } from "../prompt.ts";
import { MyClient, MyError, toMyError, type FetchLike } from "./client.ts";
import {
  canonicalOrigin, deleteSession, listSessions, loadSession, NO_SESSION_HINT, readLastOrigin,
  resolveSession, saveSession, sessionSecrets, type CliSession,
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
  try {
    secrets = sessionSecrets(context.paths);
    return await dispatch(args, context);
  } catch (error) {
    const redactions = [...secrets, ...sessionSecretsSafe(context.paths)];
    if (error instanceof MyError) return failure(error, context.json, redactions);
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
  if (group === "status") return status(action === undefined ? [] : [action, ...rest], context);
  if (group === "logout") return logout(action === undefined ? [] : [action, ...rest], context);
  if (group === "team") return team(action, rest, context);
  if (group === "agent") return agent(action, rest, context);
  if (group === "task") return task(action, rest, context);
  throw new Error("用法：voxloom my login|status|logout|team|agent|task ...");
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
  const cookie = /(?:^|[,;\s])voxloom_session=([^;,\s]+)/u.exec(response.headers.get("set-cookie") ?? "");
  const maxAge = /Max-Age=(\d+)/iu.exec(response.headers.get("set-cookie") ?? "");
  const body = await response.json() as { user?: { userId?: string; username?: string } };
  if (cookie === null || body.user?.userId === undefined) throw new Error("服务没有返回会话，登录失败");
  const session: CliSession = {
    schemaVersion: 1, origin, accountId: body.user.userId, username: body.user.username ?? username,
    expiresAt: Date.now() + Number(maxAge?.[1] ?? 0) * 1000, secret: cookie[1]!,
  };
  try {
    await new MyClient(session, context.fetch).request("GET", "/api/auth/v1/me");
  } catch (error) {
    // Never keep a session the server does not accept.
    if (error instanceof MyError && error.code === "unauthorized") throw new Error("登录后会话验证失败，凭据未保存");
    throw error;
  }
  const { schemaVersion: _version, ...stored } = session;
  saveSession(context.paths, stored);
  const until = new Date(session.expiresAt).toLocaleString("zh-CN", { hour12: false });
  return success(context.json ? { origin, accountId: session.accountId, username: session.username, expiresAt: session.expiresAt } : `已登录 ${session.username} @ ${origin}，有效期至 ${until}`, context.json);
}

async function status(args: string[], context: MyContext): Promise<CliResult> {
  const options = parseOptions(args, ["--server"]);
  const server = options.values.get("--server");
  const sessions = existsCredentials(context) ? (server === undefined ? listSessions(context.paths) : [loadSession(context.paths, canonicalOrigin(server))].filter((item): item is CliSession => item !== null)) : [];
  if (sessions.length === 0) throw new Error(NO_SESSION_HINT);
  const last = readLastOrigin(context.paths);
  const rows = [];
  for (const session of sessions) {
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
  const session = resolveSession(context.paths, options.values.get("--server"));
  try {
    await new MyClient(session, context.fetch).request("POST", "/api/auth/v1/logout", { body: {} });
  } catch (error) {
    // A 401 means the server already considers the session gone; anything else keeps the credential.
    if (!(error instanceof MyError && error.code === "unauthorized")) {
      const reason = error instanceof Error ? error.message : String(error);
      return { code: 1, stdout: "", stderr: `注销未完成，凭据已保留：${reason}` };
    }
  }
  deleteSession(context.paths, session.origin);
  return success(context.json ? { loggedOut: true, origin: session.origin } : `已注销 ${session.username} @ ${session.origin}`, context.json);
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

const TEAM_ACTIONS = ["list", "show", "add", "export", "apply", "enable", "disable", "delete"] as const;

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
  const options = parseOptions(rest, ["--server", "--team", "--coordinator", "--name", "--file", "--expected-revision"], ["--dry-run"]);
  const client = clientFor(context, options);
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

// ---------- agents ----------

async function agent(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  const json = context.json;
  if (action === "list") {
    const options = parseOptions(rest, ["--server"]);
    const result = await clientFor(context, options).request<any>("GET", "/api/auth/v1/agents");
    const list: any[] = Array.isArray(result) ? result : result.agents ?? [];
    const rows = list.map((item) => ({ ...item, publicCapabilitySummary: publicCapabilitySummary(item.serviceProfile) }));
    return success(json ? rows : rows.length === 0 ? "没有可用的 Agent" : rows.map((row) => `${row.ownerAccountId}/${row.agentId}  ${row.name}  — ${row.publicCapabilitySummary || CAPABILITY_MISSING_TEXT}`).join("\n"), json);
  }
  if (action === "show" || action === "update") {
    const options = parseOptions(rest, ["--server", "--agent", "--ability", "--profile-file", "--expected-revision"]);
    const client = clientFor(context, options);
    const agentId = required(options, "--agent");
    const path = `/api/admin/v1/agents/${encodeURIComponent(agentId)}`;
    // There is no GET /agents/:id route in the admin tree, so the own-Agent list is the read path.
    const own = await client.request<any[]>("GET", "/api/admin/v1/agents");
    const current = own.find((item) => item.agentId === agentId);
    if (current === undefined) throw new Error(`找不到你拥有的 Agent ${agentId}`);
    if (action === "show") {
      const summary = publicCapabilitySummary(current.serviceProfile);
      return success(json ? { ...current, publicCapabilitySummary: summary } : `${current.agentId}  ${current.displayName ?? current.name}  版本 ${current.revision}\n能力说明：${summary || CAPABILITY_MISSING_TEXT}`, json);
    }
    const ability = options.values.get("--ability");
    const profileFile = options.values.get("--profile-file");
    if ((ability === undefined) === (profileFile === undefined)) throw new Error("需要且只能给出 --ability 或 --profile-file 之一");
    const overlay = ability !== undefined ? { intro: ability } : JSON.parse(readFileSync(profileFile!, "utf8")) as Record<string, unknown>;
    // serviceProfile is strict with all five fields, so merge over the current one.
    const serviceProfile = { ...(current.serviceProfile ?? { portrait: "robot", specialty: "", tagline: "", intro: "", example: "" }), ...overlay };
    const expectedRevision = optionalRevision(options) ?? current.revision;
    const updated = await client.request<any>("PATCH", path, { body: { expectedRevision, serviceProfile } });
    return success(json ? updated : `已更新 ${agentId} 的能力说明，版本 ${updated.revision}`, json);
  }
  throw new Error("用法：voxloom my agent list|show|update ...");
}

// ---------- tasks ----------

const TASK_ACTIONS = ["show", "collaboration", "cancel", "reply", "approve", "reject"] as const;

async function task(action: string | undefined, rest: readonly string[], context: MyContext): Promise<CliResult> {
  if (action === undefined || !(TASK_ACTIONS as readonly string[]).includes(action)) throw new Error(`用法：voxloom my task ${TASK_ACTIONS.join("|")} ...`);
  const json = context.json;
  const options = parseOptions(rest, ["--server", "--task", "--input", "--approval", "--expected-revision"]);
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
    return success(json ? value : JSON.stringify(value, null, 2), json);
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
  const value = await client.request<any>("POST", `${base}/approvals/${encodeURIComponent(approvalId)}`, { body: { expectedRevision: await revision(), decision: action } });
  return success(json ? value : renderTask(value), json);
}

function renderTask(value: any): string {
  const request = value.request ?? value;
  return [`${value.taskId ?? request.taskId ?? ""}  ${value.title ?? request.title ?? ""}`.trim(), `状态：${value.state ?? request.state ?? "未知"}  版本 ${request.revision ?? ""}`].join("\n");
}
