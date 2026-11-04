import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OutcomeMemory } from "../src/knowledge/outcome-memory.ts";
import { WORKSPACE_SCHEMA_VERSION, WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a v27 workspace reaches 28 with rows, terms and indexes intact and accepts outcome rows afterwards", () => {
  const dir = mkdtempSync(join(tmpdir(), "outcome-migrate-"));
  dirs.push(dir);
  const workspaceId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const first = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  const created = first.memory().create({ origin: "operator", sourceRuntimeRunId: "seed", title: "旧条目", content: "迁移前已有的内容",
    learning: null, activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "retrieval" }, createdAt: 1_000 });
  if (created.outcome !== "created") throw new Error(created.outcome);
  const seedId = created.entry.candidateId;
  const path = join(dir, workspaceId, "workspace.sqlite");
  first.close();

  // Rewind to the v27 shape: narrower CHECKs, no outcome index, version 27.
  const raw = new Database(path);
  raw.exec("PRAGMA foreign_keys=OFF");
  for (const table of ["dynamic_candidates", "memory_injections"]) {
    const sql = (raw.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string }).sql;
    const indexes = (raw.query("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table) as { sql: string }[]).map(row => row.sql);
    const narrow = sql.replace(",'outcome'", "").replace("'retrieval','outcome'", "'retrieval'").replace(`CREATE TABLE ${table}`, `CREATE TABLE ${table}_old`);
    raw.exec(narrow);
    raw.exec(`INSERT INTO ${table}_old SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${table}_old RENAME TO ${table}`);
    for (const index of indexes) raw.exec(index);
  }
  raw.exec("DROP TABLE memory_outcome_index; UPDATE workspace_meta SET schema_version=27");
  raw.close();
  const rewound = new Database(path);
  const ddl = (rewound.query("SELECT sql FROM sqlite_master WHERE name='dynamic_candidates'").get() as { sql: string }).sql;
  expect(ddl).not.toContain("'outcome'");
  rewound.close();

  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  try {
    expect(WORKSPACE_SCHEMA_VERSION).toBe(29);
    expect(store.identity().schemaVersion).toBe(29);
    expect(store.memory().get(seedId)).toMatchObject({ title: "旧条目", status: "active", tier: "confirmed" });
    const check = new Database(path);
    const sqlOf = (name: string) => (check.query("SELECT sql FROM sqlite_master WHERE name=?").get(name) as { sql: string }).sql;
    expect(sqlOf("dynamic_candidates")).toContain("'outcome'");
    expect(sqlOf("memory_injections")).toContain("'outcome'");
    for (const index of ["idx_dynamic_candidate_short_code", "idx_dynamic_candidate_status", "idx_dynamic_term", "idx_memory_injections_session", "idx_memory_injections_candidate"]) {
      expect(check.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index)).not.toBeNull();
    }
    expect((check.query("SELECT COUNT(*) AS n FROM dynamic_terms WHERE candidate_id=?").get(seedId) as { n: number }).n).toBeGreaterThan(0);
    expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    check.close();
    const outcomes = new OutcomeMemory(store);
    expect(outcomes.record([{ target: { kind: "web", id: "example.com", label: "web example.com" }, outcome: "failed", code: "permission_denied", excerpt: "403" }],
      { sourceRuntimeRunId: "r1", sourceForgetEpoch: 0, createdByAgentId: null, now: 2_000 })).toEqual({ recorded: 1, retired: 0, suppressed: 0 });
    expect(store.memoryInjections().list()).toEqual([]);
  } finally {
    store.close();
  }
  // Reopening is a no-op.
  WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId }).close();
});
