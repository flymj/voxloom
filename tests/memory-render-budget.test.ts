import { afterEach, expect, test } from "bun:test";

import {
  ForegroundMemoryInjection, planForegroundMemory, renderMemorySections,
  RETRIEVAL_ENTRY_CHAR_LIMIT, RETRIEVAL_RENDER_CHAR_LIMIT, TRUNCATION_MARKER,
} from "../src/knowledge/memory-profile.ts";
import type { MemoryActor, MemoryEntry } from "../src/knowledge/memory-lifecycle.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

afterEach(disposeDispatchFixtures);

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function fake(id: string, content: string): MemoryEntry {
  return { candidateId: id, title: id, content, tier: "confirmed" } as unknown as MemoryEntry;
}

test("a 64000-char retrieval entry renders within the per-entry limit with the marker", () => {
  const [section] = renderMemorySections({ profile: [], retrieval: [fake("a", "x".repeat(64_000))], settings: {} });
  expect(section).toContain(TRUNCATION_MARKER);
  const line = section!.split("\n").at(-1)!;
  expect(line.length).toBeLessThanOrEqual(2 + RETRIEVAL_ENTRY_CHAR_LIMIT + TRUNCATION_MARKER.length);
  expect(section!.length).toBeLessThan(RETRIEVAL_RENDER_CHAR_LIMIT);
});

test("many entries stop at the total budget and report the drop count", () => {
  const entries = Array.from({ length: 20 }, (_, i) => fake(`e${i}`, `${i}`.padEnd(1_000, "y")));
  const [section] = renderMemorySections({ profile: [], retrieval: entries, settings: {} });
  const lines = section!.split("\n").filter(line => line.startsWith("- "));
  expect(lines.length).toBe(5);
  expect(lines.join("").length).toBeLessThanOrEqual(RETRIEVAL_RENDER_CHAR_LIMIT);
  expect(section).toContain("另有 15 条相关记忆因长度限制未展示");
  // Retrieval order is kept.
  expect(lines[0]!.startsWith("- 0")).toBe(true);
});

test("freeze/recheck records what was rendered and keeps dropped entries out of the manifest", () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  const make = (title: string, content: string) => {
    const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
      activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: Date.now() });
    if (created.outcome !== "created") throw new Error(created.outcome);
    return created.entry;
  };
  const long = make("long", "L".repeat(64_000));
  const fillers = Array.from({ length: 6 }, (_, i) => make(`f${i}`, `${i}`.padEnd(1_400, "z")));
  const retrieval = [long, ...fillers];
  const port = new ForegroundMemoryInjection(store.memoryInjections(),
    planForegroundMemory({ entries: [], retrieval, senderId: "u", now: Date.now() }));
  const seq = port.freeze({ inboxId: "i1", runtimeSessionId: "s1", sourceForgetEpoch: null });
  const { candidateIds, sections } = port.recheck("i1", seq);
  const records = store.memoryInjections().list("i1");
  const state = (id: string) => records.find(r => r.candidateId === id)!.renderState;
  expect(state(long.candidateId)).toBe("truncated");
  expect(state(fillers[0]!.candidateId)).toBe("full");
  const dropped = records.filter(r => r.renderState === "dropped_budget");
  expect(dropped.length).toBeGreaterThan(0);
  expect(candidateIds.length).toBe(retrieval.length - dropped.length);
  for (const r of dropped) expect(candidateIds).not.toContain(r.candidateId);
  expect(sections.join("\n")).toContain(`另有 ${dropped.length} 条`);
  // Digests stay the frozen entry digests.
  expect(records.find(r => r.candidateId === long.candidateId)!.contentDigest).toBe(long.contentDigest);
}, 30_000);
