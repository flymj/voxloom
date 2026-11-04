import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MEMORY_ORIGINS } from "../src/workspaces/memory-schema.ts";
import { WORKSPACE_SCHEMA_VERSION, WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("a v28 workspace reaches 29 keeping its rows; old rows have NULL fact_type and sensitive 0; the new columns and index accept data", () => {
  const dir = mkdtempSync(join(tmpdir(), "schema29-"));
  dirs.push(dir);
  const workspaceId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const first = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  const made = first.memory().create({ origin: "operator", sourceRuntimeRunId: "seed", title: "旧条目", content: "迁移前已有的内容", learning: null,
    activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "retrieval" }, createdAt: 1_000 });
  if (made.outcome !== "created") throw new Error(made.outcome);
  const path = join(dir, workspaceId, "workspace.sqlite");
  first.close();

  // Rewind to the v28 shape: drop the nine new columns (and their index) and set the version back.
  const raw = new Database(path);
  raw.exec("DROP INDEX IF EXISTS idx_dynamic_candidate_statement");
  for (const column of ["fact_type", "subject", "valid_from", "valid_until", "confidence", "sensitive", "use_count", "last_used_at", "statement_digest"]) {
    raw.exec(`ALTER TABLE dynamic_candidates DROP COLUMN ${column}`);
  }
  raw.exec("UPDATE workspace_meta SET schema_version=28");
  raw.close();

  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  try {
    expect(WORKSPACE_SCHEMA_VERSION).toBe(29);
    expect(store.identity().schemaVersion).toBe(29);
    expect(store.memory().get(made.entry.candidateId)).toMatchObject({
      title: "旧条目", status: "active", tier: "confirmed", factType: null, sensitive: false, useCount: 0, statementDigest: null, confidence: null,
    });
    const check = new Database(path);
    const names = (check.query("PRAGMA table_info(dynamic_candidates)").all() as { name: string }[]).map(c => c.name);
    for (const column of ["fact_type", "subject", "valid_from", "valid_until", "confidence", "sensitive", "use_count", "last_used_at", "statement_digest"]) expect(names).toContain(column);
    expect(check.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_dynamic_candidate_statement'").get()).not.toBeNull();
    expect(() => check.exec("UPDATE dynamic_candidates SET fact_type='nonsense'")).toThrow();
    check.close();
    expect(MEMORY_ORIGINS).toContain("extractor");
  } finally { store.close(); }
});

test("a fresh workspace has the atomic fact columns and stores fact metadata through create", () => {
  const dir = mkdtempSync(join(tmpdir(), "schema29-fresh-"));
  dirs.push(dir);
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  try {
    const made = store.memory().create({ origin: "operator", sourceRuntimeRunId: "f1", title: "t", content: "用户用 bun", learning: null, factType: "preference",
      subject: "工具", confidence: 0.7, validUntil: 9_999, statementDigest: "d", activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "retrieval" }, createdAt: 1 });
    if (made.outcome !== "created") throw new Error(made.outcome);
    expect(made.entry).toMatchObject({ factType: "preference", subject: "工具", confidence: 0.7, validUntil: 9_999, statementDigest: "d", sensitive: false });
    expect(store.memory().findByStatementDigest("d")?.candidateId).toBe(made.entry.candidateId);
  } finally { store.close(); }
});
