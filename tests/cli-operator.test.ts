import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runOperator } from "../src/cli/operator/commands.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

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

  const insecure = await op(["login", "--server", "http://example.com", "--token-stdin"], { stdin: "token-12345678\n" });
  expect(insecure.code).toBe(2);
  expect(insecure.stderr).toContain("非 loopback 地址只允许 https");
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
