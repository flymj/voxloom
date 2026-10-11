import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
// Team resolution at admission (design 2026-10-10 §4.1/§4.2): in-process PersonalToolsService (no Runtime needed, tasks are only
// admitted) with the real resolveAdmissionTeam over in-memory team and directory fakes.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import type { PersonalAgentView, PersonalTaskCreateInput } from "../src/accounts/personal-tools/http-contract.ts";
import { resolveAdmissionTeam } from "../src/accounts/personal-tools/team-admission.ts";
import { parseTeamContext } from "../src/accounts/personal-tools/team-snapshot.ts";
import type { AgentTeam } from "../src/domain.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const view = (ownerAccountId: string, agentId: string, revision = 1): PersonalAgentView => ({
  ownerAccountId, agentId, revision, name: agentId.toUpperCase(), access: "off", serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro: `${agentId} 的能力`, example: "" },
  kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: 300,
});
const team = (name: string, patch: Partial<AgentTeam> = {}): AgentTeam => ({
  teamId: randomUUID(), name, description: "", enabled: true, revision: 1, createdAt: 1, updatedAt: 1,
  coordinator: { ownerAccountId: A, agentId: "lead" },
  members: [
    { ref: { ownerAccountId: A, agentId: "analyst" }, role: "分析员", brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null },
    { ref: { ownerAccountId: B, agentId: "shared" }, role: "共享成员", brief: "覆盖职责", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null },
  ],
  policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "", ...patch,
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-team-admission-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const env = { teams: [] as AgentTeam[], usable: [view(A, "lead"), view(A, "analyst"), view(B, "shared"), view(A, "other")], readFails: false, freshReads: 0 };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    resolveTeam: (userId, agent, ref) => resolveAdmissionTeam({
      teamsOfFresh: () => { env.freshReads += 1; if (env.readFails) throw new Error("registry unreadable"); return env.teams; },
      coordinatedEnabledTeams: (owner, agentId) => { env.freshReads += 1; if (env.readFails) throw new Error("registry unreadable"); return env.teams.filter(t => t.enabled && t.coordinator.ownerAccountId === owner && t.coordinator.agentId === agentId); },
      usableAgents: () => env.usable,
      factsOf: v => v.agentId === "analyst" ? { capabilities: ["assistant"], skills: ["issue-tracker"] } : undefined,
    }, userId, agent, ref),
  });
  cleanups.push(() => service.close());
  const create = (patch: Partial<PersonalTaskCreateInput> = {}, agentId = "lead", owner = A) => service.createTask(A, {
    agent: { ownerAccountId: owner, agentId, revision: 1 }, input: "do it", idempotencyKey: randomUUID(), ...patch });
  /** The stored envelope of a task, read straight from the control store file. */
  const stored = (requestId: string) => {
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try { return (db.query("SELECT team_context_json AS json FROM personal_requests WHERE request_id=?").get(requestId) as { json: string | null }).json; } finally { db.close(); }
  };
  return { env, service, create, stored };
}
const ref = (t: AgentTeam) => ({ teamId: t.teamId, revision: t.revision });

test("an explicit team is verified and frozen with revisions, effective duties and structured facts for own members", async () => {
  const f = fixture();
  const t = team("PM 团队", { instructionsAddendum: "先建问题单" }); f.env.teams = [t];
  const view_ = await f.create({ team: ref(t) });
  expect(view_.request.team).toEqual({ ownerAccountId: A, teamId: t.teamId, revision: 1, name: "PM 团队" });
  const snapshot = parseTeamContext(f.stored(view_.request.requestId))!.team!;
  expect(snapshot).toMatchObject({ teamId: t.teamId, revision: 1, instructionsAddendum: "先建问题单", coordinator: { agentRevision: 1, capability: "lead 的能力" } });
  expect(snapshot.members[0]).toMatchObject({ role: "分析员", effectiveBrief: "analyst 的能力", facts: { capabilities: ["assistant"], skills: ["issue-tracker"] } });
  // Cross-account members keep the public boundary: no structured facts, the team override is the duty.
  expect(snapshot.members[1]).toMatchObject({ role: "共享成员", effectiveBrief: "覆盖职责", agentRevision: 1 });
  expect(snapshot.members[1]!.facts).toBeUndefined();
  expect((await f.service.task(A, view_.request.requestId)).request.team).toEqual(view_.request.team);
});

test("an explicit team that cannot be honoured is rejected with team_unavailable and nothing is written", async () => {
  const f = fixture();
  const t = team("PM"); f.env.teams = [t];
  const attempts: Array<[string, () => Promise<unknown>, () => void]> = [
    ["unknown team", () => f.create({ team: { teamId: randomUUID(), revision: 1 } }), () => undefined],
    ["stale revision", () => f.create({ team: { teamId: t.teamId, revision: 2 } }), () => undefined],
    ["not the coordinator", () => f.create({ team: ref(t) }, "other"), () => undefined],
    ["disabled", () => f.create({ team: ref(t) }), () => { f.env.teams = [{ ...t, enabled: false }]; }],
    ["member unavailable", () => f.create({ team: ref(t) }), () => { f.env.teams = [t]; f.env.usable = f.env.usable.filter(v => v.agentId !== "shared"); }],
    ["read failure", () => f.create({ team: ref(t) }), () => { f.env.usable = [view(A, "lead"), view(A, "analyst"), view(B, "shared")]; f.env.readFails = true; }],
  ];
  for (const [label, attempt, setup] of attempts) {
    setup();
    await expect(attempt(), label).rejects.toMatchObject({ code: "team_unavailable" });
  }
  expect(await f.service.tasks(A, 100)).toEqual([]);
});

test("an omitted team auto-resolves the lone enabled team the user's own Agent coordinates", async () => {
  const f = fixture();
  const t = team("唯一团队"); f.env.teams = [t, team("停用的团队", { enabled: false }), team("别人协调的", { coordinator: { ownerAccountId: A, agentId: "other" } })];
  const view_ = await f.create();
  expect(view_.request.team).toMatchObject({ teamId: t.teamId, name: "唯一团队" });
});

test("several enabled coordinated teams without a choice: team_selection_required; naming one resolves the ambiguity", async () => {
  const f = fixture();
  const one = team("一"), two = team("二"); f.env.teams = [one, two];
  await expect(f.create()).rejects.toMatchObject({ code: "team_selection_required" });
  expect(await f.service.tasks(A, 100)).toEqual([]);
  expect((await f.create({ team: ref(two) })).request.team?.teamId).toBe(two.teamId);
});

test("no team: an explicit ordinary-task envelope is stored; a failed read is unavailable, never 'no team'", async () => {
  const f = fixture();
  const plain = await f.create();
  expect(plain.request.team).toBeUndefined();
  expect(f.stored(plain.request.requestId)).toBe('{"schemaVersion":1,"team":null}');
  f.env.readFails = true;
  await expect(f.create()).rejects.toMatchObject({ code: "team_unavailable" });
  expect(await f.service.tasks(A, 100)).toHaveLength(1);
});

test("a shared Agent never loads its owner's private teams, and a team member's own task is not implicitly a team task", async () => {
  const f = fixture();
  f.env.teams = [team("PM", { coordinator: { ownerAccountId: B, agentId: "shared" }, members: [] }), team("PM2")];
  const before = f.env.freshReads;
  const shared = await f.create({}, "shared", B);
  expect(shared.request.team).toBeUndefined();
  expect(f.env.freshReads).toBe(before); // not even looked up
  // "analyst" is a member of PM2 but coordinates nothing.
  expect((await f.create({}, "analyst")).request.team).toBeUndefined();
});

test("replay returns the original task with its original team, without resolving again, even after the team changed or vanished", async () => {
  const f = fixture();
  const t = team("PM"); f.env.teams = [t];
  const input: PersonalTaskCreateInput = { agent: { ownerAccountId: A, agentId: "lead", revision: 1 }, input: "do it", idempotencyKey: "replay-1", team: ref(t) };
  const first = await f.create(input);
  const reads = f.env.freshReads;
  f.env.teams = [{ ...t, revision: 2, name: "改名了" }];
  expect((await f.service.createTask(A, input)).request.requestId).toBe(first.request.requestId);
  f.env.teams = []; f.env.readFails = true;
  const again = await f.service.createTask(A, input);
  expect(again.request.team).toEqual(first.request.team);
  expect(f.env.freshReads).toBe(reads);
  expect(await f.service.tasks(A, 100)).toHaveLength(1);
  // The omitted-team form replays the same way.
  f.env.readFails = false; f.env.teams = [t];
  const omitted: PersonalTaskCreateInput = { agent: { ownerAccountId: A, agentId: "lead", revision: 1 }, input: "auto", idempotencyKey: "replay-2" };
  const auto = await f.create(omitted);
  f.env.teams = [t, team("第二个")];
  expect((await f.service.createTask(A, omitted)).request.requestId).toBe(auto.request.requestId);
});

test("the same key with another team, another revision or another selection mode is a CONFLICT", async () => {
  const f = fixture();
  const one = team("一"), two = team("二"); f.env.teams = [one, two];
  const base: PersonalTaskCreateInput = { agent: { ownerAccountId: A, agentId: "lead", revision: 1 }, input: "do it", idempotencyKey: "conflict-1", team: ref(one) };
  await f.create(base);
  await expect(f.service.createTask(A, { ...base, team: ref(two) })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.createTask(A, { ...base, team: { teamId: one.teamId, revision: 5 } })).rejects.toMatchObject({ code: "CONFLICT" });
  const { team: _team, ...omitted } = base;
  await expect(f.service.createTask(A, omitted)).rejects.toMatchObject({ code: "CONFLICT" });
  // And the other way round: an auto-resolved task cannot be replayed as an explicit one.
  f.env.teams = [one];
  const auto = { ...omitted, idempotencyKey: "conflict-2" };
  await f.create(auto);
  await expect(f.service.createTask(A, { ...auto, team: ref(one) })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await f.service.tasks(A, 100)).toHaveLength(2);
});

test("the task list can be filtered to the root tasks of one team", async () => {
  const f = fixture();
  const one = team("一"), two = team("二"); f.env.teams = [one, two];
  const a1 = await f.create({ team: ref(one) });
  const a2 = await f.create({ team: ref(one) });
  const b1 = await f.create({ team: ref(two) });
  f.env.teams = [];
  const plain = await f.create();
  const ids = async (teamId?: string) => (await f.service.tasks(A, 100, "all", teamId)).map(v => v.request.requestId).sort();
  expect(await ids(one.teamId)).toEqual([a1.request.requestId, a2.request.requestId].sort());
  expect(await ids(two.teamId)).toEqual([b1.request.requestId]);
  expect(await ids("unknown")).toEqual([]);
  expect(await ids()).toEqual([a1, a2, b1, plain].map(v => v.request.requestId).sort());
  expect(await f.service.tasks(A, 1, "all", one.teamId)).toHaveLength(1);
  expect(await f.service.tasks(A, 100, "running", one.teamId)).toEqual([]);
});

test("without a resolver every task is ordinary and an explicit team is refused as unavailable", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-team-admission-none-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) });
  cleanups.push(() => service.close());
  const input = { agent: { ownerAccountId: A, agentId: "lead", revision: 1 }, input: "x", idempotencyKey: randomUUID() };
  expect((await service.createTask(A, input)).request.team).toBeUndefined();
  await expect(service.createTask(A, { ...input, idempotencyKey: randomUUID(), team: { teamId: randomUUID(), revision: 1 } })).rejects.toMatchObject({ code: "team_unavailable" });
});
