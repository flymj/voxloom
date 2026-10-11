import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { handleKnowledgeAdminRequest } from "../src/knowledge/knowledge-admin-api.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-kadmin-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); removeAccountTestRoot(root); });
  const accounts = registry.accounts();
  const source = (await accounts.register({ invitationCode: accounts.createInvitation().code, username: "source", password: "Password-123456" })).user.userId;
  const group = accounts.createGroup({ name: "G" });
  const provisioner = new KnowledgeProvisioner({ paths, registry, issue: async () => null, revoke: async () => true });
  let changed = 0;
  const call = (method: string, path: string, body?: unknown, listKbs?: never) => handleKnowledgeAdminRequest(
    new Request(`http://localhost${path}`, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { registry, provisionsRoot: root, provisioner, onChanged: () => { changed += 1; }, ...(listKbs ? { listKbs } : {}) },
  );
  return { root, source, group, call, changed: () => changed, registry };
}

test("upsert, list without secrets, and delete knowledge provisions", async () => {
  const f = await fixture();
  const body = { label: "L", sourceAccountId: f.source, kbIds: ["kb1"], groupIds: [f.group.groupId] };
  const put = await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", body);
  expect(put!.status).toBe(200);
  expect(((await put!.json()) as { knowledge: unknown[] }).knowledge[0]).toMatchObject({ knowledgeId: "docs", sourceAccountId: f.source, distributedAccounts: 0 });
  expect(f.changed()).toBe(1);
  const listed = await (await f.call("GET", "/api/admin/v1/provisions"))!.json();
  expect(JSON.stringify(listed)).not.toContain("token");
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { ...body, groupIds: ["ghost"] }))!.status).toBe(400);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { ...body, sourceAccountId: "11111111-1111-4111-8111-111111111111" }))!.status).toBe(404);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/Bad_ID", body))!.status).toBe(400);
  expect((await f.call("POST", "/api/admin/v1/provisions/knowledge/docs/delete"))!.status).toBe(200);
  expect((await f.call("POST", "/api/admin/v1/provisions/knowledge/docs/delete"))!.status).toBe(404);
});

test("catalog lists a tenant's KBs with its root token, 404 unknown, 503 unavailable", async () => {
  const f = await fixture();
  expect((await f.call("GET", `/api/admin/v1/knowledge/catalog?accountId=${f.source}`))!.status).toBe(503);
  expect((await f.call("GET", "/api/admin/v1/knowledge/catalog?accountId=11111111-1111-4111-8111-111111111111"))!.status).toBe(404);
  mkdirSync(join(f.root, "users", f.source, "knowloom"), { recursive: true });
  writeFileSync(join(f.root, "users", f.source, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url: "http://127.0.0.1:4010/mcp", token: "S".repeat(40),
  }));
  const seen: string[] = [];
  const listKbs = (async (url: string, token: string) => {
    seen.push(url, token);
    return { markdown: "", kbs: [{ name: "N", kbId: "kb1", state: "ready", queryable: true, docs: 3, recipe: "", path: "/x" }] };
  }) as never;
  const response = await f.call("GET", `/api/admin/v1/knowledge/catalog?accountId=${f.source}`, undefined, listKbs);
  expect(await response!.json()).toEqual({ accountId: f.source, kbs: [{ kbId: "kb1", name: "N", queryable: true, docs: 3 }] });
  expect(seen).toEqual(["http://127.0.0.1:4010/mcp/", "S".repeat(40)]);
});

test("console: bearer reaches knowledge routes, session cookie is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-kconsole-"));
  const paths = resolvePaths(root);
  const server = await startAdminConsole({ paths, port: 0, token: "operator-fixture-token" });
  cleanups.push(async () => { await server.stop(); removeAccountTestRoot(root); });
  const bearer = { authorization: "Bearer operator-fixture-token", origin: server.origin, "content-type": "application/json" };
  const provisions = await fetch(`${server.origin}/api/admin/v1/provisions`, { headers: bearer });
  expect(provisions.status).toBe(200);
  expect(((await provisions.json()) as { knowledge: unknown[] }).knowledge).toEqual([]);
  expect((await fetch(`${server.origin}/api/admin/v1/knowledge/catalog?accountId=11111111-1111-4111-8111-111111111111`, { headers: bearer })).status).toBe(404);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const session = await accounts.register({ invitationCode: accounts.createInvitation().code, username: "alice", password: "Password-123456" });
  const cookie = { cookie: `voxloom_session=${session.sessionToken}` };
  for (const path of ["/provisions", "/knowledge/catalog?accountId=x"]) {
    expect((await fetch(`${server.origin}/api/admin/v1${path}`, { headers: cookie })).status).toBe(403);
  }
});
