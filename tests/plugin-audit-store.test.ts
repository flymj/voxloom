// R6-3 / O4: `plugin_audit` (registry v72) persists every decision about a delegated shared-plugin call: principal = the sharer, requester = the
// member. Same shape and rules as `mcp_audit`: one row per decision, never thrown into the call path, queryable by correlation / run / installation.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) { try { fn(); } catch { /* already closed */ } } });
const X = "11111111-1111-4111-8111-111111111111";

function open() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-plugin-audit-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "registry.sqlite");
  const registry = Registry.open(path);
  cleanup.push(() => registry.close());
  return { registry, path };
}
const row = (over: Partial<Parameters<Registry["recordPluginAudit"]>[0]> = {}) => ({
  correlationId: "corr-1", runRef: "run-1", installationId: "inst-1", pluginId: "dws", actionId: "dws.doc.search", level: "read", outcome: "ok",
  principalAccountId: X, requesterSubjectId: "staff-9", ...over,
});

test("the current schema has the plugin_audit table with the documented columns and indexes", () => {
  const { registry, path } = open();
  expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  const db = new Database(path, { readonly: true });
  expect((db.query("PRAGMA table_info(plugin_audit)").all() as Array<{ name: string }>).map((column) => column.name)).toEqual(
    ["audit_id", "at", "correlation_id", "run_ref", "installation_id", "plugin_id", "action_id", "level", "outcome", "principal_account_id", "requester_subject_id", "detail_json"]);
  expect((db.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='plugin_audit'").all() as Array<{ name: string }>).map((index) => index.name))
    .toEqual(expect.arrayContaining(["idx_plugin_audit_correlation", "idx_plugin_audit_installation"]));
  db.close();
});

test("rows round-trip in order with principal and requester, and filter by correlation, run and installation", () => {
  const { registry } = open();
  const first = registry.recordPluginAudit(row({ outcome: "requested", level: "write", actionId: "dws.todo.self.create" }));
  registry.recordPluginAudit(row({ outcome: "approved", level: "write", actionId: "dws.todo.self.create" }));
  registry.recordPluginAudit(row({ outcome: "ok", level: "write", actionId: "dws.todo.self.create", detail: { code: "none" } }));
  registry.recordPluginAudit(row({ correlationId: "corr-2", runRef: "run-2", installationId: "inst-2", outcome: "refused_level_above_confirmed" }));
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  const mine = registry.listPluginAudit({ correlationId: "corr-1" });
  expect(mine.map((entry) => entry.outcome)).toEqual(["requested", "approved", "ok"]);
  expect(mine[0]).toMatchObject({ auditId: first, runRef: "run-1", installationId: "inst-1", pluginId: "dws", level: "write", principalAccountId: X, requesterSubjectId: "staff-9" });
  expect(mine[2]!.detail).toEqual({ code: "none" });
  expect(registry.listPluginAudit({ runRef: "run-2" }).map((entry) => entry.outcome)).toEqual(["refused_level_above_confirmed"]);
  expect(registry.listPluginAudit({ installationId: "inst-1" })).toHaveLength(3);
  expect(registry.listPluginAudit({})).toHaveLength(4);
  expect(registry.listPluginAudit({ limit: 2 })).toHaveLength(2);
});

test("optional fields stay absent, not empty, and the principal never defaults to the requester", () => {
  const { registry } = open();
  registry.recordPluginAudit({ runRef: "run-3", installationId: "inst-1", pluginId: "a1", actionId: "a1.workitem.get", level: "read", outcome: "budget_exceeded" });
  const [only] = registry.listPluginAudit({ runRef: "run-3" });
  expect(only).toMatchObject({ outcome: "budget_exceeded", detail: {} });
  expect(only!.principalAccountId).toBeUndefined();
  expect(only!.requesterSubjectId).toBeUndefined();
  expect(only!.correlationId).toBeUndefined();
});

test("a registry at v71 (without the table) upgrades in place, keeps its rows and starts an empty audit", () => {
  const { registry, path } = open();
  const installationId = "i-1";
  registry.close();
  const db = new Database(path);
  db.exec("DROP TABLE plugin_audit; UPDATE schema_meta SET version=71 WHERE singleton=1");
  db.close();
  const upgraded = Registry.open(path);
  cleanup.push(() => upgraded.close());
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(upgraded.listPluginAudit({})).toEqual([]);
  upgraded.recordPluginAudit(row({ installationId }));
  expect(upgraded.listPluginAudit({ installationId })).toHaveLength(1);
  // A read-only handle (a tenant worker reading the root) accepts exactly the current schema.
  const readonly = Registry.openReadOnly(path);
  expect(readonly).not.toBeNull();
  expect(readonly!.listPluginAudit({ installationId })).toHaveLength(1);
  readonly!.close();
});
