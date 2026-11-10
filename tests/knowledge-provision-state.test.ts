import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import {
  presentProvisions,
  readProvisionsRoot,
  readSharedProvisionsRoot,
  withKnowledgeProvision,
  writeProvisionsRoot,
} from "../src/config/provisions.ts";
import { KNOWLEDGE_STATE_FILE, KnowledgeProvisioner, knowledgePrincipal } from "../src/knowledge/knowledge-provisioner.ts";
import type { KnowledgeProvisionSource } from "../src/knowledge/knowledge-provision-source.ts";
import type {
  KnowledgeProvisionIssuer,
  KnowledgeTokenAuthority,
  KnowledgeTokenInspection,
  KnowledgeTokenRevocation,
} from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const sourceKey = (source: KnowledgeProvisionSource) => source.kind === "platform" ? "platform" : `account:${source.accountId}`;
const sorted = (values: readonly string[]) => [...values].sort();
const v2KbDigest = (kbIds: readonly string[]) => sha256(JSON.stringify(sorted(kbIds)));
const v1KbDigest = (sourceAccountId: string, kbIds: readonly string[]) => sha256(JSON.stringify([sourceAccountId, sorted(kbIds)]));

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kp-state-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) =>
    (await accounts.register({ username, password: "Password-123456" })).user.userId;
  const source = await register("source");
  const target = await register("target");
  mkdirSync(join(root, "users", target), { recursive: true });
  const group = accounts.createGroup({ name: "Docs" });
  accounts.setGroupMembers(group.groupId, [target]);

  const calls = {
    issue: [] as Array<{ source: KnowledgeProvisionSource; authorityId: string; principal: string; kbIds: string[] }>,
    revoke: [] as Array<{ source: KnowledgeProvisionSource; authorityId: string; principal: string }>,
    inspect: [] as Array<{ authorityId: string; principal: string }>,
    events: [] as string[],
  };
  const fake = {
    failIssue: false,
    failRevoke: false,
    describeAvailable: true,
    counter: 0,
    onIssue: undefined as ((principal: string) => void) | undefined,
    authorities: new Map<string, { authorityId: string; issuerOrigin: string; mcpUrl: string }>(),
    remote: new Map<string, { authorityId: string; token: string; kbIds: string[] }>(),
  };
  const authority = (source: KnowledgeProvisionSource): KnowledgeTokenAuthority => {
    const key = sourceKey(source);
    let value = fake.authorities.get(key);
    if (value === undefined) {
      value = {
        authorityId: `authority-${key}`,
        issuerOrigin: source.kind === "platform" ? "http://127.0.0.1:4090" : "http://127.0.0.1:4010",
        mcpUrl: source.kind === "platform" ? "http://127.0.0.1:4090/mcp/" : "http://127.0.0.1:4010/mcp/",
      };
      fake.authorities.set(key, value);
    }
    return { source: structuredClone(source), ...value };
  };
  const remoteKey = (source: KnowledgeProvisionSource, principal: string) => `${sourceKey(source)}|${principal}`;
  const issuer: KnowledgeProvisionIssuer = {
    async describe(source) {
      return fake.describeAvailable ? authority(source) : null;
    },
    async inspect(authorityValue, principal): Promise<KnowledgeTokenInspection> {
      calls.inspect.push({ authorityId: authorityValue.authorityId, principal });
      const held = fake.remote.get(remoteKey(authorityValue.source, principal));
      if (held === undefined) return { status: "absent" };
      if (held.authorityId !== authorityValue.authorityId) return { status: "unavailable" };
      return { status: "found", tokenDigest: sha256(held.token), kbIds: [...held.kbIds] };
    },
    async issue(authorityValue, principal, kbIds) {
      calls.issue.push({ source: structuredClone(authorityValue.source), authorityId: authorityValue.authorityId, principal, kbIds: [...kbIds] });
      calls.events.push(`issue:${principal}`);
      const token = `tok-${++fake.counter}-${"x".repeat(40)}`;
      fake.remote.set(remoteKey(authorityValue.source, principal), { authorityId: authorityValue.authorityId, token, kbIds: [...kbIds] });
      fake.onIssue?.(principal);
      return fake.failIssue ? null : token;
    },
    async revoke(authorityValue, principal): Promise<KnowledgeTokenRevocation> {
      calls.revoke.push({ source: structuredClone(authorityValue.source), authorityId: authorityValue.authorityId, principal });
      calls.events.push(`revoke:${principal}`);
      if (fake.failRevoke) return "unavailable";
      const key = remoteKey(authorityValue.source, principal);
      const held = fake.remote.get(key);
      if (held === undefined) return "absent";
      if (held.authorityId !== authorityValue.authorityId) return "drift";
      fake.remote.delete(key);
      return "revoked";
    },
  };
  const provisioner = () => new KnowledgeProvisioner({ paths, registry, issuer });
  const provide = (
    kbIds = ["kb1"],
    groupIds = [group.groupId],
    provisionSource: KnowledgeProvisionSource = { kind: "account", accountId: source },
    label = "Docs KB",
    knowledgeId = "docs",
  ) => writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
    knowledgeId, label, source: provisionSource, kbIds, groupIds,
  }));
  const accountFile = (id: string) => join(root, "users", id, "provisions.json");
  const stateFile = join(root, KNOWLEDGE_STATE_FILE);
  const state = () => JSON.parse(readFileSync(stateFile, "utf8")) as {
    schemaVersion: number;
    nextIssuanceId: number;
    records: Record<string, { issuanceId: string; accountId: string; knowledgeId: string; principal: string; status: string; tokenDigest: string | null; authorizationEpoch?: number }>;
    current: Record<string, string>;
    legacyPending: Record<string, unknown>;
  };
  const shared = (id = target) => readSharedProvisionsRoot(join(root, "users", id));
  const seedRemote = (sourceValue: KnowledgeProvisionSource, principal: string, token: string, kbIds: string[]) => {
    fake.remote.set(remoteKey(sourceValue, principal), { authorityId: authority(sourceValue).authorityId, token, kbIds: [...kbIds] });
  };
  return { root, paths, registry, accounts, source, target, group, calls, fake, issuer, provisioner, provide, accountFile, stateFile, state, shared, seedRemote };
}

type LegacyFixture = Awaited<ReturnType<typeof fixture>>;
function seedLegacy(f: LegacyFixture, options: { token?: string; url?: string; credentialKbIds?: string[]; remoteKbIds?: string[] } = {}) {
  f.provide();
  const token = options.token ?? "legacy-token", credentialKbIds = options.credentialKbIds ?? ["kb1"];
  const principal = knowledgePrincipal(f.target, "docs"), source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, token, options.remoteKbIds ?? credentialKbIds);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: options.url ?? "http://127.0.0.1:4010/mcp/", token, kbIds: credentialKbIds }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 1, rows: {
    [`${f.target}|docs`]: { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, credentialKbIds) },
  } }));
  return { principal, source, token };
}

test("group member gets a v2 scoped token only in its own account file and DTO counts only active entitlements", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  const issued = f.calls.issue[0]!;
  expect(issued.source).toEqual({ kind: "account", accountId: f.source });
  expect(issued.kbIds).toEqual(["kb1"]);
  expect(issued.principal).toMatch(new RegExp(`^voxloom:${f.target}:docs:.+$`));
  expect(issued.principal.length).toBeLessThan(200);
  const shared = f.shared();
  expect(shared.knowledge).toHaveLength(1);
  expect(shared.knowledge[0]).toMatchObject({ knowledgeId: "docs", url: "http://127.0.0.1:4010/mcp/", kbIds: ["kb1"] });
  const token = shared.knowledge[0]!.token;
  expect(p.entitlements(f.target)[0]!.token).toBe(token);
  expect(statSync(f.stateFile).mode & 0o777).toBe(0o600);
  expect(readFileSync(f.stateFile, "utf8")).not.toContain(token);
  expect(readFileSync(join(f.root, "provisions.json"), "utf8")).not.toContain(token);
  const state = f.state();
  expect(state.schemaVersion).toBe(2);
  expect(Object.keys(state.records)).toHaveLength(1);
  expect(state.current[`${f.target}|docs`]).toBe(Object.keys(state.records)[0]);
  expect(Object.values(state.records)[0]).toMatchObject({
    status: "active", tokenDigest: sha256(token), principal: issued.principal,
    authorizationEpoch: f.accounts.authorizationVersion(),
  });
  const distribution = p.distributedCounts().get("docs")!;
  expect(distribution).toEqual({ authorizedAccounts: 1, activeAccounts: 1, pendingIssueAccounts: 0, pendingRevokeCount: 0 });
  const dto = presentProvisions(readProvisionsRoot(f.root), (id) => p.distributedCounts().get(id) ?? 0).knowledge[0];
  expect(dto).toEqual({
    knowledgeId: "docs", label: "Docs KB", source: { kind: "account", accountId: f.source }, kbIds: ["kb1"], groupIds: [f.group.groupId],
    distributedAccounts: 1,
    distribution: { authorizedAccounts: 1, activeAccounts: 1, pendingIssueAccounts: 0, pendingRevokeCount: 0 },
  });
  expect(JSON.stringify(dto)).not.toContain(token);
  expect(JSON.stringify(dto)).not.toContain(sha256(token));
});

test("unchanged entitlement is not re-issued across restart and label-only edits do not rotate it", async () => {
  const f = await fixture();
  f.provide();
  await f.provisioner().reconcile();
  const token = f.shared().knowledge[0]!.token;
  const principal = f.calls.issue[0]!.principal;
  const restarted = f.provisioner();
  expect(restarted.entitlements(f.target)[0]!.token).toBe(token);
  await restarted.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  f.provide(["kb1"], [f.group.groupId], { kind: "account", accountId: f.source }, "Renamed docs");
  await restarted.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.revoke).toEqual([]);
  expect(f.shared().knowledge[0]).toMatchObject({ token, label: "Renamed docs" });
  expect(f.calls.issue[0]!.principal).toBe(principal);
});

test("non-members and disabled target accounts are denied immediately and revoked durably", async () => {
  const f = await fixture();
  f.provide();
  const outsider = (await f.accounts.register({ username: "outsider", password: "Password-123456" })).user.userId;
  const p = f.provisioner();
  await p.reconcile();
  expect(p.entitlements(outsider)).toEqual([]);
  expect(p.entitlements(f.target)).toHaveLength(1);
  f.accounts.setUserEnabled(f.target, false);
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(f.calls.revoke.map(call => call.principal)).toEqual([f.calls.issue[0]!.principal]);
  expect(f.shared().knowledge).toEqual([]);
});

test("source disablement denies before reconcile and restoration creates a new generation", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  f.accounts.setUserEnabled(f.source, false);
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(f.calls.revoke.map(call => call.principal)).toEqual([first]);
  expect(f.shared().knowledge).toEqual([]);
  f.accounts.setUserEnabled(f.source, true);
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("membership restoration without an intervening reconcile revokes the old epoch before reissuing", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  const firstToken = f.shared().knowledge[0]!.token;
  const firstEpoch = f.accounts.authorizationVersion();

  f.accounts.setGroupMembers(f.group.groupId, []);
  expect(p.entitlements(f.target)).toEqual([]);
  f.accounts.setGroupMembers(f.group.groupId, [f.target]);
  expect(p.entitlements(f.target)).toEqual([]);

  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(f.calls.events).toEqual([`issue:${first}`, `revoke:${first}`, `issue:${f.calls.issue[1]!.principal}`]);
  expect(f.shared().knowledge[0]!.token).not.toBe(firstToken);
  expect(Object.values(f.state().records)[0]!.authorizationEpoch).toBe(f.accounts.authorizationVersion());
  expect(f.accounts.authorizationVersion()).toBeGreaterThan(firstEpoch);
});

test.each(["target", "source"] as const)("%s disable/enable without an intervening reconcile requires a fresh epoch", async subject => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  const accountId = subject === "target" ? f.target : f.source;

  f.accounts.setUserEnabled(accountId, false);
  expect(p.entitlements(f.target)).toEqual([]);
  f.accounts.setUserEnabled(accountId, true);
  expect(p.entitlements(f.target)).toEqual([]);

  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(f.calls.events).toEqual([`issue:${first}`, `revoke:${first}`, `issue:${f.calls.issue[1]!.principal}`]);
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("an authorization change while issue is in flight revokes the response instead of activating it", async () => {
  const f = await fixture();
  f.provide();
  f.fake.onIssue = () => {
    f.accounts.setGroupMembers(f.group.groupId, []);
    f.accounts.setGroupMembers(f.group.groupId, [f.target]);
  };
  const p = f.provisioner();
  await p.reconcile();

  const first = f.calls.issue[0]!.principal;
  expect(f.calls.revoke.map(call => call.principal)).toEqual([first]);
  expect(f.state().records).toEqual({});
  expect(f.shared().knowledge).toEqual([]);
  expect(p.entitlements(f.target)).toEqual([]);

  f.fake.onIssue = undefined;
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("an authorization change during tenant delivery clears and revokes the just-issued generation", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  const entitlements = p.entitlements.bind(p);
  let changed = false;
  p.entitlements = accountId => {
    if (!changed && accountId === f.target) {
      changed = true;
      f.accounts.setGroupMembers(f.group.groupId, []);
      f.accounts.setGroupMembers(f.group.groupId, [f.target]);
    }
    return entitlements(accountId);
  };
  await p.reconcile();

  const first = f.calls.issue[0]!.principal;
  expect(changed).toBe(true);
  expect(f.calls.revoke.map(call => call.principal)).toEqual([first]);
  expect(f.state().records).toEqual({});
  expect(f.shared().knowledge).toEqual([]);
  expect(p.entitlements(f.target)).toEqual([]);

  p.entitlements = entitlements;
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("KB replacement revokes the old generation before issuing and group removal clears state", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  f.provide(["kb1", "kb2"]);
  await p.reconcile();
  expect(f.calls.issue.map(call => call.kbIds)).toEqual([["kb1"], ["kb1", "kb2"]]);
  expect(f.calls.events).toEqual([`issue:${first}`, `revoke:${first}`, `issue:${f.calls.issue[1]!.principal}`]);
  expect(f.shared().knowledge[0]!.kbIds).toEqual(["kb1", "kb2"]);
  f.accounts.setGroupMembers(f.group.groupId, []);
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(f.calls.revoke.at(-1)!.principal).toBe(f.calls.issue[1]!.principal);
  expect(f.shared().knowledge).toEqual([]);
  expect(f.state().records).toEqual({});
  expect(f.state().current).toEqual({});
});

test("issue uncertainty persists intent before the call, revokes that principal and retries with a new generation", async () => {
  const f = await fixture();
  f.provide();
  let observed: ReturnType<typeof f.state> | null = null;
  f.fake.onIssue = () => { observed = f.state(); };
  f.fake.failIssue = true;
  const p = f.provisioner();
  await p.reconcile();
  expect(observed!.schemaVersion).toBe(2);
  expect(Object.values(observed!.records)[0]).toMatchObject({
    status: "issuing", tokenDigest: null, principal: f.calls.issue[0]!.principal,
    authorizationEpoch: f.accounts.authorizationVersion(),
  });
  expect(f.calls.revoke.map(call => call.principal)).toEqual([f.calls.issue[0]!.principal]);
  expect(f.state().records).toEqual({});
  expect(p.entitlements(f.target)).toEqual([]);
  f.fake.failIssue = false;
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(f.calls.issue[0]!.principal);
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("failed revoke survives restart and blocks replacement until the old principal is confirmed gone", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  f.provide(["kb2"]);
  f.fake.failRevoke = true;
  await p.reconcile();
  expect(p.entitlements(f.target)).toEqual([]);
  expect(f.shared().knowledge).toEqual([]);
  expect(Object.values(f.state().records)[0]).toMatchObject({
    principal: first, status: "revoke_pending", authorizationEpoch: f.accounts.authorizationVersion(),
  });
  expect(f.calls.issue).toHaveLength(1);
  const restarted = f.provisioner();
  await restarted.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  expect(Object.values(f.state().records)[0]!.status).toBe("revoke_pending");
  f.fake.failRevoke = false;
  await restarted.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(f.calls.events.at(-2)).toBe(`revoke:${first}`);
  expect(restarted.entitlements(f.target)[0]!.kbIds).toEqual(["kb2"]);
});

test("a persisted issuing intent from a crash is revoked before a fresh issuance", async () => {
  const f = await fixture();
  f.provide();
  f.fake.failIssue = true;
  let intent = "";
  let crashedRemote: { authorityId: string; token: string; kbIds: string[] } | undefined;
  f.fake.onIssue = principal => {
    intent = readFileSync(f.stateFile, "utf8");
    crashedRemote = f.fake.remote.get(`account:${f.source}|${principal}`);
  };
  await f.provisioner().reconcile();
  const crashedPrincipal = f.calls.issue[0]!.principal;
  // Reconstruct the exact crash boundary: intent and upstream token exist, but no active response was persisted.
  writeFileSync(f.stateFile, intent);
  if (crashedRemote !== undefined) f.fake.remote.set(`account:${f.source}|${crashedPrincipal}`, crashedRemote);
  const restarted = f.provisioner();
  await restarted.reconcile();
  expect(f.calls.revoke.at(-1)!.principal).toBe(crashedPrincipal);
  expect(f.calls.issue).toHaveLength(1);
  expect(f.state().records).toEqual({});
  f.fake.failIssue = false;
  await restarted.reconcile();
  expect(f.calls.issue[1]!.principal).not.toBe(crashedPrincipal);
});

test("an active response without a tenant credential is revoked after restart, never trusted or resurrected", async () => {
  const f = await fixture();
  f.provide();
  await f.provisioner().reconcile();
  const first = f.calls.issue[0]!.principal;
  rmSync(f.accountFile(f.target));
  const restarted = f.provisioner();
  expect(restarted.entitlements(f.target)).toEqual([]);
  await restarted.reconcile();
  expect(f.calls.revoke.at(-1)!.principal).toBe(first);
  expect(f.calls.issue).toHaveLength(1);
  await restarted.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(first);
  expect(restarted.entitlements(f.target)).toHaveLength(1);
});

test("tenant write uncertainty revokes the delivered response before a clean retry", async () => {
  const f = await fixture();
  f.provide();
  mkdirSync(f.accountFile(f.target));
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.revoke.map(call => call.principal)).toEqual([f.calls.issue[0]!.principal]);
  expect(f.fake.remote.size).toBe(0);
  expect(f.state().records).toEqual({});
  rmSync(f.accountFile(f.target), { recursive: true });
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.issue[1]!.principal).not.toBe(f.calls.issue[0]!.principal);
  expect(f.shared().knowledge).toHaveLength(1);
});

test("source changes are sequential even when both sources expose the same KB id", async () => {
  const f = await fixture();
  const other = (await f.accounts.register({ username: "other-source", password: "Password-123456" })).user.userId;
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  f.provide(["kb1"], [f.group.groupId], { kind: "account", accountId: other });
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.calls.events).toEqual([`issue:${first}`, `revoke:${first}`, `issue:${f.calls.issue[1]!.principal}`]);
  expect(f.calls.revoke[0]!.source).toEqual({ kind: "account", accountId: f.source });
  expect(f.calls.issue[1]!.source).toEqual({ kind: "account", accountId: other });
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("authority replacement revokes through the old authority before issuing through the new one", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  const oldAuthority = f.calls.issue[0]!.authorityId;
  f.fake.authorities.set(`account:${f.source}`, { authorityId: "authority-next", issuerOrigin: "http://127.0.0.1:4010", mcpUrl: "http://127.0.0.1:4010/mcp/" });
  await p.reconcile();
  expect(f.calls.revoke[0]).toEqual({ source: { kind: "account", accountId: f.source }, authorityId: oldAuthority, principal: first });
  expect(f.calls.issue[1]!.authorityId).toBe("authority-next");
  expect(f.calls.events).toEqual([`issue:${first}`, `revoke:${first}`, `issue:${f.calls.issue[1]!.principal}`]);
});

test("endpoint drift invalidates locally before remote revoke and uses the replacement endpoint", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  const first = f.calls.issue[0]!.principal;
  f.fake.authorities.set(`account:${f.source}`, { authorityId: `authority-account:${f.source}`, issuerOrigin: "http://127.0.0.1:4010", mcpUrl: "http://127.0.0.1:4020/mcp/" });
  f.fake.failRevoke = true;
  await p.reconcile();
  expect(p.entitlements(f.target)).toEqual([]);
  expect(f.shared().knowledge).toEqual([]);
  expect(f.calls.issue).toHaveLength(1);
  f.fake.failRevoke = false;
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(2);
  expect(f.shared().knowledge[0]!.url).toBe("http://127.0.0.1:4020/mcp/");
  expect(f.calls.revoke.at(-1)!.principal).toBe(first);
});

test("platform issuance needs no source user and follows the same lifecycle", async () => {
  const f = await fixture();
  f.provide(["kb-platform"], [f.group.groupId], { kind: "platform" });
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.issue[0]!.source).toEqual({ kind: "platform" });
  expect(f.shared().knowledge[0]).toMatchObject({ knowledgeId: "docs", url: "http://127.0.0.1:4090/mcp/", kbIds: ["kb-platform"] });
  expect(p.distributedCounts().get("docs")).toEqual({ authorizedAccounts: 1, activeAccounts: 1, pendingIssueAccounts: 0, pendingRevokeCount: 0 });
  f.accounts.setGroupMembers(f.group.groupId, []);
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(f.calls.revoke[0]!.source).toEqual({ kind: "platform" });
});

test("a legacy v2 active row without an epoch is revoked through its issuer before replacement", async () => {
  const f = await fixture();
  f.provide();
  const principal = `voxloom:${f.target}:docs:issuance-legacy-v2`;
  const source = { kind: "account", accountId: f.source } as const;
  const authorityValue = await f.issuer.describe(source);
  f.seedRemote(source, principal, "legacy-v2-token", ["kb1"]);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: authorityValue!.mcpUrl, token: "legacy-v2-token", kbIds: ["kb1"] }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({
    schemaVersion: 2,
    nextIssuanceId: 2,
    records: {
      "issuance-legacy-v2": {
        issuanceId: "issuance-legacy-v2", accountId: f.target, knowledgeId: "docs", source, authority: authorityValue,
        principal, tokenDigest: sha256("legacy-v2-token"), kbIdsDigest: v2KbDigest(["kb1"]), status: "active",
      },
    },
    current: { [`${f.target}|docs`]: "issuance-legacy-v2" },
    legacyPending: {},
  }));
  const p = f.provisioner();
  expect(p.entitlements(f.target)).toEqual([]);

  await p.reconcile();
  expect(f.calls.revoke.map(call => call.principal)).toEqual([principal]);
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.issue[0]!.principal).not.toBe(principal);
  expect(Object.values(f.state().records)[0]!.authorizationEpoch).toBe(f.accounts.authorizationVersion());
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("a removed target account cannot orphan its upstream token", async () => {
  const f = await fixture();
  const removed = randomUUID();
  const principal = `voxloom:${removed}:docs:issuance-removed`;
  const source = { kind: "account", accountId: f.source } as const;
  const authorityValue = await f.issuer.describe(source);
  f.seedRemote(source, principal, "removed-token", ["kb1"]);
  writeFileSync(f.stateFile, JSON.stringify({
    schemaVersion: 2,
    nextIssuanceId: 2,
    records: {
      "issuance-removed": {
        issuanceId: "issuance-removed", accountId: removed, knowledgeId: "docs", source, authority: authorityValue,
        principal, tokenDigest: sha256("removed-token"), kbIdsDigest: v2KbDigest(["kb1"]), status: "active",
        authorizationEpoch: f.accounts.authorizationVersion(),
      },
    },
    current: { [`${removed}|docs`]: "issuance-removed" },
    legacyPending: {},
  }));
  await f.provisioner().reconcile();
  expect(f.calls.revoke.at(-1)).toEqual({ source, authorityId: authorityValue!.authorityId, principal });
  expect(f.state().records).toEqual({});
});

test("matching v1 state is verified with inspect, revoked under its legacy principal and replaced", async () => {
  const f = await fixture();
  f.provide();
  const principal = knowledgePrincipal(f.target, "docs");
  const token = "legacy-token";
  const source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, token, ["kb1"]);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: "http://127.0.0.1:4010/mcp/", token, kbIds: ["kb1"] }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 1, rows: {
    [`${f.target}|docs`]: { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, ["kb1"]) },
  } }));
  const p = f.provisioner();
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(f.calls.inspect).toEqual([{ authorityId: `authority-account:${f.source}`, principal }]);
  expect(f.calls.revoke[0]!.principal).toBe(principal);
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.issue[0]!.principal).not.toBe(principal);
  expect(f.state().schemaVersion).toBe(2);
  expect(f.state().legacyPending).toEqual({});
  expect(p.entitlements(f.target)).toHaveLength(1);
});

test("legacy migration refuses a different authority source even when URL, token, KB and inspect all match", async () => {
  const f = await fixture();
  f.provide();
  const principal = knowledgePrincipal(f.target, "docs"), token = "legacy-source-mismatch", other = randomUUID();
  const wrongSource = { kind: "account", accountId: other } as const;
  f.seedRemote(wrongSource, principal, token, ["kb1"]);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: "http://127.0.0.1:4010/mcp/", token, kbIds: ["kb1"] }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 1, rows: {
    [`${f.target}|docs`]: { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, ["kb1"]) },
  } }));
  const describe = f.issuer.describe;
  f.issuer.describe = async () => describe(wrongSource);
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.revoke).toEqual([]);
  expect(f.calls.issue).toEqual([]);
  expect(p.entitlements(f.target)).toEqual([]);
  expect(f.shared().knowledge).toEqual([]);
  expect(f.state().legacyPending[`${f.target}|docs`]).toMatchObject({ tokenDigest: sha256(token) });
  expect(f.fake.remote.has(`account:${other}|${principal}`)).toBe(true);
});

test("legacy URL comparison canonicalizes scheme case, default port and trailing slash before revoke and reissue", async () => {
  const f = await fixture();
  f.fake.authorities.set(`account:${f.source}`, { authorityId: `authority-account:${f.source}`, issuerOrigin: "http://127.0.0.1:4010", mcpUrl: "http://127.0.0.1:80/mcp/" });
  const seeded = seedLegacy(f, { url: "HTTP://127.0.0.1:80/mcp" });
  const p = f.provisioner(); await p.reconcile(); await p.reconcile();
  expect(f.calls.inspect).toEqual([{ authorityId: `authority-account:${f.source}`, principal: seeded.principal }]);
  expect(f.calls.revoke.map(call => call.principal)).toEqual([seeded.principal]);
  expect(f.calls.issue).toHaveLength(1); expect(f.calls.issue[0]!.principal).not.toBe(seeded.principal);
  expect(f.state().legacyPending).toEqual({}); expect(p.entitlements(f.target)).toHaveLength(1);
  expect(f.shared().knowledge[0]!.url).toBe("http://127.0.0.1:80/mcp/");
});

test("an old raw-digest pending recovers only with matching credential bytes and canonical authority", async () => {
  const f = await fixture(), token = "legacy-raw-pending", rawUrl = "HTTP://127.0.0.1:80/mcp";
  f.fake.authorities.set(`account:${f.source}`, { authorityId: `authority-account:${f.source}`, issuerOrigin: "http://127.0.0.1:4010", mcpUrl: "http://127.0.0.1:80/mcp/" });
  f.provide(); const principal = knowledgePrincipal(f.target, "docs"), source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, token, ["kb1"]);
  const pending = { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, ["kb1"]), credentialUrlDigest: sha256(rawUrl), reason: "legacy_issuer_unverified" };
  writeFileSync(f.accountFile(f.target), JSON.stringify({ schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: rawUrl, token, kbIds: ["kb1"] }] }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 2, nextIssuanceId: 1, records: {}, current: {}, legacyPending: { [`${f.target}|docs`]: pending } }));
  const p = f.provisioner(); await p.reconcile();
  expect(f.calls.revoke.map(call => call.principal)).toEqual([principal]); expect(f.calls.issue).toHaveLength(1);
  expect(f.state().legacyPending).toEqual({}); expect(p.entitlements(f.target)).toHaveLength(1);
});

test("an old raw-digest pending without credential bytes stays fail-closed instead of guessing the URL", async () => {
  const f = await fixture(), token = "legacy-raw-without-credential", rawUrl = "HTTP://127.0.0.1:80/mcp";
  f.fake.authorities.set(`account:${f.source}`, { authorityId: `authority-account:${f.source}`, issuerOrigin: "http://127.0.0.1:4010", mcpUrl: "http://127.0.0.1:80/mcp/" });
  f.provide(); const principal = knowledgePrincipal(f.target, "docs"), source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, token, ["kb1"]);
  const pending = { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, ["kb1"]), credentialUrlDigest: sha256(rawUrl), reason: "legacy_issuer_unverified" };
  writeFileSync(f.accountFile(f.target), JSON.stringify({ schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null, knowledge: [] }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 2, nextIssuanceId: 1, records: {}, current: {}, legacyPending: { [`${f.target}|docs`]: pending } }));
  const p = f.provisioner(); await p.reconcile(); await p.reconcile();
  expect(f.calls.inspect).toEqual([]); expect(f.calls.revoke).toEqual([]); expect(f.calls.issue).toEqual([]);
  expect(f.state().legacyPending[`${f.target}|docs`]).toMatchObject({ credentialUrlDigest: sha256(rawUrl) });
  expect(f.fake.remote.has(`account:${f.source}|${principal}`)).toBe(true);
});

test("legacy pending retries after authority recovery, revokes the old principal and issues a fresh generation after restart", async () => {
  const f = await fixture();
  f.provide();
  const principal = knowledgePrincipal(f.target, "docs");
  const token = "legacy-retry-token";
  const source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, token, ["kb1"]);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: "http://127.0.0.1:4010/mcp/", token, kbIds: ["kb1"] }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 1, rows: {
    [`${f.target}|docs`]: { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, ["kb1"]) },
  } }));

  f.fake.describeAvailable = false;
  const first = f.provisioner();
  await first.reconcile();
  expect(f.calls.inspect).toEqual([]);
  expect(f.calls.issue).toEqual([]);
  expect(f.calls.revoke).toEqual([]);
  expect(first.entitlements(f.target)).toEqual([]);
  expect(f.shared().knowledge).toEqual([]);
  expect(f.state().legacyPending[`${f.target}|docs`]).toMatchObject({ tokenDigest: sha256(token) });
  expect(f.fake.remote.has(`account:${f.source}|${principal}`)).toBe(true);

  f.fake.describeAvailable = true;
  const restarted = f.provisioner();
  await restarted.reconcile();
  expect(f.calls.inspect).toEqual([{ authorityId: `authority-account:${f.source}`, principal }]);
  expect(f.calls.revoke.map(call => call.principal)).toEqual([principal]);
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.issue[0]!.principal).not.toBe(principal);
  expect(f.calls.events).toEqual([`revoke:${principal}`, `issue:${f.calls.issue[0]!.principal}`]);
  expect(f.fake.remote.has(`account:${f.source}|${principal}`)).toBe(false);
  expect(f.state().legacyPending).toEqual({});
  expect(restarted.entitlements(f.target)).toHaveLength(1);
  expect(f.shared().knowledge[0]!.token).not.toBe(token);
});

test("legacy digest mismatch is fail-closed, clears tenant delivery and preserves explicit pending evidence", async () => {
  const f = await fixture();
  f.provide();
  const principal = knowledgePrincipal(f.target, "docs");
  const source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, "remote-different-token", ["kb1"]);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: "http://127.0.0.1:4010/mcp/", token: "tenant-token", kbIds: ["kb1"] }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 1, rows: {
    [`${f.target}|docs`]: { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256("tenant-token"), kbIdsDigest: v1KbDigest(f.source, ["kb1"]) },
  } }));
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.issue).toEqual([]);
  expect(f.calls.revoke).toEqual([]);
  expect(f.shared().knowledge).toEqual([]);
  expect(p.entitlements(f.target)).toEqual([]);
  const pending = f.state().legacyPending[`${f.target}|docs`];
  expect(pending).toEqual({ accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256("tenant-token"), kbIdsDigest: v1KbDigest(f.source, ["kb1"]), reason: "legacy_issuer_unverified" });
  const before = readFileSync(f.stateFile, "utf8");
  const inspectBefore = f.calls.inspect.length;
  await f.provisioner().reconcile();
  expect(f.calls.inspect.length).toBe(inspectBefore + 1);
  expect(f.calls.issue).toEqual([]);
  expect(f.calls.revoke).toEqual([]);
  expect(f.fake.remote.has(`account:${f.source}|${principal}`)).toBe(true);
  expect(readFileSync(f.stateFile, "utf8")).toBe(before);
});

test("legacy migration still revokes a verified token while its old source account is disabled", async () => {
  const f = await fixture();
  f.provide();
  const principal = knowledgePrincipal(f.target, "docs");
  const token = "legacy-disabled-source";
  const source = { kind: "account", accountId: f.source } as const;
  f.seedRemote(source, principal, token, ["kb1"]);
  writeFileSync(f.accountFile(f.target), JSON.stringify({
    schemaVersion: 1, revision: 1, providers: [], channels: [], defaultModel: null,
    knowledge: [{ knowledgeId: "docs", label: "Docs KB", url: "http://127.0.0.1:4010/mcp/", token, kbIds: ["kb1"] }],
  }));
  writeFileSync(f.stateFile, JSON.stringify({ schemaVersion: 1, rows: {
    [`${f.target}|docs`]: { accountId: f.target, knowledgeId: "docs", sourceAccountId: f.source, tokenDigest: sha256(token), kbIdsDigest: v1KbDigest(f.source, ["kb1"]) },
  } }));
  f.accounts.setUserEnabled(f.source, false);
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.revoke.map(call => call.principal)).toEqual([principal]);
  expect(f.calls.issue).toEqual([]);
  expect(f.state().records).toEqual({});
  expect(p.distributedCounts().get("docs")).toMatchObject({ activeAccounts: 0, blockedReason: "source_disabled" });
});

test.each(["absent", "unavailable"] as const)("legacy inspect %s keeps the old principal pending without issuing or revoking", async status => {
  const f = await fixture(), seeded = seedLegacy(f);
  f.issuer.inspect = async () => ({ status });
  const p = f.provisioner();
  await p.reconcile(); await p.reconcile();
  expect(f.calls.issue).toEqual([]); expect(f.calls.revoke).toEqual([]);
  expect(f.shared().knowledge).toEqual([]); expect(p.entitlements(f.target)).toEqual([]);
  expect(f.state().legacyPending[`${f.target}|docs`]).toMatchObject({ tokenDigest: sha256(seeded.token) });
  expect(f.fake.remote.has(`account:${f.source}|${seeded.principal}`)).toBe(true);
});

test.each(["credential_url", "inspection_kb"] as const)("legacy %s mismatch is never treated as verified revocation evidence", async mismatch => {
  const f = await fixture(), seeded = seedLegacy(f, mismatch === "credential_url"
    ? { url: "http://127.0.0.1:4999/mcp/" }
    : { remoteKbIds: ["different-kb"] });
  const p = f.provisioner();
  await p.reconcile(); await p.reconcile();
  expect(f.calls.issue).toEqual([]); expect(f.calls.revoke).toEqual([]);
  expect(f.shared().knowledge).toEqual([]); expect(p.entitlements(f.target)).toEqual([]);
  expect(f.state().legacyPending[`${f.target}|docs`]).toMatchObject({ tokenDigest: sha256(seeded.token) });
  expect(f.fake.remote.has(`account:${f.source}|${seeded.principal}`)).toBe(true);
});

test("legacy revoke unavailability blocks replacement until the exact old principal is revoked", async () => {
  const f = await fixture(), seeded = seedLegacy(f); f.fake.failRevoke = true;
  const p = f.provisioner();
  await p.reconcile(); await p.reconcile();
  expect(f.calls.issue).toEqual([]); expect(f.calls.revoke.map(call => call.principal)).toEqual([seeded.principal, seeded.principal]);
  expect(Object.values(f.state().records)).toHaveLength(1);
  expect(Object.values(f.state().records)[0]).toMatchObject({ principal: seeded.principal, status: "revoke_pending" });
  expect(f.shared().knowledge).toEqual([]); expect(f.fake.remote.has(`account:${f.source}|${seeded.principal}`)).toBe(true);
  f.fake.failRevoke = false; await p.reconcile();
  expect(f.calls.issue).toHaveLength(1); expect(f.calls.issue[0]!.principal).not.toBe(seeded.principal);
  expect(Object.values(f.state().records)).toHaveLength(1);
  expect(Object.values(f.state().records)[0]).toMatchObject({ principal: f.calls.issue[0]!.principal, status: "active" });
  expect(f.state().legacyPending).toEqual({}); expect(p.entitlements(f.target)).toHaveLength(1);
});

test.each(["target_removed", "desired_empty"] as const)("verified legacy authority revokes without replacement when %s", async scenario => {
  const f = await fixture(), seeded = seedLegacy(f);
  if (scenario === "target_removed") f.accounts.setGroupMembers(f.group.groupId, []);
  else writeProvisionsRoot(f.root, { ...readProvisionsRoot(f.root), knowledge: [] });
  const p = f.provisioner(); await p.reconcile();
  expect(f.calls.revoke.map(call => call.principal)).toEqual([seeded.principal]);
  expect(f.calls.issue).toEqual([]); expect(f.state().records).toEqual({}); expect(f.state().legacyPending).toEqual({});
  expect(p.entitlements(f.target)).toEqual([]); expect(f.shared().knowledge).toEqual([]);
  expect(f.fake.remote.has(`account:${f.source}|${seeded.principal}`)).toBe(false);
});

test("corrupt state is never replaced with an empty state and all delivery fails closed", async () => {
  const f = await fixture();
  f.provide();
  const damaged = "{not-json";
  writeFileSync(f.stateFile, damaged);
  const p = f.provisioner();
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(readFileSync(f.stateFile, "utf8")).toBe(damaged);
  expect(f.calls.issue).toEqual([]);
  expect(f.calls.revoke).toEqual([]);
});

test("distribution distinguishes pending issue and revoke without exposing state digests", async () => {
  const f = await fixture();
  f.provide();
  f.fake.describeAvailable = false;
  const p = f.provisioner();
  await p.reconcile();
  expect(p.distributedCounts().get("docs")).toEqual({ authorizedAccounts: 1, activeAccounts: 0, pendingIssueAccounts: 1, pendingRevokeCount: 0, blockedReason: "source_unavailable" });
  f.fake.describeAvailable = true;
  await p.reconcile();
  f.provide(["kb2"]);
  f.fake.failRevoke = true;
  await p.reconcile();
  const summary = p.distributedCounts().get("docs")!;
  expect(summary).toEqual({ authorizedAccounts: 1, activeAccounts: 0, pendingIssueAccounts: 1, pendingRevokeCount: 1, blockedReason: "revoke_unavailable" });
  expect(existsSync(f.stateFile)).toBe(true);
  expect(JSON.stringify(summary)).not.toContain("tokenDigest");
  expect(JSON.stringify(summary)).not.toContain("kbIdsDigest");
});
