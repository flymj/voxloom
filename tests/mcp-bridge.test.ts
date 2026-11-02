// The stdio bridge is a transport adapter for hosts that cannot send a personal token themselves.
// It forwards MCP JSON-RPC to the remote VoxLoom endpoint and never prints or forwards another service's credential.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { deleteMcpSession, readMcpSession, writeMcpSession } from "../src/cli/mcp-bridge/session.ts";
import { runStdioBridge } from "../src/cli/mcp-bridge/stdio.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function paths() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-bridge-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return resolvePaths(root);
}

function inputOf(lines: readonly string[]): AsyncIterable<Uint8Array> {
  return (async function* () { for (const line of lines) yield new TextEncoder().encode(`${line}\n`); })();
}

const MCP_TOKEN = `vlu_${"a".repeat(43)}`;

test("mcp sessions are stored per canonical service under a separate 0600 key and deleted explicitly", () => {
  const p = paths();
  expect(readMcpSession(p, "https://vox.example.com")).toBeNull();
  writeMcpSession(p, "https://vox.example.com", { token: MCP_TOKEN, accountId: "user-1", expiresAt: 9_999_999_999_999 });
  expect(statSync(p.credentialsFile).mode & 0o777).toBe(0o600);
  expect(readMcpSession(p, "https://vox.example.com")).toMatchObject({ token: MCP_TOKEN, accountId: "user-1" });
  expect(readMcpSession(p, "https://other.example.com")).toBeNull();
  const raw = CredentialStore.open(p.credentialsFile).listMcpSessions();
  expect(raw.join("")).toContain(MCP_TOKEN);
  expect(raw.join("")).not.toContain("cli-session");
  deleteMcpSession(p, "https://vox.example.com");
  expect(readMcpSession(p, "https://vox.example.com")).toBeNull();
});

test("the stdio bridge forwards requests with the resolved credential and keeps notifications silent", async () => {
  const calls: Array<{ url: string; authorization: string | null; body: unknown }> = [];
  const output: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    const request = JSON.parse(String(init?.body)) as { id?: number; method: string };
    return Response.json({ jsonrpc: "2.0", id: request.id, result: { echoed: request.method } });
  }) as typeof fetch;

  await runStdioBridge({
    server: "https://vox.example.com",
    token: "vlu_mcp_secret",
    input: inputOf([
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
    ]),
    output: text => output.push(text),
    fetchImpl,
  });

  expect(calls).toHaveLength(3);
  expect(calls.every(call => call.url === "https://vox.example.com/api/mcp/v1")).toBe(true);
  expect(calls.every(call => call.authorization === "Bearer vlu_mcp_secret")).toBe(true);
  const lines = output.join("").trim().split("\n").map(line => JSON.parse(line));
  expect(lines).toEqual([
    { jsonrpc: "2.0", id: 1, result: { echoed: "initialize" } },
    { jsonrpc: "2.0", id: 2, result: { echoed: "tools/list" } },
  ]);
  expect(output.join("")).not.toContain("vlu_mcp_secret");
});

test("the stdio bridge reports transport failure as a JSON-RPC error without leaking the token", async () => {
  const output: string[] = [];
  const fetchImpl = (async () => { throw new Error("connect ECONNREFUSED https://vox.example.com?token=vlu_mcp_secret"); }) as unknown as typeof fetch;
  await runStdioBridge({
    server: "https://vox.example.com",
    token: "vlu_mcp_secret",
    input: inputOf(['{"jsonrpc":"2.0","id":7,"method":"tools/list"}', "not json"]),
    output: text => output.push(text),
    fetchImpl,
  });
  const text = output.join("");
  expect(text).not.toContain("vlu_mcp_secret");
  const lines = text.trim().split("\n").map(line => JSON.parse(line));
  expect(lines[0]).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32000 } });
  expect(lines[1]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
});

test("the bridge refuses a non-canonical or insecure remote address", async () => {
  await expect(runStdioBridge({
    server: "http://example.com/voxloom", token: "vlu_mcp_secret",
    input: inputOf([]), output: () => undefined,
    fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
  })).rejects.toThrow();
  await expect(runStdioBridge({
    server: "http://example.com", token: "vlu_mcp_secret",
    input: inputOf([]), output: () => undefined,
    fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
  })).rejects.toThrow();
});
