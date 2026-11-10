import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, readSharedProvisionsRoot, withKnowledgeProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { KnowledgeEntitlementAuthority } from "../src/knowledge/knowledge-entitlement-authority.ts";
import { KNOWLEDGE_STATE_FILE, KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import type { KnowledgeProvisionSource } from "../src/knowledge/knowledge-provision-source.ts";
import type { KnowledgeProvisionIssuer, KnowledgeTokenAuthority } from "../src/knowledge/supervise-client.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sharedToken = `SHARED-${"c".repeat(40)}`;

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-entitlement-authority-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const sourceAccount = (await accounts.register({ username: "source", password: "a-secure-password" })).user.userId;
  const caller = (await accounts.register({ username: "caller", password: "a-secure-password" })).user.userId;
  const group = accounts.createGroup({ name: "Readers" });
  accounts.setGroupMembers(group.groupId, [sourceAccount, caller]);
  const sourcePaths = prepareAccountTenant(paths, sourceAccount).paths;
  prepareAccountTenant(paths, caller);
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  cleanups.push(() => upstream.stop(true));
  const mcpUrl = `http://127.0.0.1:${upstream.port}/mcp/`;
  let authorityGeneration = 1;
  const authorityServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const match = /^\/v1\/tenants\/([^/]+)\/authority$/u.exec(new URL(request.url).pathname);
    if (match === null) return new Response("not found", { status: 404 });
    const accountId = decodeURIComponent(match[1]!);
    return Response.json({ source: { kind: "account", accountId }, authorityId: `authority-${authorityGeneration}`, mcpUrl });
  } });
  cleanups.push(() => authorityServer.stop(true));
  const issuerOrigin = `http://127.0.0.1:${authorityServer.port}`;
  const issuer: KnowledgeProvisionIssuer = {
    async describe(source: KnowledgeProvisionSource): Promise<KnowledgeTokenAuthority | null> {
      if (source.kind !== "account") return null;
      const response = await fetch(`${issuerOrigin}/v1/tenants/${source.accountId}/authority`);
      if (!response.ok) return null;
      const body = await response.json() as { source: KnowledgeProvisionSource; authorityId: string; mcpUrl: string };
      return { source: body.source, authorityId: body.authorityId, issuerOrigin, mcpUrl: body.mcpUrl };
    },
    inspect: async () => ({ status: "unavailable" }),
    issue: async () => sharedToken,
    revoke: async () => "revoked",
  };
  const provisioner = new KnowledgeProvisioner({ paths, registry, issuer });
  const authority = new KnowledgeEntitlementAuthority({
    paths, registry, issuer, entitlements: accountId => provisioner.entitlements(accountId),
  });
  const share = async (source = sourceAccount) => {
    writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
      knowledgeId: "docs", label: "Docs", source: { accountId: source }, kbIds: ["manual"], groupIds: [group.groupId],
    }));
    await provisioner.reconcile();
  };
  await share();
  return {
    root, paths, registry, accounts, sourceAccount, caller, group, sourcePaths, issuer, provisioner, authority, share, sharedToken,
    mcpUrl, issuerOrigin, rotateAuthority: () => { authorityGeneration++; },
  };
}

function mutateState(root: string, mutate: (state: any) => void): void {
  const path = join(root, KNOWLEDGE_STATE_FILE);
  const state = JSON.parse(readFileSync(path, "utf8"));
  mutate(state);
  writeFileSync(path, JSON.stringify(state));
}

test("authority validates a real active issuance and versions a new issuance without secrets", async () => {
  const f = await fixture();
  const first = await f.authority.snapshot(f.caller);
  expect(first.status).toBe("ready");
  expect(first.entitlements.map(entry => entry.knowledgeId)).toEqual(["docs"]);
  expect(first.sourceVersions["p:docs"]).toMatch(/^[a-f0-9]{64}$/u);
  expect(first.version).toMatch(/^[a-f0-9]{64}$/u);
  f.accounts.setGroupMembers(f.group.groupId, []);
  await f.provisioner.reconcile();
  f.accounts.setGroupMembers(f.group.groupId, [f.sourceAccount, f.caller]);
  await f.provisioner.reconcile();
  const second = await f.authority.snapshot(f.caller);
  expect(second.status).toBe("ready");
  expect(second.sourceVersions["p:docs"]).not.toBe(first.sourceVersions["p:docs"]);
  expect(second.version).not.toBe(first.version);
  const serialized = JSON.stringify({ sourceVersions: second.sourceVersions, version: second.version, issues: second.issues });
  for (const forbidden of [sharedToken, f.mcpUrl, f.issuerOrigin, f.root, "authorizationEpoch", "issuedAt"]) {
    expect(serialized).not.toContain(forbidden);
  }
});

test("authority rejects forged principal and forged authority identity even when credential bytes still match", async () => {
  for (const forge of ["principal", "authorityId", "issuerOrigin"] as const) {
    const f = await fixture();
    mutateState(f.root, state => {
      const record = state.records[state.current[`${f.caller}|docs`]];
      if (forge === "principal") record.principal = `voxloom:${f.caller}:docs:forged`;
      else record.authority[forge] = "forged";
    });
    const snapshot = await f.authority.snapshot(f.caller);
    expect(snapshot.status, forge).toBe("partial");
    expect(snapshot.entitlements, forge).toEqual([]);
    expect(snapshot.issues.length, forge).toBeGreaterThan(0);
  }
});

test("authority treats configuration, state, tenant credential, Registry and describe failures as unavailable", async () => {
  for (const failure of ["configuration", "state", "tenant", "registry", "describe", "describe_sync"] as const) {
    const f = await fixture();
    let authority = f.authority;
    if (failure === "configuration") writeFileSync(join(f.root, "provisions.json"), "{");
    if (failure === "state") writeFileSync(join(f.root, KNOWLEDGE_STATE_FILE), "{");
    if (failure === "tenant") writeFileSync(join(f.paths.root, "users", f.caller, "provisions.json"), "{");
    if (failure === "registry") authority = new KnowledgeEntitlementAuthority({
      paths: f.paths,
      registry: { accounts: () => { throw new Error("registry unavailable"); } },
      issuer: f.issuer,
      entitlements: accountId => f.provisioner.entitlements(accountId),
    });
    if (failure === "describe" || failure === "describe_sync") authority = new KnowledgeEntitlementAuthority({
      paths: f.paths,
      registry: f.registry,
      issuer: { ...f.issuer, describe: failure === "describe"
        ? async () => { throw new Error("issuer unavailable"); }
        : () => { throw new Error("issuer unavailable"); } },
      entitlements: accountId => f.provisioner.entitlements(accountId),
    });
    const snapshot = await authority.snapshot(f.caller);
    expect(snapshot.status, failure).toBe("unavailable");
    expect(snapshot.entitlements, failure).toEqual([]);
    expect(snapshot.issues, failure).not.toEqual([]);
  }
});

test("source reassignment and reconcile changes the snapshot version with identical credentials and KBs", async () => {
  const f = await fixture();
  const before = await f.authority.snapshot(f.caller);
  const other = (await f.accounts.register({ username: "other-source", password: "a-secure-password" })).user.userId;
  f.accounts.setGroupMembers(f.group.groupId, [f.sourceAccount, f.caller, other]);
  // The replacement issuer serves the same endpoint, credential and KB allowlist;
  // only its source identity and newly allocated issuance distinguish it.
  const replacementPaths = prepareAccountTenant(f.paths, other).paths;
  mkdirSync(join(replacementPaths.root, "knowloom"), { recursive: true });
  writeFileSync(join(replacementPaths.root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: "voxloom.knowloom.endpoint.v1", url: f.mcpUrl, token: "unused-by-this-issuer",
  }));
  await f.share(other);
  const after = await f.authority.snapshot(f.caller);
  expect(after.status).toBe("ready");
  expect(after.sourceVersions["p:docs"]).not.toBe(before.sourceVersions["p:docs"]);
  expect(after.version).not.toBe(before.version);
  expect(readSharedProvisionsRoot(join(f.root, "users", f.caller)).knowledge[0]?.token).toBe(sharedToken);
});
