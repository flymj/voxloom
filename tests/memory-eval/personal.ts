import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { DynamicKnowledgeService } from "../../src/knowledge/dynamic-service.ts";
import { isKnowledgeQuestion } from "../../src/knowledge/intent.ts";
import type { MemoryActor, MemoryEntry } from "../../src/knowledge/memory-lifecycle.ts";
import { computeMemoryMetrics, type MemoryMetrics } from "../../src/knowledge/memory-metrics.ts";
import { ForegroundMemoryInjection, planForegroundMemory } from "../../src/knowledge/memory-profile.ts";
import { OutcomeMemory } from "../../src/knowledge/outcome-memory.ts";
import { outcomeTargetKey } from "../../src/knowledge/outcome-observer.ts";
import { PersonalMemoryManager } from "../../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService, PersonalMemoryError } from "../../src/knowledge/personal-memory-service.ts";
import { recordExtractedFacts } from "../../src/knowledge/fact-extractor.ts";
import { MemoryService } from "../../src/memory/memory-service.ts";
import { KnowledgeRetriever } from "../../src/knowledge/retriever.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

/**
 * Personal-line replay (P1-4): offline, no model. Steps drive the real PersonalMemoryManager / service / lifecycle / OutcomeMemory
 * and the real foreground planner; assertions read what the planner would inject and the persisted rows.
 */
const ref = z.string().min(1);
const stepSchema = z.discriminatedUnion("op", [
  /** `scope: "person"` writes the cross-Agent layer; `agent` / `account` pick another Agent or account (default helper / owner-1). */
  z.object({ op: z.literal("remember"), text: z.string(), as: ref.optional(), scope: z.enum(["agent", "person"]).optional(), agent: z.string().optional(), account: z.string().optional() }),
  z.object({ op: z.literal("remember_refused"), text: z.string(), code: z.string(), scope: z.enum(["agent", "person"]).optional() }),
  /** An extractor result routed by the real `recordExtractedFacts` (person-qualifying facts go to the person store). */
  z.object({ op: z.literal("extract"), facts: z.array(z.object({ type: z.enum(["fact", "preference", "procedure", "episode", "decision"]), statement: z.string() })), agent: z.string().optional() }),
  z.object({ op: z.literal("observe"), text: z.string(), as: ref.optional() }),
  z.object({ op: z.literal("supersede"), ref, text: z.string(), as: ref.optional() }),
  z.object({ op: z.literal("retire"), ref }),
  z.object({ op: z.literal("forget"), ref }),
  z.object({ op: z.literal("outcome"), target: z.string(), outcome: z.enum(["failed", "succeeded"]) }),
  z.object({ op: z.literal("advance"), hours: z.number().positive() }),
  z.object({ op: z.literal("plan"), query: z.string(), present: z.array(z.string()).default([]), absent: z.array(z.string()).default([]),
    /** Planner channels expected to be non-empty / empty, e.g. {"outcome": true}. */
    channels: z.record(z.string(), z.boolean()).default({}),
    /** Needles that must appear in this order in the injected text (ranking assertion). */
    order: z.array(z.string()).default([]),
    /** P1-5: sensitive entries are injected only in the owner's own private run (default true); false models any other channel. */
    ownDm: z.boolean().default(true),
    /** Plan under another Agent / account of the harness (default helper / owner-1). */
    agent: z.string().optional(), account: z.string().optional() }),
  /** A group-governed workspace plans with its own rows only: nothing of the personal store can appear. */
  z.object({ op: z.literal("group_plan"), query: z.string(), absent: z.array(z.string()) }),
  z.object({ op: z.literal("recall_absent"), query: z.string(), text: z.string() }),
]);
const fixtureSchema = z.object({
  id: z.string(), title: z.string(), line: z.literal("personal"),
  pending: z.array(z.object({ milestone: z.string(), reason: z.string() })),
  steps: z.array(stepSchema),
});
export type PersonalFixture = z.infer<typeof fixtureSchema>;

export function loadPersonalFixtures(): PersonalFixture[] {
  const dir = join(import.meta.dir, "fixtures");
  return readdirSync(dir).filter(name => /^personal-.*\.json$/u.test(name)).sort()
    .map(name => fixtureSchema.parse(JSON.parse(readFileSync(join(dir, name), "utf8"))));
}

const ACCOUNT = "owner-1";
const AGENT = "helper";
const T0 = 1_800_000_000_000;

export interface PersonalReplay { metrics: MemoryMetrics; injectedTexts: string[] }

export function replayPersonal(fixture: PersonalFixture): PersonalReplay {
  const dir = mkdtempSync(join(tmpdir(), "personal-eval-"));
  let clock = T0;
  const manager = new PersonalMemoryManager(dir, { now: () => clock });
  const groupDir = mkdtempSync(join(tmpdir(), "personal-eval-group-"));
  const group = WorkspaceStore.open({ workspacesDir: groupDir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID(), now: () => clock });
  try {
    const scope = { accountId: ACCOUNT, agentId: AGENT };
    const service = createPersonalMemoryService({ manager, now: () => clock });
    const store = manager.open(scope);
    const owner: MemoryActor = { actorId: ACCOUNT, role: "steward", via: "console" };
    const refs = new Map<string, string>();
    const entry = (name: string): MemoryEntry => {
      const found = store.memory().get(refs.get(name) ?? "");
      if (found === null) throw new Error(`${fixture.id}: unknown ref ${name}`);
      return found;
    };
    let runs = 0;
    const injectedTexts: string[] = [];
    const memoryService = new MemoryService({ manager, now: () => clock });
    const render = (target: WorkspaceStore, planned: ReturnType<typeof planForegroundMemory>, person: WorkspaceStore | null): string => {
      const memory = target.memory();
      const port = new ForegroundMemoryInjection(target.memoryInjections(), planned, person, () => clock);
      runs += 1;
      const inbox = `eval-${fixture.id}-${runs}`;
      const seq = port.freeze({ inboxId: inbox, runtimeSessionId: `eval:${inbox}`, sourceForgetEpoch: memory.forgetEpoch() });
      const rechecked = port.recheck(inbox, seq);
      port.bind(inbox, seq, rechecked.candidateIds, `run-${runs}`);
      lastChannels = new Set(planned.selection.map(item => item.channel));
      if ((planned.person?.length ?? 0) > 0) lastChannels.add("person");
      return rechecked.sections.join("\n");
    };
    /** The group-governed workspace keeps its own planner; personal runs plan through the MemoryService (Agent layer + person layer). */
    const plan = (target: WorkspaceStore, query: string, accountId: string, ownDm: boolean, agentId?: string): string => {
      const retrievalMode = isKnowledgeQuestion(query) ? "large" : "small";
      if (agentId !== undefined) {
        const planned = memoryService.plan({ scopes: [{ kind: "personal", accountId, agentId }, { kind: "person", accountId }], query, mode: retrievalMode, allowSensitive: ownDm, senderId: accountId, now: clock, outcomes: true });
        return render(planned.store, planned.plan, planned.personStore);
      }
      const memory = target.memory();
      const retrieval = new KnowledgeRetriever(target, { sources: "dynamic", now: () => clock }).search(query, { trace: false, mode: retrievalMode }).hits
        .map(hit => memory.get(hit.docId)).filter((item): item is MemoryEntry => item !== null);
      const outcomes = new OutcomeMemory(target).activeFailures(clock);
      return render(target, planForegroundMemory({ entries: memory.listVisible(clock, ["active"]), retrieval, outcomes, senderId: accountId, now: clock, allowSensitive: ownDm, retrievalMode }), null);
    };
    let lastChannels = new Set<string>();

    for (const step of fixture.steps) {
      switch (step.op) {
        case "remember": {
          const target = { accountId: step.account ?? ACCOUNT, agentId: step.agent ?? AGENT };
          const result = service.remember(target, { text: step.text, idempotencyKey: `${fixture.id}:${refs.size}:${clock}`, ...(step.scope === undefined ? {} : { scope: step.scope }) });
          if (result.kind !== "entry") throw new Error(`${fixture.id}: remember did not create an entry`);
          if (step.as !== undefined) refs.set(step.as, result.candidateId);
          break;
        }
        case "remember_refused": {
          try { service.remember(scope, { text: step.text, idempotencyKey: `${fixture.id}:r:${clock}`, ...(step.scope === undefined ? {} : { scope: step.scope }) }); }
          catch (error) {
            if (error instanceof PersonalMemoryError && error.code === step.code) break;
            throw error;
          }
          throw new Error(`${fixture.id}: remember was not refused with ${step.code}`);
        }
        case "observe": {
          const created = new DynamicKnowledgeService(store).ingestDistilled({
            sourceRuntimeRunId: `dream:${fixture.id}:${clock}:${refs.size}`, title: Array.from(step.text).slice(0, 40).join(""), content: step.text, createdAt: clock,
            sourceForgetEpoch: store.memory().forgetEpoch(), sourceMessageIds: [], kind: "solution", source: "dream_single_member", installationKind: "group",
          });
          if (created === null || created === undefined) throw new Error(`${fixture.id}: observation was not stored`);
          if (step.as !== undefined) refs.set(step.as, created.candidateId);
          break;
        }
        case "supersede": {
          const old = entry(step.ref);
          const result = store.memory().supersede(old.candidateId, { title: Array.from(step.text).slice(0, 60).join(""), content: step.text }, owner, clock);
          if (step.as !== undefined) refs.set(step.as, result.entry.candidateId);
          break;
        }
        case "retire": store.memory().retire(entry(step.ref).candidateId, owner, clock); break;
        case "forget": service.forget(scope, entry(step.ref).candidateId); break;
        case "outcome": {
          const [kind, ...rest] = step.target.split(":");
          const id = rest.join(":");
          new OutcomeMemory(store).record([{ target: { kind: kind as "mcp", id, label: `MCP ${id}` }, outcome: step.outcome, code: step.outcome === "failed" ? "unreachable" : null,
            excerpt: step.outcome === "failed" ? "503 Service Unavailable" : "" }], { sourceRuntimeRunId: `eval:${fixture.id}:${clock}:${id}`,
            sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: AGENT, now: clock });
          void outcomeTargetKey;
          break;
        }
        case "advance": clock += step.hours * 3_600_000; break;
        case "extract": {
          const target = manager.open({ accountId: ACCOUNT, agentId: step.agent ?? AGENT });
          recordExtractedFacts(target.memory(), step.facts.map(fact => ({ type: fact.type, statement: fact.statement, confidence: 0.8 })), {
            sourceRuntimeRunId: `eval:${fixture.id}:${clock}:${refs.size}`, sourceForgetEpoch: target.memory().forgetEpoch(), createdByAgentId: step.agent ?? AGENT, now: clock,
            openPerson: () => manager.openPerson(ACCOUNT).memory(),
          });
          break;
        }
        case "plan": {
          const text = plan(store, step.query, step.account ?? ACCOUNT, step.ownDm, step.agent ?? AGENT);
          injectedTexts.push(text);
          for (const needle of step.present) if (!text.includes(needle)) throw new Error(`${fixture.id}: planned memory lacks "${needle}"\n${text}`);
          for (const needle of step.absent) if (text.includes(needle)) throw new Error(`${fixture.id}: planned memory unexpectedly has "${needle}"`);
          let from = 0;
          for (const needle of step.order) {
            const at = text.indexOf(needle, from);
            if (at < 0) throw new Error(`${fixture.id}: "${needle}" is missing or out of order\n${text}`);
            from = at + needle.length;
          }
          for (const [channel, expected] of Object.entries(step.channels)) {
            if (lastChannels.has(channel) !== expected) throw new Error(`${fixture.id}: channel ${channel} expected ${expected}`);
          }
          break;
        }
        case "group_plan": {
          const text = plan(group, step.query, ACCOUNT, false);
          for (const needle of step.absent) if (text.includes(needle)) throw new Error(`${fixture.id}: group plan leaked "${needle}"`);
          break;
        }
        case "recall_absent": {
          const hits = service.recall(scope, { query: step.query }).hits;
          if (hits.some(hit => hit.excerpt.includes(step.text) || hit.title.includes(step.text))) throw new Error(`${fixture.id}: recall still returns "${step.text}"`);
          break;
        }
      }
    }
    return { metrics: computeMemoryMetrics(store, clock), injectedTexts };
  } finally {
    manager.close(); group.close();
    rmSync(dir, { recursive: true, force: true }); rmSync(groupDir, { recursive: true, force: true });
  }
}
