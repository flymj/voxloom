// K2: knowledge in capability sharing — the operator grants an account's KBs to a group and the grant is effective at once (one
// installation-audience KnowledgeShare per grant, so a group may read KBs of several accounts) -> the group's runs get the `s:` refs
// (scope coordinator + scope server, installationId from the run record) -> withdraw / owner-disabled / operator removal all end with
// entry and share gone. KnowLoom is a recording fake.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CapabilityShares } from "../src/accounts/capability-shares.ts";
import type { AccountUser } from "../src/accounts/store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { InstallationShareSource, InstallationSharedKnowledge } from "../src/domain.ts";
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
  /**
   * The single shareSource writer, as the operator calls it: `knowledge` undefined keeps the stored grants (the writer echoes them, as
   * `AdminService` does), a list replaces them.
   */
  const rewrite = (installationId: string, knowledge: InstallationSharedKnowledge[] | undefined, extra: Partial<InstallationShareSource> = {}) => {
    const current = registry.getInstallation(installationId)!;
    const sourceAccountId = extra.accountId !== undefined ? extra.accountId : (current.shareSourceAccountId ?? owner);
    return registry.setInstallationShareSource(installationId, {
      accountId: sourceAccountId, plugins: [], mcp: [], confirmations: [],
      knowledge: knowledge === undefined ? shareKnowledgeOf(current.shareSource) : knowledge, ...extra,
    }, current.revision, { actor: { kind: "operator", id: "op" }, platformOwnerAccountId: owner });
  };
  /**
   * The operator's grant (`AdminService` does exactly this): the installation-audience share and its token are created first, then the
   * entry naming it is written. Nothing waits for the KB owner.
   */
  const grant = async (installationId: string, kbIds: string[], ownerAccountId = owner) => {
    const current = registry.getInstallation(installationId)!;
    const label = registry.getDiscovered(current.connectionId, current.conversationId)?.displayName ?? current.conversationId;
    const share = await service.create(ownerAccountId, { kbIds, audience: { kind: "installation", installationId }, label });
    const entry: InstallationSharedKnowledge = { accountId: ownerAccountId, kbIds, shareId: share.shareId, confirmedAt: share.createdAt };
    const installation = rewrite(installationId, [...shareKnowledgeOf(current.shareSource), entry]);
    // The writer stamps `confirmedAt` itself (a caller cannot set it), so compare against what was stored rather than the input.
    const stored = shareKnowledgeOf(installation.shareSource).find((item) => item.shareId === share.shareId) ?? entry;
    return { share, entry: stored, installation };
  };
  return { root, paths, registry, accounts, owner, stranger, credentials, clock, revoked, service, shares, call, rewrite, grant, group, other, agent, upstream, seen };
}

test("legacy shareSource JSON without knowledge parses to none; a grant without a share is not an entry", () => {
  const legacy = JSON.stringify({ accountId: "a1", plugins: [], mcp: [], confirmations: [] });
  const parsed = parseShareSource(legacy)!;
  expect(shareKnowledgeOf(parsed)).toEqual([]);
  expect(pendingShareItems(parsed)).toEqual([]);
  expect(installationKnowledgeRefs(parsed)).toEqual([]);
  // A pending request of the older shape never took effect, so it is not an entry; a grant written before entries carried their owner
  // falls back to the shareSource account; malformed rows are dropped.
  const mixed = parseShareSource(JSON.stringify({ accountId: "a1", plugins: [], mcp: [], confirmations: [], knowledge: [
    { kbIds: ["kb1"], requestedAt: 5 }, { kbIds: ["kb2"], requestedAt: 6, shareId: "sh-1", confirmedAt: 7 },
    { accountId: "a2", kbIds: ["kb3"], shareId: "sh-2", confirmedAt: 8 }, { kbIds: [], shareId: "sh-3", confirmedAt: 9 }, { kbIds: ["x"] }, "junk",
  ] }))!;
  expect(shareKnowledgeOf(mixed)).toEqual([
    { accountId: "a1", kbIds: ["kb2"], shareId: "sh-1", confirmedAt: 7 },
    { accountId: "a2", kbIds: ["kb3"], shareId: "sh-2", confirmedAt: 8 },
  ]);
  expect(pendingShareItems(mixed)).toEqual([]);
  expect(installationKnowledgeRefs(mixed)).toEqual(["s:sh-1/kb2", "s:sh-2/kb3"]);
});

test("a grant is effective at once: the share, its token and the s: refs exist on the same save", async () => {
  const f = await fixture();
  const { share, entry, installation } = await f.grant(f.group.installationId, ["kb1", "kb2"]);
  const source = installation.shareSource!;
  expect(shareKnowledgeOf(source)).toEqual([entry]);
  expect(installationKnowledgeRefs(source)).toEqual([`s:${share.shareId}/kb1`, `s:${share.shareId}/kb2`]);
  expect(pendingShareItems(source)).toEqual([]);
  expect(f.registry.knowledgeShares().get(share.shareId)).toMatchObject({ state: "active", audience: { kind: "installation", installationId: f.group.installationId }, label: "产品群", ownerAccountId: f.owner });
  expect(f.credentials.getKnowledgeShare(share.shareId)!.token).toStartWith("share-token-");
  // The owner sees what the group reads; the token never reaches a view; another account sees nothing.
  const listed = await (await f.call("GET", "/api/auth/v1/capability-shares", f.owner))!.json() as { shares: any[] };
  const view = listed.shares.find((s) => s.installationId === f.group.installationId);
  expect(view.knowledge).toEqual([{ accountId: f.owner, kbIds: ["kb1", "kb2"], shareId: share.shareId, confirmedAt: entry.confirmedAt }]);
  expect(view.pending).toEqual([]);
  expect(JSON.stringify(listed)).not.toContain(f.credentials.getKnowledgeShare(share.shareId)!.token);
  expect((await (await f.call("GET", "/api/auth/v1/capability-shares", f.stranger))!.json() as { shares: unknown[] }).shares).toEqual([]);
});

test("several accounts, several grants: each entry carries its own owner and share, and one never displaces another", async () => {
  const f = await fixture();
  const first = await f.grant(f.group.installationId, ["kb1"]);
  const second = await f.grant(f.group.installationId, ["kb2"], f.stranger);
  const third = await f.grant(f.group.installationId, ["kb1", "kb2"]);
  const source = f.registry.getInstallation(f.group.installationId)!.shareSource!;
  // The plugin/MCP source account stays `owner`, yet the stranger's grant lives alongside and survives a source re-save.
  expect(source.accountId).toBe(f.owner);
  expect(shareKnowledgeOf(source)).toEqual([first.entry, second.entry, third.entry]);
  expect(new Set(shareKnowledgeOf(source).map((entry) => entry.accountId))).toEqual(new Set([f.owner, f.stranger]));
  expect(installationKnowledgeRefs(source)).toHaveLength(4);
  const resaved = f.rewrite(f.group.installationId, undefined);
  expect(shareKnowledgeOf(resaved.shareSource)).toEqual([first.entry, second.entry, third.entry]);
  // Leaving one out removes only that one.
  const trimmed = f.rewrite(f.group.installationId, [first.entry, third.entry]);
  expect(installationKnowledgeRefs(trimmed.shareSource)).toEqual([`s:${first.share.shareId}/kb1`, `s:${third.share.shareId}/kb1`, `s:${third.share.shareId}/kb2`]);
  expect(f.registry.knowledgeShares().get(second.share.shareId)!.state).toBe("active");
});

test("the writer only keeps a grant the platform really issued: forged, foreign and mismatched entries are dropped", async () => {
  const f = await fixture();
  const mine = await f.grant(f.group.installationId, ["kb1"]);
  const elsewhere = await f.grant(f.other.installationId, ["kb1"]);
  const forged = f.rewrite(f.group.installationId, [
    { accountId: f.owner, kbIds: ["kb1"], shareId: "forged", confirmedAt: 1 },
    { ...mine.entry, shareId: elsewhere.share.shareId },
    { ...mine.entry, accountId: f.stranger },
    { ...mine.entry, kbIds: ["kb2"] },
    mine.entry,
  ] as InstallationSharedKnowledge[]);
  // The KB allowlist of a share also bounds what its entry may claim.
  expect(shareKnowledgeOf(forged.shareSource)).toEqual([mine.entry]);
  expect(installationKnowledgeRefs(forged.shareSource)).toEqual([`s:${mine.share.shareId}/kb1`]);
  // A KBs grant does not need a source account: it names its owner on the entry.
  const hostScope = f.rewrite(f.group.installationId, [mine.entry], { accountId: null });
  expect(shareKnowledgeOf(hostScope.shareSource)).toEqual([mine.entry]);
});

test("knowledge is never pending on the account side: confirm and decline refuse it", async () => {
  const f = await fixture();
  await f.grant(f.group.installationId, ["kb1"]);
  const confirmed = await f.call("POST", `/api/auth/v1/capability-shares/${f.group.installationId}/confirm`, f.owner, { items: [{ item: "knowledge:kb1", level: "read" }], acknowledged: [] });
  expect(confirmed!.status).toBe(400);
  const declined = await f.call("POST", `/api/auth/v1/capability-shares/${f.group.installationId}/decline`, f.owner, { items: [{ item: "knowledge:kb1" }] });
  expect(declined!.status).toBe(409);
  expect(installationKnowledgeRefs(f.registry.getInstallation(f.group.installationId)!.shareSource)).toHaveLength(1);
});

test("withdraw from the capability-shares page clears the entries and withdraws every share", async () => {
  const f = await fixture();
  const first = await f.grant(f.group.installationId, ["kb1"]);
  const second = await f.grant(f.group.installationId, ["kb2"], f.stranger);
  expect((await f.call("POST", `/api/auth/v1/capability-shares/${f.group.installationId}/withdraw`, f.owner))!.status).toBe(204);
  expect(f.registry.getInstallation(f.group.installationId)!.shareSource).toBeNull();
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(first.share.shareId)!.state).toBe("withdrawn");
  expect(f.registry.knowledgeShares().get(second.share.shareId)!.state).toBe("withdrawn");
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
  expect(f.revoked).toEqual([`voxloom:share:${first.share.shareId}`, `voxloom:share:${second.share.shareId}`]);
});

test("withdrawing the share itself (withdraw_knowledge_share path) removes the entry in the same call", async () => {
  const f = await fixture();
  const { share, entry } = await f.grant(f.group.installationId, ["kb1"]);
  const kept = await f.grant(f.group.installationId, ["kb2"]);
  await f.service.withdraw(f.owner, share.shareId);
  const source = f.registry.getInstallation(f.group.installationId)!.shareSource!;
  expect(shareKnowledgeOf(source)).toEqual([kept.entry]);
  expect(installationKnowledgeRefs(source)).toEqual([`s:${kept.share.shareId}/kb2`]);
  expect(resolveKnowLoomScopeSources(f.paths, f.credentials, { installationId: f.group.installationId }).sources.has(`s:${entry.shareId}`)).toBe(false);
});

test("owner disabled: reconcile withdraws the share and clears the entry", async () => {
  const f = await fixture();
  const { share } = await f.grant(f.group.installationId, ["kb1"]);
  f.accounts.setUserEnabled(f.owner, false);
  await f.service.reconcile();
  expect(f.registry.knowledgeShares().get(share.shareId)!.state).toBe("withdrawn");
  expect(installationKnowledgeRefs(f.registry.getInstallation(f.group.installationId)!.shareSource)).toEqual([]);
  expect(f.credentials.listKnowledgeShares().size).toBe(0);
});

test("the operator removing a grant (or the source) leaves no live share after the grace window", async () => {
  const f = await fixture();
  const { share } = await f.grant(f.group.installationId, ["kb1"]);
  // Echoing nothing back removes the entry at once.
  f.rewrite(f.group.installationId, []);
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
  const { share } = await f.grant(f.group.installationId, ["kb1"]);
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
  const { share } = await f.grant(f.group.installationId, ["kb1"]);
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
  const { share } = await f.grant(f.group.installationId, ["kb1"]);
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

test("deleting an owner KB narrows group grants with revision changes and preserves foreign grants", async () => {
  const f = await fixture();
  const own = await f.grant(f.group.installationId, ["kb1", "kb2"]);
  const foreign = await f.grant(f.group.installationId, ["kb1"], f.stranger);
  const before = f.registry.getInstallation(f.group.installationId)!;
  await f.service.removeDeletedKb(f.owner, "kb1");
  const after = f.registry.getInstallation(f.group.installationId)!;
  expect(after.revision).toBeGreaterThan(before.revision);
  expect(installationKnowledgeRefs(after.shareSource)).toEqual([`s:${own.share.shareId}/kb2`, `s:${foreign.share.shareId}/kb1`]);
  const revision = after.revision;
  await f.service.removeDeletedKb(f.owner, "kb1");
  expect(f.registry.getInstallation(f.group.installationId)?.revision).toBe(revision);
});
