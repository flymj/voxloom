import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { resolvePaths } from "../src/config/paths.ts";
import type { McpServerConfig } from "../src/config/settings.ts";
import { createMcpAuditSink } from "../src/mcp/audit-sink.ts";
import { startMcpMountServer, type McpMountServerHandle } from "../src/mcp/mount-server.ts";
import { createMcpClient } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function setup(answer: "approved" | "rejected" = "approved") {
  const upstream = startMockMcpServer();
  cleanup.push(() => upstream.stop());
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-audit-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = Registry.open(join(dir, "registry.sqlite"));
  cleanup.push(() => registry.close());
  const store = CredentialStore.open(resolvePaths(dir).credentialsFile);
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  const server = { serverId: "quotes", label: "Quotes", url: upstream.url, transport: "streamable-http", auth: { kind: "bearer" }, timeoutMs: 5000, readOnly: false, createdAt: new Date().toISOString() } as McpServerConfig;
  const mount: McpMountServerHandle = await startMcpMountServer({
    resolveServer: () => server, createClient: (c) => createMcpClient(store, c),
    confirmation: { request: async () => answer }, audit: createMcpAuditSink(registry, { stdout: false }),
  });
  cleanup.push(() => mount.close());
  const call = async (token: string, name: string, args: unknown = {}) => {
    const response = await fetch(mount.url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return await response.json();
  };
  return { registry, mount, call, dir };
}

test("the registry is schema 71 (R6-1) with actor columns on audit and the mcp_audit table", async () => {
  const { registry, dir } = await setup();
  expect(REGISTRY_SCHEMA_VERSION).toBe(71);
  expect(registry.schemaVersion()).toBe(71);
  const db = new Database(join(dir, "registry.sqlite"), { readonly: true });
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
  expect(columns("audit")).toEqual(expect.arrayContaining(["actor_kind", "actor_id"]));
  expect(columns("mcp_audit")).toEqual(["audit_id", "at", "correlation_id", "run_ref", "server_id", "tool", "tier", "level", "outcome", "installation_id", "sender_id", "principal_account_id", "requester_subject_id", "detail_json"]);
  db.close();
});

test("every outcome of every tier is persisted with correlation, principal and requester", async () => {
  const { registry, mount, call } = await setup("rejected");
  const grant = mount.issueGrant({ runRef: "run-a", correlationId: "corr-a", principalAccountId: "acct-source", requesterSubjectId: "staff-9", serverIds: ["quotes"] });
  await call(grant.token, "quotes__get_quote", { symbol: "AAPL" }); // read ok
  await call(grant.token, "quotes__submit_order", { symbol: "AAPL" }); // write rejected by the confirmation port
  await call(grant.token, "quotes__no_such_tool"); // unknown_tool
  await call(grant.token, "other__x"); // server not in the grant
  const rows = registry.listMcpAudit({ correlationId: "corr-a" });
  expect(rows.map((row) => [row.tier, row.outcome])).toEqual([["read", "ok"], ["write", "rejected"], ["read", "unknown_tool"], ["read", "unknown_tool"]]);
  for (const row of rows) expect(row).toMatchObject({ runRef: "run-a", correlationId: "corr-a", principalAccountId: "acct-source", requesterSubjectId: "staff-9" });
  expect(registry.listMcpAudit({ runRef: "run-a" })).toHaveLength(4);
});

test("a restricted group grant keeps installation and sender, and its write results also stay in the compatibility audit rows", async () => {
  const { registry, mount, call } = await setup("approved");
  const installation = "inst-1";
  const grant = mount.issueGrant({
    runRef: "run-g", correlationId: "run-g", principalAccountId: "acct-source", requesterSubjectId: "staff-1", serverIds: ["quotes"],
    restrict: { tools: new Map([["quotes", new Map([["get_quote", "read" as const], ["submit_order", "write" as const]])]]), maxWriteCalls: 1, context: { installationId: installation, senderId: "staff-1" } },
  });
  await call(grant.token, "quotes__submit_order", { symbol: "AAPL" }); // ok
  await call(grant.token, "quotes__submit_order", { symbol: "AAPL" }); // budget_exceeded
  await call(grant.token, "quotes__get_quote", { symbol: "AAPL" }); // read ok
  const rows = registry.listMcpAudit({ installationId: installation });
  expect(rows.map((row) => [row.tier, row.outcome, row.senderId])).toEqual([["write", "ok", "staff-1"], ["write", "budget_exceeded", "staff-1"], ["read", "ok", "staff-1"]]);
  // The hourly caps still count only the approved confirmation rows, and the legacy write rows are unchanged.
  expect(registry.listSharedMcpWrites(installation, 10).map((row) => row.outcome).sort()).toEqual(["budget_exceeded", "ok"]);
  expect(registry.countSharedMcpWrites(installation, { outcome: "approved", since: 0 })).toBe(0);
});

test("a Console-process mount (audit sink on the registry) persists personal-run decisions", async () => {
  const { registry, mount, call } = await setup("approved");
  const grant = mount.issueGrant({ runRef: "task-1", correlationId: "corr-p", principalAccountId: "acct-1", requesterSubjectId: "acct-1", serverIds: ["quotes"] });
  await call(grant.token, "quotes__submit_order", { symbol: "AAPL" });
  expect(registry.listMcpAudit({ correlationId: "corr-p" })).toMatchObject([{ tier: "write", outcome: "ok", installationId: undefined, principalAccountId: "acct-1" }]);
});
