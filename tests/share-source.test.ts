import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CapabilityShares } from "../src/accounts/capability-shares.ts";
import { createShareNotice, sharePendingText, shareInvalidatedText } from "../src/accounts/share-notice.ts";
import type { InstallationShareSource, ConversationInstallation } from "../src/domain.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { legacyViewOf, pendingShareItems } from "../src/share-source.ts";
import { Registry, REGISTRY_SCHEMA_VERSION, ShareItemError, type AuditActor } from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) { try { registry.close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ORIGIN = "http://127.0.0.1:47821";
const X = "11111111-1111-4111-8111-111111111111";
const Y = "22222222-2222-4222-8222-222222222222";
const OWNER = "00000000-0000-4000-8000-000000000000";
const operator: AuditActor = { kind: "operator", id: "ops" };

function setup(count = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-share-source-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  registries.push(registry);
  const agent = registry.createAgent({ displayName: "Helper", instructions: "x", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  registry.createConnection({ connectionId: "c1", displayName: "Chat", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  const installs = Array.from({ length: count }, (_, i) => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: `g${i}`, conversationKind: "group", displayName: `Group ${i}`, seenAt: 1 });
    return registry.bindGroup("c1", `g${i}`, agent.agentId, null);
  });
  return { root, paths, registry, agent, installs, first: installs[0]! };
}
const audits = (f: ReturnType<typeof setup>, action: string) =>
  (new Database(f.paths.registryDb, { readonly: true }).query("SELECT detail_json,actor_kind,actor_id FROM audit WHERE action=? ORDER BY rowid").all(action) as Array<{ detail_json: string; actor_kind: string | null; actor_id: string | null }>)
    .map((row) => ({ ...JSON.parse(row.detail_json), actor: row.actor_kind === null ? null : { kind: row.actor_kind, id: row.actor_id } }));
const tool = (name: string, level: "read" | "write" | "high", requestedLevel = level) => ({ name, level, requestedLevel, confirmedLevel: "read" as const });
const source = (accountId: string | null, tools: ReturnType<typeof tool>[], fingerprint = "fp1"): InstallationShareSource =>
  ({ accountId, plugins: [], mcp: [{ serverId: "crm", fingerprint, confirmedAt: 5, tools }], confirmations: [] });
const derived = (i: ConversationInstallation) => ({ mode: i.groupShareMode, source: i.shareSourceAccountId, plugins: i.sharedPluginIds, mcp: i.sharedMcp });

test("the registry is at the current schema and a fresh installation shares nothing", () => {
  const f = setup();
  expect(f.registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(f.first.shareSource).toBeNull();
  expect(derived(f.first)).toEqual({ mode: "none", source: null, plugins: [], mcp: [] });
});

test("v70 -> v71 maps every legacy mode 1:1 and the derived views equal the pre-migration values", () => {
  const f = setup(5);
  const [none, hostMcp, sourceMcp, account, emptyMcp] = f.installs as [ConversationInstallation, ConversationInstallation, ConversationInstallation, ConversationInstallation, ConversationInstallation];
  const file = f.paths.registryDb;
  f.registry.close();
  const db = new Database(file);
  const legacy = db.query("UPDATE installations SET group_share_mode=?, share_source_account_id=?, shared_plugin_ids_json=?, shared_mcp_json=? WHERE installation_id=?");
  const entry = (extra: object = {}) => ({ serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }, { name: "wipe", access: "high" }], fingerprint: "fp", confirmedAt: 1234, ...extra });
  legacy.run("none", null, "[]", "[]", none.installationId);
  legacy.run("mcp", null, "[]", JSON.stringify([entry()]), hostMcp.installationId);
  legacy.run("mcp", X, "[]", JSON.stringify([entry({ tools: ["lookup", { name: "submit", access: "write" }] })]), sourceMcp.installationId);
  legacy.run("account", X, JSON.stringify(["a1", "dws"]), "[]", account.installationId);
  legacy.run("mcp", X, "[]", "[]", emptyMcp.installationId);
  db.query("UPDATE installations SET share_source_json=NULL").run();
  db.exec("UPDATE schema_meta SET version=70");
  db.exec("ALTER TABLE installations DROP COLUMN share_source_json");
  db.close();
  // what the old reader would have shown
  const before = { hostMcp: derivedFromLegacyRow(file, hostMcp.installationId), sourceMcp: derivedFromLegacyRow(file, sourceMcp.installationId), account: derivedFromLegacyRow(file, account.installationId) };
  const upgraded = Registry.open(file);
  registries.push(upgraded);
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  const get = (i: ConversationInstallation) => upgraded.getInstallation(i.installationId)!;
  expect(get(none).shareSource).toBeNull();
  expect(derived(get(none))).toEqual({ mode: "none", source: null, plugins: [], mcp: [] });
  expect(get(hostMcp).shareSource).toEqual({
    accountId: null, plugins: [],
    mcp: [{ serverId: "crm", fingerprint: "fp", confirmedAt: 1234, tools: [
      { name: "lookup", level: "read", requestedLevel: "read", confirmedLevel: "read" },
      { name: "submit", level: "write", requestedLevel: "write", confirmedLevel: "write" },
      { name: "wipe", level: "high", requestedLevel: "high", confirmedLevel: "high" },
    ] }],
    confirmations: [
      { item: "mcp:crm/submit", level: "write", confirmedBy: { kind: "operator" }, confirmedAt: 1234, fingerprint: "fp" },
      { item: "mcp:crm/wipe", level: "high", confirmedBy: { kind: "operator" }, confirmedAt: 1234, fingerprint: "fp" },
    ],
  });
  expect(derived(get(hostMcp))).toEqual(before.hostMcp);
  expect(derived(get(sourceMcp))).toEqual(before.sourceMcp);
  expect(get(sourceMcp).sharedMcp[0]!.tools).toEqual([{ name: "lookup", access: "read" }, { name: "submit", access: "write" }]);
  expect(get(account).shareSource).toEqual({ accountId: X, plugins: [{ pluginId: "a1", confirmedLevel: "read" }, { pluginId: "dws", confirmedLevel: "read" }], mcp: [], confirmations: [] });
  expect(derived(get(account))).toEqual(before.account);
  expect(get(emptyMcp).shareSource).toEqual({ accountId: X, plugins: [], mcp: [], confirmations: [] });
  expect(derived(get(emptyMcp))).toEqual({ mode: "mcp", source: X, plugins: [], mcp: [] });
  // R6-3: "account" without plugins is just a source with nothing shared yet (the fail-closed legacy flag is gone); it reads as mcp
  const emptyAccount = upgraded.setInstallationGroupSharing(emptyMcp.installationId, { mode: "account", sourceAccountId: X, pluginIds: [] }, get(emptyMcp).revision, "operator");
  expect(emptyAccount.shareSource).toEqual({ accountId: X, plugins: [], mcp: [], confirmations: [] });
  expect("legacyAccountMode" in emptyAccount.shareSource!).toBe(false);
  expect(derived(emptyAccount)).toEqual({ mode: "mcp", source: X, plugins: [], mcp: [] });
  // the legacy columns are kept for a downgrade
  const raw = new Database(file, { readonly: true }).query("SELECT group_share_mode,share_source_account_id FROM installations WHERE installation_id=?").get(account.installationId);
  expect(raw).toEqual({ group_share_mode: "account", share_source_account_id: X });
});
function derivedFromLegacyRow(file: string, id: string): ReturnType<typeof derived> {
  const row = new Database(file, { readonly: true }).query("SELECT group_share_mode,share_source_account_id,shared_plugin_ids_json,shared_mcp_json FROM installations WHERE installation_id=?").get(id) as Record<string, string | null>;
  const raw = JSON.parse(row.shared_mcp_json!) as Array<{ serverId: string; tools: Array<string | { name: string; access: string }>; fingerprint: string; confirmedAt: number }>;
  return {
    mode: row.group_share_mode as ConversationInstallation["groupShareMode"], source: row.share_source_account_id ?? null, plugins: JSON.parse(row.shared_plugin_ids_json!) as string[],
    mcp: raw.map((s) => ({ serverId: s.serverId, fingerprint: s.fingerprint, confirmedAt: s.confirmedAt, tools: s.tools.map((t) => typeof t === "string" ? { name: t, access: "read" as const } : { name: t.name, access: t.access as "read" | "write" | "high" }) })),
  };
}

test("confirmation rule: host scope, the acting source account and the operator for the platform owner confirm at once", () => {
  const f = setup(3);
  const [host, own, owner] = f.installs as [ConversationInstallation, ConversationInstallation, ConversationInstallation];
  const hostSet = f.registry.setInstallationShareSource(host.installationId, source(null, [tool("submit", "write")]), host.revision, { actor: operator });
  expect(hostSet.shareSource!.mcp[0]!.tools[0]).toMatchObject({ requestedLevel: "write", confirmedLevel: "write" });
  expect(hostSet.shareSource!.confirmations).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write", confirmedBy: { kind: "operator", id: "ops" }, fingerprint: "fp1" })]);
  expect(hostSet.sharedMcp[0]!.tools).toEqual([{ name: "submit", access: "write" }]);
  const ownSet = f.registry.setInstallationShareSource(own.installationId, source(X, [tool("wipe", "high")]), own.revision, { actor: { kind: "account", id: X } });
  expect(ownSet.shareSource!.mcp[0]!.tools[0]).toMatchObject({ requestedLevel: "high", confirmedLevel: "high" });
  expect(ownSet.shareSource!.confirmations[0]!.confirmedBy).toEqual({ kind: "account", id: X });
  const ownerSet = f.registry.setInstallationShareSource(owner.installationId, source(OWNER, [tool("submit", "write")]), owner.revision, { actor: operator, platformOwnerAccountId: OWNER });
  expect(ownerSet.shareSource!.mcp[0]!.tools[0]!.confirmedLevel).toBe("write");
  expect(audits(f, "share.requested")).toHaveLength(3);
  expect(audits(f, "share.confirmed")[0]).toMatchObject({ item: "mcp:crm/submit", level: "write", confirmedBy: { kind: "operator", id: "ops" }, fingerprint: "fp1", actor: { kind: "operator", id: "ops" } });
});

test("an operator raising a tool of another account stays pending (derived access read) until that account confirms", () => {
  const f = setup();
  const set = f.registry.setInstallationShareSource(f.first.installationId, source(X, [tool("lookup", "read"), tool("submit", "write")]), f.first.revision, { actor: operator, platformOwnerAccountId: OWNER });
  expect(set.shareSource!.mcp[0]!.tools).toEqual([
    { name: "lookup", level: "read", requestedLevel: "read", confirmedLevel: "read" },
    { name: "submit", level: "write", requestedLevel: "write", confirmedLevel: "read" },
  ]);
  expect(set.sharedMcp[0]!.tools).toEqual([{ name: "lookup", access: "read" }, { name: "submit", access: "read" }]);
  expect(pendingShareItems(set.shareSource)).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write", confirmedLevel: "read" })]);
  expect(audits(f, "share.requested")).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write", by: { kind: "operator", id: "ops" } })]);
  expect(audits(f, "share.confirmed")).toEqual([]);
  // re-saving the same request is not a new request
  const again = f.registry.setInstallationShareSource(f.first.installationId, source(X, [tool("lookup", "read"), tool("submit", "write")]), set.revision, { actor: operator });
  expect(audits(f, "share.requested")).toHaveLength(1);
  expect(pendingShareItems(again.shareSource)).toHaveLength(1);
});

test("confirm: only the source account, only a pending item at exactly its requested level; it records the confirmation", () => {
  const f = setup();
  const set = f.registry.setInstallationShareSource(f.first.installationId, source(X, [tool("submit", "write"), tool("wipe", "high")]), f.first.revision, { actor: operator });
  const id = f.first.installationId;
  expect(() => f.registry.confirmShareItems(id, Y, [{ item: "mcp:crm/submit", level: "write" }])).toThrow(ShareItemError);
  expect(() => f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/submit", level: "high" }])).toThrow(ShareItemError);
  expect(() => f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/missing", level: "write" }])).toThrow(ShareItemError);
  expect(f.registry.getInstallation(id)!.revision).toBe(set.revision);
  const confirmed = f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/submit", level: "write" }], { acknowledged: ["share_write"] });
  expect(confirmed.shareSource!.mcp[0]!.tools.map((t) => t.confirmedLevel)).toEqual(["write", "read"]);
  expect(confirmed.sharedMcp[0]!.tools).toEqual([{ name: "submit", access: "write" }, { name: "wipe", access: "read" }]);
  expect(confirmed.shareSource!.confirmations).toEqual([{ item: "mcp:crm/submit", level: "write", confirmedBy: { kind: "account", id: X }, confirmedAt: expect.any(Number), fingerprint: "fp1" }]);
  expect(audits(f, "share.confirmed")).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write", confirmedBy: { kind: "account", id: X }, fingerprint: "fp1", actor: { kind: "account", id: X } })]);
  expect(pendingShareItems(confirmed.shareSource).map((p) => p.item)).toEqual(["mcp:crm/wipe"]);
  // the legacy columns follow
  const raw = new Database(f.paths.registryDb, { readonly: true }).query("SELECT shared_mcp_json FROM installations WHERE installation_id=?").get(id) as { shared_mcp_json: string };
  expect(JSON.parse(raw.shared_mcp_json)[0].tools).toEqual([{ name: "submit", access: "write" }, { name: "wipe", access: "read" }]);
});

test("decline drops the request back to what is confirmed and audits it", () => {
  const f = setup();
  const id = f.first.installationId;
  f.registry.setInstallationShareSource(id, source(X, [tool("submit", "write")]), f.first.revision, { actor: operator });
  expect(() => f.registry.declineShareItems(id, X, [{ item: "mcp:crm/lookup" }])).toThrow(ShareItemError);
  const declined = f.registry.declineShareItems(id, X, [{ item: "mcp:crm/submit" }]);
  expect(declined.shareSource!.mcp[0]!.tools[0]).toMatchObject({ requestedLevel: "read", confirmedLevel: "read", level: "write" });
  expect(pendingShareItems(declined.shareSource)).toEqual([]);
  expect(audits(f, "share.declined")).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write", by: { kind: "account", id: X } })]);
});

test("plugins are confirmed the same way as plugin:<id>; the default is read", () => {
  const f = setup();
  const id = f.first.installationId;
  const set = f.registry.setInstallationShareSource(id, { accountId: X, plugins: [{ pluginId: "a1", confirmedLevel: "read", requestedLevel: "write" }, { pluginId: "dws", confirmedLevel: "read" }], mcp: [], confirmations: [] }, f.first.revision, { actor: operator });
  expect(set.groupShareMode).toBe("account"); expect(set.sharedPluginIds).toEqual(["a1", "dws"]);
  expect(pendingShareItems(set.shareSource)).toEqual([expect.objectContaining({ item: "plugin:a1", level: "write" })]);
  const confirmed = f.registry.confirmShareItems(id, X, [{ item: "plugin:a1", level: "write" }], { acknowledged: ["share_write"] });
  expect(confirmed.shareSource!.plugins).toEqual([{ pluginId: "a1", confirmedLevel: "write", requestedLevel: "write" }, { pluginId: "dws", confirmedLevel: "read" }]);
  expect(confirmed.shareSource!.confirmations[0]).toMatchObject({ item: "plugin:a1", level: "write", confirmedBy: { kind: "account", id: X } });
});

test("a different fingerprint voids a stored confirmation when the share is saved again", () => {
  const f = setup();
  const id = f.first.installationId;
  const set = f.registry.setInstallationShareSource(id, source(null, [tool("submit", "write")]), f.first.revision, { actor: operator });
  expect(set.shareSource!.mcp[0]!.tools[0]!.confirmedLevel).toBe("write");
  // host scope confirms by itself again with the new fingerprint, but through the account path it must be asked anew
  const moved = f.registry.setInstallationShareSource(id, source(X, [tool("submit", "write")], "fp1"), set.revision, { actor: operator });
  expect(moved.shareSource!.mcp[0]!.tools[0]!.confirmedLevel).toBe("read");
  const confirmed = f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/submit", level: "write" }]);
  const changed = f.registry.setInstallationShareSource(id, source(X, [tool("submit", "write")], "fp2"), confirmed.revision, { actor: operator });
  expect(changed.shareSource!.mcp[0]!.tools[0]).toMatchObject({ requestedLevel: "write", confirmedLevel: "read" });
  expect(changed.shareSource!.confirmations).toEqual([]);
  // lowering the request lowers the confirmed level; the original consent is kept at the lower level
  const high = f.registry.setInstallationShareSource(id, source(null, [tool("submit", "high")]), changed.revision, { actor: operator });
  const lowered = f.registry.setInstallationShareSource(id, source(null, [tool("submit", "high", "write")]), high.revision, { actor: operator });
  expect(lowered.shareSource!.mcp[0]!.tools[0]).toMatchObject({ requestedLevel: "write", confirmedLevel: "write" });
  expect(lowered.shareSource!.confirmations).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write" })]);
});

test("fingerprint invalidation: confirmed write tools fall back to read, the confirmation goes, an audit is written; it is idempotent", () => {
  const f = setup();
  const id = f.first.installationId;
  f.registry.setInstallationShareSource(id, source(X, [tool("lookup", "read"), tool("submit", "write")]), f.first.revision, { actor: operator });
  f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/submit", level: "write" }]);
  const result = f.registry.invalidateShareConfirmations(id, "crm", "fingerprint_changed")!;
  expect(result.items).toEqual(["mcp:crm/submit"]);
  expect(result.installation.shareSource!.mcp[0]!.tools.map((t) => t.confirmedLevel)).toEqual(["read", "read"]);
  expect(result.installation.sharedMcp[0]!.tools).toEqual([{ name: "lookup", access: "read" }, { name: "submit", access: "read" }]);
  expect(result.installation.shareSource!.confirmations).toEqual([]);
  expect(audits(f, "share.confirmation_invalidated")).toEqual([expect.objectContaining({ item: "mcp:crm/submit", reason: "fingerprint_changed", actor: { kind: "system", id: null } })]);
  expect(f.registry.invalidateShareConfirmations(id, "crm", "fingerprint_changed")).toBeNull();
  expect(audits(f, "share.confirmation_invalidated")).toHaveLength(1);
});

test("the three writers produce identical derived views: adapters and setInstallationShareSource", () => {
  const f = setup(2);
  const [a, b] = f.installs as [ConversationInstallation, ConversationInstallation];
  const servers = [{ serverId: "crm", tools: [{ name: "lookup", access: "read" as const }, { name: "submit", access: "write" as const }], fingerprint: "fp1", confirmedAt: 77 }];
  f.registry.setInstallationGroupSharing(a.installationId, { mode: "mcp", sourceAccountId: null, pluginIds: [] }, a.revision, "operator", { actor: operator });
  const viaAdapter = f.registry.setInstallationSharedMcp(a.installationId, servers, f.registry.getInstallation(a.installationId)!.revision, { actor: operator });
  const viaWriter = f.registry.setInstallationShareSource(b.installationId, { accountId: null, plugins: [], mcp: [{ serverId: "crm", fingerprint: "fp1", confirmedAt: 77, tools: [tool("lookup", "read"), tool("submit", "write")] }], confirmations: [] }, b.revision, { actor: operator });
  expect(derived(viaAdapter)).toEqual(derived(viaWriter));
  expect(derived(viaAdapter)).toEqual({ mode: "mcp", source: null, plugins: [], mcp: [{ serverId: "crm", fingerprint: "fp1", confirmedAt: 77, tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }] }] });
  expect(legacyViewOf(viaAdapter.shareSource)).toEqual({ groupShareMode: "mcp", shareSourceAccountId: null, sharedPluginIds: [], sharedMcp: viaAdapter.sharedMcp });
  // the legacy audit rows keep being written by the adapters
  expect(audits(f, "installation.shared_mcp")).toHaveLength(1);
  expect(audits(f, "installation.group_sharing")).toHaveLength(1);
  // mode switches through the group-sharing adapter: account drops tools of a moved source, none clears everything
  const account = f.registry.setInstallationGroupSharing(a.installationId, { mode: "account", sourceAccountId: X, pluginIds: ["a1"] }, viaAdapter.revision, "operator", { actor: operator });
  expect(account.shareSource).toMatchObject({ accountId: X, plugins: [{ pluginId: "a1", confirmedLevel: "read" }], mcp: [] });
  const none = f.registry.setInstallationGroupSharing(a.installationId, { mode: "none", sourceAccountId: null, pluginIds: [] }, account.revision, "operator", { actor: operator });
  expect(none.shareSource).toBeNull(); expect(derived(none)).toEqual({ mode: "none", source: null, plugins: [], mcp: [] });
});

test("rebind and unbind clear the share and the legacy columns", () => {
  const f = setup();
  const id = f.first.installationId;
  const set = f.registry.setInstallationShareSource(id, source(null, [tool("submit", "write")]), f.first.revision, { actor: operator });
  const rebound = f.registry.rebindInstallation(id, f.agent.agentId, set.revision);
  expect(rebound.shareSource).toBeNull(); expect(derived(rebound)).toEqual({ mode: "none", source: null, plugins: [], mcp: [] });
  const raw = new Database(f.paths.registryDb, { readonly: true }).query("SELECT share_source_json,shared_mcp_json,group_share_mode FROM installations WHERE installation_id=?").get(id);
  expect(raw).toEqual({ share_source_json: null, shared_mcp_json: "[]", group_share_mode: "none" });
});

// --- the personal endpoints ---
const user = (id: string) => ({ userId: id, username: id.slice(0, 4), displayName: id.slice(0, 4), enabled: true });
function http(f: ReturnType<typeof setup>) {
  const shares = new CapabilityShares({ registry: f.registry, origin: ORIGIN, auth: { user: (request) => { const id = request.headers.get("x-test-user"); return id === null ? null : user(id); } } });
  return (method: string, path: string, as: string | null, body?: unknown, headers: Record<string, string> = {}) =>
    shares.handle(new Request(`${ORIGIN}${path}`, { method, headers: { ...(as === null ? {} : { "x-test-user": as }), origin: ORIGIN, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
}

test("POST capability-shares/:id/confirm and /decline: origin, ack, owner and pending are enforced; the list shows pending and confirmations", async () => {
  const f = setup();
  const id = f.first.installationId;
  f.registry.setInstallationShareSource(id, source(X, [tool("submit", "write"), tool("wipe", "high")]), f.first.revision, { actor: operator });
  const call = http(f);
  const path = `/api/auth/v1/capability-shares/${id}`;
  const listed = await (await call("GET", "/api/auth/v1/capability-shares", X))!.json() as { shares: any[] };
  expect(listed.shares[0].pending).toEqual([{ item: "mcp:crm/submit", level: "write", confirmedLevel: "read" }, { item: "mcp:crm/wipe", level: "high", confirmedLevel: "read" }]);
  expect(listed.shares[0].sharedMcp[0].tools[0]).toMatchObject({ name: "submit", access: "read", requestedLevel: "write", level: "write" });
  const item = { items: [{ item: "mcp:crm/submit", level: "write" }] };
  expect((await call("POST", `${path}/confirm`, null, item))!.status).toBe(401);
  expect((await call("POST", `${path}/confirm`, X, item, { origin: "http://evil.example" }))!.status).toBe(403);
  expect((await call("POST", `${path}/confirm`, X, { ...item, acknowledged: [] }))!.status).toBe(409);
  expect((await call("POST", `${path}/confirm`, X, { items: [], acknowledged: ["share_write"] }))!.status).toBe(400);
  expect((await call("POST", `${path}/confirm`, Y, { ...item, acknowledged: ["share_write"] }))!.status).toBe(404);
  // a high item needs share_high; share_write is not enough
  const high = { items: [{ item: "mcp:crm/wipe", level: "high" }] };
  expect((await call("POST", `${path}/confirm`, X, { ...high, acknowledged: ["share_write"] }))!.status).toBe(409);
  expect((await call("POST", `${path}/confirm`, X, { ...item, acknowledged: ["share_write"] }))!.status).toBe(204);
  expect((await call("POST", `${path}/confirm`, X, { ...item, acknowledged: ["share_write"] }))!.status).toBe(409); // no longer pending
  expect((await call("POST", `${path}/decline`, X, { items: [{ item: "mcp:crm/wipe" }] }))!.status).toBe(204);
  const after = f.registry.getInstallation(id)!;
  expect(after.sharedMcp[0]!.tools).toEqual([{ name: "submit", access: "write" }, { name: "wipe", access: "read" }]);
  expect(pendingShareItems(after.shareSource)).toEqual([]);
  const relisted = await (await call("GET", "/api/auth/v1/capability-shares", X))!.json() as { shares: any[] };
  expect(relisted.shares[0].confirmations).toEqual([expect.objectContaining({ item: "mcp:crm/submit", level: "write", confirmedBy: { kind: "account", id: X } })]);
});

test("withdraw clears the shareSource, the legacy columns and every confirmation, and audits share.withdrawn by the source account", async () => {
  const f = setup();
  const id = f.first.installationId;
  f.registry.setInstallationShareSource(id, source(X, [tool("submit", "write")]), f.first.revision, { actor: operator });
  f.registry.confirmShareItems(id, X, [{ item: "mcp:crm/submit", level: "write" }]);
  const call = http(f);
  expect((await call("POST", `/api/auth/v1/capability-shares/${id}/withdraw`, X))!.status).toBe(204);
  const after = f.registry.getInstallation(id)!;
  expect(after.shareSource).toBeNull(); expect(derived(after)).toEqual({ mode: "none", source: null, plugins: [], mcp: [] });
  expect(audits(f, "share.withdrawn")).toEqual([expect.objectContaining({ by: { kind: "source_withdrawn", id: X }, actor: { kind: "source_withdrawn", id: X } })]);
  expect(f.registry.latestGroupSharingChange(id)!.by).toBe("source_withdrawn");
});

// --- the DMs ---
test("the pending DM names the group and items, carries the wording and the login link; no binding means no message", () => {
  const f = setup();
  const set = f.registry.setInstallationShareSource(f.first.installationId, source(X, [tool("submit", "write")]), f.first.revision, { actor: operator });
  const sent: Array<{ identity: unknown; key: string; text: string }> = [];
  const identities = new Map([[X, [{ clientId: "app", corpId: "corp", subjectId: "staff-1" }]]]);
  const notice = createShareNotice({
    conversationName: (i) => f.registry.getDiscovered(i.connectionId, i.conversationId)?.displayName ?? i.conversationId,
    identities: (accountId) => identities.get(accountId) ?? [],
    notify: (identity, key, text) => { sent.push({ identity, key, text }); return true; },
    loginLink: (accountId, identity) => `https://console.example/login/link/${accountId}-${identity.subjectId}`,
  });
  notice.pending(set, X, pendingShareItems(set.shareSource));
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toBe("群「Group 0」的管理员希望用你的身份执行写操作：crm/submit（写）。同意后群里任何成员都能以你的身份执行这些操作，不会再逐次问你。打开管理台「共享给群」确认或拒绝：https://console.example/login/link/" + X + "-staff-1");
  expect(sent[0]!.text).toBe(sharePendingText("Group 0", [{ item: "mcp:crm/submit", level: "write" }], `https://console.example/login/link/${X}-staff-1`));
  expect(sent[0]!.key).toContain(set.installationId);
  notice.pending(set, Y, pendingShareItems(set.shareSource)); // Y has no DingTalk binding
  expect(sent).toHaveLength(1);
  notice.invalidated(set, X, ["mcp:crm/submit"]);
  expect(sent[1]!.text).toBe("你共享给群「Group 0」的 crm/submit 配置发生了变化，写权限已回落为只读；如需恢复请重新确认。");
  expect(sent[1]!.text).toBe(shareInvalidatedText("Group 0", ["mcp:crm/submit"]));
  // a failing sender never throws into the caller
  createShareNotice({ conversationName: () => "g", identities: () => { throw new Error("db"); }, notify: () => true }).pending(set, X, []);
});
