// K1: KnowledgeShare primitive — registry table + migration, service (token issue/revoke), source resolution,
// scope-proxy fencing, owner HTTP API and control tools. KnowLoom's supervise API is a recording fake.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { McpPrincipal } from "../src/control/catalog.ts";
import { executeControlTool } from "../src/control/execute.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA, resolveKnowLoomScopeSources } from "../src/knowledge/endpoint.ts";
import { parseKbRef } from "../src/knowledge/kb-ref.ts";
import { isScopeKbId } from "../src/knowledge/scope-grants.ts";
import { knowledgeSharePrincipal } from "../src/knowledge/knowledge-share-store.ts";
import { KnowledgeShareError, KnowledgeShareService } from "../src/knowledge/knowledge-shares.ts";
import { KnowledgeSharesHttp } from "../src/knowledge/knowledge-shares-http.ts";
import { startKnowloomScopeServer } from "../src/knowledge/knowloom-scope-server.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const ORIGIN = "http://127.0.0.1:9";

async function fixture(upstreamPort = 4010) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-ks-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const owner = (await accounts.register({ username: "owner", password: "Password-123456" })).user.userId;
  const other = (await accounts.register({ username: "other", password: "Password-123456" })).user.userId;
  const writeEndpoint = (port: number) => {
    mkdirSync(join(root, "users", owner, "knowloom"), { recursive: true });
    writeFileSync(join(root, "users", owner, "knowloom", "endpoint.json"), JSON.stringify({
      schema: KNOWLOOM_ENDPOINT_SCHEMA, url: `http://127.0.0.1:${port}/mcp`, token: "OWNER-ROOT-".padEnd(40, "R"),
    }));
  };
  writeEndpoint(upstreamPort);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const calls = { issue: [] as Array<[string, string, string[]]>, revoke: [] as Array<[string, string]> };
  const fake = { issueFails: false, revokeFails: false };
  let counter = 0;
  const service = new KnowledgeShareService({
    registry, paths, credentials,
    supervise: {
      issue: async (account, principal, kbIds) => {
        if (fake.issueFails) return null;
        calls.issue.push([account, principal, [...kbIds]]);
        return `share-token-${++counter}-`.padEnd(48, "t");
      },
      revoke: async (account, principal) => {
        if (fake.revokeFails) return false;
        calls.revoke.push([account, principal]);
        return true;
      },
    },
    listOwnKbs: async () => ["kb1", "kb2"],
  });
  return { root, paths, registry, accounts, owner, other, credentials, calls, fake, service, writeEndpoint };
}

const platform = { kind: "platform" } as const;
const codeOf = async (promise: Promise<unknown>) => {
  try { await promise; return "ok"; } catch (error) { return error instanceof KnowledgeShareError ? error.code : "other"; }
};

test("kb-ref grammar accepts s:<shareId>/<kbId> and keeps the others", () => {
  expect(parseKbRef("s:3f2a-1/kb_a")).toEqual({ sourceId: "s:3f2a-1", kbId: "kb_a" });
  expect(parseKbRef("kb_a")).toEqual({ sourceId: "self", kbId: "kb_a" });
  expect(parseKbRef("p:eng/kb_a")).toEqual({ sourceId: "p:eng", kbId: "kb_a" });
  expect(isScopeKbId("s:abc/kb_a")).toBe(true);
  expect(parseKbRef("s:/kb_a")).toBeNull();
  expect(parseKbRef("x:abc/kb_a")).toBeNull();
  expect(parseKbRef("s:ABC/kb_a")).toBeNull();
});

test("create issues a per-share token for the owner's KBs and keeps it only in the root credential store", async () => {
  const f = await fixture();
  const view = await f.service.create(f.owner, { kbIds: ["kb1", "kb2", "kb1"], audience: platform, label: "  导出  " });
  expect(f.calls.issue).toEqual([[f.owner, knowledgeSharePrincipal(view.shareId), ["kb1", "kb2"]]]);
  expect(knowledgeSharePrincipal(view.shareId)).toBe(`voxloom:share:${view.shareId}`);
  expect(view).toMatchObject({ kbIds: ["kb1", "kb2"], audience: { kind: "platform" }, label: "导出", state: "active", withdrawnAt: null });
  const stored = f.credentials.getKnowledgeShare(view.shareId)!;
  expect(stored).toMatchObject({ ownerAccountId: f.owner, kbIds: ["kb1", "kb2"], audience: { kind: "platform" } });
  const token = stored.token;
  // Never in a view, the registry file, the owner's tenant store, or the redaction-free listing.
  expect(JSON.stringify(view)).not.toContain(token);
  expect(JSON.stringify(f.service.list(f.owner))).not.toContain(token);
  expect(Buffer.from(readFileSync(join(f.root, "registry.db"))).includes(token)).toBe(false);
  expect(CredentialStore.open(join(f.root, "users", f.owner, "credentials.json")).listKnowledgeShares().size).toBe(0);
  expect(f.credentials.secretValues()).toContain(token);
  expect(f.service.list(f.other)).toEqual([]);
});

test("create refuses non-owned, non-self, malformed and oversize lists, disabled owners and unknown groups", async () => {
  const f = await fixture();
  const create = (kbIds: string[], audience: any = platform) => f.service.create(f.owner, { kbIds, audience });
  expect(await codeOf(create(["kb1", "kb_other"]))).toBe("kb_not_owned");
  expect(await codeOf(create(["p:eng/kb1"]))).toBe("kb_not_owned");
  expect(await codeOf(create(["u:mine/kb1"]))).toBe("kb_not_owned");
  expect(await codeOf(create(["s:abc/kb1"]))).toBe("kb_not_owned");
  expect(await codeOf(create(["bad id!"]))).toBe("invalid_request");
  expect(await codeOf(create([]))).toBe("invalid_request");
  expect(await codeOf(create(Array.from({ length: 65 }, (_, i) => `kb${i}`)))).toBe("invalid_request");
  expect(await codeOf(create(["kb1"], { kind: "installation", installationId: "nope" }))).toBe("audience_not_found");
  expect(await codeOf(create(["kb1"], { kind: "everyone" }))).toBe("invalid_request");
  f.fake.issueFails = true;
  expect(await codeOf(create(["kb1"]))).toBe("token_unavailable");
  f.fake.issueFails = false;
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
  f.accounts.setUserEnabled(f.owner, false);
  expect(await codeOf(create(["kb1"]))).toBe("owner_disabled");
  expect(f.calls.issue).toEqual([]);
});

test("source resolution lists active platform shares, scopes installation shares, and drops withdrawn ones", async () => {
  const f = await fixture();
  const share = await f.service.create(f.owner, { kbIds: ["kb1"], audience: platform, label: "导出" });
  const token = f.credentials.getKnowledgeShare(share.shareId)!.token;
  const first = resolveKnowLoomScopeSources(f.paths, f.credentials);
  expect(first.sources.get(`s:${share.shareId}`)).toMatchObject({
    kind: "shared", url: "http://127.0.0.1:4010/mcp/", token, kbIds: ["kb1"], label: "导出",
  });
  expect(token).not.toContain("OWNER-ROOT");
  // An installation-audience share only appears for that installation.
  f.credentials.putKnowledgeShare("inst-share", { ownerAccountId: f.owner, kbIds: ["kb2"], audience: { kind: "installation", installationId: "i-1" }, label: "", token: "g".repeat(40) });
  expect(resolveKnowLoomScopeSources(f.paths, f.credentials).sources.has("s:inst-share")).toBe(false);
  expect(resolveKnowLoomScopeSources(f.paths, f.credentials, { installationId: "i-2" }).sources.has("s:inst-share")).toBe(false);
  expect(resolveKnowLoomScopeSources(f.paths, f.credentials, { installationId: "i-1" }).sources.has("s:inst-share")).toBe(true);
  f.credentials.deleteKnowledgeShare("inst-share");
  // An account tenant (its own store) never resolves shares.
  const tenant = join(f.root, "users", f.owner);
  mkdirSync(tenant, { recursive: true });
  expect(resolveKnowLoomScopeSources(resolvePaths(tenant), CredentialStore.open(join(tenant, "credentials.json"))).sources.size).toBe(0);

  await f.service.withdraw(f.owner, share.shareId);
  const after = resolveKnowLoomScopeSources(f.paths, f.credentials);
  expect(after.sources.has(`s:${share.shareId}`)).toBe(false);
  expect(after.version).not.toBe(first.version);
});

test("withdraw deletes the token and the credential, only for the owner, and retries a failed token delete on reconcile", async () => {
  const f = await fixture();
  const share = await f.service.create(f.owner, { kbIds: ["kb1"], audience: platform });
  expect(await f.service.withdraw(f.other, share.shareId)).toBeNull();
  expect(await f.service.withdraw(f.owner, "missing")).toBeNull();
  f.fake.revokeFails = true;
  const withdrawn = await f.service.withdraw(f.owner, share.shareId);
  expect(withdrawn).toMatchObject({ state: "withdrawn" });
  expect(withdrawn!.withdrawnAt).not.toBeNull();
  expect(f.credentials.getKnowledgeShare(share.shareId)).toBeNull(); // access is gone even while the token delete is pending
  expect(f.registry.knowledgeShares().listPendingTokenRevocations().map((s) => s.shareId)).toEqual([share.shareId]);
  f.fake.revokeFails = false;
  await f.service.reconcile();
  expect(f.calls.revoke).toEqual([[f.owner, knowledgeSharePrincipal(share.shareId)]]);
  expect(f.registry.knowledgeShares().listPendingTokenRevocations()).toEqual([]);
  // Idempotent: withdrawing again does not call the source again.
  await f.service.withdraw(f.owner, share.shareId);
  expect(f.calls.revoke).toHaveLength(1);
});

test("reconcile withdraws shares of a disabled owner and drops orphan credentials", async () => {
  const f = await fixture();
  const share = await f.service.create(f.owner, { kbIds: ["kb1"], audience: platform });
  f.credentials.putKnowledgeShare("orphan", { ownerAccountId: f.owner, kbIds: ["kb1"], audience: platform, label: "", token: "o".repeat(40) });
  f.accounts.setUserEnabled(f.owner, false);
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(share.shareId)?.state).toBe("withdrawn");
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
  expect(f.calls.revoke).toEqual([[f.owner, knowledgeSharePrincipal(share.shareId)]]);
  expect(resolveKnowLoomScopeSources(f.paths, f.credentials).sources.size).toBe(0);
});

test("store lists active shares by audience", async () => {
  const f = await fixture();
  const store = f.registry.knowledgeShares();
  const base = { ownerAccountId: f.owner, kbIds: ["kb1"], label: "", now: 1 };
  store.create({ ...base, shareId: "a", audience: platform });
  store.create({ ...base, shareId: "b", audience: { kind: "installation", installationId: "i-1" } });
  store.create({ ...base, shareId: "c", audience: platform });
  store.withdraw("c", 2);
  expect(store.listActiveByAudience().map((s) => s.shareId)).toEqual(["a"]);
  expect(store.listActiveByAudience("i-1").map((s) => s.shareId)).toEqual(["a", "b"]);
  expect(store.listActiveByAudience("i-2").map((s) => s.shareId)).toEqual(["a"]);
  expect(store.listByOwner(f.owner).map((s) => s.shareId).sort()).toEqual(["a", "b", "c"]);
  expect(store.get("zzz")).toBeNull();
});

test("registry v84 upgrades to v85 and creates knowledge_shares", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-ks-migrate-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.db");
  Registry.open(path).close();
  const previous = new Database(path);
  try {
    previous.exec("DROP TABLE knowledge_shares");
    previous.exec("UPDATE schema_meta SET version=84 WHERE singleton=1");
  } finally { previous.close(); }
  const upgraded = Registry.open(path);
  cleanups.push(() => upgraded.close());
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(upgraded.knowledgeShares().listActive()).toEqual([]);
  upgraded.knowledgeShares().create({ shareId: "x", ownerAccountId: "o", kbIds: ["kb"], audience: platform, label: "", now: 1 });
  expect(upgraded.knowledgeShares().get("x")?.state).toBe("active");
});

test("scope proxy serves an s: ref while the share is active and refuses it after withdraw", async () => {
  const record = (id: string) => ({ kb_id: id, name: id, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null });
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { id: string; params: { name: string } };
    seen.push(req.headers.get("authorization") ?? "");
    const text = body.params.name === "list_kbs"
      ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [record("kb1"), record("kb_private")] })
      : "answer-from-shared-kb";
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
  } });
  cleanups.push(() => upstream.stop(true));
  const f = await fixture(upstream.port!);
  const share = await f.service.create(f.owner, { kbIds: ["kb1"], audience: platform });
  const ref = `s:${share.shareId}/kb1`;
  const token = f.credentials.getKnowledgeShare(share.shareId)!.token;
  const proxy = await startKnowloomScopeServer({
    root: join(f.root, "scope"),
    sources: () => resolveKnowLoomScopeSources(f.paths, f.credentials),
    resolveScope: (grant) => grant.kbIds,
  });
  cleanups.push(() => proxy.close());
  const issued = proxy.issueScope({ scopeId: "scope-1", agentId: "agent-1", revision: 1, kbIds: [ref, `s:${share.shareId}/kb_private`] });
  const call = async (name: string, args: unknown) => {
    const response = await fetch(proxy.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return await response.json() as { result?: { content: Array<{ text: string }> }; error?: unknown };
  };
  const ok = await call("query", { question: "q", kb: ref });
  expect(ok.result?.content[0]?.text).toBe("answer-from-shared-kb");
  expect(seen.every((value) => value === `Bearer ${token}`)).toBe(true);
  // The share's allowlist, not the owner's catalog, bounds what is reachable.
  expect((await call("query", { question: "q", kb: `s:${share.shareId}/kb_private` })).error).toBeDefined();
  const listed = await call("list_kbs", {});
  expect(listed.result?.content[0]?.text).toContain(ref);
  expect(listed.result?.content[0]?.text).not.toContain("kb_private");

  await f.service.withdraw(f.owner, share.shareId);
  const denied = await call("query", { question: "q", kb: ref });
  expect(denied.error).toBeDefined();
  expect(denied.result).toBeUndefined();
});

test("owner API: cookie session, origin check, list, create, withdraw", async () => {
  const f = await fixture();
  const users = new Map([["cookie-owner", f.accounts.getUser(f.owner)!], ["cookie-other", f.accounts.getUser(f.other)!]]);
  const http = new KnowledgeSharesHttp({
    auth: { user: (request) => users.get(request.headers.get("cookie") ?? "") ?? null },
    service: f.service, origin: ORIGIN,
  });
  const send = (method: string, path: string, init: { cookie?: string; origin?: string | null; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (init.cookie !== undefined) headers.cookie = init.cookie;
    if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    return http.handle(new Request(`${ORIGIN}${path}`, { method, headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) }));
  };
  expect(await send("GET", "/api/auth/v1/other")).toBeNull();
  expect((await send("GET", "/api/auth/v1/knowledge-shares"))!.status).toBe(401);
  expect((await send("POST", "/api/auth/v1/knowledge-shares", { cookie: "cookie-owner", origin: "http://evil", body: { kbIds: ["kb1"], audience: platform } }))!.status).toBe(403);
  expect((await send("POST", "/api/auth/v1/knowledge-shares", { cookie: "cookie-owner", body: { kbIds: "kb1", audience: platform } }))!.status).toBe(400);
  expect((await send("POST", "/api/auth/v1/knowledge-shares", { cookie: "cookie-owner", body: { kbIds: ["p:x/kb1"], audience: platform } }))!.status).toBe(400);
  const created = await send("POST", "/api/auth/v1/knowledge-shares", { cookie: "cookie-owner", body: { kbIds: ["kb1"], audience: platform, label: "L" } });
  expect(created!.status).toBe(201);
  const { share } = await created!.json() as { share: { shareId: string } };
  const listed = await (await send("GET", "/api/auth/v1/knowledge-shares", { cookie: "cookie-owner" }))!.json() as { shares: Array<{ shareId: string; state: string }> };
  expect(listed.shares.map((s) => s.shareId)).toEqual([share.shareId]);
  expect(JSON.stringify(listed)).not.toContain(f.credentials.getKnowledgeShare(share.shareId)!.token);
  expect(((await (await send("GET", "/api/auth/v1/knowledge-shares", { cookie: "cookie-other" }))!.json()) as { shares: unknown[] }).shares).toEqual([]);
  const path = `/api/auth/v1/knowledge-shares/${share.shareId}/withdraw`;
  expect((await send("POST", path, { cookie: "cookie-owner", origin: null }))!.status).toBe(403);
  expect((await send("POST", path, { cookie: "cookie-other" }))!.status).toBe(404);
  const withdrawn = await send("POST", path, { cookie: "cookie-owner" });
  expect(withdrawn!.status).toBe(200);
  expect(((await withdrawn!.json()) as { share: { state: string } }).share.state).toBe("withdrawn");
});

test("control tools list and withdraw the principal's own shares", async () => {
  const f = await fixture();
  const share = await f.service.create(f.owner, { kbIds: ["kb1"], audience: platform });
  const principal: McpPrincipal = { userId: f.owner, displayName: "owner" };
  const context = (who: McpPrincipal, withShares = true) => ({
    principal: who, service: {} as never, agents: {} as never,
    ...(withShares ? { knowledgeShares: { list: (id: string) => f.service.list(id), withdraw: (id: string, shareId: string) => f.service.withdraw(id, shareId) } } : {}),
  });
  const payload = (outcome: Awaited<ReturnType<typeof executeControlTool>>) => outcome.payload as Record<string, any>;
  const listed = payload(await executeControlTool("list_knowledge_shares", {}, context(principal)));
  expect(listed.shares.map((s: any) => s.shareId)).toEqual([share.shareId]);
  expect(JSON.stringify(listed)).not.toContain(f.credentials.getKnowledgeShare(share.shareId)!.token);
  expect(payload(await executeControlTool("list_knowledge_shares", {}, context(principal, false))).code).toBe("unavailable");
  const usage: McpPrincipal = { ...principal, preset: "usage" };
  expect(payload(await executeControlTool("withdraw_knowledge_share", { shareId: share.shareId }, context(usage))).code).toBe("scope_required");
  expect(payload(await executeControlTool("withdraw_knowledge_share", { shareId: share.shareId }, context({ userId: f.other, displayName: "o" }))).code).toBe("not_found");
  expect(payload(await executeControlTool("withdraw_knowledge_share", { shareId: share.shareId }, context(principal))).share.state).toBe("withdrawn");
});

test("deleted owner KB is removed from mixed shares without revoking other grants", async () => {
  const f = await fixture();
  const mixed = await f.service.create(f.owner, { kbIds: ["kb1", "kb2"], audience: platform });
  const sole = await f.service.create(f.owner, { kbIds: ["kb1"], audience: platform });
  const foreign = await f.service.create(f.other, { kbIds: ["kb1"], audience: platform });
  await f.service.removeDeletedKb(f.owner, "kb1");
  expect(f.registry.knowledgeShares().get(mixed.shareId)?.kbIds).toEqual(["kb2"]);
  expect(f.credentials.getKnowledgeShare(mixed.shareId)?.kbIds).toEqual(["kb2"]);
  expect(f.registry.knowledgeShares().get(sole.shareId)?.state).toBe("withdrawn");
  expect(f.credentials.getKnowledgeShare(sole.shareId)).toBeNull();
  expect(f.registry.knowledgeShares().get(foreign.shareId)?.state).toBe("active");
  await f.service.removeDeletedKb(f.owner, "kb1");
  expect(f.registry.knowledgeShares().get(mixed.shareId)?.kbIds).toEqual(["kb2"]);
});

test("deleted KB cleanup converges a partially narrowed grant credential on retry", async () => {
  const f = await fixture();
  const share = await f.service.create(f.owner, { kbIds: ["kb1", "kb2"], audience: platform });
  f.registry.knowledgeShares().removeKb(f.owner, share.shareId, "kb1");
  await f.service.removeDeletedKb(f.owner, "kb1");
  expect(f.credentials.getKnowledgeShare(share.shareId)?.kbIds).toEqual(["kb2"]);
});
