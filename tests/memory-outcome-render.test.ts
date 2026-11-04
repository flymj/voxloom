import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OutcomeMemory } from "../src/knowledge/outcome-memory.ts";
import {
  ForegroundMemoryInjection, planForegroundMemory, renderMemorySections, renderOutcomeSection, resolveMemoryBlocks, MEMORY_SECTIONS_SLOT,
} from "../src/knowledge/memory-profile.ts";
import type { MemoryEntry } from "../src/knowledge/memory-lifecycle.ts";
import { OUTCOME_RENDER_CHAR_LIMIT, OUTCOME_SECTION_GUARD, type OutcomeObservation } from "../src/knowledge/outcome-observer.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const stores: WorkspaceStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function open(): WorkspaceStore {
  const dir = mkdtempSync(join(tmpdir(), "outcome-render-"));
  dirs.push(dir);
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  stores.push(store);
  return store;
}
const T0 = Date.now();
function failed(id: string): OutcomeObservation {
  return { target: { kind: "mcp", id, label: `MCP ${id}` }, outcome: "failed", code: "unreachable", excerpt: "503" };
}

test("outcome entries freeze, recheck into a MEMORY_OUTCOMES section within 800 chars and bind", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  outcomes.record([failed("docs:search"), failed("docs:fetch")], { sourceRuntimeRunId: "r1", sourceForgetEpoch: 0, createdByAgentId: null, now: T0 });
  const entries = outcomes.activeFailures(T0);
  expect(entries).toHaveLength(2);
  const plan = planForegroundMemory({ entries: [], retrieval: [], outcomes: entries, senderId: "u", now: T0 });
  expect(plan.selection.map(item => item.channel)).toEqual(["outcome", "outcome"]);
  const port = new ForegroundMemoryInjection(store.memoryInjections(), plan);
  const seq = port.freeze({ inboxId: "i1", runtimeSessionId: "s1", sourceForgetEpoch: 0 });
  const { candidateIds, sections } = port.recheck("i1", seq);
  expect(candidateIds).toHaveLength(2);
  expect(sections).toHaveLength(1);
  const [section] = sections;
  expect(section!.startsWith("MEMORY_OUTCOMES\n" + OUTCOME_SECTION_GUARD)).toBe(true);
  expect(section).toContain("MCP docs:search 失败（unreachable）×1");
  expect(section!.length).toBeLessThanOrEqual(OUTCOME_RENDER_CHAR_LIMIT);
  port.bind("i1", seq, candidateIds, "run-1");
  expect(store.memoryInjections().list("i1").every(r => r.channel === "outcome" && r.state === "submitted")).toBe(true);

  const blocks = resolveMemoryBlocks([{ name: "memory_sections_slot", text: MEMORY_SECTIONS_SLOT, stability: "suffix" }], sections);
  expect(blocks).toEqual([{ name: "memory_outcomes", text: section!, stability: "suffix" }]);
});

test("an entry superseded between plan and recheck is dropped instead of rendered", () => {
  const store = open();
  const outcomes = new OutcomeMemory(store);
  outcomes.record([failed("docs:search")], { sourceRuntimeRunId: "r1", sourceForgetEpoch: 0, createdByAgentId: null, now: T0 });
  const plan = planForegroundMemory({ entries: [], retrieval: [], outcomes: outcomes.activeFailures(T0), senderId: "u", now: T0 });
  const port = new ForegroundMemoryInjection(store.memoryInjections(), plan);
  const seq = port.freeze({ inboxId: "i1", runtimeSessionId: "s1", sourceForgetEpoch: 0 });
  outcomes.record([failed("docs:search")], { sourceRuntimeRunId: "r2", sourceForgetEpoch: 0, createdByAgentId: null, now: T0 + 1000 });
  expect(port.recheck("i1", seq)).toEqual({ candidateIds: [], sections: [] });
  expect(store.memoryInjections().list("i1")[0]).toMatchObject({ state: "dropped_before_submit", dropReason: "superseded" });
});

test("long label lists stop at the 800-char budget and report only what is shown", () => {
  const now = T0;
  const items = Array.from({ length: 5 }, (_, i) => ({
    candidateId: `c${i}`,
    row: { label: `MCP ${"s".repeat(120)}:${i}`, code: "unreachable" as const, failures: 3, lastFailedAt: now - 1000, lastSucceededAt: null },
  }));
  const { section, shown } = renderOutcomeSection(items, now);
  expect(section!.length).toBeLessThanOrEqual(OUTCOME_RENDER_CHAR_LIMIT);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.length).toBeLessThan(5);
  expect(renderOutcomeSection([], now)).toEqual({ section: null, shown: [] });
});

test("the retrieval overflow line no longer names a tool", () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({ candidateId: `e${i}`, title: `e${i}`, content: `${i}`.padEnd(1_000, "y"), tier: "confirmed" }) as unknown as MemoryEntry);
  const [section] = renderMemorySections({ profile: [], retrieval: entries, settings: {} });
  expect(section).toContain("（另有 15 条相关记忆因长度限制未展示）");
  expect(section).not.toContain("group_memory");
  expect(section).not.toContain("recall");
});
