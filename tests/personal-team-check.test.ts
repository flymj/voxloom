import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
// Team pre-flight check (design 2026-10-10 §5): the pure checkTeam over supplied facts, then the service methods behind the
// root routes (check, preview, limits) over in-memory team and directory fakes.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENT_CALL_LIMITS } from "../src/accounts/personal-tools/agent-call-limits.ts";
import { renderTeamInstruction } from "../src/accounts/personal-tools/agent-run.ts";
import type { PersonalAgentGrants, PersonalAgentView } from "../src/accounts/personal-tools/http-contract.ts";
import { TeamRevisionConflict } from "../src/accounts/personal-tools/http-contract.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolveAdmissionTeam, type TeamAdmissionDeps } from "../src/accounts/personal-tools/team-admission.ts";
import { checkTeam, type TeamCheckInput } from "../src/accounts/personal-tools/team-check.ts";
import type { AgentTeam } from "../src/domain.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const view = (ownerAccountId: string, agentId: string, patch: Partial<PersonalAgentView> = {}): PersonalAgentView => ({
  ownerAccountId, agentId, revision: 1, name: agentId.toUpperCase(), access: "off",
  serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro: `${agentId} 的能力`, example: "" },
  kind: "local", a2aCardUrl: null, a2aAuth: "none", a2aPublished: false, maxTaskRuntimeSeconds: 300, ...patch,
});
const member = (ownerAccountId: string, agentId: string, role: string, wait: number | null = null) => ({
  ref: { ownerAccountId, agentId }, role, brief: "", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: wait });
const team = (patch: Partial<AgentTeam> = {}): AgentTeam => ({
  teamId: randomUUID(), name: "PM 团队", description: "", enabled: true, revision: 3, createdAt: 1, updatedAt: 1,
  coordinator: { ownerAccountId: A, agentId: "lead" },
  members: [member(A, "analyst", "分析员"), member(B, "shared", "共享成员")],
  policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }, instructionsAddendum: "", ...patch,
});
const noGrants: PersonalAgentGrants = { groups: [], grants: [] };
const input = (patch: Partial<TeamCheckInput> = {}): TeamCheckInput => {
  const t = patch.team ?? team();
  return { userId: A, team: t, teams: [t], usable: [view(A, "lead", { maxTaskRuntimeSeconds: 3600 }), view(A, "analyst"), view(B, "shared")], globalLimits: { maxChildrenPerTask: 6, maxDepth: 2 }, grants: noGrants, ...patch };
};
const codes = (items: Array<{ code: string }>) => items.map(item => item.code);

test("a healthy team is ready with no items", () => {
  expect(checkTeam(input())).toEqual({ revision: 3, status: "ready", blocking: [], warnings: [] });
});

test("an unavailable member blocks, names the member, and a team with one never reads ready", () => {
  const result = checkTeam(input({ usable: [view(A, "lead", { maxTaskRuntimeSeconds: 3600 }), view(A, "analyst")] }));
  expect(result.status).toBe("blocked");
  expect(result.blocking).toEqual([{ code: "member_unavailable", target: { kind: "member", ref: { ownerAccountId: B, agentId: "shared" } }, message: expect.stringContaining("共享成员") }]);
});

test("an invalid coordinator blocks: missing, not local, or not the initiator's own", () => {
  const cases: PersonalAgentView[][] = [
    [view(A, "analyst"), view(B, "shared")],
    [view(A, "lead", { kind: "a2a", maxTaskRuntimeSeconds: 3600 }), view(A, "analyst"), view(B, "shared")],
  ];
  for (const usable of cases) expect(codes(checkTeam(input({ usable })).blocking)).toEqual(["coordinator_invalid"]);
  const foreign = team({ coordinator: { ownerAccountId: B, agentId: "shared" }, members: [member(A, "analyst", "分析员")] });
  expect(codes(checkTeam(input({ team: foreign })).blocking)).toEqual(["coordinator_invalid"]);
});

test("no members blocks; a disabled team is 'disabled' and still reports every other item", () => {
  expect(codes(checkTeam(input({ team: team({ members: [] }) })).blocking)).toEqual(["no_members"]);
  const disabled = checkTeam(input({ team: team({ enabled: false, members: [member(A, "ghost", "幽灵")] }) }));
  expect(disabled.status).toBe("disabled");
  expect(codes(disabled.blocking)).toEqual(["team_disabled", "member_unavailable"]);
});

test("warnings: a missing capability text, per member and for the coordinator, never blocks", () => {
  const blank = { portrait: "engineering" as const, specialty: "", tagline: "", intro: "  ", example: "" };
  const result = checkTeam(input({ usable: [view(A, "lead", { serviceProfile: blank, maxTaskRuntimeSeconds: 3600 }), view(A, "analyst", { serviceProfile: null }), view(B, "shared")] }));
  expect(result.status).toBe("ready");
  expect(result.warnings.map(w => [w.code, w.target.kind])).toEqual([["capability_missing", "field"], ["capability_missing", "member"]]);
});

test("warning: groups that can use the coordinator but not a member are named per member (own members and unusable ones are not judged)", () => {
  const grants: PersonalAgentGrants = {
    groups: [{ groupId: "g1", name: "研发组" }, { groupId: "g2", name: "测试组" }],
    grants: [
      { ownerAccountId: A, agentId: "lead", visible: true, ownedByCaller: true, groupIds: ["g1", "g2"] },
      { ownerAccountId: A, agentId: "analyst", visible: true, ownedByCaller: true, groupIds: [] },
      { ownerAccountId: B, agentId: "shared", visible: true, ownedByCaller: false, groupIds: ["g1"] },
    ],
  };
  const result = checkTeam(input({ grants }));
  expect(result.warnings).toEqual([{ code: "grant_gap", target: { kind: "member", ref: { ownerAccountId: B, agentId: "shared" } }, message: expect.stringContaining("测试组") }]);
  expect(result.warnings[0]!.message).not.toContain("研发组");
});

test("warning: a team limit above the global setting is a field warning, equal or lower is silent", () => {
  const above = checkTeam(input({ team: team({ policy: { restrictCalls: true, maxChildrenPerTask: 9, maxDepth: 3, allowMemberToMember: false } }) }));
  expect(above.warnings.map(w => w.target)).toEqual([{ kind: "field", field: "policy.maxChildrenPerTask" }, { kind: "field", field: "policy.maxDepth" }]);
  expect(codes(above.warnings)).toEqual(["policy_above_global", "policy_above_global"]);
  expect(checkTeam(input({ team: team({ policy: { restrictCalls: true, maxChildrenPerTask: 6, maxDepth: 1, allowMemberToMember: false } }) })).warnings).toEqual([]);
});

test("warning: budget is tight when the members' waits outgrow the coordinator's limit; the largest share is named; the effective child cap bounds the sum", () => {
  const members = [member(A, "analyst", "分析员", 200), member(A, "writer", "写手", 100), member(A, "tester", "测试员", 50)];
  const usable = [view(A, "lead", { maxTaskRuntimeSeconds: 300 }), view(A, "analyst"), view(A, "writer"), view(A, "tester")];
  const tight = checkTeam(input({ team: team({ members }), usable }));
  expect(tight.warnings).toEqual([{ code: "budget_tight", target: { kind: "field", field: "coordinator", ref: { ownerAccountId: A, agentId: "lead" } },
    message: expect.stringContaining("「分析员」约占 200 秒") }]);
  expect(tight.warnings[0]!.message).toContain("350 秒");
  // Only the two largest count when at most two children may be called per task: 200 + 100 = 300, which fits.
  const capped = checkTeam(input({ team: team({ members, policy: { restrictCalls: true, maxChildrenPerTask: 2, maxDepth: null, allowMemberToMember: false } }), usable }));
  expect(codes(capped.warnings)).toEqual([]);
  // Without a suggested wait, the member's own single-run limit stands in for it.
  const inherited = checkTeam(input({ team: team({ members: [member(A, "analyst", "分析员")] }), usable: [view(A, "lead", { maxTaskRuntimeSeconds: 100 }), view(A, "analyst", { maxTaskRuntimeSeconds: 500 })] }));
  expect(codes(inherited.warnings)).toEqual(["budget_tight"]);
});

test("under the default global limits (the ceilings): a team limit can never exceed them, and the budget sum covers up to twelve members", () => {
  const defaults = { ...DEFAULT_AGENT_CALL_LIMITS };
  // Team limits are bounded by the same ceilings as the default, so policy_above_global stays silent unless an admin lowered the setting.
  const ceilingTeam = team({ policy: { restrictCalls: false, maxChildrenPerTask: 12, maxDepth: 4, allowMemberToMember: true } });
  expect(checkTeam(input({ team: ceilingTeam, globalLimits: defaults })).warnings).toEqual([]);
  expect(codes(checkTeam(input({ team: ceilingTeam, globalLimits: { maxChildrenPerTask: 6, maxDepth: 2 } })).warnings)).toEqual(["policy_above_global", "policy_above_global"]);
  // An ordinary team (<= 6 members) is judged exactly as before: 6 x 100 s fits a 600 s coordinator.
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const mk = (count: number) => names.slice(0, count).map(id => member(A, id, "角色" + id, 100));
  const usable = [view(A, "lead", { maxTaskRuntimeSeconds: 600 }), ...names.map(id => view(A, id))];
  expect(codes(checkTeam(input({ team: team({ members: mk(6) }), usable, globalLimits: defaults })).warnings)).toEqual([]);
  // Beyond six members the default no longer hides the sequential worst case: 8 x 100 s = 800 s > 600 s.
  const eight = checkTeam(input({ team: team({ members: mk(8) }), usable, globalLimits: defaults }));
  expect(codes(eight.warnings)).toEqual(["budget_tight"]);
  expect(eight.warnings[0]!.message).toContain("800 秒");
  // A stored admin cap of 6 keeps the old reading of the same team.
  expect(codes(checkTeam(input({ team: team({ members: mk(8) }), usable, globalLimits: { maxChildrenPerTask: 6, maxDepth: 2 } })).warnings)).toEqual([]);
});

test("an unbounded coordinator has no tight runtime budget warning", () => {
  const result = checkTeam(input({ usable: [view(A, "lead", { maxTaskRuntimeSeconds: null }), view(A, "analyst"), view(B, "shared")] }));
  expect(result.status).toBe("ready");
  expect(codes(result.warnings)).not.toContain("budget_tight");
});

test("warning: a coordinator of several enabled teams needs a selection on the old Agent-only entry (disabled teams do not count)", () => {
  const t = team();
  const other = team({ name: "另一个" });
  expect(codes(checkTeam(input({ team: t, teams: [t, other] })).warnings)).toEqual(["multi_team_coordinator"]);
  expect(checkTeam(input({ team: t, teams: [t, { ...other, enabled: false }] })).warnings).toEqual([]);
  expect(checkTeam(input({ team: t, teams: [t, team({ coordinator: { ownerAccountId: A, agentId: "elsewhere" } })] })).warnings).toEqual([]);
});

// ---- the service methods behind the routes ----

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-team-check-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const env = { teams: [] as AgentTeam[], usable: [view(A, "lead", { maxTaskRuntimeSeconds: 3600 }), view(A, "analyst"), view(B, "shared")], readFails: false,
    limits: { maxChildrenPerTask: 5, maxDepth: 3 }, grantRefs: [] as unknown[] };
  const admission: TeamAdmissionDeps = {
    teamsOfFresh: () => { if (env.readFails) throw new Error("registry unreadable"); return env.teams; },
    coordinatedEnabledTeams: (owner, agentId) => env.teams.filter(t => t.enabled && t.coordinator.ownerAccountId === owner && t.coordinator.agentId === agentId),
    usableAgents: () => env.usable,
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, callLimits: () => env.limits,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    resolveTeam: (userId, agent, ref) => resolveAdmissionTeam(admission, userId, agent, ref),
    teamTools: { admission, grantsFor: (_user, refs) => { env.grantRefs.push(refs); return noGrants; } },
  });
  cleanups.push(() => service.close());
  return { env, service };
}

test("limits come from the setting and the hard ceilings, with the member cap", () => {
  const f = fixture();
  expect(f.service.teamLimits()).toEqual({ maxChildrenPerTask: 5, maxDepth: 3, maxMembers: 12, ceilings: { maxChildrenPerTask: 12, maxDepth: 4 } });
  f.env.limits = { maxChildrenPerTask: 1, maxDepth: 1 };
  expect(f.service.teamLimits()).toMatchObject({ maxChildrenPerTask: 1, maxDepth: 1 });
});

test("checkTeam reads the team fresh, asks for the grant facts of the coordinator and members, and 404s a team that is not the caller's", async () => {
  const f = fixture();
  const t = team(); f.env.teams = [t];
  expect(await f.service.checkTeam(A, t.teamId)).toEqual({ revision: 3, status: "ready", blocking: [], warnings: [] });
  expect(f.env.grantRefs).toEqual([[t.coordinator, t.members[0]!.ref, t.members[1]!.ref]]);
  // A fresh read: the stored team changed, the answer follows without any cache in between.
  f.env.teams = [{ ...t, revision: 4, enabled: false }];
  expect(await f.service.checkTeam(A, t.teamId)).toMatchObject({ revision: 4, status: "disabled" });
  await expect(f.service.checkTeam(A, randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Another user's team id looks exactly like a missing one.
  f.env.teams = [team({ coordinator: { ownerAccountId: B, agentId: "shared" }, members: [] })];
  await expect(f.service.checkTeam(A, f.env.teams[0]!.teamId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  f.env.readFails = true;
  await expect(f.service.checkTeam(A, t.teamId)).rejects.toMatchObject({ code: "UNAVAILABLE" });
});

test("checkTeam applies the administrator's setting to the policy warning", async () => {
  const f = fixture();
  const t = team({ policy: { restrictCalls: true, maxChildrenPerTask: 8, maxDepth: null, allowMemberToMember: false } }); f.env.teams = [t];
  expect(codes((await f.service.checkTeam(A, t.teamId)).warnings)).toEqual(["policy_above_global"]);
  f.env.limits = { maxChildrenPerTask: 10, maxDepth: 3 };
  expect((await f.service.checkTeam(A, t.teamId)).warnings).toEqual([]);
});

test("preview is exactly the text each role would receive: same snapshot builder, same renderer, revision required to match", async () => {
  const f = fixture();
  const t = team({ instructionsAddendum: "先建问题单", policy: { restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true } }); f.env.teams = [t];
  const preview = await f.service.previewTeam(A, t.teamId, 3);
  const snapshot = resolveAdmissionTeam({ teamsOfFresh: () => f.env.teams, coordinatedEnabledTeams: () => [], usableAgents: () => f.env.usable }, A, t.coordinator, { teamId: t.teamId, revision: 3 })!;
  expect(preview.revision).toBe(3);
  expect(preview.coordinator).toEqual({ ref: t.coordinator, text: renderTeamInstruction({ snapshot, role: "coordinator", self: t.coordinator, limits: f.env.limits }) });
  expect(preview.coordinator.text).toContain("先建问题单");
  expect(preview.coordinator.text).toContain("每个任务最多 5 次子调用，调用深度最多 3 层");
  expect(preview.members.map(m => [m.ref, m.role])).toEqual([[t.members[0]!.ref, "分析员"], [t.members[1]!.ref, "共享成员"]]);
  expect(preview.members[0]!.text).toBe(renderTeamInstruction({ snapshot, role: "member", self: t.members[0]!.ref, limits: f.env.limits }));
  expect(preview.members[0]!.text).toContain("你在团队「PM 团队」中担任「分析员」");
  expect(preview.members[0]!.text).not.toContain("本次协作记录");
});

test("preview refuses a moved revision with the current one, 404s an unknown team and reports an unusable member as unavailable", async () => {
  const f = fixture();
  const t = team(); f.env.teams = [t];
  const error = await f.service.previewTeam(A, t.teamId, 2).catch(e => e);
  expect(error).toBeInstanceOf(TeamRevisionConflict);
  expect(error.currentRevision).toBe(3);
  await expect(f.service.previewTeam(A, randomUUID(), 3)).rejects.toMatchObject({ code: "NOT_FOUND" });
  f.env.usable = f.env.usable.filter(v => v.agentId !== "shared");
  await expect(f.service.previewTeam(A, t.teamId, 3)).rejects.toMatchObject({ code: "team_unavailable" });
});

test("without the team ports the methods are unavailable", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-team-check-bare-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) });
  cleanups.push(() => service.close());
  await expect(service.checkTeam(A, randomUUID())).rejects.toMatchObject({ code: "UNAVAILABLE" });
  await expect(service.previewTeam(A, randomUUID(), 1)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(service.teamLimits().maxMembers).toBe(12);
});
