import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { runCli } from "../src/cli.ts";
import { runMy } from "../src/cli/my/commands.ts";
import { runLogin } from "../src/cli/login.ts";
import { loadSession, resolveSession, saveSession } from "../src/cli/my/session.ts";
import { runMcpServe } from "../src/cli/mcp-bridge/command.ts";
import { readMcpSession, resolveMcpSession, writeMcpSession } from "../src/cli/mcp-bridge/session.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const ORIGIN = "https://vox.example.com";
const token = (who: string) => `vlu_${who.repeat(43)}`;
function paths() {
  const root = mkdtempSync(join(tmpdir(), "vox-profile-security-")); roots.push(root);
  return resolvePaths(join(root, "data"));
}
function seed(p: ReturnType<typeof paths>, accountId = "alice", value = token("a")) {
  saveSession(p, { origin: ORIGIN, accountId, username: accountId, secret: accountId.repeat(10), expiresAt: Date.now() + 60_000 });
  writeMcpSession(p, ORIGIN, { accountId, token: value, tokenId: value.slice(-3) });
}
function loginFetch(who: string, fail = false, responseAccount?: string) {
  return async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/login")) return Response.json({ user: { userId: who, username: who } }, { headers: { "set-cookie": `voxloom_session=${who.repeat(10)}; Max-Age=3600` } });
    if (path.endsWith("/me")) return Response.json({ user: { userId: who, username: who } });
    if (init.method === "POST" && path.endsWith("/tokens")) return fail
      ? Response.json({ code: token("x") }, { status: 503 })
      : Response.json({ token: token(who[0]!), tokenId: who, ...(responseAccount === undefined ? {} : { accountId: responseAccount }) });
    return new Response(null, { status: 204 });
  };
}
const args = (who: string) => ["--server", ORIGIN, "--username", who, "--password-stdin"];
const frame = (id: number) => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }) + "\n");
const input = async function* () { yield frame(1); };

for (const alias of [false, true]) {
  test(`${alias ? "my login" : "login"} binds Bob using verified cookie identity even when token response omits account`, async () => {
    const p = paths(); seed(p);
    const context = { paths: p, json: true, stdin: async () => "pw", fetch: loginFetch("bob") };
    const result = alias ? await runMy(["login", ...args("bob")], context) : await runLogin(args("bob"), context);
    expect(result.code).toBe(0);
    expect(resolveSession(p, ORIGIN).accountId).toBe("bob");
    expect(resolveMcpSession(p, ORIGIN, {})).toMatchObject({ accountId: "bob", token: token("b") });
  });
  test(`${alias ? "my login" : "login"} failing MCP after Bob authenticates cannot fall back to Alice`, async () => {
    const p = paths(); seed(p);
    const context = { paths: p, json: true, stdin: async () => "pw", fetch: loginFetch("bob", true) };
    const result = alias ? await runMy(["login", ...args("bob")], context) : await runLogin(args("bob"), context);
    // The verified cookie session is kept with a warning when the service cannot issue an MCP
    // credential, and Bob's login must never leave Alice active or reuse her MCP token.
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("MCP");
    expect(result.stderr).not.toContain(token("x"));
    expect(loadSession(p, ORIGIN)?.accountId).toBe("bob");
    expect(resolveMcpSession(p, ORIGIN, {})).toBeNull();
  });
}

test("token response account mismatch fails closed", async () => {
  const p = paths(); seed(p);
  const result = await runLogin(args("bob"), { paths: p, json: true, stdin: async () => "pw", fetch: loginFetch("bob", false, "alice") });
  // A mismatched MCP identity is refused: Bob keeps his verified cookie session, no MCP credential
  // is stored, and Alice's previous token is not reused.
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("MCP");
  expect(loadSession(p, ORIGIN)?.accountId).toBe("bob");
  expect(readMcpSession(p, ORIGIN)).toBeNull();
});

test("both resolvers refuse mixed identities, wrong roles/origins and legacy unbound MCP", () => {
  const p = paths(); seed(p);
  writeMcpSession(p, ORIGIN, { accountId: "bob", token: token("b") });
  expect(() => resolveSession(p, ORIGIN)).toThrow();
  expect(() => resolveMcpSession(p, ORIGIN, {})).toThrow();
  const store = CredentialStore.open(p.credentialsFile);
  for (const extra of [{}, { origin: ORIGIN, role: "operator", accountId: "alice" }, { origin: "https://other.example.com", role: "mcp", accountId: "alice" }]) {
    store.putMcpSession(ORIGIN, JSON.stringify({ token: token("a"), ...extra }));
    expect(() => resolveMcpSession(p, ORIGIN, {})).toThrow();
  }
});

for (const boundOrigin of [undefined, "https://other.example.com"]) {
  test(`explicit token rejects ${boundOrigin ?? "missing"} origin before fetch`, async () => {
    let calls = 0;
    await expect(runMcpServe(["--server", ORIGIN], { paths: paths(), stdin: input(), environment: { VOXLOOM_MCP_TOKEN: token("a"), VOXLOOM_MCP_ORIGIN: boundOrigin }, fetchImpl: (async () => { calls++; return Response.json({}); }) as unknown as typeof fetch })).rejects.toThrow();
    expect(calls).toBe(0);
  });
}

test("anonymous never uses saved identity and account pin refuses mismatch", async () => {
  const p = paths(); seed(p);
  let calls = 0;
  const context = { paths: p, stdin: input(), stdout: () => {}, environment: {}, fetchImpl: (async (_url: unknown, init?: RequestInit) => {
    calls++; expect(new Headers(init?.headers).has("authorization")).toBe(false);
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  }) as unknown as typeof fetch };
  await runMcpServe(["--server", ORIGIN, "--anonymous"], context);
  expect(calls).toBe(1);
  await expect(runMcpServe(["--server", ORIGIN, "--account", "bob"], { ...context, stdin: input() })).rejects.toThrow();
  await expect(runMcpServe(["--server", ORIGIN, "--anonymous", "--account", "alice"], context)).rejects.toThrow();
  await expect(runMcpServe(["--server", ORIGIN, "--anonymous"], { ...context, environment: { VOXLOOM_MCP_TOKEN: token("a"), VOXLOOM_MCP_ORIGIN: ORIGIN } })).rejects.toThrow();
  expect(calls).toBe(1);
});

test("long-lived command re-resolves rotation and logout for each request", async () => {
  const p = paths(); seed(p);
  const auth: Array<string | null> = [], output: string[] = [];
  const stream = async function* () {
    yield frame(1);
    seed(p, "alice", token("c")); yield frame(2);
    await runMy(["logout", "--server", ORIGIN], { paths: p, json: true, fetch: async () => { throw new Error("offline"); } });
    yield frame(3);
  };
  await runMcpServe(["--server", ORIGIN, "--account", "alice"], { paths: p, stdin: stream(), stdout: s => output.push(s), environment: {}, fetchImpl: (async (_url: unknown, init?: RequestInit) => {
    auth.push(new Headers(init?.headers).get("authorization"));
    return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: {} });
  }) as unknown as typeof fetch });
  expect(auth).toEqual([`Bearer ${token("a")}`, `Bearer ${token("c")}`]);
  expect(JSON.parse(output[2]!).error.message).toContain("relogin");
});

for (const status of [0, 401, 404]) {
  test(`logout clears local profile but does not claim remote revocation on ${status}`, async () => {
    const p = paths(); seed(p);
    const result = await runMy(["logout", "--server", ORIGIN], { paths: p, json: true, fetch: async () => {
      if (!status) throw new Error("offline");
      return Response.json({ code: "not_found" }, { status });
    } });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ loggedOut: true, revoked: false, remoteConfirmed: false });
    expect(loadSession(p, ORIGIN)).toBeNull(); expect(readMcpSession(p, ORIGIN)).toBeNull();
  });
}

test("logout cannot delete a new profile installed during remote revocation", async () => {
  const p = paths(); seed(p);
  const result = await runMy(["logout", "--server", ORIGIN], { paths: p, json: true, fetch: async () => {
    seed(p, "bob", token("b")); return new Response(null, { status: 204 });
  } });
  expect(result.code).toBe(0);
  expect(resolveSession(p, ORIGIN).accountId).toBe("bob");
  expect(resolveMcpSession(p, ORIGIN, {})?.accountId).toBe("bob");
});

test("profiles JSON is metadata only, filters unusable entries and creates no business directories", async () => {
  const p = paths();
  const empty = await runCli(["--data-dir", p.root, "mcp", "profiles", "--json"]);
  expect(empty.code).toBe(0); expect(JSON.parse(empty.stdout)).toEqual({ profiles: [] });
  expect(existsSync(p.root)).toBe(false);
  seed(p);
  writeMcpSession(p, "https://expired.example.com", { token: token("e"), accountId: "expired", expiresAt: 1 });
  CredentialStore.open(p.credentialsFile).putMcpSession("https://legacy.example.com", JSON.stringify({ token: token("l") }));
  const before = readdirSync(p.root).sort();
  const result = await runCli(["--data-dir", p.root, "mcp", "profiles", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ profiles: [{ origin: ORIGIN, accountId: "alice", username: "alice" }] });
  expect(readdirSync(p.root).sort()).toEqual(before);
  expect(existsSync(p.registryDb)).toBe(false);
  writeMcpSession(p, ORIGIN, { accountId: "bob", token: token("b") });
  expect(JSON.parse((await runCli(["--data-dir", p.root, "mcp", "profiles", "--json"])).stdout)).toEqual({ profiles: [] });
});

for (const invalid of ["missing-cookie", "invalid-json", "wrong-scope"]) {
  test(`successful authentication with ${invalid} cannot leave Alice active`, async () => {
    const p = paths(); seed(p);
    const fetcher = loginFetch("bob");
    const result = await runLogin(args("bob"), { paths: p, json: true, stdin: async () => "pw", fetch: async (url, init) => {
      if (url.endsWith("/login") && invalid === "missing-cookie") return Response.json({ user: { userId: "bob" } });
      if (url.endsWith("/login") && invalid === "invalid-json") return new Response("invalid");
      if (url.endsWith("/tokens") && invalid === "wrong-scope") return Response.json({ token: token("b"), scope: "chat" });
      return fetcher(url, init);
    } });
    if (invalid === "wrong-scope") {
      // Bob's cookie session is verified, so it is kept with a warning; only the rejected MCP token is dropped.
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("MCP");
      expect(loadSession(p, ORIGIN)?.accountId).toBe("bob");
    } else {
      expect(result.code).not.toBe(0);
      expect(loadSession(p, ORIGIN)).toBeNull();
    }
    expect(resolveMcpSession(p, ORIGIN, {})).toBeNull();
  });
}

test("rotation only revokes the same account, after durable save, and reports a failed revoke", async () => {
  const p = paths(); seed(p);
  const calls: string[] = [];
  const fetcher = loginFetch("bob");
  const context = { paths: p, json: true, stdin: async () => "pw", fetch: async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    if (init.method === "DELETE") {
      expect(resolveMcpSession(p, ORIGIN, {})?.accountId).toBe("bob");
      expect(resolveMcpSession(p, ORIGIN, {})?.token).toBe(token("d"));
      throw new Error("offline " + token("a"));
    }
    if (url.endsWith("/tokens") && calls.filter(c => c === "POST /api/auth/v1/tokens").length > 1) return Response.json({ token: token("d"), tokenId: "new-bob" });
    return fetcher(url, init);
  } };
  expect((await runLogin(args("bob"), context)).code).toBe(0);
  expect(calls.some(c => c.startsWith("DELETE"))).toBe(false);
  const second = await runLogin(args("bob"), context);
  expect(second.code).toBe(0);
  expect(second.stderr).toContain("吊销未确认");
  expect(second.stderr).not.toContain(token("a"));
  expect(calls.at(-1)).toBe("DELETE /api/auth/v1/tokens/bob");
  expect(resolveSession(p, ORIGIN).accountId).toBe("bob");
});

test("login failure cannot remove a concurrent newer profile", async () => {
  const p = paths(); seed(p);
  const fetcher = loginFetch("bob");
  const result = await runLogin(args("bob"), { paths: p, json: true, stdin: async () => "pw", fetch: async (url, init) => {
    if (url.endsWith("/tokens")) { seed(p, "carol", token("c")); throw new Error("offline"); }
    return fetcher(url, init);
  } });
  expect(result.code).not.toBe(0);
  expect(resolveSession(p, ORIGIN).accountId).toBe("carol");
  expect(resolveMcpSession(p, ORIGIN, {})?.accountId).toBe("carol");
});

test("a failed login CAS cannot change the default selected service", async () => {
  const p = paths(); seed(p);
  const other = "https://other.example.com";
  const fetcher = loginFetch("bob");
  const result = await runLogin(args("bob"), { paths: p, json: true, stdin: async () => "pw", fetch: async (url, init) => {
    if (url.endsWith("/tokens") && init.method === "POST") {
      const carol = await runLogin(args("carol"), { paths: p, json: true, stdin: async () => "pw", fetch: loginFetch("carol") });
      expect(carol.code).toBe(0);
      const dan = await runLogin(["--server", other, "--username", "dan", "--password-stdin"], { paths: p, json: true, stdin: async () => "pw", fetch: loginFetch("dan") });
      expect(dan.code).toBe(0);
      return Response.json({ token: token("b"), tokenId: "bob" });
    }
    return fetcher(url, init);
  } });
  expect(result.code).not.toBe(0);
  expect(resolveSession(p, undefined)).toMatchObject({ origin: other, accountId: "dan" });
  expect(resolveSession(p, ORIGIN).accountId).toBe("carol");
});

test("long-lived unpinned command refuses account switches and expired credentials", async () => {
  const p = paths(); seed(p);
  const auth: string[] = [], output: string[] = [];
  const stream = async function* () {
    yield frame(1);
    seed(p, "bob", token("b")); yield frame(2);
    seed(p); writeMcpSession(p, ORIGIN, { accountId: "alice", token: token("a"), expiresAt: 1 }); yield frame(3);
  };
  await runMcpServe(["--server", ORIGIN], { paths: p, stdin: stream(), stdout: s => output.push(s), environment: {}, fetchImpl: (async (_url: unknown, init?: RequestInit) => {
    auth.push(new Headers(init?.headers).get("authorization")!);
    return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  }) as unknown as typeof fetch });
  expect(auth).toEqual([`Bearer ${token("a")}`]);
  expect(output.slice(1).map(s => JSON.parse(s).error.message)).toEqual(["relogin_required", "relogin_required"]);
});
