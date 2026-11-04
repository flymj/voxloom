// K2: knowledge in capability sharing — request (always pending) -> owner confirm creates an installation-audience
// KnowledgeShare -> the group's runs get the `s:` refs (scope coordinator + scope server, installationId from the run record)
// -> decline / withdraw / owner-disabled / operator removal all end with entry and share gone. KnowLoom is a recording fake.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CapabilityShares } from "../src/accounts/capability-shares.ts";
import type { AccountUser } from "../src/accounts/store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { InstallationShareSource } from "../src/domain.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA, resolveKnowLoomScopeSources } from "../src/knowledge/endpoint.ts";
import { describeBoundKnowloomKbs } from "../src/knowledge/kb-briefs.ts";
import { answerFromBoundKnowloomKbs } from "../src/knowledge/kb-answers.ts";
import { KnowledgeShareService } from "../src/knowledge/knowledge-shares.ts";
import { startKnowloomScopeServer } from "../src/knowledge/knowloom-scope-server.ts";
import { startup } from "../src/knowledge/run-knowledge-scope.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { installationKnowledgeRefs, parseShareSource, pendingShareItems, shareKnowledgeOf } from "../src/share-source.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const ORIGIN = "http://127.0.0.1:9";
const record = (id: string) => ({ kb_id: id, name: id, document_count: 1, state: "ready", queryable: true, reason_codes: [], active_job_id: null });

async function fixture() {
  const seen: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { id?: number | string; method: string; params?: { name: string } };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result }, { headers: { "mcp-session-id": "session" } });
    if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "knowloom", version: "1" } });
    if (body.id === undefined) return new Response(null, { status: 202 });
    seen.push(req.headers.get("authorization") ?? "");
    const text = body.params?.name === "list_kbs"
      ? JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: [record("kb1"), record("kb2")] })
      : "answer-from-lent-kb";
    return reply({ content: [{ type: "text", text }] });
  } });
  cleanups.push(() => upstream.stop(true));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-k2-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const owner = (await accounts.register({ username: "owner", password: "Password-123456" })).user.userId;
  const stranger = (await accounts.register({ username: "stranger", password: "Password-123456" })).user.userId;
  mkdirSync(join(root, "users", owner, "knowloom"), { recursive: true });
  writeFileSync(join(root, "users", owner, "knowloom", "endpoint.json"), JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA, url: `http://127.0.0.1:${upstream.port}/mcp`, token: "OWNER-ROOT-".padEnd(40, "R"),
  }));
  const credentials = CredentialStore.open(paths.credentialsFile);
  const clock = { now: Date.now() };
  const revoked: string[] = [];
  let counter = 0;
  const service = new KnowledgeShareService({
    registry, paths, credentials, now: () => clock.now,
    supervise: { issue: async () => `share-token-${++counter}-`.padEnd(48, "t"), revoke: async (_a, principal) => { revoked.push(principal); return true; } },
    listOwnKbs: async () => ["kb1", "kb2"],
  });
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const bind = (conversationId: string, name: string) => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: "group", displayName: name, seenAt: 1 });
    return registry.bindGroup("c1", conversationId, agent.agentId, null);
  };
  const group = bind("g1", "产品群");
  const other = bind("g2", "别的群");
  const users = new Map<string, AccountUser>([[owner, accounts.getUser(owner)!], [stranger, accounts.getUser(stranger)!]]);
  const shares = new CapabilityShares({
    registry, origin: ORIGIN, knowledgeShares: service,
    auth: { user: (request) => { const id = request.headers.get("x-test-user"); return id === null ? null : users.get(id) ?? null; } },
  });
  const call = (method: string, path: string, as: string, body?: unknown) => shares.handle(new Request(`${ORIGIN}${path}`, {
    method, headers: { "x-test-user": as, origin: ORIGIN, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  /** The operator asks for KBs of `owner` for `installationId` (the single shareSource writer). */
  const request = (installationId: string, kbIds: string[] | null, extra: Partial<InstallationShareSource> = {}) => {
    const current = registry.getInstallation(installationId)!;
    const input: InstallationShareSource = {
      accountId: owner, plugins: [], mcp: [], confirmations: [],
      ...(kbIds === null ? {} : { knowledge: [...shareKnowledgeOf(current.shareSource), { kbIds, requestedAt: 1 }] }), ...extra,
    };
    // The operator is also the platform owner here: knowledge must still wait for the KB owner.
    return registry.setInstallationShareSource(installationId, input, current.revision, { actor: { kind: "operator", id: "op" }, platformOwnerAccountId: owner });
  };
  const confirm = (installationId: string, kbs: string[], as = owner) =>
    call("POST", `/api/auth/v1/capability-shares/${installationId}/confirm`, as, { items: kbs.map((kb) => ({ item: `knowledge:${kb}`, level: "read" })), acknowledged: [] });
  return { root, paths, registry, accounts, owner, stranger, credentials, clock, revoked, service, shares, call, request, confirm, group, other, agent, upstream, seen };
}

test("legacy shareSource JSON without knowledge parses to none; malformed knowledge entries are dropped", () => {
  const legacy = JSON.stringify({ accountId: "a1", plugins: [], mcp: [], confirmations: [] });
  const parsed = parseShareSource(legacy)!;
  expect(shareKnowledgeOf(parsed)).toEqual([]);
  expect(pendingShareItems(parsed)).toEqual([]);
  expect(installationKnowledgeRefs(parsed)).toEqual([]);
  const mixed = parseShareSource(JSON.stringify({ accountId: "a1", plugins: [], mcp: [], confirmations: [], knowledge: [
    { kbIds: ["kb1"], requestedAt: 5 }, { kbIds: ["kb2"], requestedAt: 6, shareId: "sh-1", confirmedAt: 7 }, { kbIds: [], requestedAt: 1 }, { kbIds: ["x"] }, "junk",
  ] }))!;
  expect(shareKnowledgeOf(mixed)).toEqual([{ kbIds: ["kb1"], requestedAt: 5 }, { kbIds: ["kb2"], requestedAt: 6, shareId: "sh-1", confirmedAt: 7 }]);
  expect(pendingShareItems(mixed)).toEqual([{ item: "knowledge:kb1", level: "read", confirmedLevel: "read", kbId: "kb1" }]);
  expect(installationKnowledgeRefs(mixed)).toEqual(["s:sh-1/kb2"]);
});

test("a request is only ever pending, even when the operator is the source account's owner; the owner sees it", async () => {
  const f = await fixture();
  const requested = f.request(f.group.installationId, ["kb1", "bad id!", "kb2"]);
  // Non-bare ids are dropped; nothing is confirmed by the writer.
  expect(shareKnowledgeOf(requested.shareSource)).toEqual([{ kbIds: ["kb1", "kb2"], requestedAt: expect.any(Number) }]);
  expect(pendingShareItems(requested.shareSource).map((p) => p.item)).toEqual(["knowledge:kb1", "knowledge:kb2"]);
  expect(installationKnowledgeRefs(requested.shareSource)).toEqual([]);
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
  // A caller cannot smuggle in a confirmation: an unknown shareId is dropped, the typed request stays pending.
  const forged = f.request(f.group.installationId, null, { knowledge: [{ kbIds: ["kb1"], requestedAt: 1, shareId: "forged", confirmedAt: 2 }, { kbIds: ["kb1", "kb2"], requestedAt: 9 }] });
  expect(shareKnowledgeOf(forged.shareSource).map((entry) => entry.shareId)).toEqual([undefined]);
  // The host's own scope has no account to ask.
  const hostScope = f.request(f.other.installationId, ["kb1"], { accountId: null });
  expect(shareKnowledgeOf(hostScope.shareSource)).toEqual([]);

  const listed = await (await f.call("GET", "/api/auth/v1/capability-shares", f.owner))!.json() as { shares: any[] };
  const view = listed.shares.find((s) => s.installationId === f.group.installationId);
  expect(view.knowledge).toEqual([{ kbIds: ["kb1", "kb2"], shareId: null, requestedAt: expect.any(Number), confirmedAt: null }]);
  expect(view.pending.map((p: any) => p.item)).toEqual(["knowledge:kb1", "knowledge:kb2"]);
  expect((await (await f.call("GET", "/api/auth/v1/capability-shares", f.stranger))!.json() as { shares: unknown[] }).shares).toEqual([]);
});

test("confirm creates an installation-audience share labelled with the group and records shareId; only the KB owner can", async () => {
  const f = await fixture();
  f.request(f.group.installationId, ["kb1", "kb2"]);
  expect((await f.confirm(f.group.installationId, ["kb1"], f.stranger))!.status).toBe(404);
  expect(f.service.list(f.owner)).toEqual([]);
  // Knowledge is read-only: a write level is refused, and so is a KB nobody asked for.
  const bad = await f.call("POST", `/api/auth/v1/capability-shares/${f.group.installationId}/confirm`, f.owner, { items: [{ item: "knowledge:kb1", level: "write" }], acknowledged: ["share_write"] });
  expect(bad!.status).toBe(400);
  expect((await f.confirm(f.group.installationId, ["kb3"]))!.status).toBe(409);

  expect((await f.confirm(f.group.installationId, ["kb1"]))!.status).toBe(204);
  const [share] = f.service.list(f.owner);
  expect(share).toMatchObject({ kbIds: ["kb1"], audience: { kind: "installation", installationId: f.group.installationId }, audienceLabel: "产品群", label: "产品群", state: "active" });
  const source = f.registry.getInstallation(f.group.installationId)!.shareSource!;
  expect(shareKnowledgeOf(source)).toEqual([
    { kbIds: ["kb2"], requestedAt: expect.any(Number) },
    { kbIds: ["kb1"], requestedAt: expect.any(Number), shareId: share!.shareId, confirmedAt: expect.any(Number) },
  ]);
  expect(installationKnowledgeRefs(source)).toEqual([`s:${share!.shareId}/kb1`]);
  expect(pendingShareItems(source).map((p) => p.item)).toEqual(["knowledge:kb2"]);
  // The token never reaches a view.
  const token = f.credentials.getKnowledgeShare(share!.shareId)!.token;
  const listed = JSON.stringify(await (await f.call("GET", "/api/auth/v1/capability-shares", f.owner))!.json());
  expect(listed).not.toContain(token);
  // Re-saving the request through the writer keeps the confirmed entry only when it is echoed back.
  const resaved = f.request(f.group.installationId, null, { knowledge: [{ kbIds: ["kb1"], requestedAt: 0, shareId: share!.shareId }, { kbIds: ["kb2"], requestedAt: 0 }] });
  expect(installationKnowledgeRefs(resaved.shareSource)).toEqual([`s:${share!.shareId}/kb1`]);
  // A KB the owner does not have is rejected by K1 and the request stays pending.
  f.request(f.group.installationId, ["kb_missing"]);
  expect((await f.confirm(f.group.installationId, ["kb_missing"]))!.status).toBe(400);
  expect(pendingShareItems(f.registry.getInstallation(f.group.installationId)!.shareSource).map((p) => p.item)).toContain("knowledge:kb_missing");
  expect(f.service.list(f.owner)).toHaveLength(1);
});

test("decline removes the pending request and creates no share", async () => {
  const f = await fixture();
  f.request(f.group.installationId, ["kb1", "kb2"]);
  const response = await f.call("POST", `/api/auth/v1/capability-shares/${f.group.installationId}/decline`, f.owner, { items: [{ item: "knowledge:kb1" }] });
  expect(response!.status).toBe(204);
  const source = f.registry.getInstallation(f.group.installationId)!.shareSource!;
  expect(shareKnowledgeOf(source)).toEqual([{ kbIds: ["kb2"], requestedAt: expect.any(Number) }]);
  expect(f.service.list(f.owner)).toEqual([]);
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
});

async function confirmed(f: Awaited<ReturnType<typeof fixture>>, installationId = f.group.installationId) {
  f.request(installationId, ["kb1"]);
  expect((await f.confirm(installationId, ["kb1"]))!.status).toBe(204);
  const [share] = f.service.list(f.owner).filter((s) => s.audience.kind === "installation" && s.audience.installationId === installationId);
  return share!;
}

test("withdraw from the capability-shares page clears the entries and withdraws the share", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  expect((await f.call("POST", `/api/auth/v1/capability-shares/${f.group.installationId}/withdraw`, f.owner))!.status).toBe(204);
  expect(f.registry.getInstallation(f.group.installationId)!.shareSource).toBeNull();
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(share.shareId)!.state).toBe("withdrawn");
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
  expect(f.revoked).toEqual([`voxloom:share:${share.shareId}`]);
});

test("withdrawing the share itself (withdraw_knowledge_share path) removes the entry in the same call", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  f.request(f.group.installationId, ["kb2"]);
  await f.service.withdraw(f.owner, share.shareId);
  const source = f.registry.getInstallation(f.group.installationId)!.shareSource!;
  expect(installationKnowledgeRefs(source)).toEqual([]);
  // Only the pending request is left; it can be confirmed again, creating a fresh share.
  expect(shareKnowledgeOf(source)).toEqual([{ kbIds: ["kb2"], requestedAt: expect.any(Number) }]);
  expect(resolveKnowLoomScopeSources(f.paths, f.credentials, { installationId: f.group.installationId }).sources.has(`s:${share.shareId}`)).toBe(false);
});

test("owner disabled: reconcile withdraws the share and clears the entry", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  f.accounts.setUserEnabled(f.owner, false);
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(share.shareId)!.state).toBe("withdrawn");
  expect(installationKnowledgeRefs(f.registry.getInstallation(f.group.installationId)!.shareSource)).toEqual([]);
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
});

test("the operator removing a confirmed entry (or the source) leaves no live share after the grace window", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  // Echoing nothing back removes the entry at once.
  f.request(f.group.installationId, null, { knowledge: [] });
  expect(installationKnowledgeRefs(f.registry.getInstallation(f.group.installationId)!.shareSource)).toEqual([]);
  // The share is no longer referenced; a fresh one is spared, an old one is withdrawn on the next reconcile.
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(share.shareId)!.state).toBe("active");
  f.clock.now += 11 * 60 * 1000;
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(share.shareId)!.state).toBe("withdrawn");
});

test("run scope: the group's own installation gets the s: refs; the source resolves only for it; withdraw cuts the next call", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  const ref = `s:${share.shareId}/kb1`;
  const token = f.credentials.getKnowledgeShare(share.shareId)!.token;
  let privateServer: { id: string; config: Record<string, any> } | undefined;
  const adapter = {
    async upsert(id: string, config: Record<string, unknown>) { privateServer = { id, config }; },
    async inventory() {
      const servers = privateServer === undefined ? [] : [{ id: privateServer.id, enabled: true, run_scoped: true, status: "connected", available: true }];
      return { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers, complete: true, total: servers.length };
    },
  };
  const coordinator = await startup({
    root: join(f.root, "scope"), registry: f.registry,
    sources: () => resolveKnowLoomScopeSources(f.paths, f.credentials, { allInstallationShares: true }),
  });
  cleanups.push(() => coordinator.close());
  const identity = { executor: "runtime" as const, sessionScopeId: `${f.group.installationId}:foreground`, agentId: f.agent.agentId, revision: f.agent.revision, installationId: f.group.installationId };
  const prepared = await coordinator.prepare({ ...identity, correlationId: "run-1", requestedKbIds: [ref], webAccessEnabled: false }, adapter);
  expect(prepared.kbIds).toEqual([ref]);
  const call = async (name: string, args: unknown) => {
    const response = await fetch(String(privateServer!.config.url), { method: "POST", headers: { "content-type": "application/json", authorization: String(privateServer!.config.headers.Authorization) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return await response.json() as { result?: { content: Array<{ text: string }> }; error?: unknown };
  };
  expect((await call("query", { question: "q", kb: ref })).result?.content[0]?.text).toBe("answer-from-lent-kb");
  expect(f.seen.at(-1)).toBe(`Bearer ${token}`);
  // The share's allowlist (kb1 only) bounds reach, even though the owner's catalog also has kb2.
  expect((await call("query", { question: "q", kb: `s:${share.shareId}/kb2` })).error).toBeDefined();

  // Another group's run cannot be granted the ref: authority is the installation record, not the request.
  const otherPrepared = await coordinator.prepare({ ...identity, sessionScopeId: `${f.other.installationId}:foreground`, installationId: f.other.installationId, correlationId: "run-2", requestedKbIds: [ref], webAccessEnabled: false }, adapter);
  expect(otherPrepared.kbIds).toEqual([]);

  await f.service.withdraw(f.owner, share.shareId);
  expect((await call("query", { question: "q", kb: ref })).error).toBeDefined();
});

test("scope server admits an installation share only to a grant of that installation", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  const ref = `s:${share.shareId}/kb1`;
  const proxy = await startKnowloomScopeServer({
    root: join(f.root, "scope-direct"),
    sources: () => resolveKnowLoomScopeSources(f.paths, f.credentials, { allInstallationShares: true }),
    resolveScope: (grant) => grant.kbIds,
  });
  cleanups.push(() => proxy.close());
  const probe = async (installationId: string | undefined, scopeId: string) => {
    const issued = proxy.issueScope({ scopeId, agentId: "a", revision: 1, kbIds: [ref], ...(installationId === undefined ? {} : { installationId }) });
    const response = await fetch(proxy.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${issued.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query", arguments: { question: "q", kb: ref } } }) });
    return await response.json() as { result?: unknown; error?: unknown };
  };
  expect((await probe(f.group.installationId, "s-ok")).result).toBeDefined();
  expect((await probe(f.other.installationId, "s-other")).error).toBeDefined();
  expect((await probe(undefined, "s-none")).error).toBeDefined();
});

test("QA lane resolution (briefs and answers) sees the lent KB only with the group's installationId", async () => {
  const f = await fixture();
  const share = await confirmed(f);
  const ref = `s:${share.shareId}/kb1`;
  const ctx = { paths: f.paths, credentials: f.credentials };
  const without = await answerFromBoundKnowloomKbs(ctx, [ref], "什么是 kb1？");
  expect(without).toEqual({ answers: [], failed: [], unresolved: [ref] });
  const wrong = await answerFromBoundKnowloomKbs(ctx, [ref], "什么是 kb1？", { installationId: f.other.installationId });
  expect(wrong.unresolved).toEqual([ref]);
  const withInstallation = await answerFromBoundKnowloomKbs(ctx, [ref], "什么是 kb1？", { installationId: f.group.installationId });
  expect(withInstallation.answers).toEqual([{ ref, text: "answer-from-lent-kb" }]);
  expect(await describeBoundKnowloomKbs(ctx, [ref])).toEqual([]);
  expect((await describeBoundKnowloomKbs(ctx, [ref], { installationId: f.group.installationId })).map((brief) => brief.ref)).toEqual([ref]);
});
