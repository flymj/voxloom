import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KbCreateStore, type DingTalkSourceRow, type JobCtx } from "../src/knowledge/kb-create/store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const ctx = (): JobCtx => ({ kbCommand: "k", buildCommand: "b", batches: [], included: 0, omitted: [], skipped: [] });
function open() {
  const root = mkdtempSync(join(tmpdir(), "kb-store-"));
  const store = KbCreateStore.open(join(root, "knowledge-imports", "jobs.sqlite"));
  cleanups.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store };
}
const make = (store: KbCreateStore, jobId: string, accountId: string, state: "queued" | "awaiting_upload" = "queued") =>
  store.createJob({ jobId, accountId, name: "n", sourceKind: "upload", sourceSpec: {}, agentIds: ["a"], state, totalBytes: 1, fileCount: 1, ctx: ctx(), now: 1 });

test("database lives in a 0700 directory and every read is account scoped", () => {
  const { root, store } = open();
  expect(statSync(join(root, "knowledge-imports")).mode & 0o777).toBe(0o700);
  make(store, "j1", "alice"); make(store, "j2", "bob");
  expect(store.job("alice", "j1")?.jobId).toBe("j1");
  expect(store.job("bob", "j1")).toBeNull();
  expect(store.list("alice").map(job => job.jobId)).toEqual(["j1"]);
  store.addFiles("j1", "alice", [{ fileId: "f", relPath: "a.md", size: 3 }]);
  expect(store.file("bob", "j1", "f")).toBeNull();
  expect(store.file("alice", "j1", "f")?.received).toBe(0);
});

test("single-flight accounting ignores awaiting_upload and terminal jobs", () => {
  const { store } = open();
  make(store, "w", "alice", "awaiting_upload");
  expect(store.activeForAccount("alice")).toHaveLength(0);
  make(store, "q", "alice");
  expect(store.activeForAccount("alice").map(job => job.jobId)).toEqual(["q"]);
  store.update("q", { state: "failed", errorCode: "x", errorPhase: "build" }, 2, true);
  expect(store.activeForAccount("alice")).toHaveLength(0);
  expect(store.job("alice", "q")).toMatchObject({ state: "failed", errorCode: "x", finishedAt: 2 });
});

test("file offsets, completeness and unique paths", () => {
  const { store } = open();
  make(store, "j", "alice", "awaiting_upload");
  store.addFiles("j", "alice", [{ fileId: "a", relPath: "a.md", size: 4 }, { fileId: "b", relPath: "b.md", size: 0 }]);
  expect(store.incomplete("j")).toBe(1);
  store.setReceived("j", "a", 4);
  expect(store.incomplete("j")).toBe(0);
  expect(() => store.addFiles("j", "alice", [{ fileId: "c", relPath: "a.md", size: 1 }, { fileId: "a", relPath: "z.md", size: 1 }])).not.toThrow(); // OR REPLACE keeps retries idempotent
});

const row = (over: Partial<DingTalkSourceRow>): DingTalkSourceRow => ({
  kbId: "pending:j", nodeId: "n1", url: "https://alidocs.dingtalk.com/i/nodes/n1", rootNodeId: "r", relPath: "dir/a.md", title: "a", nodeType: "doc",
  remoteModifiedAt: "2026-10-01T00:00:00Z", remoteVersion: null, contentSha256: "a".repeat(64), sizeBytes: 5, fetchedAt: 9, documentId: null, versionId: null,
  jobId: "j", state: "active", skipReason: null, accountId: "alice", ...over,
});

test("DingTalk sources: upsert, bind to the KB, backfill document/version ids by archive path", () => {
  const { store } = open();
  store.upsertSources([row({}), row({ nodeId: "n2", relPath: "dir/b.md" }), row({ nodeId: "n3", relPath: "x.sheet", state: "skipped", skipReason: "sheet" })]);
  store.upsertSources([row({ title: "renamed" })]); // upsert
  store.bindSourcesToKb("alice", "j", "kb_1");
  expect(store.sources("alice", "kb_1").map(item => [item.nodeId, item.title])).toEqual([["n1", "renamed"], ["n2", "a"], ["n3", "a"]]);
  expect(store.sources("bob", "kb_1")).toHaveLength(0);
  const matched = store.backfillReceipt("alice", "kb_1", "j", [
    { archivePath: "dir/a.md", documentId: "d1", versionId: "v1" }, { archivePath: "dir/b.md", documentId: "d2", versionId: "v2" },
    { archivePath: "x.sheet", documentId: "d3", versionId: "v3" }, { archivePath: null, documentId: "d4", versionId: "v4" }, { archivePath: "other.md", documentId: "d5", versionId: "v5" },
  ]);
  expect(matched).toBe(2); // skipped rows and unknown paths never get ids
  const rows = store.sources("alice", "kb_1");
  expect(rows.find(item => item.nodeId === "n1")).toMatchObject({ documentId: "d1", versionId: "v1" });
  expect(rows.find(item => item.nodeId === "n3")?.documentId).toBeNull();
  expect(store.backfillReceipt("bob", "kb_1", "j", [{ archivePath: "dir/a.md", documentId: "z", versionId: "z" }])).toBe(0);
});
