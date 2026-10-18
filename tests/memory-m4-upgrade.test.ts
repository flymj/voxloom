import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AutomationScheduler } from "../src/automation/scheduler.ts";
import { runAutomationTick } from "../src/automation/tick-host.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { inspectCodingTaskDiagnostics } from "../src/doctor.ts";
import { foregroundMemorySessionGuard } from "../src/dispatch/dispatcher.ts";
import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import {
  M4_PRE_SESSION_INVALIDATION_MARKER,
  Registry,
  REGISTRY_SCHEMA_VERSION,
  type RuntimeSessionRecord,
} from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

/**
 * Plan 2.10.2 M2-b "M4 升级边界" and the M4 test list: tracking_mode, the
 * independent registry-only invalidation with its completion marker, the
 * crash states (a)(b)(c), scope limits, downgrade refusal and tick.
 */

const roots: string[] = [];
afterEach(() => {
  Registry.onMigrationV49 = undefined;
  Registry.onPreM4Invalidation = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function world() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-m4-upgrade-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  registry.createConnection({ connectionId: "c1", displayName: "DingTalk", clientId: `app-${crypto.randomUUID()}`, robotCode: "robot",
    secretRef: "dingtalk/c1", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "g1", seenAt: 1 });
  const agent = registry.createAgent({ displayName: "Agent", instructions: "协助。", modelId: "fixture:model" });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  return { root, paths, registry, installation, agent };
}

function session(scope: string, id: string, extra: Partial<RuntimeSessionRecord> = {}): RuntimeSessionRecord {
  return { boundEpoch: 1, invalidatedAt: null, sessionScopeId: scope, createdInstructionRevision: 1, repositoryId: "repo",
    runtimeSessionId: id, requestedCapabilitiesDigest: "caps", repositoryRootDigest: "root", generation: 1, createdAt: 1, updatedAt: 1,
    createdForgetEpoch: 0, ...extra };
}

/** Turns a current registry into what an M3 binary left: v48, legacy rows, no marker. */
function downgradeToV48(path: string): void {
  const db = new Database(path);
  db.exec(`UPDATE runtime_sessions SET tracking_mode='legacy';
    UPDATE inbox_run_admissions SET admission_format='legacy';
    DELETE FROM memory_upgrade_markers; UPDATE schema_meta SET version=48`);
  db.close();
}

function rawSessions(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT session_scope_id,invalidated_at,tracking_mode FROM runtime_sessions ORDER BY session_scope_id").all() as
      Array<{ session_scope_id: string; invalidated_at: number | null; tracking_mode: string }>;
  } finally { db.close(); }
}

test("M4 migration: registry v49 adds tracking columns; a fresh registry is marked complete at once", () => {
  const { paths, registry } = world();
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(57); // board channel + robot subscriptions + service profiles are current; the v49 columns stay
  expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(registry.memoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toMatchObject({ markerKey: M4_PRE_SESSION_INVALIDATION_MARKER });
  registry.close();
  const db = new Database(paths.registryDb, { readonly: true });
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
  expect(columns("runtime_sessions")).toContain("tracking_mode");
  expect(columns("inbox_run_admissions")).toEqual(expect.arrayContaining(["admission_format", "admission_seq", "submit_manifest_json"]));
  db.close();
});

test("M4 invalidation touches only legacy foreground scopes (5 kinds), writes the marker, and is idempotent", () => {
  const { paths, registry, installation } = world();
  const inst = installation.installationId;
  const scopes = [`${inst}:foreground`, `${inst}:foreground:alice`, `coding-task:${inst}:task-1`, `${inst}:dream:2026-09-28:fe0`, `${inst}:knowledge-observer`];
  scopes.forEach((scope, index) => registry.recordRuntimeSession(session(scope, `s${index}`)));
  registry.recordRuntimeSession(session(`${inst}:foreground:bob`, "precise-bob"));
  registry.close();
  downgradeToV48(paths.registryDb);
  // Keep bob as a session M4 code created, which must stay valid.
  const db = new Database(paths.registryDb);
  db.query("UPDATE runtime_sessions SET tracking_mode='precise' WHERE runtime_session_id='precise-bob'").run();
  db.close();
  const before = rawSessions(paths.registryDb);
  const upgraded = Registry.open(paths.registryDb);
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // through v49 to current (board channel + robot subscriptions + service profiles)
  expect(upgraded.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toBe(true);
  const after = rawSessions(paths.registryDb);
  const invalidated = after.filter(row => row.invalidated_at !== null).map(row => row.session_scope_id).sort();
  expect(invalidated).toEqual([`${inst}:foreground`, `${inst}:foreground:alice`].sort());
  // Coding, Dream and observer rows are byte-for-byte unchanged, and so is the precise foreground row.
  for (const scope of [...scopes.slice(2), `${inst}:foreground:bob`]) {
    expect(after.find(row => row.session_scope_id === scope)).toEqual(before.find(row => row.session_scope_id === scope));
  }
  expect(upgraded.invalidatePreM4Sessions(Date.now())).toEqual({ invalidated: 0, alreadyComplete: true });
  upgraded.close();
});

test("M4 invalidation reads no workspace (registry-only decision)", () => {
  const { paths, registry, installation } = world();
  registry.recordRuntimeSession(session(`${installation.installationId}:foreground`, "legacy-1"));
  registry.close();
  downgradeToV48(paths.registryDb);
  const openStore = spyOn(WorkspaceStore, "open").mockImplementation(() => { throw new Error("invalidation must not open a workspace"); });
  const openManager = spyOn(WorkspaceManager.prototype, "open").mockImplementation(() => { throw new Error("invalidation must not open a workspace"); });
  try {
    const upgraded = Registry.open(paths.registryDb);
    expect(upgraded.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toBe(true);
    expect(upgraded.getRuntimeSession(`${installation.installationId}:foreground`)!.invalidatedAt).not.toBeNull();
    upgraded.close();
  } finally {
    openStore.mockRestore();
    openManager.mockRestore();
  }
});

test("M4 crash (a): a failing v49 migration rolls back completely and the binary refuses to start", () => {
  const { paths, registry, installation } = world();
  registry.recordRuntimeSession(session(`${installation.installationId}:foreground`, "legacy-1"));
  registry.close();
  downgradeToV48(paths.registryDb);
  Registry.onMigrationV49 = () => { throw new Error("injected migration failure"); };
  expect(() => Registry.open(paths.registryDb)).toThrow("injected migration failure");
  const db = new Database(paths.registryDb, { readonly: true });
  expect(db.query("SELECT version FROM schema_meta").get()).toEqual({ version: 48 });
  db.close();
});

test("M4 crash (b): migrated but not invalidated → no marker, precise reuse off, conservative rules (content_revised_at), legacy never reusable", () => {
  const { paths, registry, installation } = world();
  const scope = `${installation.installationId}:foreground`;
  registry.recordRuntimeSession(session(scope, "legacy-1"));
  registry.close();
  downgradeToV48(paths.registryDb);
  Registry.onPreM4Invalidation = () => { throw new Error("injected invalidation failure"); };
  const upgraded = Registry.open(paths.registryDb);
  Registry.onPreM4Invalidation = undefined;
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // through v49 to current (board channel + robot subscriptions + service profiles)
  expect(upgraded.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toBe(false);
  expect(upgraded.getRuntimeSession(scope)!.invalidatedAt).toBeNull();
  const store = new WorkspaceManager(paths.workspacesDir).open(installation);
  const facts = (trackingMode: "legacy" | "precise") => ({ runtimeSessionId: "s", createdAt: Date.now() - 10_000, createdForgetEpoch: 0, trackingMode });
  expect(foregroundMemorySessionGuard(upgraded, store, facts("legacy"), Date.now())).toEqual({ reusable: false, reason: "legacy_session" });
  expect(foregroundMemorySessionGuard(upgraded, store, facts("precise"), Date.now())).toEqual({ reusable: true, reason: "" });
  // An entry edited after the session was created is only observed by the conservative check (S5a)...
  const entry = store.memory().create({ origin: "operator", sourceRuntimeRunId: "op:1", title: "规则", content: "规则正文", learning: null,
    activate: { tier: "confirmed", actor: operator }, createdAt: Date.now() - 20_000 });
  if (entry.outcome !== "created") throw new Error("seed");
  store.memory().editActive(entry.entry.candidateId, entry.entry.revision, "规则", "新规则正文", operator);
  expect(foregroundMemorySessionGuard(upgraded, store, facts("precise"), Date.now())).toEqual({ reusable: true, reason: "", observedChange: "entry_revised" });
  // ...while the precise rule (marker present, no injection of that entry) keeps the session.
  expect(upgraded.invalidatePreM4Sessions(Date.now()).invalidated).toBe(1);
  expect(foregroundMemorySessionGuard(upgraded, store, facts("precise"), Date.now())).toEqual({ reusable: true, reason: "" });
  store.close();
  upgraded.close();
});

test("M4 crash (c): a fault inside the invalidation transaction rolls back invalidation and marker together; the rerun is idempotent", () => {
  const { paths, registry, installation } = world();
  const scope = `${installation.installationId}:foreground`;
  registry.recordRuntimeSession(session(scope, "legacy-1"));
  registry.close();
  downgradeToV48(paths.registryDb);
  Registry.onPreM4Invalidation = () => { throw new Error("injected fault"); };
  const upgraded = Registry.open(paths.registryDb);
  expect(() => upgraded.invalidatePreM4Sessions(Date.now())).toThrow("injected fault");
  expect(upgraded.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toBe(false);
  expect(upgraded.getRuntimeSession(scope)!.invalidatedAt).toBeNull();
  Registry.onPreM4Invalidation = undefined;
  expect(upgraded.invalidatePreM4Sessions(Date.now())).toEqual({ invalidated: 1, alreadyComplete: false });
  expect(upgraded.invalidatePreM4Sessions(Date.now())).toEqual({ invalidated: 0, alreadyComplete: true });
  expect(upgraded.getRuntimeSession(scope)!.invalidatedAt).not.toBeNull();
  upgraded.close();
});

test("M4 missing marker: doctor reports it and every Dream tick retries until it exists", async () => {
  const { paths, registry, installation } = world();
  registry.recordRuntimeSession(session(`${installation.installationId}:foreground`, "legacy-1"));
  registry.close();
  downgradeToV48(paths.registryDb);
  Registry.onPreM4Invalidation = () => { throw new Error("injected invalidation failure"); };
  const upgraded = Registry.open(paths.registryDb);
  expect(inspectCodingTaskDiagnostics(paths, upgraded).issues.some(issue => issue.includes(M4_PRE_SESSION_INVALIDATION_MARKER))).toBe(true);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const scheduler = new DreamScheduler({ registry: upgraded, workspaces,
    service: new DreamService({ registry: upgraded, workspaces, runtime: { run: async () => { throw new Error("no Dream expected"); } } }) });
  await scheduler.tick();
  expect(upgraded.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toBe(false);
  Registry.onPreM4Invalidation = undefined;
  await scheduler.tick();
  expect(upgraded.hasMemoryUpgradeMarker(M4_PRE_SESSION_INVALIDATION_MARKER)).toBe(true);
  expect(inspectCodingTaskDiagnostics(paths, upgraded).issues.some(issue => issue.includes(M4_PRE_SESSION_INVALIDATION_MARKER))).toBe(false);
  workspaces.close();
  upgraded.close();
});

test("M4 downgrade refusal: a registry newer than this binary is refused before anything opens", () => {
  const { paths, registry } = world();
  registry.close();
  const db = new Database(paths.registryDb);
  db.query("UPDATE schema_meta SET version=?").run(REGISTRY_SCHEMA_VERSION + 1);
  db.close();
  expect(() => Registry.open(paths.registryDb)).toThrow(`unsupported registry schema version ${REGISTRY_SCHEMA_VERSION + 1}`);
});

test("M4 `voxloom tick --until-idle` path: the marker is written before the first job is processed", async () => {
  const { paths, registry, installation } = world();
  registry.recordRuntimeSession(session(`${installation.installationId}:foreground`, "legacy-1"));
  registry.close();
  downgradeToV48(paths.registryDb);
  let markerAtFirstJob = null as boolean | null;
  const spy = spyOn(AutomationScheduler.prototype, "runUntilIdle").mockImplementation(async function () {
    const db = new Database(paths.registryDb, { readonly: true });
    markerAtFirstJob = db.query("SELECT 1 FROM memory_upgrade_markers WHERE marker_key=?").get(M4_PRE_SESSION_INVALIDATION_MARKER) !== null;
    db.close();
    return [];
  });
  try {
    await runAutomationTick(paths, { untilIdle: true, maxJobs: 1 });
  } finally {
    spy.mockRestore();
  }
  expect(markerAtFirstJob).toBe(true);
}, 60_000);
