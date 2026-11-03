// `voxloom login` and `voxloom mcp serve` are one workflow: the first stores the complete profile and the
// second serves MCP to a host without asking for the credential again.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { runLogin } from "../src/cli/login.ts";
import { runMcpServe } from "../src/cli/mcp-bridge/command.ts";
import { readMcpSession } from "../src/cli/mcp-bridge/session.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const ORIGIN = "http://127.0.0.1:47821";
const MCP_TOKEN = `vlu_${"d".repeat(43)}`;

function paths() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-login-mcp-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return resolvePaths(root);
}

function inputOf(lines: readonly string[]): AsyncIterable<Uint8Array> {
  return (async function* () { for (const line of lines) yield new TextEncoder().encode(`${line}\n`); })();
}

test("voxloom login stores the session and the MCP credential in one profile", async () => {
  const p = paths();
  const seen: string[] = [];
  const fetchImpl = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    seen.push(path);
    if (path === "/api/auth/v1/login") return new Response(JSON.stringify({ user: { userId: "user-1", username: "alice" } }), {
      status: 200, headers: { "set-cookie": `voxloom_session=${"e".repeat(43)}; Path=/; Max-Age=3600; HttpOnly` },
    });
    if (path === "/api/auth/v1/me") return Response.json({ user: { userId: "user-1", username: "alice" } });
    if (path === "/api/auth/v1/tokens") return Response.json({ token: MCP_TOKEN, tokenId: "t1", accountId: "user-1", scope: "mcp", expiresAt: 9_999_999_999_999 }, { status: 201 });
    return Response.json({ code: "not_found" }, { status: 404 });
  };
  const result = await runLogin(["--server", ORIGIN, "--username", "alice", "--password-stdin"], {
    paths: p, json: true, stdin: async () => "Account-password-123\n", fetch: fetchImpl as never,
  });
  expect(result.code).toBe(0);
  expect(seen).toEqual(["/api/auth/v1/login", "/api/auth/v1/me", "/api/auth/v1/tokens"]);
  expect(readMcpSession(p, ORIGIN)).toMatchObject({ token: MCP_TOKEN, tokenId: "t1", accountId: "user-1" });
  expect(result.stdout + result.stderr).not.toContain(MCP_TOKEN);

  // Logout revokes the server-side MCP token by id BEFORE destroying the cookie session.
  const order: string[] = [];
  const logoutFetch = async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    order.push(`${String(init.method)} ${path}`);
    if (path === "/api/auth/v1/logout") return new Response(null, { status: 204 });
    if (path.startsWith("/api/auth/v1/tokens/")) return new Response(null, { status: 204 });
    return Response.json({ code: "not_found" }, { status: 404 });
  };
  const { runMy } = await import("../src/cli/my/commands.ts");
  const loggedOut = await runMy(["logout", "--server", ORIGIN], { paths: p, json: true, fetch: logoutFetch as never });
  expect(loggedOut.code).toBe(0);
  expect(order).toEqual(["DELETE /api/auth/v1/tokens/t1", "POST /api/auth/v1/logout"]);
  expect(readMcpSession(p, ORIGIN)).toBeNull();

  // A failed revocation clears local credentials and reports the remote uncertainty.
  await runLogin(["--server", ORIGIN, "--username", "alice", "--password-stdin"], {
    paths: p, json: true, stdin: async () => "Account-password-123\n", fetch: fetchImpl as never,
  });
  const failingFetch = async (input: string, init: RequestInit) => {
    if (new URL(input).pathname.startsWith("/api/auth/v1/tokens/")) return Response.json({ code: "unavailable" }, { status: 503 });
    return new Response(null, { status: 204 });
  };
  const failed = await runMy(["logout", "--server", ORIGIN], { paths: p, json: true, fetch: failingFetch as never });
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("吊销未确认");
  expect(JSON.parse(failed.stdout)).toMatchObject({ loggedOut: true, revoked: false, remoteConfirmed: false });
  expect(readMcpSession(p, ORIGIN)).toBeNull();
});

test("voxloom mcp serve forwards with the saved profile and never prints it", async () => {
  const p = paths();
  const fetchImpl = async (input: string, init: RequestInit) => {
    expect(new URL(input).pathname).toBe("/api/mcp/v1");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${MCP_TOKEN}`);
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "list_agents" }] } });
  };
  const output: string[] = [];
  await runMcpServe(["--server", ORIGIN], {
    paths: p,
    stdin: inputOf(['{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}']),
    stdout: line => output.push(line),
    fetchImpl: fetchImpl as never,
    environment: { VOXLOOM_MCP_TOKEN: MCP_TOKEN, VOXLOOM_MCP_ORIGIN: ORIGIN },
  });
  expect(JSON.parse(output.join(""))).toMatchObject({ id: 1, result: { tools: [{ name: "list_agents" }] } });
  expect(output.join("")).not.toContain(MCP_TOKEN);
});

test("voxloom login still succeeds with a warning when the service has no inbound MCP", async () => {
  const p = paths();
  const fetchImpl = async (input: string, _init: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === "/api/auth/v1/login") return new Response(JSON.stringify({ user: { userId: "user-1", username: "alice" } }), {
      status: 200, headers: { "set-cookie": `voxloom_session=${"e".repeat(43)}; Path=/; Max-Age=3600; HttpOnly` },
    });
    if (path === "/api/auth/v1/me") return Response.json({ user: { userId: "user-1", username: "alice" } });
    if (path === "/api/auth/v1/tokens") return Response.json({ code: "feature_disabled", message: "mcp unavailable" }, { status: 403 });
    return Response.json({ code: "not_found" }, { status: 404 });
  };
  const result = await runLogin(["--server", ORIGIN, "--username", "alice", "--password-stdin"], {
    paths: p, json: true, stdin: async () => "Account-password-123\n", fetch: fetchImpl as never,
  });
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("MCP");
  expect(result.stdout + result.stderr).not.toContain("Account-password-123");
  expect(readMcpSession(p, ORIGIN)).toBeNull();
  const { loadSession } = await import("../src/cli/my/session.ts");
  expect(loadSession(p, ORIGIN)).toMatchObject({ accountId: "user-1", username: "alice" });
});
