import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceStore, type WorkspaceOpenOptions } from "../src/workspaces/workspace-store.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { candidateConfirmationMessage } from "../src/knowledge/conversation-observer.ts";

const roots: string[] = [];
const stores: WorkspaceStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function options(): WorkspaceOpenOptions {
  const root = mkdtempSync(join(tmpdir(), "voxloom-short-code-"));
  roots.push(root);
  return { workspacesDir: root, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() };
}
function open(input = options()) {
  const store = WorkspaceStore.open(input);
  stores.push(store);
  return store;
}
function propose(store: WorkspaceStore, id: string, createdAt = 1) {
  return new DynamicKnowledgeService(store).propose({ sourceForgetEpoch: 0, sourceRuntimeRunId: id, question: id, answer: `answer ${id}`, createdAt });
}

test("ambiguous bare controls list persistent codes without changing either candidate", () => {
  const store = open();
  const first = propose(store, "older");
  const second = propose(store, "newer", 2);
  const service = new DynamicKnowledgeService(store);
  for (const command of ["确认沉淀", "先不要沉淀"]) {
    const response = service.handleControl(command, 3);
    expect(response.candidate).toBeNull();
    expect(response.message).toContain(first.shortCode);
    expect(response.message).toContain(second.shortCode);
    expect(response.message).toContain(first.title);
    expect(response.message).toContain(second.title);
    expect(store.listDynamicCandidates().map(row => row.status)).toEqual(["pending", "pending"]);
  }
});

test("old prompt codes survive restart and select exactly that pending row days later", () => {
  const config = options();
  let store = open(config);
  const first = propose(store, "older");
  const second = propose(store, "newer", 2);
  expect(first.shortCode).toMatch(/^[A-Z2-7]{6}$/u);
  expect(second.shortCode).not.toBe(first.shortCode);
  expect(candidateConfirmationMessage(first.kind, first.title, first.shortCode)).toContain(`确认沉淀 ${first.shortCode}`);
  store.close();
  store = open(config);
  expect(store.getDynamicCandidate(first.candidateId)?.shortCode).toBe(first.shortCode);
  const service = new DynamicKnowledgeService(store);
  expect(service.handleControl(`确认沉淀 ${first.shortCode}`, 5 * 86_400_000).candidate?.candidateId).toBe(first.candidateId);
  expect(store.getDynamicCandidate(second.candidateId)?.status).toBe("pending");
  expect(service.handleControl(`确认沉淀 ${first.shortCode}`, 6 * 86_400_000).message).toBe("该条目已处理或不存在");
  expect(service.handleControl(`先不要沉淀 ${second.shortCode}`, 6 * 86_400_000).candidate?.status).toBe("rejected");
  expect(service.handleControl(`先不要沉淀 ${second.shortCode}`, 7 * 86_400_000).message).toBe("该条目已处理或不存在");
});

test("invalid codes never fall back to the remaining pending row; legacy aliases still work", () => {
  const store = open();
  const first = propose(store, "one");
  const service = new DynamicKnowledgeService(store);
  for (const code of ["ZZZZZZ", "typo", "AAAAAAA"]) {
    expect(service.handleControl(`确认沉淀 ${code}`, 2)).toMatchObject({ handled: true, candidate: null, message: "该条目已处理或不存在" });
  }
  expect(store.getDynamicCandidate(first.candidateId)?.status).toBe("pending");
  expect(service.handleControl("可以沉淀", 3).candidate?.candidateId).toBe(first.candidateId);
});

test("short code collisions retry and stop after 16 attempts without a partial insert", () => {
  const config = options();
  let calls = 0;
  const store = open({ ...config, generateCandidateShortCode: () => { calls++; return "AAAAAA"; } });
  const first = propose(store, "one");
  expect(first.shortCode).toBe("AAAAAA");
  calls = 0;
  expect(() => propose(store, "two")).toThrow("16");
  expect(calls).toBe(16);
  expect(store.listDynamicCandidates()).toHaveLength(1);
  expect(propose(store, "one").shortCode).toBe("AAAAAA");
  expect(calls).toBe(16);
});

test("a collision can recover and installation scopes can reuse a code", () => {
  const codes = ["AAAAAA", "AAAAAA", "BBBBBB"];
  const store = open({ ...options(), generateCandidateShortCode: () => codes.shift()! });
  expect(propose(store, "one").shortCode).toBe("AAAAAA");
  expect(propose(store, "two").shortCode).toBe("BBBBBB");
  const other = open({ ...options(), generateCandidateShortCode: () => "AAAAAA" });
  expect(propose(other, "one").shortCode).toBe("AAAAAA");
});

function legacyWorkspace() {
  const config = options();
  const store = open(config);
  const first = propose(store, "one");
  const second = propose(store, "two");
  new DynamicKnowledgeService(store).reject(first.candidateId, first.revision, 2);
  const path = store.paths.database;
  store.close();
  const db = new Database(path);
  // Recreate the pre-M1 schema, preserving the actual old candidate contents.
  db.exec(`DROP INDEX IF EXISTS idx_dynamic_candidate_short_code`);
  if ((db.query("PRAGMA table_info(dynamic_candidates)").all() as { name: string }[]).some(row => row.name === "short_code")) {
    db.exec("ALTER TABLE dynamic_candidates DROP COLUMN short_code");
  }
  db.exec("UPDATE workspace_meta SET schema_version=18");
  db.close();
  return { config, path, first, second };
}

test("v18 migration backfills every status and preserves data and codes on subsequent opens", () => {
  const { config, first, second } = legacyWorkspace();
  let store = open(config);
  expect(store.identity().schemaVersion).toBe(27); // current workspace version (Codex fix D1)
  const rows = store.listDynamicCandidates();
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row.shortCode).toMatch(/^[A-Z2-7]{6}$/u);
  expect(new Set(rows.map(row => row.shortCode)).size).toBe(2);
  expect(store.getDynamicCandidate(first.candidateId)).toMatchObject({ content: first.content, status: "rejected", revision: 2 });
  expect(store.getDynamicCandidate(second.candidateId)).toMatchObject({ content: second.content, status: "pending" });
  store.close();
  store = open(config);
  expect(store.listDynamicCandidates()).toEqual(rows);
});

test("failed migration rolls back column, codes and schema version then can be retried", () => {
  const { config, path } = legacyWorkspace();
  let calls = 0;
  expect(() => open({ ...config, generateCandidateShortCode: () => { calls++; return "AAAAAA"; } })).toThrow("16");
  expect(calls).toBe(17);
  const db = new Database(path);
  expect(db.query("SELECT schema_version FROM workspace_meta").get()).toEqual({ schema_version: 18 });
  expect((db.query("PRAGMA table_info(dynamic_candidates)").all() as { name: string }[]).some(row => row.name === "short_code")).toBe(false);
  db.close();
  expect(open(config).listDynamicCandidates().every(row => /^[A-Z2-7]{6}$/u.test(row.shortCode))).toBe(true);
});
