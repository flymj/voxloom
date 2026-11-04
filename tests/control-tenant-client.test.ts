import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import type { AccountWorkerPool } from "../src/accounts/worker-manager.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { toolError } from "../src/control/catalog.ts";
import type { ControlPrincipal } from "../src/control/principal.ts";
import { createTenantToolClient } from "../src/control/tenant-client.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const principal: ControlPrincipal = { userId: "alice", displayName: "Alice" };
const root = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-tenant-client-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

type Handler = (request: Request) => Response | Promise<Response>;
function worker(handler: Handler) {
  const seen: Array<{ headers: Headers; body: unknown }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    seen.push({ headers: request.headers, body: await request.json().catch(() => null) });
    return await handler(request);
  } });
  cleanups.push(() => server.stop(true));
  const pool = { ensure: async () => ({ origin: `http://127.0.0.1:${server.port}`, token: "worker-secret" }) } as unknown as AccountWorkerPool;
  return { seen, pool };
}
const rpc = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
const client = (pool: AccountWorkerPool | null, extra: Partial<Parameters<typeof createTenantToolClient>[0]> = {}) =>
  createTenantToolClient({ workers: pool, paths: resolvePaths(root()), ...extra });
const unavailable = toolError("account_service_unavailable", "Account service is unavailable.");

test("worker mode sends a trusted-principal tools/call and parses the outcome", async () => {
  const w = worker(() => rpc({ content: [{ type: "text", text: JSON.stringify({ code: "revision_conflict" }) }], isError: true }));
  const outcome = await client(w.pool).invoke(principal, "update_agent", { ref: "alice/a" });
  expect(outcome).toEqual({ isError: true, payload: { code: "revision_conflict" } });
  expect(w.seen).toHaveLength(1);
  const { headers, body } = w.seen[0]!;
  expect(headers.get("authorization")).toBe("Bearer worker-secret");
  expect(headers.get("x-voxloom-mcp-principal")).toBe("alice");
  expect(headers.get("content-type")).toBe("application/json");
  expect(body).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_agent", arguments: { ref: "alice/a" } } });
  expect(await client(worker(() => rpc({ content: [{ type: "text", text: "{\"ok\":1}" }] })).pool).invoke(principal, "create_agent", {}))
    .toEqual({ isError: false, payload: { ok: 1 } });
});

test("worker failures collapse to account_service_unavailable", async () => {
  expect(await client(worker(() => new Response("not json")).pool).invoke(principal, "create_agent", {})).toEqual(unavailable);
  expect(await client(worker(() => new Response("x".repeat(1_048_577))).pool).invoke(principal, "create_agent", {})).toEqual(unavailable);
  expect(await client(worker(() => new Response("{}", { status: 302, headers: { location: "http://example.invalid/" } })).pool).invoke(principal, "create_agent", {})).toEqual(unavailable);
  const refusing = { ensure: async () => { throw new Error("spawn failed at /secret/path"); } } as unknown as AccountWorkerPool;
  expect(await client(refusing).invoke(principal, "create_agent", {})).toEqual(unavailable);
});

test("a non-loopback worker origin is never contacted", async () => {
  let hit = false;
  const w = worker(() => { hit = true; return rpc({ content: [{ type: "text", text: "{}" }] }); });
  for (const origin of ["http://localhost:1", "https://127.0.0.1:1", "http://10.0.0.1:1", "http://127.0.0.1:1/path", "http://user@127.0.0.1:1"]) {
    const pool = { ensure: async () => ({ origin, token: "t" }) } as unknown as AccountWorkerPool;
    expect(await client(pool).invoke(principal, "create_agent", {})).toEqual(unavailable);
  }
  expect(hit).toBe(false);
  expect(w.seen).toHaveLength(0);
});

test("names outside the tenant tools are refused and platformRefusal precedes forwarding", async () => {
  const w = worker(() => rpc({ content: [{ type: "text", text: "{}" }] }));
  expect((await client(w.pool).invoke(principal, "publish_agent", {})).payload).toMatchObject({ code: "unknown_tool" });
  const refusal = toolError("agent_referenced", "granted");
  const guarded = client(w.pool, { platformRefusal: (name) => name === "delete_agent" ? refusal : null });
  expect(await guarded.invoke(principal, "delete_agent", {})).toBe(refusal);
  expect(w.seen).toHaveLength(0);
  const single = client(null, { platformRefusal: () => refusal });
  expect(await single.invoke(principal, "create_agent", {})).toBe(refusal);
});

test("single-process mode writes the Agent into the tenant Registry", async () => {
  const paths = resolvePaths(root());
  const runtimeConfig = async () => ({ config: { catalog: { "test:model": { provider: "test", model: "model" } } } });
  const owner: ControlPrincipal = { userId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", displayName: "Owner" };
  const outcome = await createTenantToolClient({ workers: null, paths, runtimeConfig }).invoke(owner, "create_agent",
    { name: "Helper", model: "test:model", idempotencyKey: "k1" });
  expect(outcome.isError).toBe(false);
  const agentId = (outcome.payload as { agentId: string }).agentId;
  const registry = Registry.open(prepareAccountTenant(paths, owner.userId).paths.registryDb);
  try { expect(registry.listAgents().map(agent => agent.agentId)).toEqual([agentId]); } finally { registry.close(); }
});

test("single-process mode routes an installation tool to the tenant Registry", async () => {
  const paths = resolvePaths(root());
  const owner: ControlPrincipal = { userId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", displayName: "Owner" };
  const outcome = await createTenantToolClient({ workers: null, paths }).invoke(owner, "list_conversations", {});
  expect(outcome).toEqual({ isError: false, payload: { conversations: [] } });
  expect((await createTenantToolClient({ workers: null, paths }).invoke(owner, "open_conversation", { agentId: "x" })).payload).toMatchObject({ code: "unavailable" });
});
