import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { AccountHttp } from "../src/accounts/http.ts";
import { LOGIN_LINK_INVALID_TEXT, LoginLinkHttp } from "../src/accounts/login-link-http.ts";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import type { PersonalAuthSessionView } from "../src/accounts/personal-tools/http-contract.ts";

const origin = "https://voxloom.example";
const IDENTITY = { clientId: "app-a", corpId: "corp-a", subjectId: "staff-a" };
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(over: { authorize?: (userId: string, provider: string) => Promise<PersonalAuthSessionView> } = {}) {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON"); db.exec(ACCOUNT_SCHEMA); databases.push(db);
  const store = new AccountStore(db);
  const auth = new AccountHttp(store, origin);
  const created = store.registerFromDingTalk({ ...IDENTITY, subjectKind: "staff", displayName: "Ada" });
  if (created.outcome !== "created") throw new Error("fixture");
  const replays: Array<{ userId: string; linkId: string; identity: unknown }> = [];
  const authorized: Array<[string, string]> = [];
  const http = new LoginLinkHttp({ store, auth, clientIp: () => "203.0.113.5",
    onReplay: event => replays.push(event),
    authorize: over.authorize ?? (async (userId, provider) => { authorized.push([userId, provider]); return view(provider as "a1"); }) });
  let n = 0;
  const issue = (purpose: Parameters<AccountStore["issueLoginLink"]>[0]["purpose"] = "login") =>
    store.issueLoginLink({ userId: created.user.userId, purpose, identity: { ...IDENTITY, subjectId: `s${++n}` } }).token;
  const get = async (token: string, headers: Record<string, string> = {}): Promise<Response> => (await http.handle(new Request(`${origin}/login/link/${token}`, { headers: { "user-agent": "DingTalk/7", ...headers } })))!;
  return { db, store, auth, http, user: created.user, replays, authorized, issue, get };
}
function view(provider: "a1" | "github" | "dws"): PersonalAuthSessionView {
  const step = provider === "a1" ? { kind: "a1_callback" as const, authorizationUrl: "https://login.alibaba-inc.com/oauth2/auth.htm?client_id=x" }
    : provider === "github" ? { kind: "github_device" as const, verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234" }
      : { kind: "dws_device" as const, verificationUrl: "https://dws.example/verify", verificationCompleteUrl: "https://dws.example/verify?code=WXYZ", userCode: "WXYZ-9876" };
  return { sessionId: "s", provider, status: "awaiting_user", expiresAt: Date.now() + 600_000, step, errorCode: null };
}
const secure = (response: Response) => {
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
};

describe("GET /login/link/:token", () => {
  test("login: sets the session cookie like password login and redirects to the Console home", async () => {
    const f = fixture();
    const response = await f.get(f.issue("login"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/?via=link#home");
    secure(response);
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^voxloom_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/u);
    const me = await f.auth.handle(new Request(`${origin}/api/auth/v1/me`, { headers: { cookie: cookie.split(";")[0]! } }));
    expect(((await me!.json()) as { user: { userId: string } }).user.userId).toBe(f.user.userId);
    expect(f.db.query("SELECT used_agent,used_ip FROM account_login_links").get()).toEqual({ used_agent: "DingTalk/7", used_ip: "203.0.113.5" });
  });

  test("a previous browser session is ended, as login does", async () => {
    const f = fixture();
    const first = await f.get(f.issue());
    const old = first.headers.get("set-cookie")!.split(";")[0]!;
    const second = await f.get(f.issue(), { cookie: old });
    expect(second.status).toBe(302);
    const oldToken = old.split("=")[1]!;
    expect(f.store.getSession(oldToken)).toBeNull();
  });

  test("unknown, expired and malformed tokens: one generic page, no cookie, no detail", async () => {
    const f = fixture();
    const expired = f.store.issueLoginLink({ userId: f.user.userId, purpose: "login", identity: { ...IDENTITY, subjectId: "old" }, now: Date.now() - 11 * 60_000 }).token;
    const responses = [await f.get("A".repeat(43)), await f.get(expired), await f.get("short")];
    for (const response of responses) {
      expect(response.status).toBe(401);
      secure(response);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("content-type")).toContain("text/html");
    }
    const bodies = await Promise.all(responses.map(r => r.text()));
    for (const body of bodies) expect(body).toContain(LOGIN_LINK_INVALID_TEXT);
    expect(new Set(bodies).size).toBe(1);
    expect(f.replays).toEqual([]);
  });

  test("replay: the same page, no cookie, and the owner's identity is handed to the DM hook", async () => {
    const f = fixture();
    const token = f.issue();
    expect((await f.get(token)).status).toBe(302);
    const again = await f.get(token);
    expect(again.status).toBe(401);
    expect(again.headers.get("set-cookie")).toBeNull();
    expect(await again.text()).toContain(LOGIN_LINK_INVALID_TEXT);
    expect(f.replays).toHaveLength(1);
    expect(f.replays[0]!.userId).toBe(f.user.userId);
    expect(f.replays[0]!.identity).toMatchObject({ clientId: "app-a", corpId: "corp-a" });
    expect(f.store.auditEvents().some(e => e.event === "login_link.replayed")).toBe(true);
  });

  test("a throwing replay hook still answers the generic page", async () => {
    const f = fixture();
    const http = new LoginLinkHttp({ store: f.store, auth: f.auth, onReplay: () => { throw new Error("dm failed"); } });
    const token = f.issue();
    await http.handle(new Request(`${origin}/login/link/${token}`));
    expect((await http.handle(new Request(`${origin}/login/link/${token}`)))!.status).toBe(401);
  });

  test("connect:a1 redirects to the authorization URL with the session cookie", async () => {
    const f = fixture();
    const response = await f.get(f.issue("connect:a1"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://login.alibaba-inc.com/oauth2/auth.htm?client_id=x");
    expect(response.headers.get("set-cookie")).toContain("voxloom_session=");
    secure(response);
    expect(f.authorized).toEqual([[f.user.userId, "a1"]]);
  });

  test("connect:github and connect:dws render the device code and verification link", async () => {
    const f = fixture();
    const github = await f.get(f.issue("connect:github"));
    expect(github.status).toBe(200);
    secure(github);
    const text = await github.text();
    expect(text).toContain("ABCD-1234"); expect(text).toContain("https://github.com/login/device"); expect(text).toContain("在授权页面输入验证码"); expect(text).toContain("打开授权页面");
    expect(github.headers.get("set-cookie")).toContain("voxloom_session=");
    const dws = await (await f.get(f.issue("connect:dws"))).text();
    expect(dws).toContain("WXYZ-9876"); expect(dws).toContain("https://dws.example/verify?code=WXYZ");
  });

  test("a failing or unknown provider connect leaves the person signed in with a pointer to the Console", async () => {
    const f = fixture({ authorize: async () => { throw new Error("plugin not installed"); } });
    const response = await f.get(f.issue("connect:a1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("voxloom_session=");
    const text = await response.text();
    expect(text).toContain("暂时无法发起连接"); expect(text).not.toContain("plugin not installed");
    const unknown = await f.get(f.issue("connect:zzz"));
    expect(await unknown.text()).toContain("暂时无法发起连接");
  });

  test("link_existing lands on the Console link screen with the link id", async () => {
    const f = fixture();
    const response = await f.get(f.issue("link_existing"));
    expect(response.status).toBe(302);
    const lid = (f.db.query("SELECT link_id FROM account_login_links WHERE purpose='link_existing'").get() as { link_id: string }).link_id;
    expect(response.headers.get("location")).toBe(`/#account/link?lid=${lid}`);
    expect(response.headers.get("set-cookie")).toContain("voxloom_session=");
  });

  test("only GET, only the exact path, and the path is not served for other prefixes", async () => {
    const f = fixture();
    const token = f.issue();
    expect((await f.http.handle(new Request(`${origin}/login/link/${token}`, { method: "POST" })))!.status).toBe(405);
    expect(await f.http.handle(new Request(`${origin}/login/link/${token}/x`))).toBeNull();
    expect(await f.http.handle(new Request(`${origin}/login/${token}`))).toBeNull();
    // the POST did not consume it
    expect((await f.get(token)).status).toBe(302);
  });
});

describe("wired into the real Console server", () => {
  test("the landing is public, sets the cookie, refuses a replay and carries the no-referrer/no-store headers", async () => {
    const { mkdirSync, mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { startAdminConsole } = await import("../src/admin/console-server.ts");
    const { resolvePaths } = await import("../src/config/paths.ts");
    const { Registry } = await import("../src/storage/registry.ts");
    const { removeAccountTestRoot } = await import("./helpers/plugin-account.ts");
    const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-login-link-"));
    try {
      const paths = resolvePaths(join(root, "platform"));
      mkdirSync(paths.root, { recursive: true });
      writeFileSync(join(paths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
      const registry = Registry.open(paths.registryDb);
      const parent = await startAdminConsole({ paths, port: 0, accountWorkers: { ensure: async () => { throw new Error("unused"); }, reconcile: async () => {}, close: async () => {} } as never, token: "platform-console-token" });
      try {
        const created = registry.accounts().registerFromDingTalk({ ...IDENTITY, subjectKind: "staff", displayName: "Ada" });
        if (created.outcome !== "created") throw new Error("fixture");
        const { token } = registry.accounts().issueLoginLink({ userId: created.user.userId, purpose: "login", identity: IDENTITY });
        const first = await fetch(`${parent.origin}/login/link/${token}`, { redirect: "manual" });
        expect(first.status).toBe(302);
        expect(first.headers.get("location")).toBe("/?via=link#home");
        expect(first.headers.get("set-cookie")).toMatch(/^voxloom_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict/u);
        expect(first.headers.get("referrer-policy")).toBe("no-referrer");
        expect(first.headers.get("cache-control")).toBe("no-store");
        const me = await fetch(`${parent.origin}/api/auth/v1/me`, { headers: { cookie: first.headers.get("set-cookie")!.split(";")[0]! } });
        expect(((await me.json()) as { user: { userId: string } }).user.userId).toBe(created.user.userId);
        const row = registry.accounts().auditEvents().find(e => e.event === "login_link.used")!;
        expect(row.detail.link_id).toBeString();
        const again = await fetch(`${parent.origin}/login/link/${token}`, { redirect: "manual" });
        expect(again.status).toBe(401);
        expect(await again.text()).toContain(LOGIN_LINK_INVALID_TEXT);
        const junk = await fetch(`${parent.origin}/login/link/not-a-real-token-at-all`, { redirect: "manual" });
        expect(junk.status).toBe(401);
        expect(registry.accounts().auditEvents().some(e => e.event === "login_link.replayed")).toBe(true);
      } finally { await parent.stop(); registry.close(); }
    } finally { await removeAccountTestRoot(root); }
  });
});
