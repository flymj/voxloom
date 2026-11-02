// `voxloom login` must leave the person with one complete local profile: the browser-style session for
// existing CLI commands and the personal MCP credential used by `voxloom mcp serve` (and therefore Aerie).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { MyClient } from "../src/cli/my/client.ts";
import { saveSession } from "../src/cli/my/session.ts";
import { establishMcpSession } from "../src/cli/mcp-bridge/login.ts";
import { readMcpSession, writeMcpSession } from "../src/cli/mcp-bridge/session.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const ORIGIN = "https://vox.example.com";
const TOKEN = `vlu_${"b".repeat(43)}`;

function paths() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-login-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return resolvePaths(root);
}

function client(fetchImpl: (input: string, init: RequestInit) => Promise<Response>, secret = "c".repeat(43)) {
  return new MyClient({ schemaVersion: 1, origin: ORIGIN, accountId: "user-1", username: "alice", expiresAt: Date.now() + 60_000, secret }, fetchImpl);
}

test("login issues the personal MCP credential with the existing cookie and stores it in the shared profile", async () => {
  const p = paths();
  const calls: Array<{ method: string; url: string; body: unknown; cookie: string | null; origin: string | null }> = [];
  const fetchImpl = async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push({ method: String(init.method), url: new URL(input).pathname, body: JSON.parse(String(init.body)), cookie: headers.get("cookie"), origin: headers.get("origin") });
    return Response.json({ token: TOKEN, tokenId: "t1", accountId: "user-1", scope: "mcp", expiresAt: 9_999_999_999_999 }, { status: 201 });
  };
  const session = await establishMcpSession(client(fetchImpl), p, ORIGIN);
  expect(session).toMatchObject({ token: TOKEN, tokenId: "t1", accountId: "user-1", expiresAt: 9_999_999_999_999 });
  expect(calls).toEqual([{ method: "POST", url: "/api/auth/v1/tokens", body: { scope: "mcp" }, cookie: `voxloom_session=${"c".repeat(43)}`, origin: ORIGIN }]);
  expect(readMcpSession(p, ORIGIN)).toMatchObject({ token: TOKEN, accountId: "user-1" });
});

test("logging in again safely publishes the new credential before revoking the same account's old token", async () => {
  const p = paths();
  writeMcpSession(p, ORIGIN, { token: TOKEN, tokenId: "old-token", accountId: "user-1" });
  const calls: string[] = [];
  const next = `vlu_${"c".repeat(43)}`;
  const fetchImpl = async (input: string, init: RequestInit) => {
    calls.push(`${String(init.method)} ${new URL(input).pathname}`);
    if (init.method === "DELETE") expect(readMcpSession(p, ORIGIN)?.tokenId).toBe("new-token");
    return Response.json({ token: next, tokenId: "new-token", accountId: "user-1", scope: "mcp", expiresAt: 9_999_999_999_999 }, { status: 201 });
  };
  const session = await establishMcpSession(client(fetchImpl), p, ORIGIN);
  expect(calls).toEqual(["POST /api/auth/v1/tokens", "DELETE /api/auth/v1/tokens/old-token"]);
  expect(session).toMatchObject({ token: next, tokenId: "new-token" });
  expect(readMcpSession(p, ORIGIN)?.tokenId).toBe("new-token");
});

test("login reports an actionable failure without storing a partial credential", async () => {
  const p = paths();
  const fetchImpl = async () => Response.json({ code: "feature_disabled", message: "mcp unavailable" }, { status: 403 });
  const failure = await establishMcpSession(client(fetchImpl), p, ORIGIN).then(() => null, error => error as Error);
  expect(failure?.message).toContain("MCP");
  expect(failure?.message).not.toContain(TOKEN);
  expect(readMcpSession(p, ORIGIN)).toBeNull();
});

test("standalone issuance cannot install an MCP credential beside a different cookie identity", async () => {
  const p = paths();
  saveSession(p, { origin: ORIGIN, accountId: "other", username: "other", secret: "o".repeat(43), expiresAt: Date.now() + 60_000 });
  await expect(establishMcpSession(client(async () => Response.json({ token: TOKEN })), p, ORIGIN)).rejects.toThrow();
  expect(readMcpSession(p, ORIGIN)).toBeNull();
});

test("failed persistence never revokes the previous token", async () => {
  const p = paths();
  writeMcpSession(p, ORIGIN, { token: TOKEN, tokenId: "old", accountId: "user-1" });
  const calls: string[] = [];
  const fetcher = async (_input: string, init: RequestInit) => {
    calls.push(String(init.method)); return Response.json({ token: `vlu_${"n".repeat(43)}`, tokenId: "new" });
  };
  await expect(establishMcpSession(client(fetcher), p, ORIGIN, () => { throw new Error("save failed"); })).rejects.toThrow();
  expect(calls).toEqual(["POST"]);
  expect(readMcpSession(p, ORIGIN)?.token).toBe(TOKEN);
});
