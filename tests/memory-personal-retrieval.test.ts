import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFeatures } from "../src/config/features.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "mpr-")); dirs.push(d); return d; };

function seed(store: WorkspaceStore): string {
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:p01#1", title: "观察", content: "p01needle 观察事实",
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error("seed");
  return created.entry.candidateId;
}
const search = (store: WorkspaceStore, options: { unconfirmed?: "exclude" | "include" } = {}) =>
  new KnowledgeRetriever(store, { sources: "dynamic", ...options }).search("p01needle", { trace: false }).hits.map(hit => hit.segmentId);

test("personal store: observations are retrieved with the feature off; explicit exclude hides them", () => {
  const manager = new PersonalMemoryManager(tmp()); closers.push(() => manager.close());
  const store = manager.open({ accountId: "acc-1", agentId: "agent-1" });
  expect(store.memoryScopeKind()).toBe("personal");
  const id = seed(store);
  expect(withFeatures([], () => search(store))).toEqual([id]);
  expect(withFeatures([], () => search(store, { unconfirmed: "exclude" }))).toEqual([]);
});

test("installation store: observations follow the feature", () => {
  const store = WorkspaceStore.open({ workspacesDir: join(tmp(), "workspaces"), workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  closers.push(() => store.close());
  expect(store.memoryScopeKind()).not.toBe("personal");
  const id = seed(store);
  expect(withFeatures([], () => search(store))).toEqual([]);
  expect(withFeatures(["memory-observation-retrieval"], () => search(store))).toEqual([id]);
});
