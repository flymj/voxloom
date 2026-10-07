import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAccountAdminRequest } from "../src/accounts/admin-api.ts";
import { platformReadTarget } from "../src/accounts/platform-reads.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const ROUTINE = "0f1e2d3c-4b5a-4968-8776-655443322110";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-platform-reads-"));
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const make = async (username: string) => (await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 9 }).code, username, password: "Password-123456", displayName: username.toUpperCase() })).user.userId;
  const a = await make("alpha"), b = await make("bravo"), off = await make("offline");
  accounts.setUserEnabled(off, false);
  const seen: Array<{ tenant: string; method: string; path: string; search: string; authorization: string | null; extra: string | null }> = [];
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  for (const [id, tenant] of [[a, "A"], [b, "B"]] as const) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      seen.push({ tenant, method: request.method, path: url.pathname, search: url.search, authorization: request.headers.get("authorization"), extra: request.headers.get("x-voxloom-account-id") });
      if (url.pathname.endsWith("/agents")) return Response.json([{ agentId: "ag", displayName: "Helper", enabled: true, kind: "local", revision: 3, instructions: "SECRET-INSTRUCTIONS", modelId: "secret-model", skills: [{ name: "x" }] }]);
      if (url.pathname.endsWith("/routines")) return Response.json([{ tenant }]);
      if (url.pathname.includes("/missing")) return Response.json({ code: "not_found" }, { status: 404 });
      return Response.json({ tenant, path: url.pathname });
    } });
    servers.set(id, server); cleanups.push(() => { server.stop(true); });
  }
  const workers = { ensure: async (id: string) => { const server = servers.get(id); if (!server) throw new Error("no worker"); return { origin: `http://127.0.0.1:${server.port}`, token: `token-${id}` }; }, reconcile: async () => {}, close: async () => {} };
  const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
    const response = await handleAccountAdminRequest(new Request(`http://x/api/admin/v1/platform${path}`, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) }), registry, { workers: workers as never });
    return { status: response!.status, body: await response!.json() as any };
  };
  return { a, b, off, seen, call };
}

test("the account list names every account with its state", async () => {
  const f = await fixture();
  const list = await f.call("GET", "/accounts");
  expect(list.status).toBe(200);
  expect(list.body.accounts.map((row: any) => [row.displayName, row.enabled]).sort()).toEqual([["ALPHA", true], ["BRAVO", true], ["OFFLINE", false]]);
});
test("reads are served by the tenant named in the path, with that tenant's worker token and no caller identity", async () => {
  const f = await fixture();
  const a = await f.call("GET", `/accounts/${f.a}/routines`), b = await f.call("GET", `/accounts/${f.b}/routines`);
  expect(a.body).toEqual([{ tenant: "A" }]); expect(b.body).toEqual([{ tenant: "B" }]);
  // A header naming another account changes nothing: the tenant is the path.
  const spoof = await f.call("GET", `/accounts/${f.a}/routines`, { "x-voxloom-account-id": f.b });
  expect(spoof.body).toEqual([{ tenant: "A" }]);
  expect(f.seen.every(row => row.method === "GET" && row.extra === null)).toBe(true);
  expect(f.seen.filter(row => row.tenant === "A").every(row => row.authorization === `Bearer token-${f.a}`)).toBe(true);
  expect(f.seen[0]!.path).toBe("/api/admin/v1/routines");
});
test("query strings are forwarded for reads and nothing else is reachable", async () => {
  const f = await fixture();
  const ok = await f.call("GET", `/accounts/${f.a}/telemetry/runs?window=24h&limit=20`);
  expect(ok.status).toBe(200); expect(f.seen.at(-1)).toMatchObject({ path: "/api/admin/v1/telemetry/runs", search: "?window=24h&limit=20" });
  const before = f.seen.length;
  for (const path of ["users", "channels", "agents/ag", "routines/not-a-uuid", "provisions", "tasks/../users", "robots", `routines/${ROUTINE}/run-now`, "telemetry", "knowledge/catalog"]) {
    expect((await f.call("GET", `/accounts/${f.a}/${path}`)).status).toBe(404);
  }
  expect((await f.call("GET", `/accounts/${f.a}/routines?x=${"a".repeat(600)}`)).status).toBe(404);
  expect(f.seen).toHaveLength(before);
});
test("every non-GET is 405 on every read path and never reaches a worker", async () => {
  const f = await fixture();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) for (const path of ["routines", `routines/${ROUTINE}`, "announcements", "tasks", "telemetry/runs", "agents", "enable"]) {
    expect((await f.call(method, `/accounts/${f.a}/${path}`)).status).toBe(405);
  }
  expect((await f.call("POST", "/accounts")).status).toBe(405); expect((await f.call("POST", "/health")).status).toBe(405);
  expect(f.seen).toEqual([]);
});
test("an unknown account is 404, a disabled one is unavailable, and a worker 404 stays 404", async () => {
  const f = await fixture();
  expect((await f.call("GET", "/accounts/ghost/routines")).status).toBe(404);
  expect((await f.call("GET", `/accounts/${f.off}/routines`)).status).toBe(503);
  expect((await f.call("GET", `/accounts/${f.a}/announcements/missing`)).status).toBe(404);
});
test("the Agent list is reduced to names and state", async () => {
  const f = await fixture();
  const agents = await f.call("GET", `/accounts/${f.a}/agents`);
  expect(agents.body).toEqual([{ agentId: "ag", displayName: "Helper", enabled: true, kind: "local", revision: 3 }]);
  expect(JSON.stringify(agents.body)).not.toMatch(/SECRET|secret-model|skills/);
});
test("platformReadTarget is a closed list", () => {
  expect(platformReadTarget("routines", "")?.path).toBe("/api/admin/v1/routines");
  expect(platformReadTarget("routines/xx", "")).toBeNull();
  expect(platformReadTarget("tasks", "?installationId=abc")?.search).toBe("?installationId=abc");
  expect(platformReadTarget("tasks", "#frag")).toBeNull();
});
