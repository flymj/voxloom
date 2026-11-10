import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot } from "../src/config/provisions.ts";
import { handleKnowledgeAdminRequest, type KnowledgeCatalogLister } from "../src/knowledge/knowledge-admin-api.ts";
import { KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import type { KnowledgeProvisionSource } from "../src/knowledge/knowledge-provision-source.ts";
import type { KnowledgeProvisionIssuer as Issuer } from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const ACCOUNT_ENDPOINT = "http://127.0.0.1:4010/mcp/";
const PLATFORM_ENDPOINT = "http://127.0.0.1:4020/mcp/";
const ACCOUNT_TOKEN = "S".repeat(40);
const PLATFORM_TOKEN = "P".repeat(40);
const MISSING_ACCOUNT = "11111111-1111-4111-8111-111111111111";

function endpoint(root: string, url: string, token: string): void {
  mkdirSync(join(root, "knowloom"), { recursive: true });
  writeFileSync(join(root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url, token,
  }));
}

function kbList(kbId = "kb1") {
  return { markdown: "", kbs: [{ name: "N", kbId, state: "ready", queryable: true, docs: 3, recipe: "", path: "/x" }] };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-kadmin-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); removeAccountTestRoot(root); });
  const accounts = registry.accounts();
  const source = (await accounts.register({ username: "source", password: "Password-123456" })).user.userId;
  const group = accounts.createGroup({ name: "G" });
  const otherGroup = accounts.createGroup({ name: "Other" });
  let changed = 0;
  let sharingAvailable = true;
  let authorityMcpUrl: string | null = null;
  const described: KnowledgeProvisionSource[] = [];
  const issuer: Issuer = {
    async describe(source) {
      described.push(source);
      if (!sharingAvailable) return null;
      return {
        source,
        authorityId: source.kind === "platform" ? "platform-authority" : `authority-${source.accountId}`,
        issuerOrigin: "http://127.0.0.1:4010",
        mcpUrl: authorityMcpUrl ?? (source.kind === "platform" ? PLATFORM_ENDPOINT : ACCOUNT_ENDPOINT),
      };
    },
    async inspect() { return { status: "absent" }; },
    async issue() { return null; },
    async revoke() { return "revoked"; },
  };
  const provisioner = new KnowledgeProvisioner({ paths, registry, issuer });
  const call = (method: string, path: string, body?: unknown, listKbs?: KnowledgeCatalogLister) => handleKnowledgeAdminRequest(
    new Request(`http://localhost${path}`, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    {
      registry, provisionsRoot: root, provisioner, authority: issuer,
      onChanged: () => { changed += 1; }, ...(listKbs === undefined ? {} : { listKbs }),
    },
  );
  return {
    root, source, group, otherGroup, call, changed: () => changed, registry, accounts, described,
    setSharingAvailable: (available: boolean) => { sharingAvailable = available; },
    setAuthorityMcpUrl: (url: string | null) => { authorityMcpUrl = url; },
    writeAccountEndpoint: () => endpoint(join(root, "users", source), ACCOUNT_ENDPOINT, ACCOUNT_TOKEN),
    removeAccountEndpoint: () => rmSync(join(root, "users", source, "knowloom", "endpoint.json"), { force: true }),
    writePlatformSettings: (url = PLATFORM_ENDPOINT) => writeFileSync(join(root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: url })),
    writePlatformEndpoint: (url = "http://127.0.0.1:4030/mcp/") => endpoint(root, url, PLATFORM_TOKEN),
  };
}

test("legacy and canonical upserts present canonical sources, CAS delete, and no token DTO", async () => {
  const f = await fixture();
  f.writeAccountEndpoint();
  const legacy = { label: "L", sourceAccountId: f.source, kbIds: ["kb1"], groupIds: [f.group.groupId] };
  const put = await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", legacy);
  expect(put!.status).toBe(200);
  const created = await put!.json() as { revision: number; knowledge: Array<Record<string, unknown>> };
  expect(created.revision).toBe(2);
  expect(created.knowledge[0]).toEqual({
    knowledgeId: "docs", label: "L", source: { kind: "account", accountId: f.source },
    kbIds: ["kb1"], groupIds: [f.group.groupId], distributedAccounts: 0,
    distribution: { authorizedAccounts: 0, activeAccounts: 0, pendingIssueAccounts: 0, pendingRevokeCount: 0 },
  });
  expect(JSON.stringify(created)).not.toContain(ACCOUNT_TOKEN);
  expect(f.changed()).toBe(1);
  const listed = await (await f.call("GET", "/api/admin/v1/provisions"))!.json();
  expect(JSON.stringify(listed)).not.toContain("token");
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { ...legacy, groupIds: ["ghost"] }))!.status).toBe(400);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { ...legacy, sourceAccountId: MISSING_ACCOUNT }))!.status).toBe(404);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/Bad_ID", legacy))!.status).toBe(400);

  const canonical = {
    expectedRevision: 2, label: "L2", source: { kind: "account", accountId: f.source },
    kbIds: ["kb1"], groupIds: [f.group.groupId],
  };
  const updated = await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", canonical);
  expect(updated!.status).toBe(200);
  expect((await updated!.json() as { revision: number }).revision).toBe(3);
  const stale = await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { ...canonical, label: "stale" });
  expect(stale!.status).toBe(409);
  expect(await stale!.json()).toMatchObject({ code: "revision_conflict", currentRevision: 3 });
  expect(f.changed()).toBe(2);
  expect(readProvisionsRoot(f.root).knowledge[0]!.label).toBe("L2");

  const staleDelete = await f.call("POST", "/api/admin/v1/provisions/knowledge/docs/delete", { expectedRevision: 2 });
  expect(staleDelete!.status).toBe(409);
  expect(await staleDelete!.json()).toMatchObject({ code: "revision_conflict", currentRevision: 3 });
  expect(readProvisionsRoot(f.root).knowledge).toHaveLength(1);
  expect(f.changed()).toBe(2);
  const removed = await f.call("POST", "/api/admin/v1/provisions/knowledge/docs/delete", { expectedRevision: 3 });
  expect(removed!.status).toBe(200);
  expect((await removed!.json() as { revision: number }).revision).toBe(4);
  expect(f.changed()).toBe(3);
  expect((await f.call("POST", "/api/admin/v1/provisions/knowledge/docs/delete"))!.status).toBe(404);
});

test("canonical platform upsert requires expectedRevision and strict unique inputs", async () => {
  const f = await fixture();
  f.writePlatformSettings();
  const body = {
    expectedRevision: 1, label: "Platform", source: { kind: "platform" }, kbIds: ["kb1"], groupIds: [f.group.groupId],
  };
  const response = await f.call("PUT", "/api/admin/v1/provisions/knowledge/platform-docs", body);
  expect(response!.status).toBe(200);
  expect((await response!.json() as { knowledge: unknown[] }).knowledge[0]).toMatchObject({ source: { kind: "platform" }, distributedAccounts: 0 });
  expect(f.described).toEqual([{ kind: "platform" }]);
  expect(readProvisionsRoot(f.root).revision).toBe(2);

  const invalid = [
    { ...body, expectedRevision: undefined },
    { label: body.label, sourceAccountId: f.source, expectedRevision: 2, kbIds: body.kbIds, groupIds: body.groupIds },
    { ...body, expectedRevision: 2, source: { kind: "account" } },
    { ...body, expectedRevision: 2, source: { kind: "platform" }, sourceAccountId: f.source },
    { ...body, expectedRevision: 2, kbIds: ["kb1", "kb1"] },
    { ...body, expectedRevision: 2, groupIds: [f.group.groupId, f.group.groupId] },
  ];
  for (const value of invalid) expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/invalid", value))!.status).toBe(400);
  expect(readProvisionsRoot(f.root).revision).toBe(2);
});

test("two canonical writers with one revision cannot both commit or replay", async () => {
  const f = await fixture();
  f.writeAccountEndpoint();
  const source = { kind: "account", accountId: f.source } as const;
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", {
    expectedRevision: 1, label: "initial", source, kbIds: ["kb1"], groupIds: [],
  }))!.status).toBe(200);
  const write = (label: string) => f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", {
    expectedRevision: 2, label, source, kbIds: ["kb1"], groupIds: [],
  });
  const responses = await Promise.all([write("A"), write("B")]);
  expect(responses.map(response => response!.status).sort()).toEqual([200, 409]);
  expect(readProvisionsRoot(f.root).revision).toBe(3);
  expect(f.changed()).toBe(2);
  expect((await write("replay"))!.status).toBe(409);
  expect(readProvisionsRoot(f.root).revision).toBe(3);
});

test("catalog supports platform, account and legacy requests without confusing read and sharing availability", async () => {
  const f = await fixture();
  f.writeAccountEndpoint();
  f.writePlatformSettings();
  f.writePlatformEndpoint();
  const seen: Array<[string, string]> = [];
  const listKbs: KnowledgeCatalogLister = async (url, token) => { seen.push([url, token]); return kbList(); };

  const platform = await f.call("GET", "/api/admin/v1/knowledge/catalog?source=platform", undefined, listKbs);
  expect(platform!.status).toBe(200);
  expect(await platform!.json()).toEqual({
    source: { kind: "platform" }, kbs: [{ kbId: "kb1", name: "N", queryable: true, docs: 3 }], sharing: { available: true },
  });
  expect(seen).toEqual([[PLATFORM_ENDPOINT, ""]]);

  const account = await f.call("GET", `/api/admin/v1/knowledge/catalog?source=account&accountId=${f.source}`, undefined, listKbs);
  expect(await account!.json()).toEqual({
    source: { kind: "account", accountId: f.source }, kbs: [{ kbId: "kb1", name: "N", queryable: true, docs: 3 }], sharing: { available: true },
  });
  const legacy = await f.call("GET", `/api/admin/v1/knowledge/catalog?accountId=${f.source}`, undefined, listKbs);
  expect(await legacy!.json()).toEqual({
    source: { kind: "account", accountId: f.source }, kbs: [{ kbId: "kb1", name: "N", queryable: true, docs: 3 }], sharing: { available: true },
  });
  expect(seen.slice(1)).toEqual([[ACCOUNT_ENDPOINT, ACCOUNT_TOKEN], [ACCOUNT_ENDPOINT, ACCOUNT_TOKEN]]);

  f.setSharingAvailable(false);
  const readOnly = await f.call("GET", "/api/admin/v1/knowledge/catalog?source=platform", undefined, listKbs);
  expect(readOnly!.status).toBe(200);
  expect(await readOnly!.json()).toMatchObject({ kbs: [{ kbId: "kb1" }], sharing: { available: false, reason: expect.any(String) } });
  expect(JSON.stringify(await (await f.call("GET", "/api/admin/v1/knowledge/catalog?source=platform", undefined, listKbs))!.json())).not.toContain(PLATFORM_TOKEN);
});

test("catalog honors root endpoint fallback, account permissions, and 503 read failures", async () => {
  const f = await fixture();
  expect((await f.call("GET", `/api/admin/v1/knowledge/catalog?accountId=${f.source}`))!.status).toBe(503);
  expect((await f.call("GET", `/api/admin/v1/knowledge/catalog?accountId=${MISSING_ACCOUNT}`))!.status).toBe(404);
  expect((await f.call("GET", "/api/admin/v1/knowledge/catalog?source=account"))!.status).toBe(400);
  expect((await f.call("GET", "/api/admin/v1/knowledge/catalog?source=unknown"))!.status).toBe(400);

  f.writeAccountEndpoint();
  f.accounts.setUserEnabled(f.source, false);
  let reads = 0;
  const listKbs: KnowledgeCatalogLister = async () => { reads++; return kbList(); };
  expect((await f.call("GET", `/api/admin/v1/knowledge/catalog?source=account&accountId=${f.source}`, undefined, listKbs))!.status).toBe(404);
  expect(reads).toBe(0);

  f.writePlatformSettings("");
  f.writePlatformEndpoint(PLATFORM_ENDPOINT);
  const fallback = await f.call("GET", "/api/admin/v1/knowledge/catalog?source=platform", undefined, listKbs);
  expect(fallback!.status).toBe(200);
  expect(reads).toBe(1);
  const failed = await f.call("GET", "/api/admin/v1/knowledge/catalog?source=platform", undefined, async () => { throw new Error("offline"); });
  expect(failed!.status).toBe(503);
  const failure = await failed!.json();
  expect(failure).toMatchObject({ code: "knowloom_unavailable" });
  expect(failure).not.toHaveProperty("kbs");
});

test("authority mcp_url drift makes sharing unavailable without hiding a readable catalog", async () => {
  const f = await fixture();
  f.writePlatformSettings();
  f.setAuthorityMcpUrl("http://127.0.0.1:4099/mcp/");
  const catalog = await f.call("GET", "/api/admin/v1/knowledge/catalog?source=platform", undefined, async () => kbList());
  expect(catalog!.status).toBe(200);
  expect(await catalog!.json()).toMatchObject({ kbs: [{ kbId: "kb1" }], sharing: { available: false } });
  const put = await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", {
    expectedRevision: 1, label: "Docs", source: { kind: "platform" }, kbIds: ["kb1"], groupIds: [],
  });
  expect(put!.status).toBe(503);
  expect(await put!.json()).toMatchObject({ code: "sharing_unavailable" });
  expect(readProvisionsRoot(f.root).revision).toBe(1);
  expect(f.changed()).toBe(0);
});

test("unavailable issuer allows label-only and narrowing but rejects added KBs, groups, sources and new provisions", async () => {
  const f = await fixture();
  f.writeAccountEndpoint();
  const source = { kind: "account", accountId: f.source } as const;
  const initial = {
    label: "Docs", source, kbIds: ["kb1", "kb2"], groupIds: [f.group.groupId, f.otherGroup.groupId],
  };
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { expectedRevision: 1, ...initial }))!.status).toBe(200);
  f.setSharingAvailable(false);

  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { expectedRevision: 2, ...initial, label: "Renamed" }))!.status).toBe(200);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", {
    expectedRevision: 3, ...initial, label: "Renamed", kbIds: ["kb1"], groupIds: [f.group.groupId],
  }))!.status).toBe(200);
  for (const body of [
    { expectedRevision: 4, ...initial, label: "Renamed", groupIds: [f.group.groupId] },
    { expectedRevision: 4, ...initial, label: "Renamed", kbIds: ["kb1"] },
    { expectedRevision: 4, ...initial, label: "Renamed", kbIds: ["kb1"], groupIds: [f.group.groupId], source: { kind: "platform" } },
    { expectedRevision: 4, ...initial, label: "New" },
  ]) {
    const response = await f.call("PUT", `/api/admin/v1/provisions/knowledge/${body.label === "New" ? "new" : "docs"}`, body);
    expect(response!.status).toBe(503);
    expect(await response!.json()).toMatchObject({ code: "sharing_unavailable" });
  }
  expect(readProvisionsRoot(f.root).revision).toBe(4);
  expect(readProvisionsRoot(f.root).knowledge).toHaveLength(1);
  expect(f.changed()).toBe(3);
});

test("missing source endpoint blocks new authorization but existing label-only and disabled-source narrowing survive", async () => {
  const f = await fixture();
  f.writeAccountEndpoint();
  const source = { kind: "account", accountId: f.source } as const;
  const body = { label: "Docs", source, kbIds: ["kb1", "kb2"], groupIds: [f.group.groupId] };
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { expectedRevision: 1, ...body }))!.status).toBe(200);
  f.removeAccountEndpoint();
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", { expectedRevision: 2, ...body, label: "Still editable" }))!.status).toBe(200);
  const added = await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", {
    expectedRevision: 3, ...body, label: "Still editable", kbIds: ["kb1", "kb2", "kb3"],
  });
  expect(added!.status).toBe(503);
  expect(await added!.json()).toMatchObject({ code: "knowloom_unavailable" });

  f.accounts.setUserEnabled(f.source, false);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/docs", {
    expectedRevision: 3, ...body, label: "Still editable", kbIds: ["kb1"],
  }))!.status).toBe(200);
  expect((await f.call("PUT", "/api/admin/v1/provisions/knowledge/other", { expectedRevision: 4, ...body }))!.status).toBe(404);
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
  expect((await fetch(`${server.origin}/api/admin/v1/knowledge/catalog?accountId=${MISSING_ACCOUNT}`, { headers: bearer })).status).toBe(404);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const session = await accounts.register({ username: "alice", password: "Password-123456" });
  const cookie = { cookie: `voxloom_session=${session.sessionToken}` };
  for (const path of ["/provisions", "/knowledge/catalog?accountId=x"]) {
    expect((await fetch(`${server.origin}/api/admin/v1${path}`, { headers: cookie })).status).toBe(403);
  }
});
