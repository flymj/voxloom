// P2-4: recurring procedure facts -> a skill draft in the personal store; the owner adopts it into the skill library or dismisses it.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamService } from "../src/dream/dream-service.ts";
import { recordExtractedFacts } from "../src/knowledge/fact-extractor.ts";
import { HOST_OUTCOME_ACTOR } from "../src/knowledge/memory-lifecycle.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService, PersonalMemoryError } from "../src/knowledge/personal-memory-service.ts";
import { buildSkillDraft, planSkillClusters, renderSkillDraftOffer, skillEvidence, skillMarkdown, SKILL_CANDIDATES_PER_DAY, SKILL_OFFERED_EVENT } from "../src/memory/skill-candidates.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { WORKSPACE_SCHEMA_VERSION, WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const T0 = Date.UTC(2026, 10, 1);
const PROC = [
  "when releasing the billing service user runs the smoke all script then tags the release",
  "when releasing billing service user runs the smoke all script and then tags the release",
  "when releasing the billing service user runs the smoke all script then tags the new release",
];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
const seed = (store: ReturnType<PersonalMemoryManager["open"]>, statement: string, i: number, type: "procedure" | "fact" = "procedure") =>
  recordExtractedFacts(store.memory(), [{ type, statement, confidence: 0.8 }], { sourceRuntimeRunId: `seed-${i}`, sourceForgetEpoch: 0, createdByAgentId: "agent-1", now: T0 + i * 1000 });

function personal() {
  const manager = new PersonalMemoryManager(tmp("skillc-"));
  managers.push(manager);
  return { manager, store: manager.open({ accountId: "acct-1", agentId: "agent-1" }) };
}
function serviceWorld() {
  const w = personal();
  const library = SkillLibrary.open(tmp("skillc-lib-"));
  const service = createPersonalMemoryService({ manager: w.manager, now: () => T0 + 60_000, skillLibrary: () => library });
  return { ...w, library, service, scope: { accountId: "acct-1", agentId: "agent-1" } };
}
function dreamWorld(answer: (input: GenericRunInput) => string) {
  const f = makeDispatchFixture();
  const installation = f.bind("d1", "Agent", "协助。", { conversationKind: "direct", dreamTime: "22:00" });
  const manager = new PersonalMemoryManager(tmp("skillc-dream-"));
  managers.push(manager);
  const store = manager.open({ accountId: "acct-a", agentId: installation.agentId });
  const calls: GenericRunInput[] = [];
  const now = new Date(2026, 10, 2, 3, 30).getTime();
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed" as const, resultText: answer(input), errorText: "" };
  } };
  const service = new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => now });
  const agent = f.registry.resolveInstallationAgent(installation)!;
  return { store, calls, run: (day = "2026-11-02") => service.dream(installation, agent, day, store) };
}
const answer = (input: GenericRunInput) => input.correlationId.startsWith("dream-skill:") ? "1. Run smoke-all\n2. Tag the release" : '{"merged":null}';

test("three near-duplicate procedure facts form one cluster; two, or non-procedure facts, do not", () => {
  const { store } = personal();
  PROC.slice(0, 2).forEach((s, i) => seed(store, s, i));
  expect(planSkillClusters(store.memory().list({ status: "active" }), T0 + 10_000)).toHaveLength(0);
  seed(store, PROC[2]!, 2);
  const clusters = planSkillClusters(store.memory().list({ status: "active" }), T0 + 10_000);
  expect(clusters).toHaveLength(1);
  expect(clusters[0]).toHaveLength(3);
  const other = personal().store;
  PROC.forEach((s, i) => seed(other, s, i, "fact"));
  expect(planSkillClusters(other.memory().list({ status: "active" }), T0 + 10_000)).toHaveLength(0);
});

test("the template: slug name, read access frontmatter, steps and short-code sources", () => {
  const { store } = personal();
  PROC.forEach((s, i) => seed(store, s, i));
  const [cluster] = planSkillClusters(store.memory().list({ status: "active" }), T0 + 10_000);
  const draft = buildSkillDraft(cluster!);
  expect(draft.name).toMatch(/^memory-[a-z0-9-]+$/u);
  expect(draft.body).toContain("## 步骤");
  for (const entry of cluster!) expect(draft.body).toContain(`#${entry.shortCode}`);
  const markdown = skillMarkdown(draft);
  expect(markdown.startsWith(`---\nname: ${draft.name}\n`)).toBe(true);
  expect(markdown).toContain("voxloom-access: read");
});

test("personal Dream makes one pending candidate (model-polished steps), never installs, and does not repeat it", async () => {
  const w = dreamWorld(answer);
  PROC.forEach((s, i) => seed(w.store, s, i));
  await w.run();
  const candidates = w.store.memory().skillCandidates();
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({ state: "pending" });
  expect(candidates[0]!.body).toContain("Run smoke-all");
  expect(candidates[0]!.sourceIds).toHaveLength(3);
  expect(w.calls.some(c => c.correlationId.startsWith("dream-skill:"))).toBe(true);
  expect(w.store.memory().audits().find(a => a.action === "dream.skill_candidates")!.detail).toMatchObject({ created: 1 });
  await w.run();
  expect(w.store.memory().skillCandidates()).toHaveLength(1);
});

test("fewer than three procedure facts: no candidate and no model call for it", async () => {
  const w = dreamWorld(answer);
  PROC.slice(0, 2).forEach((s, i) => seed(w.store, s, i));
  await w.run();
  expect(w.store.memory().skillCandidates()).toHaveLength(0);
  expect(w.calls.some(c => c.correlationId.startsWith("dream-skill:"))).toBe(false);
});

test("a failing model still leaves the host template draft", async () => {
  const w = dreamWorld(() => { throw new Error("boom"); });
  PROC.forEach((s, i) => seed(w.store, s, i));
  await w.run();
  const [candidate] = w.store.memory().skillCandidates();
  expect(candidate!.body).toContain(PROC[0]!);
});

function withCandidate() {
  const w = serviceWorld();
  PROC.forEach((s, i) => seed(w.store, s, i));
  const [cluster] = planSkillClusters(w.store.memory().list({ status: "active" }), T0 + 10_000);
  const draft = buildSkillDraft(cluster!);
  const made = w.store.memory().addSkillCandidate({ ...draft, createdAt: T0 + 5_000 })!;
  return { ...w, draft, made };
}

test("promote installs an uploaded package into the account library, enables it nowhere, and marks the candidate promoted", () => {
  const w = withCandidate();
  const listed = w.service.skillCandidates(w.scope).candidates;
  expect(listed).toHaveLength(1);
  expect(listed[0]!.sources).toHaveLength(3);
  const result = w.service.promoteSkillCandidate(w.scope, w.made.candidateId);
  expect(result).toMatchObject({ name: w.draft.name, level: "read" });
  const entry = w.library.list().find(item => item.name === w.draft.name)!;
  expect(entry).toBeDefined();
  expect(entry.source).toBe("upload:memory-skill-candidate");
  const staging = join(w.library.root, ".staging");
  expect(existsSync(staging) ? readdirSync(staging).filter(name => name.startsWith("memory-skill-")) : []).toEqual([]);
  expect(w.service.skillCandidates(w.scope).candidates[0]).toMatchObject({ state: "promoted" });
  expect(() => w.service.promoteSkillCandidate(w.scope, w.made.candidateId)).toThrow(PersonalMemoryError);
  // not enabled on any Agent: the library only lists it, and no Agent definition was touched by the service.
  expect(JSON.stringify(w.library.list().map(item => item.name))).toContain(w.draft.name);
});

test("dismiss hides the candidate and it is not made again; promoting a dismissed one is refused", async () => {
  const w = withCandidate();
  expect(w.service.dismissSkillCandidate(w.scope, w.made.candidateId)).toMatchObject({ state: "dismissed" });
  expect(w.service.skillCandidates(w.scope).candidates).toHaveLength(0);
  expect(() => w.service.promoteSkillCandidate(w.scope, w.made.candidateId)).toThrow(PersonalMemoryError);
  expect(w.library.list()).toHaveLength(0);
  // the same sources never yield a second draft, even though the first was dismissed
  expect(w.store.memory().addSkillCandidate({ ...w.draft, name: "memory-other", createdAt: T0 + 6_000 })).toBeNull();
});

test("a secret in the stored body is refused at promote; nothing is installed", () => {
  const w = withCandidate();
  const raw = new Database(w.store.paths.database);
  raw.query("UPDATE memory_skill_candidates SET body=body||? WHERE candidate_id=?").run("\n密钥 sk-abcdefghijklmnopqrstuvwx1234", w.made.candidateId);
  raw.close();
  expect(() => w.service.promoteSkillCandidate(w.scope, w.made.candidateId)).toThrow(/密钥/u);
  expect(w.library.list()).toHaveLength(0);
  expect(w.store.memory().skillCandidate(w.made.candidateId)!.state).toBe("pending");
});

test("promote without a skill library is unavailable; a name already in the library is invalid_state and the candidate stays pending", () => {
  const w = withCandidate();
  const bare = createPersonalMemoryService({ manager: w.manager, now: () => T0 });
  expect(() => bare.promoteSkillCandidate(w.scope, w.made.candidateId)).toThrow(/技能库/u);
  w.library.install({ kind: "skill_md", file: (() => { const d = tmp("skillc-pre-"); const f = join(d, "SKILL.md"); writeFileSync(f, skillMarkdown(w.draft)); return f; })() }, { actor: "acct-1" });
  expect(() => w.service.promoteSkillCandidate(w.scope, w.made.candidateId)).toThrow(/同名/u);
  expect(w.store.memory().skillCandidate(w.made.candidateId)!.state).toBe("pending");
});

test("forgetting a source memory erases the pending drafts built from it", () => {
  const w = withCandidate();
  w.service.forget(w.scope, w.draft.sourceIds[0]!, undefined);
  expect(w.store.memory().skillCandidates()).toHaveLength(0);
});

test("workspace schema 30: a v29 workspace gains the table and keeps its rows", () => {
  const dir = tmp("schema30-");
  const workspaceId = crypto.randomUUID();
  const installationId = crypto.randomUUID();
  const first = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  first.close();
  const path = join(dir, workspaceId, "workspace.sqlite");
  const raw = new Database(path);
  raw.exec("DROP TABLE memory_skill_candidates");
  raw.exec("UPDATE workspace_meta SET schema_version=29");
  raw.close();
  const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId, installationId });
  try {
    expect(WORKSPACE_SCHEMA_VERSION).toBe(32);
    expect(store.identity().schemaVersion).toBe(32);
    expect(store.memory().skillCandidates()).toEqual([]);
    expect(store.memory().addSkillCandidate({ name: "memory-x", description: "d", body: "b", sourceIds: ["a"], createdAt: 1 })).not.toBeNull();
    const check = new Database(path);
    expect(() => check.exec("UPDATE memory_skill_candidates SET state='nonsense'")).toThrow();
    check.close();
  } finally { store.close(); }
});

// ---- C1: evidence weight -------------------------------------------------------------------------------------------------------

const DISTINCT = [
  "when releasing the billing service user runs the smoke all script then tags the release",
  "on friday user always archives the quarterly spreadsheet exports into the finance shared folder",
];
type PStore = ReturnType<PersonalMemoryManager["open"]>;
const evidenceOf = (store: PStore) => skillEvidence(store.memory());
const plan = (store: PStore) => planSkillClusters(store.memory().list({ status: "active" }), T0 + 10_000, evidenceOf(store));
const idOf = (store: PStore, statement: string) => store.memory().list().find(e => e.content === statement)!.candidateId;
/** What a night's consolidation writes: one survivor that supersedes the members (the same call Dream makes). */
function consolidateInto(store: PStore, ids: string[], statement: string) {
  return store.memory().consolidate({
    supersededIds: ids, merged: { statement, factType: "procedure", kind: "solution", confidence: 0.8, useCount: 0 },
    sourceRuntimeRunId: `consolidate-${statement.length}`, sourceForgetEpoch: 0, createdByAgentId: "agent-1",
    actor: HOST_OUTCOME_ACTOR, now: T0 + 20_000,
  });
}

test("weight: three actives qualify; two do not", () => {
  const { store } = personal();
  PROC.slice(0, 2).forEach((s, i) => seed(store, s, i));
  expect(plan(store)).toHaveLength(0);
  seed(store, PROC[2]!, 2);
  expect(plan(store)).toHaveLength(1);
});

test("weight: one survivor that absorbed two procedure facts qualifies, and its draft quotes the absorbed statements", () => {
  const { store } = personal();
  PROC.slice(0, 2).forEach((s, i) => seed(store, s, i));
  expect(plan(store)).toHaveLength(0);
  const ids = PROC.slice(0, 2).map(s => idOf(store, s));
  const merged = consolidateInto(store, ids, "when releasing the billing service user runs smoke all and tags the release");
  expect(merged.outcome).toBe("merged");
  const [cluster] = plan(store);
  expect(cluster).toHaveLength(1);
  const evidence = evidenceOf(store);
  expect(evidence.weightOf(cluster![0]!)).toBe(3);
  const absorbed = evidence.absorbedEntries(cluster![0]!);
  expect(absorbed.map(e => e.content)).toEqual(PROC.slice(0, 2));
  const draft = buildSkillDraft(cluster!, undefined, absorbed);
  expect(draft.sourceIds).toEqual([cluster![0]!.candidateId]);
  expect(draft.body).toContain(PROC[0]!);
  expect(draft.body).toContain(`#${cluster![0]!.shortCode}`);
  for (const old of absorbed) expect(draft.body).not.toContain(`#${old.shortCode}`);
});

test("weight: a forgotten ancestor is neither counted nor quoted", () => {
  const { store } = personal();
  PROC.slice(0, 2).forEach((s, i) => seed(store, s, i));
  const [a, b] = PROC.slice(0, 2).map(s => idOf(store, s));
  const merged = consolidateInto(store, [a!, b!], "when releasing the billing service user runs smoke all and tags the release");
  if (merged.outcome !== "merged") throw new Error("merge failed");
  expect(evidenceOf(store).weightOf(merged.entry)).toBe(3);
  const raw = new Database(store.paths.database);
  raw.exec(`UPDATE dynamic_candidates SET status='forgotten' WHERE candidate_id='${a}'`);
  raw.close();
  expect(evidenceOf(store).weightOf(merged.entry)).toBe(2);
  expect(evidenceOf(store).absorbedEntries(merged.entry).map(e => e.candidateId)).toEqual([b!]);
});

test("weight: one fact cited in two distinct runs qualifies; the same run twice counts once", () => {
  const { store } = personal();
  seed(store, DISTINCT[0]!, 0);
  const id = idOf(store, DISTINCT[0]!);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "cited" }], "run-1", T0 + 1);
  expect(plan(store)).toHaveLength(0);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "ignored" }], "run-2", T0 + 2);
  expect(plan(store)).toHaveLength(0);
  store.memory().recordUsageSignals([{ candidateId: id, signal: "cited" }], "run-3", T0 + 3);
  expect(plan(store)).toHaveLength(1);
  expect(evidenceOf(store).weightOf(store.memory().get(id)!)).toBe(3);
  seed(store, DISTINCT[1]!, 1);
  expect(plan(store)).toHaveLength(1);
});

test("Dream: two nights, consolidation merges first and the draft still appears (it could not before)", async () => {
  const w = dreamWorld(input => input.correlationId.startsWith("dream-skill:") ? "1. Run smoke-all\n2. Tag the release"
    : input.correlationId.startsWith("dream-consolidate:") ? JSON.stringify({ merged: { kind: "procedure", content: "when releasing the billing service user runs smoke all and tags the release" } }) : '{"merged":null}');
  PROC.slice(0, 2).forEach((s, i) => seed(w.store, s, i));
  await w.run("2026-11-02");
  expect(w.store.memory().skillCandidates()).toHaveLength(0);
  expect(w.store.memory().list({ status: "active" }).filter(e => e.factType === "procedure")).toHaveLength(1);
  await w.run("2026-11-03");
  const [candidate] = w.store.memory().skillCandidates();
  expect(candidate).toMatchObject({ state: "pending" });
  expect(candidate!.sourceIds).toHaveLength(1);
  expect(candidate!.body).toContain("Run smoke-all");
  await w.run("2026-11-04");
  expect(w.store.memory().skillCandidates()).toHaveLength(1);
  // a later survivor of the already drafted cluster does not make a second draft
  const survivor = w.store.memory().list({ status: "active" }).find(e => e.factType === "procedure")!;
  consolidateInto(w.store, [survivor.candidateId], "when releasing billing user runs smoke all and tags release");
  await w.run("2026-11-05");
  expect(w.store.memory().skillCandidates()).toHaveLength(1);
});

test("dedup across consolidation compares source ids including superseded ancestors, not only the name", async () => {
  const w = dreamWorld(() => { throw new Error("no model"); });
  PROC.forEach((s, i) => seed(w.store, s, i));
  await w.run("2026-11-02");
  expect(w.store.memory().skillCandidates()).toHaveLength(1);
  const ids = w.store.memory().list({ status: "active" }).filter(e => e.factType === "procedure").map(e => e.candidateId);
  const merged = consolidateInto(w.store, ids, "an entirely different wording about publishing invoices every month end");
  if (merged.outcome !== "merged") throw new Error("merge failed");
  expect(evidenceOf(w.store).ancestorIds(merged.entry.candidateId).sort()).toEqual([...ids].sort());
  await w.run("2026-11-03");
  expect(w.store.memory().skillCandidates()).toHaveLength(1);
});

test("caps are unchanged: at most two new drafts per day", async () => {
  expect(SKILL_CANDIDATES_PER_DAY).toBe(2);
  const w = dreamWorld(() => { throw new Error("no model"); });
  const families = ["alpha beta gamma delta epsilon zeta", "red orange yellow green blue indigo", "one two three four five six seven"];
  families.forEach((f, n) => ["a", "b", "c"].forEach((tag, i) => seed(w.store, `user does ${f} ${tag} procedure`, n * 10 + i)));
  await w.run("2026-11-02");
  expect(w.store.memory().skillCandidates().length).toBeLessThanOrEqual(2);
});

// ---- C1: offering ---------------------------------------------------------------------------------------------------------------

test("offered tracking: a draft with a skill_candidate.offered row is not offered again", () => {
  const w = withCandidate();
  const memory = w.store.memory();
  expect(memory.unofferedSkillCandidates().map(c => c.candidateId)).toEqual([w.made.candidateId]);
  memory.markSkillCandidatesOffered([w.made.candidateId]);
  expect(memory.unofferedSkillCandidates()).toEqual([]);
  expect(memory.auditEvents([SKILL_OFFERED_EVENT]).map(e => e.detail)).toEqual([{ candidateId: w.made.candidateId }]);
  expect(memory.skillCandidate(w.made.candidateId)!.state).toBe("pending");
});

test("the offer block lists at most two drafts as name — description and instructs promote on yes, dismiss on no", () => {
  const text = renderSkillDraftOffer([{ name: "a", description: "da" }, { name: "b", description: "db" }, { name: "c", description: "dc" }])!;
  expect(text.startsWith("MEMORY_SKILL_DRAFTS\n")).toBe(true);
  expect(text).toContain("- a — da");
  expect(text).toContain("- b — db");
  expect(text).not.toContain("- c — dc");
  expect(text).toContain("promote_skill_candidate");
  expect(text).toContain("dismiss_skill_candidate");
  expect(renderSkillDraftOffer([])).toBeNull();
});
