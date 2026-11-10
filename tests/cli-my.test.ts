import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runCli } from "../src/cli.ts";
import { runMy } from "../src/cli/my/commands.ts";
import { canonicalOrigin } from "../src/cli/my/session.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { GRANT_PLATFORM_HOST_ID } from "../src/grants/model.ts";
import { GrantStore } from "../src/grants/store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-account-console-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const leaves = new Map<string, { origin: string; token: string; root: string; models: { providers: Record<string, unknown>; catalog: Record<string, unknown> } }>();
  const stores = new Map<string, Registry>();
  const dispatches: Array<{ owner: string; method: string; params?: Record<string, unknown> }> = [];
  const sessions = [];
  for (const username of ["alice", "bobby"]) {
    const session = await accounts.register({ username, password: "Account-password-123" });
    sessions.push(session);
    const leafPaths = resolvePaths(join(paths.root, "users", session.user.userId));
    mkdirSync(leafPaths.root, { recursive: true });
    writeFileSync(join(leafPaths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
    const store = Registry.open(leafPaths.registryDb);
    stores.set(session.user.userId, store);
    cleanups.push(() => store.close());
    const models = {
      providers: { self: { label: username } } as Record<string, unknown>,
      catalog: { "self:model": { provider: "self" } } as Record<string, unknown>,
    };
    mkdirSync(join(leafPaths.root, "runtime"), { recursive: true });
    writeFileSync(join(leafPaths.root, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { self: { label: username } },
      catalog: { "self:model": { provider: "self", label: "Self", capabilities: ["text_generation"] } },
    }));
    // The account worker reads its tenant owner id from the environment at start.
    const previousAccount = process.env.VOXLOOM_ACCOUNT_ID;
    process.env.VOXLOOM_ACCOUNT_ID = session.user.userId;
    const leaf = await startAdminConsole({
      paths: leafPaths, port: 0, accountWorker: true, token: `private-${username}-console-token`,
      qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }),
      runtimeConfig: async (method, params) => {
        dispatches.push({ owner: session.user.userId, method, ...(params === undefined ? {} : { params }) });
        if (method === "runtime.config.get") return { config: models };
        return { ok: true };
      },
    });
    if (previousAccount === undefined) delete process.env.VOXLOOM_ACCOUNT_ID; else process.env.VOXLOOM_ACCOUNT_ID = previousAccount;
    cleanups.push(() => leaf.stop());
    leaves.set(session.user.userId, { origin: leaf.origin, token: leaf.token, root: leafPaths.root, models });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const parent = await startAdminConsole({ paths, port: 0, accountWorkers: pool, token: "platform-console-token" });
  cleanups.push(() => parent.stop());
  const [alice, bob] = sessions;
  const call = (session: NonNullable<typeof alice>, path: string, method = "GET", body?: unknown) => fetch(parent.origin + "/api/admin/v1" + path, {
    method, headers: { cookie: `voxloom_session=${session.sessionToken}`, "x-voxloom-account-id": session.user.userId, origin: parent.origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { parent, paths, registry, accounts, alice: alice!, bob: bob!, stores, dispatches, call, leaves };
}


const PASSWORD = "Account-password-123";

async function cli() {
  const f = await fixture();
  const cliRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-cli-my-"));
  cleanups.push(() => removeAccountTestRoot(cliRoot));
  const paths = resolvePaths(join(cliRoot, "data"));
  const my = (args: string[], extra: { json?: boolean; stdin?: string; prompt?: (label: string) => Promise<string | null>; fetch?: typeof fetch } = {}) =>
    runMy(args, {
      paths, json: extra.json ?? false, stdin: async () => extra.stdin ?? "",
      ...(extra.prompt === undefined ? {} : { prompt: extra.prompt }),
      ...(extra.fetch === undefined ? {} : { fetch: extra.fetch }),
    });
  const login = (user = "alice") => my(["login", "--server", f.parent.origin, "--username", user, "--password-stdin"], { stdin: PASSWORD + "\n" });
  const agent = async (name: string) => (await (await f.call(f.alice, "/agents", "POST", { displayName: name, modelId: "self:model" })).json()) as { agentId: string };
  return { f, paths, my, login, agent, leaves: f.leaves };
}

test("login with --password-stdin stores a 0600 session without leaking the cookie; status and logout", async () => {
  const { f, paths, my, login } = await cli();
  const noSession = await my(["team", "list"]);
  expect(noSession.code).toBe(2);
  expect(noSession.stderr).toContain("尚未登录，请先 voxloom my login --server URL --username USER");

  const rejected = await my(["login", "--server", f.parent.origin, "--username", "alice", "--password", "x"]);
  expect(rejected.code).toBe(2);
  const bad = await my(["login", "--server", f.parent.origin, "--username", "alice", "--password-stdin"], { stdin: "wrong-password\n" });
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("用户名或密码错误");
  const wrongScheme = await my(["login", "--server", "ftp://example.com", "--username", "alice", "--password-stdin"]);
  expect(wrongScheme.stderr).toContain("--server 只支持 http 或 https 地址");
  const noTty = await runMy(["login", "--server", f.parent.origin, "--username", "alice"], { paths, json: false, prompt: async () => null });
  expect(noTty.stderr).toContain("需要 --password-stdin 或交互终端");

  const ok = await login();
  expect(ok.code).toBe(0);
  expect(ok.stdout).toContain("已登录 alice @ " + f.parent.origin);
  expect(statSync(paths.credentialsFile).mode & 0o777).toBe(0o600);
  expect(statSync(join(paths.root, "cli-session.json")).mode & 0o777).toBe(0o600);
  const stored = readFileSync(paths.credentialsFile, "utf8");
  expect(stored).toContain("cli-session:");
  const cookie = JSON.parse(Object.values(JSON.parse(stored).values as Record<string, { value: string }>)[0]!.value).secret as string;
  expect(cookie).toHaveLength(43);
  for (const result of [ok, await my(["status"]), await my(["status"], { json: true })]) {
    expect(result.stdout + result.stderr).not.toContain(cookie);
  }
  expect((await my(["status"])).stdout).toContain("有效");

  const out = await my(["logout"]);
  expect(out.code).toBe(0);
  expect(readFileSync(paths.credentialsFile, "utf8")).not.toContain(cookie);
  expect((await my(["team", "list"])).stderr).toContain("尚未登录");
  const revoked = await fetch(f.parent.origin + "/api/auth/v1/me", { headers: { cookie: `voxloom_session=${cookie}` } });
  expect(revoked.status).toBe(401);
});

test("register creates a normal account and installs the same shared profile as login", async () => {
  const { f, paths, my } = await cli();
  const tooShort = await my(["register", "--server", f.parent.origin, "--username", "newuser", "--password-stdin"], { stdin: "short\n" });
  expect(tooShort.code).toBe(2);
  expect(tooShort.stderr).toContain("密码至少 10 个字符");
  const created = await my(["register", "--server", f.parent.origin, "--username", "newuser", "--display-name", "New User", "--password-stdin"], { stdin: PASSWORD + "\n" });
  expect(created.code).toBe(0);
  expect(created.stdout).toContain("已注册并登录 newuser");
  expect((await f.accounts.login({ username: "newuser", password: PASSWORD })).user).toMatchObject({ username: "newuser" });
  expect(statSync(paths.credentialsFile).mode & 0o777).toBe(0o600);
  expect((await my(["status"])).stdout).toContain("newuser");
  const duplicate = await my(["register", "--server", f.parent.origin, "--username", "newuser", "--password-stdin"], { stdin: PASSWORD + "\n" });
  expect(duplicate.code).toBe(2);
  expect(duplicate.stderr).toContain("用户名已被使用");
});

test("interactive registration confirms the password without echoing it", async () => {
  const f = await fixture();
  const cliRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-cli-register-"));
  cleanups.push(() => removeAccountTestRoot(cliRoot));
  const paths = resolvePaths(join(cliRoot, "data"));
  const prompts: string[] = [];
  const answers = [PASSWORD, PASSWORD];
  const result = await runMy(["register", "--server", f.parent.origin, "--username", "guided"], {
    paths, json: false, prompt: async label => { prompts.push(label); return answers.shift() ?? null; },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("已注册并登录 guided");
  expect(prompts).toEqual(["设置密码: ", "确认密码: "]);
  const different = ["different-password-1", "different-password-2"];
  const mismatch = await runMy(["register", "--server", f.parent.origin, "--username", "mismatch"], {
    paths: resolvePaths(join(cliRoot, "other")), json: false, prompt: async () => different.shift() ?? null,
  });
  expect(mismatch.code).toBe(2);
  expect(mismatch.stderr).toContain("两次输入的密码不一致");
});

test("discover returns one callable directory with @username:Agent handles and stable refs", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const reviewer = await agent("reviewer");
  const chinese = await agent("Cuda话事人");
  const result = await my(["discover", "--json"], { json: true });
  expect(result.code).toBe(0);
  const body = JSON.parse(result.stdout) as { origin: string; agents: Array<Record<string, any>> };
  expect(body.origin).toBe(f.parent.origin);
  expect(body.agents).toContainEqual(expect.objectContaining({
    handle: "@alice:reviewer", ref: `${f.alice.user.userId}/${reviewer.agentId}`, ownerLabel: "alice", name: "reviewer", entry: null,
  }));
  expect(body.agents).toContainEqual(expect.objectContaining({
    handle: "@alice:Cuda话事人", ref: `${f.alice.user.userId}/${chinese.agentId}`, ownerLabel: "alice",
  }));
  const filtered = await my(["discover", "--query", "cuda", "--json"], { json: true });
  expect((JSON.parse(filtered.stdout) as { agents: unknown[] }).agents).toHaveLength(1);
});

test("status reports an expired session; unreachable logout clears locally without claiming remote revocation", async () => {
  const { f, paths, my, login } = await cli();
  await login();
  const sessionsBefore = readFileSync(paths.credentialsFile, "utf8");
  // Invalidate the CLI's own session server-side by logging out every session of the user.
  const stored = JSON.parse(Object.values(JSON.parse(sessionsBefore).values as Record<string, { value: string }>)[0]!.value);
  f.accounts.logout(stored.secret);
  const status = await my(["status"]);
  expect(status.stdout).toContain("已过期或失效");
  expect(readFileSync(paths.credentialsFile, "utf8")).toBe(sessionsBefore);
  const unreachable = await runMy(["logout"], { paths, json: true, fetch: async () => { throw new Error("connection refused"); } });
  expect(unreachable.code).toBe(1);
  expect(unreachable.stderr).toContain("本地已退出");
  expect(JSON.parse(unreachable.stdout)).toMatchObject({ loggedOut: true, revoked: false, remoteConfirmed: false });
  expect(readFileSync(paths.credentialsFile, "utf8")).not.toContain(stored.secret);
  expect((await my(["logout"])).stderr).toContain("尚未登录");
});

test("team add, list, export, apply round-trip, dry-run, enable/disable and stale delete", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const [coordinator, writer, researcher] = [await agent("协调员"), await agent("写手"), await agent("写手")];
  const added = await my(["team", "add", "--coordinator", coordinator.agentId, "--member", writer.agentId, "--member", researcher.agentId], { json: true });
  expect(added.stderr).toBe("");
  expect(added.code).toBe(0);
  const created = JSON.parse(added.stdout);
  expect(created).toMatchObject({ name: "协调员的团队", enabled: true, revision: 1 });
  expect(created.members.map((member: any) => member.role)).toEqual(["写手", "写手 2"]);
  const teamId = created.teamId as string;

  expect((await my(["team", "list"])).stdout).toContain(teamId);
  expect((await my(["team", "show", "--team", teamId])).stdout).toContain("协调员的团队");

  const exported = await my(["team", "export", "--team", teamId]);
  const portable = JSON.parse(exported.stdout);
  expect(portable).toMatchObject({ teamId, revision: 1, name: "协调员的团队" });
  const file = join(f.parent ? realpathSync(tmpdir()) : "", `team-${crypto.randomUUID()}.json`);
  writeFileSync(file, exported.stdout);
  cleanups.push(() => rmSync(file, { force: true }));

  // Exporting then applying unchanged is a whole-replace PATCH that succeeds; the server may bump the revision (+1 accepted).
  const applied = await my(["team", "apply", "--file", file], { json: true });
  expect(applied.code).toBe(0);
  const afterApply = JSON.parse(applied.stdout);
  expect(afterApply.revision).toBeGreaterThanOrEqual(1);
  expect(afterApply.revision).toBeLessThanOrEqual(2);
  expect(afterApply.members).toHaveLength(2);

  const renamed = { ...portable, name: "新名字" };
  writeFileSync(file, JSON.stringify(renamed));
  const dry = await my(["team", "apply", "--file", file, "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.stdout).toContain("预演（未写入）");
  expect(JSON.parse((await my(["team", "show", "--team", teamId], { json: true })).stdout).name).toBe("协调员的团队");

  const disabled = await my(["team", "disable", "--team", teamId]);
  expect(disabled.stdout).toContain("已停用");
  expect(JSON.parse((await my(["team", "show", "--team", teamId], { json: true })).stdout).enabled).toBe(false);
  expect((await my(["team", "enable", "--team", teamId])).stdout).toContain("已启用");

  const stale = await my(["team", "delete", "--team", teamId, "--expected-revision", "1"]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("版本冲突");
  expect(stale.stderr).toContain("当前版本");
  expect((await my(["team", "delete", "--team", teamId])).stdout).toContain("已删除团队");
  expect(JSON.parse((await my(["team", "list"], { json: true })).stdout)).toEqual([]);
});

test("agent list shows capability text, agent update --ability merges the profile", async () => {
  const { my, login, agent } = await cli();
  await login();
  const a = await agent("研究员");
  const listed = await my(["agent", "list"]);
  expect(listed.stdout).toContain("尚未填写能力说明");
  const updated = await my(["agent", "update", "--agent", a.agentId, "--ability", "擅长检索资料"]);
  expect(updated.stderr).toBe("");
  expect(updated.code).toBe(0);
  expect((await my(["agent", "list"])).stdout).toContain("擅长检索资料");
  const shown = await my(["agent", "show", "--agent", a.agentId]);
  expect(shown.stdout).toContain("擅长检索资料");
  const stale = await my(["agent", "update", "--agent", a.agentId, "--ability", "x", "--expected-revision", "1"]);
  expect(stale.stderr).toContain("版本冲突");
  const conflicting = await my(["agent", "update", "--agent", a.agentId]);
  expect(conflicting.code).toBe(2);
});

test("confirmation_required exits 3 with --ack keys; redirects are refused; task commands send the documented requests", async () => {
  const { f, paths, my, login } = await cli();
  await login();
  const calls: Array<{ method: string; url: string; body: unknown; headers: Record<string, string> }> = [];
  const respond = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fake = (handler: (method: string, path: string) => Response) => async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ method: String(init.method), url: url.pathname + url.search, body: init.body === undefined ? undefined : JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return handler(String(init.method), url.pathname);
  };
  const file = join(realpathSync(tmpdir()), `team-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ name: "T", coordinator: { ownerAccountId: f.alice.user.userId, agentId: "a" }, members: [] }));
  cleanups.push(() => rmSync(file, { force: true }));
  const items = [{ key: "members+:x", field: "members", tier: "confirm", before: null, after: "x" }, { key: "name", field: "name", tier: "direct", before: "a", after: "b" }];
  const confirm = await runMy(["team", "apply", "--file", file], { paths, json: false, fetch: fake(() => respond(409, { code: "confirmation_required", message: "m", items })) });
  expect(confirm.code).toBe(3);
  expect(confirm.stderr).toContain("--ack members+:x");
  expect(confirm.stderr).not.toContain("--ack name");
  const acked = await runMy(["team", "apply", "--file", file, "--ack", "members+:x", "--ack", "y"], { paths, json: false, fetch: fake(() => respond(201, { revision: 1 })) });
  expect(acked.code).toBe(0);
  expect(calls.at(-1)!.body).toMatchObject({ acknowledged: ["members+:x", "y"] });
  expect(calls.at(-1)!.headers).toMatchObject({ origin: f.parent.origin, "x-voxloom-account-id": f.alice.user.userId });

  const redirected = await runMy(["team", "list"], { paths, json: false, fetch: async () => new Response(null, { status: 302, headers: { location: "http://evil.example/" } }) });
  expect(redirected.stderr).toContain("服务返回了重定向，已拒绝");
  const rejectedOrigin = await runMy(["team", "list"], { paths, json: false, fetch: fake(() => respond(403, { code: "origin_rejected", message: "x" })) });
  expect(rejectedOrigin.stderr).toContain("canonical origin");

  // Task and approval revisions are independently read from GET :id when not supplied.
  calls.length = 0;
  const task = crypto.randomUUID(), approval = crypto.randomUUID();
  const taskFetch = fake((method) => method === "GET" ? respond(200, { taskId: task, state: "running", request: { revision: 7 }, approvals: [{ approvalId: approval, revision: 3, state: "pending" }] }) : method === "POST" && calls.at(-1)!.url.endsWith("/cancel") ? respond(204) : respond(200, { taskId: task, state: "running", request: { revision: 8 } }));
  const base = `/api/auth/v1/personal-tasks/${task}`;
  expect((await runMy(["task", "show", "--task", task], { paths, json: false, fetch: taskFetch })).stdout).toContain("running");
  await runMy(["task", "reply", "--task", task, "--input", "继续"], { paths, json: false, fetch: taskFetch });
  expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${base}/reply`, body: { expectedRevision: 7, message: "继续" } });
  await runMy(["task", "approve", "--task", task, "--approval", approval, "--expected-revision", "9"], { paths, json: false, fetch: taskFetch });
  expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${base}/approvals/${approval}`, body: { expectedRevision: 9, decision: "approve" } });
  await runMy(["task", "reject", "--task", task, "--approval", approval], { paths, json: false, fetch: taskFetch });
  expect(calls.at(-1)!.body).toMatchObject({ expectedRevision: 3, decision: "reject" });
  expect((await runMy(["task", "cancel", "--task", task], { paths, json: false, fetch: taskFetch })).code).toBe(0);
  expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${base}/cancel`, body: {} });
  // A real service answers an unknown task with a clean error.
  const missing = await my(["task", "show", "--task", crypto.randomUUID()]);
  expect(missing.code).toBe(2);
  expect(missing.stderr).not.toBe("");
});

test("credential store keeps one cli-session entry per origin and redacts the session secret", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-cli-session-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const store = CredentialStore.open(join(root, "credentials.json"));
  const value = JSON.stringify({ schemaVersion: 1, origin: "http://127.0.0.1:1", accountId: "a", username: "u", expiresAt: 1, secret: "s".repeat(43) });
  expect(store.putCliSession("http://127.0.0.1:1", value)).toBe(1);
  expect(store.putCliSession("http://127.0.0.1:1", value)).toBe(2);
  expect(store.getCliSession("http://127.0.0.1:2")).toBeNull();
  expect(store.listCliSessions()).toEqual([value]);
  expect(store.redactionSecrets()).toContain("s".repeat(43));
  expect(readFileSync(join(root, "credentials.json"), "utf8")).toContain("cli-session:");
  store.deleteCliSession("http://127.0.0.1:1");
  expect(store.listCliSessions()).toEqual([]);
});

test("canonical origin rules and the my entry point in runCli", async () => {
  expect(canonicalOrigin("HTTP://127.0.0.1:47821/")).toBe("http://127.0.0.1:47821");
  expect(canonicalOrigin("https://Voxloom.Example.com/some/path")).toBe("https://voxloom.example.com");
  expect(() => canonicalOrigin("ftp://127.0.0.1")).toThrow();
  expect(canonicalOrigin("http://voxloom.example.com")).toBe("http://voxloom.example.com");
  expect((await runCli(["help"])).stdout).toContain("voxloom my login --server URL --username USER [--password-stdin]");

  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-cli-my-entry-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const result = await runCli(["--data-dir", join(root, "data"), "my", "team", "list"]);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("尚未登录");
  const leaked = await runCli(["--data-dir", join(root, "data"), "my", "login", "--server", "http://127.0.0.1:1", "--username", "u", "--password", "hunter2-secret"]);
  expect(leaked.code).toBe(2);
  expect(leaked.stderr).not.toContain("hunter2-secret");
});

test("team check, preview, run, runs and limits against the real service", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const [coordinator, writer] = [await agent("协调员"), await agent("写手")];
  const empty = await (await f.call(f.alice, "/teams", "POST", { name: "空队", enabled: false, coordinator: { ownerAccountId: f.alice.user.userId, agentId: coordinator.agentId }, members: [] })).json() as { teamId: string };
  const teamId = empty.teamId;
  const blocked = await my(["team", "check", "--team", teamId]);
  expect(blocked.code).toBe(1);
  expect(blocked.stdout).toContain("阻断");
  expect(JSON.parse((await my(["team", "check", "--team", teamId], { json: true })).stdout).status).not.toBe("ready");

  const added = JSON.parse((await my(["team", "add", "--coordinator", coordinator.agentId, "--member", writer.agentId], { json: true })).stdout);
  const ready = await my(["team", "check", "--team", added.teamId]);
  expect(ready.code).toBe(0);
  expect(ready.stdout).toContain("就绪");
  expect(ready.stdout).toContain("提醒"); // no capability text yet: a warning, not a block

  const preview = await my(["team", "preview", "--team", added.teamId]);
  expect(preview.code).toBe(0);
  expect(preview.stdout).toContain("协调者");
  expect(preview.stdout).toContain("成员 写手");
  const stale = await my(["team", "preview", "--team", added.teamId, "--revision", "99"]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain(`当前版本 ${added.revision}`);

  expect((await my(["team", "limits"])).stdout).toContain("调用深度");
  expect(JSON.parse((await my(["team", "limits"], { json: true })).stdout).ceilings).toBeDefined();

  expect((await my(["team", "runs", "--team", added.teamId])).stdout).toBe("还没有运行记录");
  const run = await my(["team", "run", "--team", added.teamId, "--input", "你好", "--idempotency-key", "key-1"], { json: true });
  // The service accepts the task (201) even though the fixture runs no Runtime.
  expect(run.code).toBe(0);
  const task = JSON.parse(run.stdout);
  expect(task.request.team).toMatchObject({ teamId: added.teamId, revision: added.revision });
  expect(task.consoleUrl).toBe(`${f.parent.origin}/#tasks/${task.request.requestId}/collab`);
  const rows = await my(["team", "runs", "--team", added.teamId]);
  expect(rows.stdout).toContain(task.request.requestId);
  expect(rows.stdout).toContain(`团队版本 ${added.revision}`);
  expect(JSON.parse((await my(["team", "runs", "--team", added.teamId, "--limit", "1"], { json: true })).stdout)).toHaveLength(1);
});

test("team run, runs, check exit codes and task renderings with a fake service", async () => {
  const { f, paths, login } = await cli();
  await login();
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const ref = { ownerAccountId: f.alice.user.userId, agentId: "coord" };
  const taskId = crypto.randomUUID(), childId = crypto.randomUUID();
  const respond = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const handler = (routes: (method: string, url: URL) => Response) => async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ method: String(init.method), url: url.pathname + url.search, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return routes(String(init.method), url);
  };
  const base = (method: string, url: URL): Response => {
    if (url.pathname === "/api/admin/v1/teams/T1") return respond(200, { teamId: "T1", name: "团", enabled: true, revision: 4, coordinator: ref, members: [] });
    if (url.pathname === "/api/auth/v1/agents") return respond(200, [{ ...ref, name: "协调员", revision: 9 }]);
    return respond(404, { code: "not_found", message: "x" });
  };
  const run = (args: string[], routes: (method: string, url: URL) => Response, json = false) => runMy(args, { paths, json, fetch: handler(routes) });

  const ok = await run(["team", "run", "--team", "T1", "--input", "做事"], (method, url) =>
    method === "POST" ? respond(201, { request: { requestId: taskId, team: { ownerAccountId: ref.ownerAccountId, teamId: "T1", revision: 4, name: "团" } }, status: "queued" }) : base(method, url));
  expect(ok.code).toBe(0);
  expect(ok.stdout).toContain(taskId);
  expect(ok.stdout).toContain(`${f.parent.origin}/#tasks/${taskId}/collab`);
  const post = calls.find((call) => call.method === "POST")!;
  expect(post.url).toBe("/api/auth/v1/personal-tasks");
  expect(post.body).toMatchObject({ agent: { ownerAccountId: ref.ownerAccountId, agentId: "coord", revision: 9 }, input: "做事", team: { teamId: "T1", revision: 4 } });
  expect(post.body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  await run(["team", "run", "--team", "T1", "--input", "x", "--expected-revision", "3", "--idempotency-key", "k"], (method, url) => method === "POST" ? respond(201, { request: { requestId: taskId } }) : base(method, url));
  expect(calls.at(-1)!.body).toMatchObject({ idempotencyKey: "k", team: { teamId: "T1", revision: 3 } });
  const refused = await run(["team", "run", "--team", "T1", "--input", "x"], (method, url) => method === "POST" ? respond(409, { code: "team_selection_required", message: "有多个团队，请指定" }) : base(method, url));
  expect(refused.code).toBe(2);
  expect(refused.stderr).toBe("有多个团队，请指定");

  const runs = await run(["team", "runs", "--team", "T1"], () => respond(200, [
    { request: { requestId: taskId, createdAt: 1_700_000_000_000, team: { revision: 4 } }, status: "unknown" },
    { request: { requestId: childId, createdAt: 1_700_000_100_000, team: { revision: 3 } }, status: "completed" },
  ]));
  expect(calls.at(-1)!.url).toBe("/api/auth/v1/personal-tasks?teamId=T1&limit=10");
  expect(runs.stdout).toContain("未知");
  expect(runs.stdout).toContain("已完成");

  const check = (status: string) => run(["team", "check", "--team", "T1"], () => respond(200, {
    revision: 4, status, blocking: status === "ready" ? [] : [{ code: "no_members", target: { kind: "field", field: "members" }, message: "团队还没有成员" }],
    warnings: [{ code: "capability_missing", target: { kind: "member", ref }, message: "缺少能力说明" }],
  }));
  const blocked = await check("blocked");
  expect([blocked.code, blocked.stdout.includes("阻断"), blocked.stdout.includes("提醒")]).toEqual([1, true, true]);
  const readyWithWarnings = await check("ready");
  expect(readyWithWarnings.code).toBe(0);
  expect(readyWithWarnings.stdout).toContain("提醒");
  expect((await run(["team", "check", "--team", "T1"], () => respond(200, { revision: 4, status: "disabled", blocking: [], warnings: [] }), true)).code).toBe(1);

  const preview = await run(["team", "preview", "--team", "T1"], (method, url) =>
    url.pathname.endsWith("/preview") ? respond(200, { revision: 4, coordinator: { ref, text: "协调者指令" }, members: [{ ref, role: "写手", text: "成员指令" }] }) : base(method, url));
  expect(calls.at(-1)!.url).toBe("/api/auth/v1/teams/T1/preview?revision=4");
  expect(preview.stdout).toContain("协调者指令");
  expect(preview.stdout).toContain("成员指令");

  const show = await run(["task", "show", "--task", taskId], () => respond(200, {
    request: { requestId: taskId, revision: 2, team: { ownerAccountId: ref.ownerAccountId, teamId: "T1", revision: 4, name: "团" } },
    status: "queued", attentionSource: { taskId: childId, agentName: "写手", depth: 1 },
  }));
  expect(show.stdout).toContain("团队：团（T1，版本 4）");
  expect(show.stdout).toContain(`需要处理的子任务：写手（任务 ${childId}`);

  const collab = await run(["task", "collaboration", "--task", taskId], () => respond(200, { calls: [
    { callId: "c1", direction: "child", counterpartRequestId: childId, targetAgentId: "writer", state: "input_required", depth: 1 },
    { callId: "c2", direction: "child", counterpartRequestId: null, targetAgentId: "deep", state: "auth_required", depth: 2 },
    { callId: "c3", direction: "parent", counterpartRequestId: null, targetAgentId: "up", state: "running", depth: 1 },
  ], messages: [], artifacts: [{ name: "报告.md", mediaType: "text/markdown", sizeBytes: 12, revisionId: "r1", state: "available" }], evidence: [] }));
  expect(collab.stdout).toContain(`writer  等待补充信息（等待补充信息）  任务 ${childId}`);
  expect(collab.stdout).toContain("  - deep");
  expect(collab.stdout).toContain("等待授权");
  expect(collab.stdout).not.toContain("up");
  expect(collab.stdout).toContain("产物：");
  expect(collab.stdout).toContain("报告.md  text/markdown  12 字节  版本 r1  可用");
});

test("task artifact downloads raw bytes to a private file and refuses to overwrite without --force", async () => {
  const { paths, login } = await cli();
  await login();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-artifact-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "review.pdf");
  const bytes = new Uint8Array([1, 2, 3]);
  const run = (args: string[]) => runMy(args, { paths, json: false, fetch: (async () => new Response(bytes, { status: 200, headers: { "content-type": "application/pdf" } })) as unknown as typeof fetch });
  const first = await run(["task", "artifact", "--task", "task-1", "--revision", "rev-1", "--out", out]);
  expect(first.code).toBe(0);
  expect([...readFileSync(out)]).toEqual([1, 2, 3]);
  expect(statSync(out).mode & 0o777).toBe(0o600);
  const again = await run(["task", "artifact", "--task", "task-1", "--revision", "rev-1", "--out", out]);
  expect(again.code).toBe(2);
  expect(again.stderr).toContain("文件已存在");
  const forced = await run(["task", "artifact", "--task", "task-1", "--revision", "rev-2", "--out", out, "--force"]);
  expect(forced.code).toBe(0);
  expect(forced.stdout).toContain("3 字节");
});

test("my mcp add/remove hit the personal routes with exact bodies", async () => {
  const { paths, login } = await cli();
  await login();
  const calls: Array<{ method: string | undefined; path: string; body?: unknown }> = [];
  const run = (args: string[]) => runMy(args, { paths, json: false, fetch: (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method, path: new URL(url).pathname, ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) }) });
    return new Response(JSON.stringify(init?.method === "DELETE" ? { serverId: "gitlab", removed: true } : { serverId: "gitlab", label: "GitLab", readOnly: true }), { status: 200 });
  }) as unknown as typeof fetch });
  const added = await run(["mcp", "add", "--id", "gitlab", "--label", "GitLab", "--url", "https://mcp.example.test/mcp"]);
  expect(added.code).toBe(0);
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/auth/v1/mcp-servers", body: {
    serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/mcp",
    auth: "none", readOnly: true, allowPrivate: false, ack: [],
  } });
  const removed = await run(["mcp", "remove", "--id", "gitlab"]);
  expect(removed.code).toBe(0);
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/auth/v1/mcp-servers/gitlab" });
});

test("private, bearer and write MCP setup requires explicit acknowledgements and keeps the token off output", async () => {
  const { my, login } = await cli();
  await login();
  const preview = await my(["mcp", "add", "--id", "private", "--label", "Private", "--url", "http://127.0.0.1:9/mcp", "--allow-private", "--allow-write", "--auth", "bearer", "--bearer-stdin", "--json"],
    { json: true, stdin: "secret-token\n" });
  expect(preview.code).toBe(3);
  const items = JSON.parse(preview.stdout) as { items: Array<{ key: string }> };
  expect(items.items.map(item => item.key).sort()).toEqual(["private", "write"]);
  const added = await my(["mcp", "add", "--id", "private", "--label", "Private", "--url", "http://127.0.0.1:9/mcp",
    "--allow-private", "--ack", "private", "--allow-write", "--ack", "write", "--auth", "bearer", "--bearer-stdin", "--json"],
    { json: true, stdin: "secret-token\n" });
  expect(added.code, added.stderr).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({ serverId: "private", readOnly: false });
  expect(added.stdout).not.toContain("secret-token");
  const list = await my(["mcp", "list", "--json"], { json: true });
  expect(list.stdout).not.toContain("secret-token");
  expect(JSON.parse(list.stdout).servers).toContainEqual(expect.objectContaining({ serverId: "private", readOnly: false }));
  const denied = await my(["mcp", "add", "--id", "intranet", "--label", "Intranet", "--url", "http://10.0.0.8/mcp", "--json"], { json: true });
  expect(denied.code).toBe(2);
  expect(denied.stderr).toContain("INVALID_INPUT");
  const metadata = await my(["mcp", "add", "--id", "metadata", "--label", "Metadata", "--url", "http://169.254.169.254/latest/meta-data", "--allow-private", "--ack", "private", "--json"], { json: true });
  expect(metadata.code).toBe(2);
  expect(metadata.stderr).toContain("INVALID_INPUT");
  const ipv6Cases: Array<{ url: string; private: boolean }> = [
    { url: "https://[fd00::1]/mcp", private: false },
    { url: "https://[fe80::1]/mcp", private: true },
    { url: "https://[::ffff:169.254.169.254]/mcp", private: true },
    { url: "https://[::ffff:127.0.0.1]/mcp", private: false },
  ];
  for (const [index, item] of ipv6Cases.entries()) {
    const ipv6 = await my(["mcp", "add", "--id", `ipv6-${index}`, "--label", "IPv6", "--url", item.url,
      ...(item.private ? ["--allow-private", "--ack", "private"] : []), "--json"], { json: true });
    expect(ipv6.code, item.url).toBe(2);
    expect(ipv6.stderr).toContain("INVALID_INPUT");
  }
});

test("CLI and Console hit the same server CAS: a Console save makes the CLI's stale apply/delete conflict, and vice versa", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const [coordinator, writer] = [await agent("协调员"), await agent("写手")];
  const created = JSON.parse((await my(["team", "add", "--coordinator", coordinator.agentId, "--member", writer.agentId], { json: true })).stdout);
  const teamId = created.teamId as string;
  expect(created.revision).toBe(1);
  const exported = (await my(["team", "export", "--team", teamId])).stdout;
  const file = join(realpathSync(tmpdir()), `team-${crypto.randomUUID()}.json`);
  writeFileSync(file, exported);
  cleanups.push(() => rmSync(file, { force: true }));
  const current = async () => JSON.parse((await my(["team", "show", "--team", teamId], { json: true })).stdout);

  // The Console save: a raw PATCH carrying expectedRevision, exactly as the page sends it.
  const consoleSave = await f.call(f.alice, `/teams/${teamId}`, "PATCH", { expectedRevision: 1, name: "console 改名" });
  expect(consoleSave.status).toBe(200);
  expect((await consoleSave.json() as { revision: number }).revision).toBe(2);

  // The CLI's stale apply conflicts on the same revision and changes nothing.
  const stale = await my(["team", "apply", "--file", file, "--expected-revision", "1"]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("版本冲突");
  expect(stale.stderr).toContain("当前版本 2");
  expect(await current()).toMatchObject({ name: "console 改名", revision: 2 });

  // Without --expected-revision the CLI reads the current revision once and the apply goes through.
  const applied = await my(["team", "apply", "--file", file], { json: true });
  expect(applied.stderr).toBe("");
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.stdout)).toMatchObject({ revision: 3 });
  expect(await current()).toMatchObject({ revision: 3 });

  // Now the Console is the stale side.
  const staleConsole = await f.call(f.alice, `/teams/${teamId}`, "PATCH", { expectedRevision: 2, name: "又改名" });
  expect(staleConsole.status).toBe(409);
  expect(await staleConsole.json()).toMatchObject({ code: "revision_conflict", currentRevision: 3 });

  // Delete: the route requires a revision body; the CLI honours the same CAS.
  const noBody = await f.call(f.alice, `/teams/${teamId}`, "DELETE");
  expect(noBody.status).toBe(400);
  expect(await noBody.json()).toMatchObject({ code: "invalid_request" });
  const staleDelete = await my(["team", "delete", "--team", teamId, "--expected-revision", "2"]);
  expect(staleDelete.code).toBe(2);
  expect(staleDelete.stderr).toContain("版本冲突");
  expect((await current()).revision).toBe(3);
  const deleted = await my(["team", "delete", "--team", teamId, "--expected-revision", "3"]);
  expect(deleted.code).toBe(0);
  expect(deleted.stdout).toContain("已删除团队");
  expect(JSON.parse((await my(["team", "list"], { json: true })).stdout)).toEqual([]);
});

test("capability-shares list shows the groups borrowing my capabilities and withdraw revokes them", async () => {
  const { f, my, login } = await cli();
  await login();
  const alice = f.alice.user.userId;
  const agent = f.registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model" });
  f.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "销售群", seenAt: 1 });
  const bound = f.registry.bindGroup("c1", "g1", agent.agentId, null);
  expect((await my(["capability-shares", "list"])).stdout).toContain("没有群");
  f.registry.setInstallationGroupSharing(bound.installationId, { mode: "account", sourceAccountId: alice, pluginIds: ["a1"] }, bound.revision, "operator");
  const listed = await my(["capability-shares", "list"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain("销售群");
  expect(listed.stdout).toContain("a1");
  const json = await my(["capability-shares", "list"], { json: true });
  expect(JSON.parse(json.stdout)[0]).toMatchObject({ installationId: bound.installationId, mode: "account", pluginIds: ["a1"] });
  const withdrawn = await my(["capability-shares", "withdraw", "--installation", bound.installationId]);
  expect(withdrawn.code).toBe(0);
  expect(f.registry.getInstallation(bound.installationId)).toMatchObject({ groupShareMode: "none", shareSourceAccountId: null });
  expect(f.registry.latestGroupSharingChange(bound.installationId)!.by).toBe("source_withdrawn");
  expect((await my(["capability-shares", "list"])).stdout).toContain("没有群");
  const again = await my(["capability-shares", "withdraw", "--installation", bound.installationId]);
  expect(again.code).toBe(2);
  expect(again.stderr).toMatch(/Not found/u);
  const bogus = await my(["capability-shares", "bogus"]);
  expect(bogus.code).not.toBe(0);
  expect(bogus.stderr).toContain("用法");
});

test("my grants list shows the grants I lend and withdraw revokes them; others' grants are 404", async () => {
  const { f, my, login } = await cli();
  await login();
  const alice = f.alice.user.userId, bob = f.bob.user.userId;
  const agent = f.registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model" });
  f.registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "销售群", seenAt: 1 });
  f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g2", conversationKind: "group", displayName: "运营群", seenAt: 1 });
  const g1 = f.registry.bindGroup("c1", "g1", agent.agentId, null);
  const g2 = f.registry.bindGroup("c1", "g2", agent.agentId, null);
  expect((await my(["grants", "list"])).stdout).toContain("没有授予记录");
  const store = GrantStore.open(f.paths.root);
  cleanups.push(() => store.close());
  const draft = (installation: typeof g1, accountId: string) => ({ family: "skill" as const, principal: { kind: "account" as const, accountId },
    audience: { kind: "installation_members" as const, hostAccountId: GRANT_PLATFORM_HOST_ID, ref: installation.installationId, bindingEpoch: installation.bindingEpoch },
    items: [{ kind: "skill" as const, name: "weekly-report" }] });
  const mine = store.create({ kind: "operator" }, draft(g1, alice), { acknowledged: ["grant:skill"] });
  const theirs = store.create({ kind: "operator" }, draft(g2, bob), { acknowledged: ["grant:skill"] });
  const listed = await my(["grants", "list"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain(mine.grantId);
  expect(listed.stdout).toContain("销售群");
  expect(listed.stdout).not.toContain(theirs.grantId);
  expect(JSON.parse((await my(["grants", "list"], { json: true })).stdout)[0]).toMatchObject({ grantId: mine.grantId, audienceName: "销售群" });
  const foreign = await my(["grants", "withdraw", "--id", theirs.grantId]);
  expect(foreign.code).toBe(2);
  expect(store.get(theirs.grantId)!.status).toBe("active");
  const withdrawn = await my(["grants", "withdraw", "--id", mine.grantId]);
  expect(withdrawn.code).toBe(0);
  expect(store.get(mine.grantId)!.status).toBe("revoked");
  expect((await my(["grants", "list"])).stdout).toContain("没有授予记录");
  expect((await my(["grants", "bogus"])).stderr).toContain("用法");
});

test("my skill-library lists, installs a folder / zip / SKILL.md into the signed-in account's library and removes", async () => {
  const { f, paths, my, login } = await cli();
  await login();
  expect((await my(["skill-library", "list"])).stdout).toContain("空的");
  const base = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-my-skills-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const skill = (dir: string, name: string) => {
    mkdirSync(join(dir, "refs"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n\nbody\n`);
    writeFileSync(join(dir, "refs", "a.md"), "a");
  };
  skill(join(base, "folder-skill"), "folder-skill");
  const installed = await my(["skill-library", "install", join(base, "folder-skill")], { json: true });
  expect(installed.code).toBe(0);
  expect(JSON.parse(installed.stdout)).toMatchObject({ name: "folder-skill", source: "upload:folder:folder-skill" });
  expect(existsSync(join(f.paths.root, "users", f.alice.user.userId, "skill-library", "skills", "folder-skill", "refs", "a.md"))).toBe(true);
  const again = await my(["skill-library", "install", join(base, "folder-skill")]);
  expect(again.code).toBe(2);
  expect(again.stderr).toContain("already installed");
  expect((await my(["skill-library", "install", join(base, "folder-skill"), "--force"])).code).toBe(0);
  mkdirSync(join(base, "md"));
  writeFileSync(join(base, "md", "SKILL.md"), "---\nname: md-skill\ndescription: d\n---\n\nbody\n");
  expect((await my(["skill-library", "install", join(base, "md", "SKILL.md")])).stdout).toContain("md-skill");
  const list = await my(["skill-library", "list"]);
  expect(list.stdout).toContain("folder-skill");
  expect(list.stdout).toContain("md-skill");
  expect((await my(["skill-library", "remove", "md-skill"])).stdout).toContain("已移除");
  expect((await my(["skill-library", "remove", "md-skill"])).code).toBe(2);
  expect((await my(["skill-library", "install", join(base, "missing")])).stderr).toContain("来源不存在");
});

test("agent create resolves the platform default shared model, and an unavailable default is a stable error", async () => {
  const { f, my, login, leaves } = await cli();
  await login();
  const leaf = leaves.get(f.alice.user.userId)!;
  const writeProvisions = (defaultModel: { providerId: string; model: string } | null, providers: Array<{ providerId: string; label: string; apiFormat: "openai"; models: string[] }>) => {
    writeSharedProvisionsRoot(leaf.root, {
      schemaVersion: 1, revision: 2, providers, channels: [], knowledge: [], defaultModel,
    });
    writeProvisionsStateRoot(leaf.root, {
      digest: "fixture", appliedAt: "fixture", errors: [], channels: {},
      providers: Object.fromEntries(providers.map(provider => [provider.providerId, {
        digest: "fixture", models: provider.models, runtimeProviderId: provider.providerId,
        modelIds: Object.fromEntries(provider.models.map(model => [model, `${provider.providerId}:${model}`])),
      }])),
    });
  };
  leaf.models.catalog["shared:gpt-x"] = { provider: "shared", model: "gpt-x" };
  leaf.models.catalog["newest:new-model"] = { provider: "newest", model: "new-model" };
  // Agent writes are hosted by the platform, so its Runtime catalog must carry
  // the shared models as well as the account worker's scripted catalog.
  mkdirSync(f.paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(f.paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    providers: { shared: { label: "Shared" }, newest: { label: "Newest" } },
    catalog: {
      "shared:gpt-x": { provider: "shared", model: "gpt-x" },
      "newest:new-model": { provider: "newest", model: "new-model" },
    },
  }));
  writeProvisions({ providerId: "shared", model: "gpt-x" }, [
    { providerId: "older", label: "Older", apiFormat: "openai", models: ["old-model"] },
    { providerId: "shared", label: "Shared", apiFormat: "openai", models: ["gpt-x", "gpt-y"] },
  ]);

  const created = await my(["agent", "create", "--name", "默认模型助手"], { json: true });
  expect(created.stderr).toBe("");
  expect(created.code).toBe(0);
  const agent = JSON.parse(created.stdout);
  expect(agent).toMatchObject({ name: "默认模型助手", modelId: "platform:default", effectiveModelId: "shared:gpt-x", defaultModel: true });
  expect(typeof agent.agentId).toBe("string");
  const text = await my(["agent", "create", "--name", "默认模型助手2"]);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("shared:gpt-x");
  expect(text.stdout).toContain("默认");

  const explicit = JSON.parse((await my([
    "agent", "create", "--name", "显式模型助手", "--model", "self:model", "--json",
  ])).stdout);
  expect(explicit).toMatchObject({ modelId: "self:model", defaultModel: false });

  // Without a configured default, creation fails instead of picking a provider by insertion order.
  writeProvisions(null, [
    { providerId: "first", label: "First", apiFormat: "openai", models: ["first-model"] },
    { providerId: "newest", label: "Newest", apiFormat: "openai", models: ["new-model", "second-model"] },
  ]);
  const noDefault = await my(["agent", "create", "--name", "无默认助手", "--json"]);
  expect(noDefault.code).toBe(2);
  expect(noDefault.stderr).toContain("default_model_unavailable");

  // A revoked share is never resolved; without any shared model creation fails instead of guessing.
  writeProvisions({ providerId: "shared", model: "gpt-x" }, [
    { providerId: "shared", label: "Shared", apiFormat: "openai", models: [] },
  ]);
  const missing = await my(["agent", "create", "--name", "无模型助手"]);
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain("default_model_unavailable");
  expect((await my(["agent", "list"], { json: true })).stdout).not.toContain("无模型助手");
  // An explicit model still works while the default is unavailable.
  expect((await my(["agent", "create", "--name", "显式仍可用", "--model", "self:model"])).code).toBe(0);
});

test("agent update changes name, model and instructions, honours expectedRevision and does not auto-retry", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const current = await agent("原名");
  const instructionFile = join(realpathSync(tmpdir()), `instructions-${crypto.randomUUID()}.txt`);
  writeFileSync(instructionFile, "来自文件的指令\n");
  cleanups.push(() => rmSync(instructionFile, { force: true }));

  const updated = await my([
    "agent", "update", "--agent", current.agentId,
    "--name", "新名字", "--model", "self:model", "--instructions-file", instructionFile, "--json",
  ]);
  expect(updated.stderr).toBe("");
  expect(updated.code).toBe(0);
  expect(JSON.parse(updated.stdout)).toMatchObject({ displayName: "新名字", modelId: "self:model", instructions: "来自文件的指令" });
  const listed = JSON.parse((await my(["agent", "list"], { json: true })).stdout) as Array<Record<string, unknown>>;
  expect(listed.find((row) => row.agentId === current.agentId)).toMatchObject({
    displayName: "新名字", modelId: "self:model", instructions: "来自文件的指令",
  });

  const stale = await my([
    "agent", "update", "--agent", current.agentId, "--name", "再改", "--expected-revision", "1",
  ]);
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("版本冲突");
  expect(stale.stderr).toContain("未自动重试");
  const noFields = await my(["agent", "update", "--agent", current.agentId]);
  expect(noFields.code).toBe(2);
  const bothInstructions = await my([
    "agent", "update", "--agent", current.agentId, "--instructions", "x", "--instructions-file", instructionFile,
  ]);
  expect(bothInstructions.code).toBe(2);
});

test("my models lists the same sanitized catalog the MCP tool exposes", async () => {
  const { my, login } = await cli();
  await login();
  const rows = JSON.parse((await my(["models", "list", "--json"])).stdout);
  expect(rows).toContainEqual(expect.objectContaining({ modelId: "self:model", providerId: "self", shared: false }));
  expect(JSON.stringify(rows)).not.toContain("https://");
});

test("agent create can publish in one step, matching the MCP tool", async () => {
  const { my, login } = await cli();
  await login();
  const created = JSON.parse((await my([
    "agent", "create", "--name", "一步发布", "--model", "self:model", "--access", "public", "--a2a-published", "--json",
  ])).stdout);
  expect(created).toMatchObject({ name: "一步发布", pzoneAccess: "public", a2aPublished: true });
  expect(typeof created.agentId).toBe("string");
});

test("my agent publish, entries and unpublish use the same entry contract as MCP", async () => {
  const { paths, login } = await cli();
  await login();
  const agentId = crypto.randomUUID(), entryId = crypto.randomUUID();
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const response = (body: unknown) => Response.json(body);
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ method: String(init.method), path: new URL(url).pathname, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (String(init.method) === "PUT") return response({ entryId, ownerAccountId: "alice", agentId, agentRevision: 3, audience: "registered", anonymousExecution: false, capabilities: { plugins: [{ pluginId: "gerrit", level: "read" }], mcp: [{ serverId: "docs", tools: [{ name: "read", level: "read" }] }] }, fingerprint: "a".repeat(64), revision: 1, enabled: true, createdAt: 1, updatedAt: 1 });
    if (String(init.method) === "DELETE") return response({ entryId, ownerAccountId: "alice", agentId, agentRevision: 3, audience: "registered", anonymousExecution: false, capabilities: { plugins: [], mcp: [] }, fingerprint: "a".repeat(64), revision: 2, enabled: false, createdAt: 1, updatedAt: 2 });
    return response([{ entryId, ownerAccountId: "alice", agentId, revision: 1, audience: "registered", anonymousExecution: false, capabilities: { plugins: [], mcp: [] } }]);
  };
  const published = await runMy(["agent", "publish", "--agent", agentId, "--expected-revision", "3", "--audience", "registered", "--plugins", "gerrit:read", "--mcp", "docs:read:read"], { paths, json: true, fetch: fetchImpl as unknown as typeof fetch });
  expect(published.code).toBe(0);
  expect(calls[0]).toMatchObject({ method: "PUT", path: `/api/auth/v1/agent-entries/${agentId}`, body: { expectedRevision: 3, audience: "registered", capabilities: {
    plugins: [{ pluginId: "gerrit", level: "read" }], mcp: [{ serverId: "docs", tools: [{ name: "read", level: "read" }] }],
  } } });
  const entries = await runMy(["agent", "entries"], { paths, json: false, fetch: fetchImpl as unknown as typeof fetch });
  expect(entries.code).toBe(0);
  expect(entries.stdout).toContain(agentId);
  const withdrawn = await runMy(["agent", "unpublish", "--agent", agentId, "--expected-revision", "1"], { paths, json: true, fetch: fetchImpl as unknown as typeof fetch });
  expect(withdrawn.code).toBe(0);
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `/api/auth/v1/agent-entries/${agentId}`, body: { expectedRevision: 1 } });
});

test("agent update publishes, disables and deletes only after disabling", async () => {
  const { my, login, agent } = await cli();
  await login();
  const created = await agent("发布助手");
  const published = JSON.parse((await my([
    "agent", "update", "--agent", created.agentId, "--access", "public", "--a2a-published", "--json",
  ])).stdout);
  expect(published).toMatchObject({ pzoneAccess: "public", a2aPublished: true });
  const enabledDelete = await my(["agent", "delete", "--agent", created.agentId]);
  expect(enabledDelete.code).toBe(2);
  const disabled = JSON.parse((await my(["agent", "update", "--agent", created.agentId, "--disable", "--json"])).stdout);
  expect(disabled.enabled).toBe(false);
  const removed = await my(["agent", "delete", "--agent", created.agentId, "--json"]);
  expect(removed.code).toBe(0);
  expect(JSON.parse(removed.stdout)).toMatchObject({ deleted: true, agentId: created.agentId });
  expect((await my(["agent", "list", "--json"])).stdout).not.toContain(created.agentId);
});

test("anonymous task receipt can be forgotten locally without claiming server revocation", async () => {
  const { f, paths, my, login } = await cli();
  await login();
  const receipt = "vtr_" + "a".repeat(64);
  CredentialStore.open(paths.credentialsFile).putMcpGuestReceipt(f.parent.origin, "task-1", receipt);
  const result = await my(["receipt", "forget", "--task", "task-1", "--json"], { json: true });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ origin: f.parent.origin, taskId: "task-1", localReceiptForgotten: true });
  expect(CredentialStore.open(paths.credentialsFile).getMcpGuestReceipt(f.parent.origin, "task-1")).toBeNull();
});

test("personal account listing works for the signed-in identity", async () => {
  const { my, login } = await cli();
  await login();
  const result = await my(["accounts", "list", "--json"], { json: true });
  expect(result.code).toBe(0);
  const rows = JSON.parse(result.stdout) as Array<{ provider: string; state: string }>;
  expect(rows.map(row => row.provider).sort()).toEqual(["a1", "dws", "github"]);
  expect(rows.every(row => row.state === "not_connected")).toBe(true);
});

test("account authorize, check and revoke use the provider routes and keep secrets out of output", async () => {
  const { my, login } = await cli();
  await login();
  const calls: Array<{ method: string; path: string }> = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname });
    if ((init?.method ?? "GET") === "DELETE") return new Response(null, { status: 204 });
    return new Response(JSON.stringify({
      provider: "a1", status: "pending",
      step: { authorizationUrl: "https://a1.example/authorize", verificationUrl: "https://a1.example/device", userCode: "ABCD-1234" },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const authorize = await my(["accounts", "authorize", "--provider", "a1", "--json"], { json: true, fetch });
  expect(authorize.code, authorize.stderr).toBe(0);
  expect(JSON.parse(authorize.stdout)).toMatchObject({ provider: "a1", status: "pending", step: { userCode: "ABCD-1234" } });
  const check = await my(["accounts", "check", "--provider", "a1"], { fetch });
  expect(check.code, check.stderr).toBe(0);
  expect(check.stdout).toContain("完成后运行");
  const revoke = await my(["accounts", "revoke", "--provider", "a1", "--json"], { json: true, fetch });
  expect(revoke.code, revoke.stderr).toBe(0);
  expect(JSON.parse(revoke.stdout)).toEqual({ provider: "a1", revoked: true });
  expect(calls).toEqual([
    { method: "POST", path: "/api/auth/v1/personal-accounts/a1/authorize" },
    { method: "POST", path: "/api/auth/v1/personal-accounts/a1/check" },
    { method: "DELETE", path: "/api/auth/v1/personal-accounts/a1" },
  ]);
});

test("receipt revoke calls the anonymous MCP tool and removes only the local receipt", async () => {
  const cliRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-cli-receipt-"));
  cleanups.push(() => removeAccountTestRoot(cliRoot));
  const paths = resolvePaths(join(cliRoot, "data"));
  const receipt = `vtr_${"a".repeat(64)}`;
  const calls: Array<Record<string, any>> = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/mcp/v1") return new Response(null, { status: 404 });
      const body = await request.json() as Record<string, any>;
      const reply = (value: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result: value });
      if (body.method === "initialize") {
        return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "receipt-test", version: "1" } });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        calls.push(body.params);
        return reply({ content: [{ type: "text", text: JSON.stringify({ revoked: true, taskId: "task-x", alreadyRevoked: false }) }] });
      }
      return reply({ tools: [] });
    },
  });
  cleanups.push(() => server.stop());
  const origin = `http://127.0.0.1:${server.port}`;
  CredentialStore.open(paths.credentialsFile).putMcpGuestReceipt(origin, "task-x", receipt);
  const revoked = await runMy(["receipt", "revoke", "--server", origin, "--task", "task-x", "--json"], { paths, json: true });
  expect(revoked.code, revoked.stderr).toBe(0);
  expect(JSON.parse(revoked.stdout)).toMatchObject({ origin, taskId: "task-x", revoked: true });
  expect(calls).toEqual([expect.objectContaining({ name: "revoke_task_receipt", arguments: { receipt } })]);
  expect(CredentialStore.open(paths.credentialsFile).getMcpGuestReceipt(origin, "task-x")).toBeNull();
});

test("agent inspect and configure bind existing MCP/continuous resources through the MCP contract", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const created = await agent("配置助手");
  expect((await my(["mcp", "add", "--id", "docs", "--label", "Docs", "--url", "https://example.com/mcp"])).code).toBe(0);
  const skillRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-agent-skill-"));
  cleanups.push(() => rmSync(skillRoot, { recursive: true, force: true }));
  writeFileSync(join(skillRoot, "SKILL.md"), "---\nname: config-helper\ndescription: Test helper\n---\nUse the test helper.\n");
  expect((await my(["skill-library", "install", skillRoot, "--json"], { json: true })).code).toBe(0);
  const installed = await my(["agent", "skill", "install", "--agent", created.agentId, "--name", "config-helper", "--json"], { json: true });
  expect(installed.code, installed.stderr).toBe(0);
  const skillList = await my(["agent", "skills", "--agent", created.agentId, "--json"], { json: true });
  expect(JSON.parse(skillList.stdout)).toMatchObject({ installed: [{ name: "config-helper" }], selected: [] });
  const emptyKnowledge = await my(["knowledge", "list", "--json"], { json: true });
  expect(emptyKnowledge.code).toBe(0);
  expect(JSON.parse(emptyKnowledge.stdout)).toMatchObject({ sources: expect.any(Array), kbs: expect.any(Array) });
  const inspected = await my(["agent", "inspect", "--agent", created.agentId, "--json"], { json: true });
  expect(inspected.code).toBe(0);
  expect(JSON.parse(inspected.stdout)).toMatchObject({ agentId: created.agentId, definition: { mcpServers: [], continuousTask: { enabled: false } } });
  const dry = await my(["agent", "configure", "--agent", created.agentId, "--mcp-server", "docs", "--dry-run", "--json"], { json: true });
  expect(dry.code, dry.stderr).toBe(0);
  expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, revision: expect.any(Number), items: expect.any(Array) });
  // Clearing the knowledge list is a direct edit and proves the flag reaches the owner-apply patch.
  const knowledge = await my(["agent", "configure", "--agent", created.agentId, "--knowledge", "none", "--json"], { json: true });
  expect(knowledge.code, knowledge.stderr).toBe(0);
  expect(JSON.parse(knowledge.stdout).agent.knowloomKbs).toEqual([]);
  const first = await my(["agent", "configure", "--agent", created.agentId, "--mcp-server", "docs", "--continuous-task", "true", "--json"], { json: true });
  expect(first.code).toBe(3);
  const pending = JSON.parse(first.stdout) as { code: string; items: Array<{ key: string; tier: string }> };
  expect(pending.code).toBe("confirmation_required");
  const keys = pending.items.filter(item => item.tier === "confirm").map(item => item.key);
  expect(keys.length).toBeGreaterThan(0);
  // Acknowledgements are an owner decision made in an interactive terminal, never from a non-TTY process.
  const nonTty = await my(["agent", "configure", "--agent", created.agentId, "--mcp-server", "docs", "--continuous-task", "true", ...keys.flatMap(key => ["--ack", key]), "--json"], { json: true });
  expect(nonTty.code).toBe(2);
  expect(nonTty.stderr).toContain("交互终端");
  const applied = await my(["agent", "configure", "--agent", created.agentId, "--mcp-server", "docs", "--continuous-task", "true", ...keys.flatMap(key => ["--ack", key]), "--json"], { json: true, prompt: async () => "yes" });
  expect(applied.code, applied.stderr).toBe(0);
  expect(JSON.parse(applied.stdout)).toMatchObject({ agent: { mcpServers: ["docs"], continuousTask: { enabled: true } } });
  const skillFirst = await my(["agent", "configure", "--agent", created.agentId, "--skill", "config-helper", "--json"], { json: true });
  expect(skillFirst.code).toBe(3);
  const skillPending = JSON.parse(skillFirst.stdout) as { code: string; items: Array<{ key: string; tier: string }> };
  const skillKeys = skillPending.items.filter(item => item.tier === "confirm").map(item => item.key);
  const skillApplied = await my(["agent", "configure", "--agent", created.agentId, "--skill", "config-helper", ...skillKeys.flatMap(key => ["--ack", key]), "--json"], { json: true, prompt: async () => "yes" });
  expect(skillApplied.code, skillApplied.stderr).toBe(0);
  const after = JSON.parse((await my(["agent", "inspect", "--agent", created.agentId, "--json"], { json: true })).stdout);
  expect(after).toMatchObject({ definition: { mcpServers: ["docs"], continuousTask: { enabled: true }, skills: [{ name: "config-helper" }] } });
  const cleared = await my(["agent", "configure", "--agent", created.agentId, "--mcp-server", "none", "--ack", "mcpServers~:docs", "--json"], { json: true, prompt: async () => "yes" });
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).agent.mcpServers).toEqual([]);
});

test("publishing to everyone or anonymously needs an interactive owner confirmation", async () => {
  const { my, login, agent } = await cli();
  await login();
  const created = await agent("公开发布助手");
  const revision = JSON.parse((await my(["agent", "inspect", "--agent", created.agentId, "--json"], { json: true })).stdout).revision as number;
  const nonTty = await my(["agent", "publish", "--agent", created.agentId, "--expected-revision", String(revision),
    "--audience", "public", "--json"], { json: true });
  expect(nonTty.code).toBe(2);
  expect(nonTty.stderr).toContain("交互终端");
  const declined = await my(["agent", "publish", "--agent", created.agentId, "--expected-revision", String(revision),
    "--audience", "public", "--json"], { json: true, prompt: async () => "no" });
  expect(declined.code).toBe(2);
  expect(declined.stderr).toContain("已取消发布");
  const published = await my(["agent", "publish", "--agent", created.agentId, "--expected-revision", String(revision),
    "--audience", "public", "--anonymous-execution", "--json"], { json: true, prompt: async () => "yes" });
  expect(published.code, published.stderr).toBe(0);
  expect(JSON.parse(published.stdout)).toMatchObject({ audience: "public", anonymousExecution: true });
});

test("an owner can task their own published Agent before and after entry withdrawal", async () => {
  const { my, login, agent } = await cli();
  await login();
  const created = await agent("自用发布助手");
  const revision = JSON.parse((await my(["agent", "inspect", "--agent", created.agentId, "--json"], { json: true })).stdout).revision as number;
  const published = JSON.parse((await my(["agent", "publish", "--agent", created.agentId, "--expected-revision", String(revision),
    "--audience", "registered", "--json"], { json: true })).stdout) as { revision: number };
  expect((await my(["agent", "update", "--agent", created.agentId, "--name", "自用发布助手 2", "--json"], { json: true })).code).toBe(0);
  const first = await my(["task", "create", "--agent", created.agentId, "--input", "owner after update", "--json"], { json: true });
  expect(first.code, first.stderr).toBe(0);
  const withdrawn = await my(["agent", "unpublish", "--agent", created.agentId, "--expected-revision", String(published.revision), "--json"], { json: true });
  expect(withdrawn.code, withdrawn.stderr).toBe(0);
  const second = await my(["task", "create", "--agent", created.agentId, "--input", "owner after unpublish", "--json"], { json: true });
  expect(second.code, second.stderr).toBe(0);
});

test("task create/list use the personal task routes and surface the generated idempotency key", async () => {
  const { f, my, login, agent } = await cli();
  await login();
  const current = await agent("任务助手");
  const inputFile = join(realpathSync(tmpdir()), `task-input-${crypto.randomUUID()}.txt`);
  writeFileSync(inputFile, "来自文件的任务输入\n");
  cleanups.push(() => rmSync(inputFile, { force: true }));

  const created = await my(["task", "create", "--agent", current.agentId, "--input-file", inputFile, "--json"]);
  expect(created.stderr).toBe("");
  expect(created.code).toBe(0);
  const task = JSON.parse(created.stdout);
  expect(task.taskId).toMatch(/^[0-9a-f-]{36}$/);
  expect(task.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  expect(task.consoleUrl).toBe(`${f.parent.origin}/#tasks/${task.taskId}`);

  const again = await my([
    "task", "create", "--agent", current.agentId, "--input", "你好", "--idempotency-key", "retry-key-1",
  ]);
  expect(again.code).toBe(0);
  expect(again.stdout).toContain("retry-key-1");
  expect(again.stdout).toContain("--idempotency-key retry-key-1");

  const listed = await my(["task", "list", "--json"]);
  expect(listed.code).toBe(0);
  const rows = JSON.parse(listed.stdout) as Array<Record<string, any>>;
  expect(rows.some((row) => row.request.requestId === task.taskId)).toBe(true);
  expect(rows.some((row) => row.request.requestId === JSON.parse(JSON.stringify(task)).taskId)).toBe(true);

  const both = await my(["task", "create", "--agent", current.agentId, "--input", "x", "--input-file", inputFile]);
  expect(both.code).toBe(2);
  const neither = await my(["task", "create", "--agent", current.agentId]);
  expect(neither.code).toBe(2);
  const badFilter = await my(["task", "list", "--filter", "bogus"]);
  expect(badFilter.code).toBe(2);
});

test("task events and watch page the event log, stop on terminal state and explain the timeout escape hatch", async () => {
  const { f, paths, login } = await cli();
  await login();
  const taskId = crypto.randomUUID();
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const respond = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const handler = (routes: (method: string, url: URL, count: number) => Response) => async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ method: String(init.method), url: url.pathname + url.search, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return routes(String(init.method), url, calls.length);
  };
  const run = (args: string[], routes: (method: string, url: URL, count: number) => Response) =>
    runMy(args, { paths, json: false, fetch: handler(routes) });

  const events = await run(["task", "events", "--task", taskId, "--after", "3", "--limit", "2"], () => respond(200, {
    events: [{ readSeq: 4, source: { taskId, runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "running" }, at: 1 }],
    next: null,
  }));
  expect(events.code).toBe(0);
  expect(calls.at(-1)!.url).toBe(`/api/auth/v1/personal-tasks/${taskId}/events?after=3&limit=2`);
  expect(events.stdout).toContain("running");

  let reads = 0;
  const watch = await run(["task", "watch", "--task", taskId, "--interval-ms", "20", "--max-seconds", "3"], (method, url) => {
    if (url.pathname.endsWith("/events")) {
      return respond(200, { events: [], next: null });
    }
    reads += 1;
    return respond(200, {
      taskId, status: reads < 2 ? "running" : "completed", request: { requestId: taskId, revision: reads },
    });
  });
  expect(watch.code).toBe(0);
  expect(watch.stdout).toContain("已完成");
  expect(watch.stdout).toContain(`voxloom my task show --task ${taskId}`);
  expect(watch.stdout).toContain("--max-seconds 0");
  expect(reads).toBeGreaterThanOrEqual(2);

  let running = 0;
  const timedOut = await run(["task", "watch", "--task", taskId, "--interval-ms", "50", "--max-seconds", "1"], (_method, url) => {
    if (url.pathname.endsWith("/events")) return respond(200, { events: [], next: null });
    running += 1;
    return respond(200, { taskId, status: "running", request: { requestId: taskId, revision: running } });
  });
  expect(timedOut.code).toBe(1);
  expect(timedOut.stdout).toContain("超时");
  expect(timedOut.stdout).toContain("--max-seconds 0");
  // Watching never cancels: no request outside GET may be made.
  expect(calls.every((call) => !call.url.endsWith("/cancel"))).toBe(true);
});

test("plain task show renders the result, question, approval identity and cancellation progress", async () => {
  const { paths, login } = await cli();
  await login();
  const taskId = crypto.randomUUID(), approvalId = crypto.randomUUID();
  const show = (value: unknown) => runMy(["task", "show", "--task", taskId], { paths, json: false, fetch: async () => Response.json(value) });
  const done = await show({ request: { requestId: taskId, revision: 2, revokedAt: null }, status: "completed", result: { text: "Review result" } });
  expect(done.stdout).toContain(taskId);
  expect(done.stdout).toContain("Review result");
  const waiting = await show({ request: { requestId: taskId, revision: 3, revokedAt: null }, status: "waiting_for_input", question: "Which project?" });
  expect(waiting.stdout).toContain("Which project?");
  const confirm = await show({ request: { requestId: taskId, revision: 9, revokedAt: null }, status: "waiting_for_approval", mcpApprovals: [{ approvalId, revision: 3, state: "pending", serverId: "docs", tool: "publish" }] });
  expect(confirm.stdout).toContain(approvalId);
  expect(confirm.stdout).toContain("revision 3");
  const cancelling = await show({ request: { requestId: taskId, revision: 10, revokedAt: 100 }, status: "running" });
  expect(cancelling.stdout).toContain("取消处理中");
});

for (const collection of ["approvals", "selfApprovals", "mcpApprovals"]) test(`task approval uses the selected ${collection} revision, never the task revision`, async () => {
  const { paths, login } = await cli();
  await login();
  const taskId = crypto.randomUUID(), approvalId = crypto.randomUUID();
  const sent: unknown[] = [];
  const result = await runMy(["task", "approve", "--task", taskId, "--approval", approvalId], {
    paths, json: true,
    fetch: async (_url, init) => {
      if (init.method === "GET") return Response.json({ request: { requestId: taskId, revision: 20 }, [collection]: [{ approvalId, revision: 3, state: "pending" }] });
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ request: { requestId: taskId, revision: 21 } });
    },
  });
  expect(result.code).toBe(0);
  expect(sent).toEqual([{ expectedRevision: 3, decision: "approve" }]);
});

test("my task commands fail cleanly on stderr and print only JSON on stdout in JSON mode", async () => {
  const { paths, login } = await cli();
  await login();
  const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const failure = await runMy(["task", "list"], { paths, json: true, fetch: async () => respond(400, { code: "invalid_request", message: "bad request" }) });
  expect(failure.code).toBe(2);
  expect(failure.stdout).toBe("");
  expect(JSON.parse(failure.stderr)).toMatchObject({ code: "invalid_request", message: "bad request" });
  expect(failure.stderr).not.toContain("voxloom_session");
});
