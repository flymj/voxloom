import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { KNOWLEDGE_STATE_FILE, KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import type { KnowledgeProvisionIssuer, KnowledgeTokenAuthority } from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kp-")));
  const paths = resolvePaths(root);
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) =>
    (await accounts.register({ username, password: "Password-123456" })).user.userId;
  const source = await register("source");
  const target = await register("target");
  mkdirSync(join(root, "users", source, "knowloom"), { recursive: true });
  writeFileSync(join(root, "users", source, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url: "http://127.0.0.1:4010/mcp", token: "S".repeat(40),
  }));
  mkdirSync(join(root, "users", target), { recursive: true });
  const group = accounts.createGroup({ name: "Docs" });
  accounts.setGroupMembers(group.groupId, [target]);
  const calls = { issue: [] as Array<[string, string, string[]]>, revoke: [] as Array<[string, string]> };
  const fake = { fail: false };
  let counter = 0;
  const issuer: KnowledgeProvisionIssuer = {
    async describe(source) {
      return {
        source,
        authorityId: source.kind === "platform" ? "platform-authority" : `authority-${source.accountId}`,
        issuerOrigin: "http://127.0.0.1:4010",
        mcpUrl: "http://127.0.0.1:4010/mcp/",
      };
    },
    async inspect() { return { status: "absent" }; },
    async issue(authority: KnowledgeTokenAuthority, principal, kbIds) {
      if (fake.fail) return null;
      const account = authority.source.kind === "account" ? authority.source.accountId : "platform";
      calls.issue.push([account, principal, [...kbIds]]);
      return `tok-${++counter}-${"x".repeat(40)}`;
    },
    async revoke(authority, principal) {
      if (fake.fail) return "unavailable";
      const account = authority.source.kind === "account" ? authority.source.accountId : "platform";
      calls.revoke.push([account, principal]);
      return "revoked";
    },
  };
  const provisioner = () => new KnowledgeProvisioner({ paths, registry, issuer });
  const provide = (kbIds = ["kb1"], groupIds = [group.groupId]) => writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
    knowledgeId: "docs", label: "Docs KB", source: { accountId: source }, kbIds, groupIds,
  }));
  const accountFile = (id: string) => join(root, "users", id, "provisions.json");
  return { root, paths, registry, accounts, source, target, group, calls, fake, provisioner, provide, accountFile };
}

test("group member gets a scoped token only in its own account file", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.issue[0]![0]).toBe(f.source);
  expect(f.calls.issue[0]![1]).toMatch(new RegExp(`^voxloom:${f.target}:docs:.+$`));
  expect(f.calls.issue[0]![2]).toEqual(["kb1"]);
  const shared = readSharedProvisionsRoot(join(f.root, "users", f.target));
  expect(shared.knowledge).toHaveLength(1);
  expect(shared.knowledge[0]).toMatchObject({ knowledgeId: "docs", url: "http://127.0.0.1:4010/mcp/", kbIds: ["kb1"] });
  const token = shared.knowledge[0]!.token;
  expect(p.entitlements(f.target)[0]!.token).toBe(token);
  // Source's root token is never handed out; plaintext never in root state/provisions/DTO.
  expect(JSON.stringify(shared)).not.toContain("S".repeat(40));
  const statePath = join(f.root, KNOWLEDGE_STATE_FILE);
  expect(statSync(statePath).mode & 0o777).toBe(0o600);
  expect(readFileSync(statePath, "utf8")).not.toContain(token);
  expect(readFileSync(join(f.root, "provisions.json"), "utf8")).not.toContain(token);
  expect(JSON.stringify(presentProvisions(readProvisionsRoot(f.root)))).not.toContain(token);
  expect(presentProvisions(readProvisionsRoot(f.root), () => 1).knowledge[0]).toEqual({
    knowledgeId: "docs", label: "Docs KB", source: { kind: "account", accountId: f.source }, kbIds: ["kb1"], groupIds: [f.group.groupId], distributedAccounts: 1,
  });
});

test("unchanged entitlement is not re-issued, even across a root restart", async () => {
  const f = await fixture();
  f.provide();
  await f.provisioner().reconcile();
  const token = readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge[0]!.token;
  const restarted = f.provisioner();
  expect(restarted.entitlements(f.target)[0]!.token).toBe(token);
  await restarted.reconcile();
  expect(f.calls.issue).toHaveLength(1);
  expect(readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge[0]!.token).toBe(token);
});

test("non-members and disabled accounts get nothing", async () => {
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
  expect(f.calls.revoke).toEqual([[f.source, f.calls.issue[0]![1]]]);
  expect(readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge).toEqual([]);
});

test("kbIds change re-issues; group removal revokes and clears the account entry", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  await p.reconcile();
  f.provide(["kb1", "kb2"]);
  await p.reconcile();
  expect(f.calls.issue.map((call) => call[2])).toEqual([["kb1"], ["kb1", "kb2"]]);
  expect(readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge[0]!.kbIds).toEqual(["kb1", "kb2"]);
  f.accounts.setGroupMembers(f.group.groupId, []);
  expect(p.entitlements(f.target)).toEqual([]);
  await p.reconcile();
  expect(f.calls.revoke).toEqual([
    [f.source, f.calls.issue[0]![1]],
    [f.source, f.calls.issue[1]![1]],
  ]);
  expect(readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge).toEqual([]);
  expect(JSON.parse(readFileSync(join(f.root, KNOWLEDGE_STATE_FILE), "utf8")).records).toEqual({});
});

test("supervisor failure leaves the row pending without throwing and retries later", async () => {
  const f = await fixture();
  f.provide();
  const p = f.provisioner();
  f.fake.fail = true;
  await p.reconcile();
  expect(p.entitlements(f.target)).toEqual([]);
  expect(Object.values(JSON.parse(readFileSync(join(f.root, KNOWLEDGE_STATE_FILE), "utf8")).records)[0]).toMatchObject({ status: "revoke_pending" });
  f.fake.fail = false;
  await p.reconcile();
  expect(p.entitlements(f.target)).toHaveLength(1);
  // Revoke failure keeps the state row for retry.
  f.accounts.setGroupMembers(f.group.groupId, []);
  f.fake.fail = true;
  await p.reconcile();
  expect(Object.keys(JSON.parse(readFileSync(join(f.root, KNOWLEDGE_STATE_FILE), "utf8")).records)).toHaveLength(1);
  f.fake.fail = false;
  await p.reconcile();
  expect(JSON.parse(readFileSync(join(f.root, KNOWLEDGE_STATE_FILE), "utf8")).records).toEqual({});
});

test("old shared provisions without a knowledge section still parse", async () => {
  const f = await fixture();
  mkdirSync(join(f.root, "users", f.target), { recursive: true });
  writeFileSync(join(f.root, "users", f.target, "provisions.json"), JSON.stringify({ schemaVersion: 1, revision: 1, providers: [], channels: [] }));
  expect(readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge).toEqual([]);
});

test("platform sources use the same issuer lifecycle without a source user", async () => {
  const f = await fixture();
  writeProvisionsRoot(f.root, withKnowledgeProvision(readProvisionsRoot(f.root), {
    knowledgeId: "platform-docs",
    label: "Platform Docs",
    source: { kind: "platform" },
    kbIds: ["kb1"],
    groupIds: [f.group.groupId],
  }));
  const p = f.provisioner();
  await p.reconcile();
  expect(p.entitlements(f.target)).toHaveLength(1);
  expect(f.calls.issue).toHaveLength(1);
  expect(f.calls.issue[0]![0]).toBe("platform");
  expect(f.calls.revoke).toEqual([]);
  expect(p.distributedCounts().get("platform-docs")?.activeAccounts).toBe(1);
  expect(readSharedProvisionsRoot(join(f.root, "users", f.target)).knowledge).toHaveLength(1);
  const statePath = join(f.root, KNOWLEDGE_STATE_FILE);
  expect(Object.keys(JSON.parse(readFileSync(statePath, "utf8")).records)).toHaveLength(1);
});
