import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLI_HELP, runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings } from "../src/config/settings.ts";
import { mcpCommand } from "../src/mcp/cli.ts";
import { listMcpServers, testMcpServer } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpServer } from "./fixtures/mcp-server.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function setup(options: Parameters<typeof startMockMcpServer>[0] = {}) {
  const server: MockMcpServer = startMockMcpServer(options);
  cleanup.push(() => server.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-cli-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths(dir);
  const store = CredentialStore.open(paths.credentialsFile);
  const printed: string[] = [];
  const run = async (args: string[], stdin = "", json = true) => {
    try {
      return await mcpCommand(paths, store, args, json, { readStdin: async () => stdin, notify: (text) => void printed.push(text) });
    } catch (error) {
      return { code: 2, stdout: "", stderr: (error as Error).message };
    }
  };
  return { server, dir, paths, store, run, printed };
}

test("bearer server end-to-end: add, list, test, remove", async () => {
  const { server, dir, paths, store, run } = setup();
  const token = server.accessToken;
  const added = await run(["add", "--id", "quotes", "--label", "Quotes", "--url", server.url, "--bearer-stdin", "--header", "x-example-mode=demo", "--timeout-ms", "5000"], `${token}\n`);
  expect(added.code).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({ serverId: "quotes", auth: { kind: "bearer" }, readOnly: true, credentialConfigured: true, timeoutMs: 5000, headerNames: ["x-example-mode"] });
  expect(statSync(paths.credentialsFile).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "settings.json")).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(dir, "settings.json"), "utf8")).not.toContain(token);
  expect(readFileSync(paths.credentialsFile, "utf8")).toContain(token);

  const listed = JSON.parse((await run(["list"])).stdout) as Array<Record<string, unknown>>;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ credentialConfigured: true, readOnly: true });
  expect(JSON.stringify(listed)).not.toContain(token);
  const table = (await run(["list"], "", false)).stdout;
  expect(table).toContain("quotes");
  expect(table).toContain("read-only");
  expect(table).not.toContain(token);

  const tested = await run(["test", "--id", "quotes"]);
  expect(tested.code).toBe(0);
  expect(JSON.parse(tested.stdout)).toEqual({
    ok: true,
    serverInfo: { name: "mock-mcp", version: "1.2.3" },
    tools: [
      { name: "get_quote", readOnlyHint: true, confirm: false, allowed: true, level: "read" },
      { name: "submit_order", confirm: true, allowed: true, level: "write" },
      { name: "broken", readOnlyHint: true, confirm: false, allowed: true, level: "read" },
    ],
  });
  expect(server.calls.find((call) => call.rpc === "tools/list")?.headers["x-example-mode"]).toBe("demo");
  const human = (await run(["test", "--id", "quotes"], "", false)).stdout;
  expect(human).toContain("get_quote");
  expect(human).toMatch(/submit_order\s+write \(confirm\)/u);
  expect(human).toMatch(/get_quote\s+read-only/u);

  const removed = await run(["remove", "--id", "quotes"]);
  expect(removed.code).toBe(0);
  expect(readSettings(paths).mcpServers).toHaveLength(0);
  expect(store.getMcpCredential("quotes")).toBeNull();
  expect((await run(["remove", "--id", "quotes"])).code).toBe(2);
});

test("a wrong bearer fails the test with exit 1 and the metadata URL, without leaking the token", async () => {
  const { server, store, run } = setup();
  await run(["add", "--id", "q", "--label", "Q", "--url", server.url, "--bearer-stdin"], "wrong-bearer-token\n");
  const result = await run(["test", "--id", "q"], "", false);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("unauthorized");
  expect(result.stderr).toContain(`${server.origin}/.well-known/oauth-protected-resource`);
  expect(result.stderr).not.toContain("wrong-bearer-token");
  const json = await run(["test", "--id", "q"]);
  expect(json.code).toBe(1);
  expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, reason: "unauthorized" });
  // auth bearer replaces the token and the server then works
  expect((await run(["auth", "--id", "q", "--bearer-stdin"], `${server.accessToken}\n`)).code).toBe(0);
  expect((await run(["test", "--id", "q"])).code).toBe(0);
  expect(store.getMcpCredential("q")).toMatchObject({ kind: "bearer", accessToken: server.accessToken });
  const noCredential = await run(["add", "--id", "nc", "--label", "N", "--url", server.url, "--auth", "bearer"]);
  expect(noCredential.code).toBe(0);
  expect(JSON.parse((await run(["test", "--id", "nc"])).stdout)).toMatchObject({ ok: false, reason: "not_authenticated" });
});

test("oauth headless: code from stdin or file stores a credential and test succeeds; refresh rotates", async () => {
  const { server, dir, store, run } = setup();
  const added = await run([
    "add", "--id", "broker", "--label", "Example OAuth", "--url", server.url, "--auth", "oauth",
    "--headless-endpoint", server.agentUrl, "--oauth-scope", "read", "--oauth-client-id", "cid",
    "--confirm", "submit_*", "--deny", "broken",
  ]);
  expect(added.code).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({ auth: { kind: "oauth", headless: true, clientId: "cid" }, credentialConfigured: false, tools: { confirm: ["submit_*"], deny: ["broken"] } });
  expect(readSettings(resolvePaths(dir)).mcpServers[0]?.auth).toMatchObject({ headless: { tool: "authenticate", codeArgument: "code" } });
  expect(JSON.parse((await run(["test", "--id", "broker"])).stdout).reason).toBe("not_authenticated");

  const bad = await run(["auth", "--id", "broker", "--code-stdin"], "WRONG-CODE-123\n");
  expect(bad.code).toBe(1);
  expect(bad.stderr).not.toContain("WRONG-CODE-123");
  expect(store.getMcpCredential("broker")).toBeNull();

  const ok = await run(["auth", "--id", "broker", "--code-stdin"], "ONE-TIME-CODE\n");
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.stdout)).toMatchObject({ credentialConfigured: true });
  expect(ok.stdout).not.toContain(server.accessToken);
  const stored = store.getMcpCredential("broker");
  expect(stored).toMatchObject({ kind: "oauth", accessToken: server.accessToken, refreshToken: server.refreshToken });
  const tested = JSON.parse((await run(["test", "--id", "broker"])).stdout);
  expect(tested.ok).toBe(true);
  expect(tested.tools.find((tool: { name: string }) => tool.name === "broken")).toMatchObject({ allowed: false });
  expect(tested.tools.find((tool: { name: string }) => tool.name === "submit_order")).toMatchObject({ confirm: true });
  expect((await run(["test", "--id", "broker"], "", false)).stdout).toMatch(/broken\s+denied/u);

  const previous = server.accessToken;
  expect((await run(["auth", "--id", "broker", "--refresh"])).code).toBe(0);
  expect(server.accessToken).not.toBe(previous);
  expect(store.getMcpCredential("broker")).toMatchObject({ accessToken: server.accessToken });
  expect((await run(["test", "--id", "broker"])).code).toBe(0);

  // expired server-side token: test refreshes through discovery once and succeeds
  server.expireAccessToken();
  server.refreshToken = (store.getMcpCredential("broker") as { refreshToken: string }).refreshToken;
  const recovered = await run(["test", "--id", "broker"]);
  expect(recovered.code).toBe(0);

  const file = join(dir, "code.txt");
  writeFileSync(file, "ONE-TIME-CODE\n", { mode: 0o600 });
  const second = setup();
  await second.run(["add", "--id", "broker", "--label", "Example", "--url", second.server.url, "--auth", "oauth", "--headless-endpoint", second.server.agentUrl]);
  expect((await second.run(["auth", "--id", "broker", "--code-file", file])).code).toBe(0);
  expect(JSON.parse((await second.run(["test", "--id", "broker"])).stdout).ok).toBe(true);
});

test("auth modes are exclusive and need a matching server", async () => {
  const { server, run } = setup();
  await run(["add", "--id", "plain", "--label", "P", "--url", server.url]);
  await run(["add", "--id", "oa", "--label", "O", "--url", server.url, "--auth", "oauth"]);
  expect((await run(["auth", "--id", "plain", "--bearer-stdin"], "some-bearer-token\n")).code).toBe(2);
  expect((await run(["auth", "--id", "oa", "--code-stdin"], "ONE-TIME-CODE")).code).toBe(2); // no headless endpoint
  expect((await run(["auth", "--id", "oa", "--refresh"])).code).toBe(2); // nothing stored
  expect((await run(["auth", "--id", "oa", "--bearer-stdin"], "some-bearer-token")).code).toBe(2); // kind mismatch
  expect((await run(["auth", "--id", "oa"])).code).toBe(2);
  expect((await run(["auth", "--id", "oa", "--refresh", "--browser"])).code).toBe(2);
  expect((await run(["auth", "--id", "oa", "--browser"], "x")).code).toBe(2); // no client id
  expect((await run(["auth", "--id", "oa", "--bearer-stdin"], "   ")).code).toBe(2);
});

test("browser flow prints a PKCE URL and exchanges the pasted code", async () => {
  const { server, store, run, printed } = setup();
  await run(["add", "--id", "br", "--label", "B", "--url", server.url, "--auth", "oauth", "--oauth-client-id", "cid"]);
  const result = await run(["auth", "--id", "br", "--browser"], `${server.origin}/callback?code=ONE-TIME-CODE\n`);
  // the pasted redirect carries no state: accepted (state is only checked when present)
  expect(result.code).toBe(0);
  expect(printed.join("")).toContain(`${server.origin}/oauth2/authorize?response_type=code&client_id=cid`);
  expect(printed.join("")).toContain("code_challenge_method=S256");
  expect(store.getMcpCredential("br")).toMatchObject({ kind: "oauth", accessToken: server.accessToken });
  expect(JSON.parse((await run(["test", "--id", "br"])).stdout).ok).toBe(true);
  const wrongState = await run(["auth", "--id", "br", "--browser"], `${server.origin}/callback?code=ONE-TIME-CODE&state=forged`);
  expect(wrongState.code).toBe(1);
});

test("--allow-write needs --ack write: preview, exit 3, nothing written", async () => {
  const { server, dir, store } = setup();
  const base = ["--data-dir", dir, "mcp", "add", "--id", "w", "--label", "W", "--url", server.url, "--allow-write"];
  const blocked = await runCli(base);
  expect(blocked.code).toBe(3);
  expect(blocked.stderr).toContain("--ack write");
  expect(blocked.stdout).toBe("");
  expect(existsSync(join(dir, "settings.json"))).toBe(false);
  const blockedJson = await runCli([...base, "--json"]);
  expect(blockedJson.code).toBe(3);
  expect(JSON.parse(blockedJson.stdout)).toMatchObject({ written: false, confirmationRequired: true, requiredAcks: ["write"] });
  expect(listMcpServers(resolvePaths(dir), store)).toHaveLength(0);

  expect((await runCli([...base, "--ack", "other"])).code).toBe(2);
  expect((await runCli(["--data-dir", dir, "mcp", "add", "--id", "w", "--label", "W", "--url", server.url, "--ack", "write"])).code).toBe(2);

  const accepted = await runCli([...base, "--ack", "write", "--json"]);
  expect(accepted.code).toBe(0);
  expect(JSON.parse(accepted.stdout)).toMatchObject({ readOnly: false });
  expect(readSettings(resolvePaths(dir)).mcpServers[0]?.readOnly).toBe(false);
  const tested = await testMcpServer(resolvePaths(dir), store, "w");
  expect(tested).toMatchObject({ ok: false, reason: "unauthorized" }); // auth none against a protected mock
});

test("secrets on argv are rejected without echoing them; help documents mcp", async () => {
  const { server, dir } = setup();
  for (const flag of ["--bearer", "--code", "--token", "--access-token"]) {
    for (const form of [[flag, "super-secret-value"], [`${flag}=super-secret-value`]]) {
      const result = await runCli(["--data-dir", dir, "mcp", "add", "--id", "a", "--label", "A", "--url", server.url, ...form]);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/not accepted|unknown option/u);
      expect(result.stderr).not.toContain("super-secret-value");
    }
  }
  const auth = await runCli(["--data-dir", dir, "mcp", "auth", "--id", "a", "--code", "ONE-TIME-CODE"]);
  expect(auth.code).toBe(2);
  expect(auth.stderr).not.toContain("ONE-TIME-CODE");
  expect(existsSync(join(dir, "settings.json"))).toBe(false);
  expect(CLI_HELP).toContain("mcp add --id ID");
  expect(CLI_HELP).toContain("mcp auth --id ID");
  const unknown = await runCli(["--data-dir", dir, "mcp", "frobnicate"]);
  expect(unknown.code).toBe(2);
});

test("add validation: duplicates, http/https, limits, inconsistent options", async () => {
  const { server, run } = setup();
  expect((await run(["add", "--id", "a", "--label", "A", "--url", server.url])).code).toBe(0);
  expect((await run(["add", "--id", "a", "--label", "A", "--url", server.url])).code).toBe(2);
  expect((await run(["add", "--id", "b", "--label", "B", "--url", "http://remote.example.com/mcp"])).code).toBe(0);
  expect((await run(["add", "--id", "c", "--label", "C", "--url", server.url, "--oauth-client-id", "x"])).code).toBe(2);
  expect((await run(["add", "--id", "c", "--label", "C", "--url", server.url, "--auth", "basic"])).code).toBe(2);
  expect((await run(["add", "--id", "c", "--label", "C", "--url", server.url, "--header", "authorization=Bearer x"])).code).toBe(2);
  expect((await run(["add", "--id", "c", "--label", "C", "--url", server.url, "--bearer-stdin", "--auth", "oauth"], "tok-tok-tok-1")).code).toBe(2);
  expect((await run(["add", "--id", "c", "--label", "C", "--url", server.url, "--bearer-stdin"], "short")).code).toBe(2);
  const listed = JSON.parse((await run(["list"])).stdout) as Array<{ serverId: string; url: string }>;
  expect(listed).toHaveLength(2);
  expect(listed.find(item => item.serverId === "b")?.url).toBe("http://remote.example.com/mcp");
  expect((await run(["add", "--id", "c", "--label", "C"])).code).toBe(2);
});
