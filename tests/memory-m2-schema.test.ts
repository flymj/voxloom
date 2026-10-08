import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { readMigrationAudit } from "../src/workspaces/memory-schema.ts";
import { WORKSPACE_SCHEMA_VERSION, WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { runCli } from "../src/cli.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const V20_CANDIDATES = `
  CREATE TABLE dynamic_candidates(
    candidate_id TEXT PRIMARY KEY,
    source_runtime_run_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'solution' CHECK(kind IN ('solution','decision','suggestion','issue')),
    source_message_ids_json TEXT NOT NULL DEFAULT '[]',
    title TEXT NOT NULL, content TEXT NOT NULL, content_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','active','rejected')),
    revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    activated_at INTEGER, short_code TEXT);
  CREATE UNIQUE INDEX idx_dynamic_candidate_short_code ON dynamic_candidates(short_code);
  CREATE TABLE dynamic_terms(candidate_id TEXT NOT NULL REFERENCES dynamic_candidates(candidate_id),
    term TEXT NOT NULL, PRIMARY KEY(candidate_id,term));
  CREATE INDEX idx_dynamic_term ON dynamic_terms(term);`;

/** Builds a v20 workspace (pre-M2 shape) holding one sample per historical write path. */
function v20Workspace() {
  const root = tempRoot("voxloom-m2-migration-");
  const identity = { workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() };
  const fresh = WorkspaceStore.open({ workspacesDir: join(root, "workspaces"), ...identity, now: () => 1_000 });
  fresh.retainInboundMessage({ inboxId: "inbox-1", messageType: "text", actorId: "alice", actorDisplayName: "Alice",
    text: "端口是多少", occurredAt: 100, recordedAt: 100 });
  fresh.retainAssistantMessage({ runtimeRunId: "run-reply", actorId: "agent", actorDisplayName: "Agent", text: "9443", recordedAt: 101 });
  const messageId = fresh.listConversationMessages()[0]!.messageId;
  const path = fresh.paths.database;
  fresh.close();
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys=OFF");
  db.exec("DROP TABLE dynamic_terms; DROP TABLE dynamic_candidates;");
  db.exec(V20_CANDIDATES);
  for (const column of ["actor_kind", "source_forget_epoch", "memory_refs_json"]) {
    db.exec(`ALTER TABLE conversation_messages DROP COLUMN ${column}`);
  }
  const rows: Array<[string, string, string, "pending" | "active" | "rejected", string[]]> = [
    ["observer-ok", "3f0f4b8e-runtime-run", "观察者成功", "pending", [messageId]],
    ["observer-fallback", "observation:inbox-9", "观察者回退", "pending", []],
    ["distill", "run-distill-1", "沉淀一下", "active", []],
    ["five-turn", "run-qa-5", "每五轮问答", "active", []],
    ["feedback", "feedback:response-1:bob", "反馈", "pending", []],
    ["dream", "dream:chunkkey#1", "梦境条目", "active", []],
    ["dream-legacy", "run-legacy-dream#2", "旧梦境条目", "active", []],
    ["rejected", "run-rejected", "被拒绝的内容", "rejected", []],
  ];
  let code = 0;
  for (const [id, runId, title, status, sources] of rows) {
    db.query(`INSERT INTO dynamic_candidates VALUES(?,?,'solution',?,?,?,?,?,1,10,10,?,?)`)
      .run(id, runId, JSON.stringify(sources), title, `${title} 正文`, `digest-${id}`, status,
        status === "active" ? 10 : null, `AAAAA${"BCDEFGHI"[code++]}`);
    if (status === "active") db.query("INSERT INTO dynamic_terms VALUES(?,?)").run(id, title);
  }
  db.query("UPDATE workspace_meta SET schema_version=20").run();
  db.close();
  return { root, identity, messageId };
}

test("M2-a migration keeps provenance honest: origin, tier, proposer and confirmer per historical write path", () => {
  const { root, identity, messageId } = v20Workspace();
  const store = WorkspaceStore.open({ workspacesDir: join(root, "workspaces"), ...identity, now: () => 2_000 });
  expect(store.identity().schemaVersion).toBe(WORKSPACE_SCHEMA_VERSION);
  const byId = Object.fromEntries(store.memory().list().map((entry) => [entry.candidateId, entry]));
  expect(byId["observer-ok"]).toMatchObject({ origin: "legacy_unknown", tier: null, proposerActorId: null, status: "pending" });
  expect(byId["observer-fallback"]).toMatchObject({ origin: "observer_fallback", tier: null, proposerActorId: null });
  expect(byId["distill"]).toMatchObject({ origin: "legacy_unknown", tier: "confirmed", use: "retrieval", confirmedVia: null, confirmedByActorId: null });
  expect(byId["five-turn"]).toMatchObject({ origin: "legacy_unknown", tier: "confirmed", confirmedVia: null });
  expect(byId["feedback"]).toMatchObject({ origin: "feedback", proposerActorId: "bob" });
  expect(byId["dream"]).toMatchObject({ origin: "dream", tier: "legacy_auto", use: "retrieval", confirmedByActorId: null, expiresAt: null });
  expect(byId["dream-legacy"]).toMatchObject({ origin: "dream", tier: "legacy_auto" });
  for (const entry of Object.values(byId)) {
    expect(entry).toMatchObject({ scope: "group", use: "retrieval" });
    expect(entry.shortCode).toMatch(/^[A-Z2-7]{6}$/u);
  }
  // Unconfirmed rows get an expiry: earliest retained source, else created_at + 30 days.
  expect(byId["observer-ok"]!.expiresAt).toBe(store.listConversationMessages().find((message) => message.messageId === messageId)!.expiresAt);
  expect(byId["observer-fallback"]!.expiresAt).toBe(10 + 30 * 24 * 60 * 60 * 1_000);
  const auditDb = new Database(store.paths.database, { readonly: true });
  expect(readMigrationAudit(auditDb)).toEqual({
    migratedRows: 8,
    byOrigin: { legacy_unknown: 4, observer_fallback: 1, feedback: 1, dream: 2 },
    byTier: { unconfirmed: 4, confirmed: 2, legacy_auto: 2 },
    legacyAuto: 2,
    rejectedTombstones: 1,
  });
  auditDb.close();
  // Rejected rows receive a tombstone: an automatic reproposal is dropped.
  // Same title, different body: only the tombstone (not exact dedup) can stop it.
  expect(store.memory().create({ origin: "observer", sourceRuntimeRunId: "new-observer", title: "被拒绝的内容",
    content: "完全不同的描述", learning: { sourceForgetEpoch: 0 }, createdAt: 3_000 })).toEqual({ outcome: "suppressed", reason: "tombstone" });
  // Stored assistant rows predate any forget: backfilled to epoch 0; inbound rows are 'unknown' actors.
  const db = new Database(store.paths.database, { readonly: true });
  expect(db.query("SELECT direction,actor_kind,source_forget_epoch FROM conversation_messages ORDER BY recorded_at").all()).toEqual([
    { direction: "inbound", actor_kind: "unknown", source_forget_epoch: null },
    { direction: "assistant", actor_kind: "unknown", source_forget_epoch: 0 },
  ]);
  expect(store.memory().forgetEpoch()).toBe(0);
  db.close();
  store.close();
});

test("M2-a legacy_auto rows can be retired in bulk from the CLI (已定默认 1)", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  const memory = store.memory();
  const legacy = memory.create({ origin: "dream", sourceRuntimeRunId: "dream:a#1", title: "旧条目", content: "旧条目正文",
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
  expect(legacy.outcome).toBe("created");
  // Emulate a migrated legacy_auto row.
  new Database(store.paths.database).query("UPDATE dynamic_candidates SET tier='legacy_auto',expires_at=NULL").run();
  const other = memory.create({ origin: "operator", sourceRuntimeRunId: "operator:1", title: "人工条目", content: "人工正文",
    learning: null, activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" } }, createdAt: Date.now() });
  expect(other.outcome).toBe("created");
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  fixture.workspaceManager.close();
  const result = await runCli(["--data-dir", dataDir, "knowledge", "candidate", "retire", "--installation",
    installation.installationId, "--tier", "legacy_auto", "--origin", "dream", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).retired).toHaveLength(1);
  const listed = await runCli(["--data-dir", dataDir, "knowledge", "candidate", "list", "--installation",
    installation.installationId, "--status", "active", "--json"]);
  expect((JSON.parse(listed.stdout) as Array<{ title: string }>).map((entry) => entry.title)).toEqual(["人工条目"]);
}, 60_000);

test("M2-a registry v47: lineage is append-only, identity-checked, and admissions are backfilled to epoch 0", () => {
  const root = tempRoot("voxloom-m2-registry-");
  const path = join(root, "registry.sqlite");
  const registry = Registry.open(path);
  expect(registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  // M2 introduced v47; M3 (stewards) 48; M4 (tracking, markers) 49; M5 (prompts, digest) 50; M6 (host capability grants) 51;
  // robot push via Chat (token scope, grant policy) 52; push-intent scope drop 53; board channel connections 54;
  // robot progress subscriptions/outbox 55; public service profiles 56.
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(57);
  const lineage = {
    runtimeRunId: "run-1", installationId: "inst", sessionScopeId: "inst:foreground", runtimeSessionId: "session-a",
    sourceForgetEpoch: 0, sourceKind: "foreground" as const, inboxId: "inbox-1", codingTaskId: null, createdAt: 1,
  };
  registry.appendRunLineage(lineage);
  registry.appendRunLineage(lineage);
  expect(registry.getRunLineage("run-1")).toEqual(lineage);
  // Same run, same epoch, different session or inbox: an identity conflict, never silently accepted.
  expect(() => registry.appendRunLineage({ ...lineage, runtimeSessionId: "session-b" })).toThrow("identity conflict");
  expect(() => registry.appendRunLineage({ ...lineage, inboxId: "inbox-2" })).toThrow("identity conflict");
  registry.close();
  const raw = new Database(path);
  expect(() => raw.query("UPDATE runtime_run_lineage SET source_forget_epoch=5 WHERE runtime_run_id='run-1'").run())
    .toThrow("append-only");
  const columns = (table: string) => (raw.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  expect(columns("runtime_sessions")).toContain("created_forget_epoch");
  expect(columns("inbox_run_admissions")).toContain("source_forget_epoch");
  expect(columns("applied_memory_commands")).toEqual(["command_id", "applied_at", "result_json"]);
  // Downgrade to v46 with a stored admission: the v47 step backfills 0.
  raw.exec("ALTER TABLE inbox_run_admissions DROP COLUMN source_forget_epoch");
  raw.exec("ALTER TABLE runtime_sessions DROP COLUMN created_forget_epoch");
  raw.query(`INSERT INTO inbox_run_admissions(inbox_id,installation_id,binding_epoch,agent_id,agent_revision,session_scope_id,
    runtime_session_id,client_request_id,frozen_at,accepted_run_id,accepted_at,allow_question_reply,legacy)
    VALUES('inbox-old','inst',1,'agent',1,'inst:foreground','session-a','voxloom:inbox-old',1,NULL,NULL,0,0)`).run();
  raw.query("UPDATE schema_meta SET version=46").run();
  raw.close();
  const upgraded = Registry.open(path);
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(upgraded.getInboxRunAdmission("inbox-old")?.sourceForgetEpoch).toBe(0);
  upgraded.close();
});

test("M2-a fresh workspace has every M2 table and no entry text outside dynamic_candidates (C8 schema review)", () => {
  const root = tempRoot("voxloom-m2-fresh-");
  const store = WorkspaceStore.open({ workspacesDir: join(root, "workspaces"), workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  const db = new Database(store.paths.database, { readonly: true });
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  for (const table of ["memory_tombstones", "member_settings", "memory_outbox", "forget_source_exclusions",
    "memory_forget_reports", "observer_passes", "memory_audit_events"]) {
    expect(columns(table).length).toBeGreaterThan(0);
    // C8: none of these tables has a free-text body column.
    expect(columns(table).filter((name) => /^(title|content|text|body|summary)$/u.test(name))).toEqual([]);
  }
  expect(columns("dynamic_candidates")).toEqual(expect.arrayContaining(["tier", "use", "scope", "origin", "proposer_actor_id",
    "confirmed_by_actor_id", "confirmed_via", "created_by_agent_id", "supersedes_candidate_id", "source_refs_json",
    "expires_at", "revision", "content_revised_at", "subject_actor_id"]));
  expect(columns("conversation_messages")).toEqual(expect.arrayContaining(["actor_kind", "source_forget_epoch", "memory_refs_json"]));
  expect(columns("dream_chunks")).toEqual(expect.arrayContaining(["excluded_count", "input_digest", "start_forget_epoch"]));
  expect(columns("dream_journal")).toContain("excluded_message_count");
  expect(columns("dream_state")).toContain("forget_epoch");
  expect(columns("coding_tasks")).toContain("source_forget_epoch");
  expect(columns("coding_task_runs")).toContain("source_forget_epoch");
  expect(columns("intake_decisions")).toContain("source_forget_epoch");
  db.close();
  store.close();
});
