import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { PersonalMemoryManager } from "../../src/knowledge/personal-memory.ts";
import { KnowledgeRetriever } from "../../src/knowledge/retriever.ts";

/**
 * Every-turn retrieval measured on questions that do not repeat the memory's words. The aliases of the fixture were written by hand
 * under the production prompt (`ALIAS_SYSTEM`), before the questions: this measures retrieval given such aliases, not a model.
 */
const fixtureSchema = z.object({
  memories: z.array(z.object({ id: z.string(), text: z.string(), aliases: z.array(z.string()).max(8) })),
  queries: z.array(z.object({ q: z.string(), want: z.array(z.string()), kind: z.enum(["same", "reworded", "crosslingual", "long_message", "unrelated"]),
    /** 2: written after the retrieval rules were settled, and not used to change them. */
    round: z.literal(2).optional() })),
});
export type ParaphraseFixture = z.infer<typeof fixtureSchema>;
export const loadParaphrases = (): ParaphraseFixture => fixtureSchema.parse(JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "paraphrase.json"), "utf8")));

export interface KindScore { asked: number; found: number; extra: number; missed: string[] }

export function measureParaphrases(fixture: ParaphraseFixture, options: { aliases: boolean; round?: 1 | 2 }): Record<string, KindScore> {
  const manager = new PersonalMemoryManager(mkdtempSync(join(tmpdir(), "paraphrase-")));
  try {
    const store = manager.open({ accountId: "acc", agentId: "agent" });
    const memory = store.memory();
    const names = new Map<string, string>();
    fixture.memories.forEach((item, index) => {
      const created = memory.create({ origin: "dream", sourceRuntimeRunId: `dream:${index}`, title: item.text, content: item.text, learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
      if (created.outcome !== "created") throw new Error(`seed ${item.id}`);
      names.set(created.entry.candidateId, item.id);
    });
    // Only what production would describe gets aliases (sensitive entries do not).
    if (options.aliases) memory.recordAliases(memory.pendingAliases().map(entry => ({ candidateId: entry.candidateId, contentDigest: entry.contentDigest,
      aliases: fixture.memories.find(item => item.id === names.get(entry.candidateId))!.aliases })));
    const scores: Record<string, KindScore> = {};
    for (const query of fixture.queries.filter(item => options.round === undefined || (item.round ?? 1) === options.round)) {
      const hits = new KnowledgeRetriever(store, { sources: "dynamic" }).search(query.q, { trace: false, mode: "small" }).hits.map(hit => names.get(hit.segmentId)!);
      const score = scores[query.kind] ??= { asked: 0, found: 0, extra: 0, missed: [] };
      score.asked += 1;
      if (query.want.some(id => hits.includes(id))) score.found += 1; else if (query.want.length > 0) score.missed.push(query.q);
      score.extra += hits.filter(id => !query.want.includes(id)).length;
    }
    return scores;
  } finally { manager.close(); }
}
