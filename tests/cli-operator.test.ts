import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runOperator } from "../src/cli/operator/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { PLATFORM_CHAT_OWNER_ID } from "../src/chat/model.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); });

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-operator-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const registry = Registry.open(paths.registryDb);
  registry.createAgent({ displayName: "平台助手", instructions: "x", modelId: "fixture:model" });
  registry.close();
  const console = await startAdminConsole({
    paths, port: 0, token: "operator-test-token-1234567890",
    runtimeConfig: async (method) => {
      if (method === "runtime.config.get") {
        return { config: { providers: { "shared-openai": { label: "Shared OpenAI" } }, catalog: { "shared-openai:gpt-4o": { provider: "shared-openai", model: "gpt-4o" } } } };
      }
      return { ok: true };
    },
  });
  cleanups.push(() => console.stop());
  const cliRoot = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-operator-cli-"));
  cleanups.push(() => removeAccountTestRoot(cliRoot));
  const cliPaths = resolvePaths(join(cliRoot, "data"));
  const op = (args: string[], extra: { json?: boolean; stdin?: string; fetch?: (input: string, init: RequestInit) => Promise<Response> } = {}) =>
    runOperator(args, { paths: cliPaths, json: extra.json ?? false, stdin: async () => extra.stdin ?? "", ...(extra.fetch === undefined ? {} : { fetch: extra.fetch }) });
  const login = (origin = console.origin, token = console.token) =>
    op(["login", "--server", origin, "--token-stdin"], { stdin: `${token}\n` });
  return { root, paths, console, cliPaths, op, login };
}

const respond = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

test("operator login stores a separate 0600 token, status verifies the session and logout forgets it", async () => {
  const { console, cliPaths, op, login } = await fixture();
  expect((await op(["status"])).stderr).toContain("尚未登录");

  const wrongScheme = await op(["login", "--server", "ftp://example.com", "--token-stdin"], { stdin: "token-12345678\n" });
  expect(wrongScheme.code).toBe(2);
  expect(wrongScheme.stderr).toContain("--server 只支持 http 或 https 地址");
  const plaintext = await op(["login", "--server", console.origin, "--token", "secret-value"]);
  expect(plaintext.code).toBe(2);
  expect(plaintext.stderr).toContain("--token-stdin");

  const ok = await login();
  expect(ok.code).toBe(0);
  expect(ok.stdout).toContain(`已登录 operator @ ${console.origin}`);
  expect(ok.stdout + ok.stderr).not.toContain(console.token);
  expect(statSync(cliPaths.credentialsFile).mode & 0o777).toBe(0o600);
  const stored = readFileSync(cliPaths.credentialsFile, "utf8");
  expect(stored).toContain("operator-session:");
  expect(stored).not.toContain("cli-session:");

  const status = await op(["status"]);
  expect(status.code).toBe(0);
  expect(status.stdout).toContain("有效");
  expect(status.stdout + status.stderr).not.toContain(console.token);
  const json = await op(["status"], { json: true });
  expect(JSON.parse(json.stdout)[0]).toMatchObject({ origin: console.origin, state: "valid" });

  const out = await op(["logout"]);
  expect(out.code).toBe(0);
  expect(out.stdout).toContain("已注销");
  expect(readFileSync(cliPaths.credentialsFile, "utf8")).not.toContain(console.token);
  expect((await op(["status"])).stderr).toContain("尚未登录");
});

test("operator login refuses an invalid token without storing it", async () => {
  const { console, cliPaths, op } = await fixture();
  const bad = await op(["login", "--server", console.origin, "--token-stdin"], { stdin: "not-the-operator-token\n" });
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("token");
  expect(() => readFileSync(cliPaths.credentialsFile, "utf8")).toThrow();
  expect((await op(["status"])).code).toBe(2);
});

test("operator read-only commands return the real admin payloads and accept --server in any position", async () => {
  const { console, op, login } = await fixture();
  await login();

  const provisions = await op(["provisions", "list"], { json: true });
  expect(provisions.code).toBe(0);
  expect(JSON.parse(provisions.stdout)).toMatchObject({ revision: 1, providers: [] });

  const models = await op(["models", "list"], { json: true });
  expect(models.code).toBe(0);
  expect(JSON.parse(models.stdout).catalog["shared-openai:gpt-4o"]).toMatchObject({ provider: "shared-openai" });

  const users = await op(["users", "list"], { json: true });
  expect(users.code).toBe(0);
  expect(Array.isArray(JSON.parse(users.stdout))).toBe(true);

  const agents = await op(["agents", "list"], { json: true });
  expect(agents.code).toBe(0);
  expect(JSON.parse(agents.stdout)[0]).toMatchObject({ displayName: "平台助手" });

  const health = await op(["health"], { json: true });
  expect(health.code).toBe(0);
  expect(JSON.parse(health.stdout)).toMatchObject({ accounts: 0, exceptions: [], unknown: [] });
  expect((await op(["health"])).stdout).toContain("平台");

  const moved = await op(["--server", console.origin, "provisions", "list"], { json: true });
  expect(moved.code).toBe(0);
});

test("operator agents create, show, update, enable/disable and delete with revisions", async () => {
  const { op, login } = await fixture();
  await login();
  const createdResult = await op(["agents", "create", "--name", "Operator Agent", "--model", "shared-openai:gpt-4o", "--instructions", "Review changes.", "--json"], { json: true });
  expect(createdResult.code, createdResult.stderr).toBe(0);
  const created = JSON.parse(createdResult.stdout) as { agentId: string; displayName: string; revision: number };
  expect(created).toMatchObject({ displayName: "Operator Agent", revision: 1 });
  const shown = JSON.parse((await op(["agents", "show", "--agent", created.agentId, "--json"], { json: true })).stdout);
  expect(shown).toMatchObject({ agentId: created.agentId, displayName: "Operator Agent", enabled: true });
  const updated = JSON.parse((await op(["agents", "update", "--agent", created.agentId, "--expected-revision", "1", "--name", "Operator Agent 2", "--json"], { json: true })).stdout);
  expect(updated).toMatchObject({ displayName: "Operator Agent 2", revision: 2 });
  const disabled = JSON.parse((await op(["agents", "disable", "--agent", created.agentId, "--expected-revision", "2", "--json"], { json: true })).stdout);
  expect(disabled).toMatchObject({ enabled: false, revision: 3 });
  const enabled = JSON.parse((await op(["agents", "enable", "--agent", created.agentId, "--expected-revision", "3", "--json"], { json: true })).stdout);
  expect(enabled).toMatchObject({ enabled: true, revision: 4 });
  const disabledAgain = JSON.parse((await op(["agents", "disable", "--agent", created.agentId, "--expected-revision", "4", "--json"], { json: true })).stdout);
  expect(disabledAgain).toMatchObject({ enabled: false, revision: 5 });
  const stale = await op(["agents", "delete", "--agent", created.agentId, "--expected-revision", "1", "--json"], { json: true });
  expect(stale.code).toBe(2);
  const deleted = await op(["agents", "delete", "--agent", created.agentId, "--expected-revision", "5", "--json"], { json: true });
  expect(deleted.code, deleted.stderr).toBe(0);
  expect(JSON.parse(deleted.stdout)).toEqual({ deleted: true, agentId: created.agentId });
  expect((await op(["agents", "list", "--json"], { json: true })).stdout).not.toContain(created.agentId);
});

test("operator provisions writes: add-provider, share, default-model gap and remove-provider", async () => {
  const { console, op, login } = await fixture();
  await login();

  const key = "sk-operator-secret-1234567890";
  const added = await op([
    "provisions", "add-provider", "--provider", "team-openai", "--label", "Team OpenAI",
    "--base-url", "https://api.example.test/v1", "--api-key-stdin", "--format", "openai",
    "--models", "gpt-a,gpt-b", "--no-share",
  ], { json: true, stdin: `${key}\r\n` });
  expect(added.code).toBe(0);
  expect(added.stdout + added.stderr).not.toContain(key);
  const first = JSON.parse(added.stdout);
  expect(first.revision).toBeGreaterThan(0);
  expect(first.providers[0]).toMatchObject({
    providerId: "team-openai", label: "Team OpenAI", apiFormat: "openai",
    models: ["gpt-a", "gpt-b"], sharedModels: [], apiKeyConfigured: true,
  });

  // --api-key is refused so the secret never reaches the process list.
  const leaked = await op([
    "provisions", "add-provider", "--provider", "leaky", "--label", "Leaky",
    "--base-url", "https://api.example.test/v1", "--api-key", key,
  ]);
  expect(leaked.code).toBe(2);
  expect(leaked.stderr).toContain("--api-key-stdin");
  expect(leaked.stdout + leaked.stderr).not.toContain(key);

  // Omitting --models shares every registered model of the provider.
  const sharedAll = await op(["provisions", "share", "--provider", "team-openai"], { json: true });
  expect(sharedAll.code).toBe(0);
  expect(JSON.parse(sharedAll.stdout).revision).toBe(first.revision + 1);
  expect(JSON.parse(sharedAll.stdout).providers[0].sharedModels).toEqual(["gpt-a", "gpt-b"]);

  const sharedOne = await op(["provisions", "share", "--provider", "team-openai", "--models", "gpt-a"], { json: true });
  expect(sharedOne.code).toBe(0);
  expect(JSON.parse(sharedOne.stdout).revision).toBe(first.revision + 2);
  expect(JSON.parse(sharedOne.stdout).providers[0].sharedModels).toEqual(["gpt-a"]);

  const preset = await op(["provisions", "set-default-model", "--provider", "team-openai", "--model", "gpt-a"], { json: true });
  expect(preset.code).toBe(0);
  expect(JSON.parse(preset.stdout).defaultModel).toEqual({ providerId: "team-openai", model: "gpt-a" });
  const cleared = await op(["provisions", "clear-default-model"], { json: true });
  expect(cleared.code).toBe(0);
  expect(JSON.parse(cleared.stdout).defaultModel).toBeNull();

  const removed = await op(["provisions", "remove-provider", "--provider", "team-openai"], { json: true });
  expect(removed.code).toBe(0);
  expect(JSON.parse(removed.stdout).revision).toBeGreaterThan(first.revision + 2);
  expect(JSON.parse(removed.stdout).providers).toEqual([]);
  const after = await op(["provisions", "list"], { json: true });
  expect(JSON.parse(after.stdout).providers).toEqual([]);
});

test("operator users writes: enable, disable and reset-password via stdin", async () => {
  const { paths, op, login } = await fixture();
  await login();
  const registry = Registry.open(paths.registryDb);
  const user = (await registry.accounts().register({ username: "cli-user", password: "Account-password-123" })).user;
  registry.close();

  const disabled = await op(["users", "disable", "--user", user.userId], { json: true });
  expect(disabled.code).toBe(0);
  const down = JSON.parse((await op(["users", "list"], { json: true })).stdout);
  expect(down.find((row: { userId: string }) => row.userId === user.userId).enabled).toBe(false);

  const enabled = await op(["users", "enable", "--user", user.userId], { json: true });
  expect(enabled.code).toBe(0);
  const up = JSON.parse((await op(["users", "list"], { json: true })).stdout);
  expect(up.find((row: { userId: string }) => row.userId === user.userId).enabled).toBe(true);

  const password = "new-operator-password-456";
  const reset = await op(["users", "reset-password", "--user", user.userId, "--password-stdin"], { stdin: `${password}\n` });
  expect(reset.code).toBe(0);
  expect(reset.stdout + reset.stderr).not.toContain(password);

  const plaintext = await op(["users", "reset-password", "--user", user.userId, "--password", password]);
  expect(plaintext.code).toBe(2);
  expect(plaintext.stderr).toContain("--password-stdin");
  expect(plaintext.stdout + plaintext.stderr).not.toContain(password);
});

test("operator maps 409 conflicts and keeps the server code", async () => {
  const { console, cliPaths, login } = await fixture();
  await login();
  const run = (args: string[], response: Response, json = false) =>
    runOperator(args, { paths: cliPaths, json, fetch: async () => response });

  const conflict = await run(["provisions", "remove-provider", "--provider", "p"], respond(409, { code: "platform_model_in_use", message: "in use" }));
  expect(conflict.code).toBe(2);
  expect(conflict.stderr).toContain("冲突");
  expect(conflict.stderr).not.toContain(console.token);

  const json = await run(["provisions", "remove-provider", "--provider", "p"], respond(409, { code: "platform_model_in_use", message: "in use" }), true);
  expect(JSON.parse(json.stderr)).toMatchObject({ code: "platform_model_in_use", status: 409 });
});

test("operator maps 401, 403 and redirects to clear errors and redacts the token", async () => {
  const { console, cliPaths, login } = await fixture();
  await login();
  const run = (args: string[], response: Response, json = false) =>
    runOperator(args, { paths: cliPaths, json, fetch: async () => response });

  const unauthorized = await run(["health"], respond(401, { code: "unauthorized", message: "no" }));
  expect(unauthorized.code).toBe(2);
  expect(unauthorized.stderr).toContain("token");
  expect(unauthorized.stderr).toContain("失效");
  expect(unauthorized.stderr).not.toContain(console.token);

  const forbidden = await run(["users", "list"], respond(403, { code: "operator_required", message: "no" }));
  expect(forbidden.code).toBe(2);
  expect(forbidden.stderr).toContain("权限");

  const redirected = await run(["provisions", "list"], new Response(null, { status: 302, headers: { location: "https://evil.example/" } }));
  expect(redirected.code).toBe(2);
  expect(redirected.stderr).toContain("重定向");

  const invalidJson = await run(["health"], respond(401, { code: "unauthorized" }), true);
  expect(JSON.parse(invalidJson.stderr)).toMatchObject({ code: "operator_token_invalid" });
});

test("operator groups create a group, set members and grant an Agent", async () => {
  const { paths, op, login } = await fixture();
  await login();
  const registry = Registry.open(paths.registryDb);
  const user = await registry.accounts().register({ username: "carol", password: "long-carol-password" });
  const agent = registry.createAgent({ displayName: "Reviewer", instructions: "Review.", modelId: "fixture:model" });
  registry.close();

  const created = JSON.parse((await op(["groups", "create", "--name", "Reviewers", "--json"])).stdout) as { groupId: string; name: string };
  expect(created.name).toBe("Reviewers");
  const members = JSON.parse((await op(["groups", "members", "--group", created.groupId, "--users", user.user.userId, "--json"])).stdout);
  expect(members.memberIds).toContain(user.user.userId);
  const granted = await op(["groups", "agents", "--group", created.groupId, "--agents", `${PLATFORM_CHAT_OWNER_ID}/${agent.agentId}`, "--json"]);
  expect(granted.code).toBe(0);
  const show = JSON.parse((await op(["groups", "show", "--group", created.groupId, "--json"])).stdout);
  expect(show.agents[0]).toMatchObject({ ownerAccountId: PLATFORM_CHAT_OWNER_ID, agentId: agent.agentId });
  const listed = await op(["groups", "list"]);
  expect(listed.stdout).toContain("Reviewers");
  const clearAgents = await op(["groups", "agents", "--group", created.groupId, "--agents", "", "--json"]);
  expect(clearAgents.code).toBe(0);
  const clearMembers = await op(["groups", "members", "--group", created.groupId, "--users", "", "--json"]);
  expect(clearMembers.code).toBe(0);
  const empty = JSON.parse((await op(["groups", "show", "--group", created.groupId, "--json"])).stdout);
  expect(empty.agents).toEqual([]);
  expect(empty.memberIds).toEqual([]);
  expect((await op(["groups", "agents", "--group", created.groupId])).code).not.toBe(0);
  expect((await op(["groups", "members", "--group", created.groupId])).code).not.toBe(0);
  const renamed = JSON.parse((await op(["groups", "update", "--group", created.groupId, "--name", "Reviewers 2", "--json"])).stdout);
  expect(renamed.name).toBe("Reviewers 2");
  const deleted = await op(["groups", "delete", "--group", created.groupId, "--json"]);
  expect(deleted.code, deleted.stderr).toBe(0);
  expect((JSON.parse((await op(["groups", "list", "--json"])).stdout) as Array<{ groupId: string }>).some(group => group.groupId === created.groupId)).toBe(false);

  const shownAgent = JSON.parse((await op(["agents", "show", "--agent", agent.agentId, "--json"])).stdout) as { revision: number };
  const updatedAgent = JSON.parse((await op(["agents", "update", "--agent", agent.agentId, "--expected-revision", String(shownAgent.revision), "--name", "Reviewer 2", "--json"])).stdout) as { revision: number };
  expect(updatedAgent.revision).toBeGreaterThan(shownAgent.revision);
  expect((await op(["agents", "disable", "--agent", agent.agentId, "--expected-revision", String(updatedAgent.revision), "--json"])).code).toBe(0);
  const disabled = JSON.parse((await op(["agents", "show", "--agent", agent.agentId, "--json"])).stdout) as { revision: number; enabled: boolean };
  expect(disabled.enabled).toBe(false);
  expect((await op(["agents", "delete", "--agent", agent.agentId, "--expected-revision", String(disabled.revision), "--json"])).code).toBe(0);
});
