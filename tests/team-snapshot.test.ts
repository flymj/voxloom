import { expect, test } from "bun:test";
import { CAPABILITY_MISSING_TEXT } from "../src/accounts/agent-capability.ts";
import {
  buildTeamSnapshot, effectiveBriefOf, memberOf, parseTeamContext, roleOf, serializeTeamContext, teamSummary, type TeamSnapshot,
} from "../src/accounts/personal-tools/team-snapshot.ts";
import type { AgentTeam } from "../src/domain.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const TEAM_ID = "33333333-3333-4333-8333-333333333333";
const ref = (agentId: string, ownerAccountId = OWNER) => ({ ownerAccountId, agentId });

const team: AgentTeam = {
  teamId: TEAM_ID, name: "PM 团队", description: "", enabled: true, revision: 4, createdAt: 1, updatedAt: 2,
  coordinator: ref("lead"),
  members: [
    { ref: ref("analyst"), role: "分析员", brief: "", whenToCall: "先分析", expectedOutputs: "结论", suggestedWaitSeconds: 60 },
    { ref: ref("fixer", OTHER), role: "修复员", brief: "团队内修复", whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null },
  ],
  policy: { restrictCalls: true, maxChildrenPerTask: 4, maxDepth: null, allowMemberToMember: false },
  instructionsAddendum: "先建问题单",
};
const facts = { analyst: { capabilities: ["assistant"], skills: ["issue-tracker"] } } as Record<string, { capabilities: string[]; skills: string[] }>;
function snapshot(): TeamSnapshot {
  return buildTeamSnapshot(team, r => ({ agentRevision: r.agentId === "lead" ? 7 : 2, name: r.agentId.toUpperCase(), capability: r.agentId === "fixer" ? "" : `${r.agentId}的能力`, facts: facts[r.agentId] }));
}

test("buildTeamSnapshot freezes revisions, names, capability and the effective duty", () => {
  const frozen = snapshot();
  expect(frozen).toMatchObject({ schemaVersion: 1, ownerAccountId: OWNER, teamId: TEAM_ID, revision: 4, name: "PM 团队", instructionsAddendum: "先建问题单",
    policy: { restrictCalls: true, maxChildrenPerTask: 4, maxDepth: null, allowMemberToMember: false },
    coordinator: { ref: ref("lead"), agentRevision: 7, name: "LEAD", capability: "lead的能力" } });
  const [analyst, fixer] = frozen.members;
  // An empty brief inherits the Agent's capability; a missing capability shows the missing text; an override wins.
  expect(analyst).toMatchObject({ role: "分析员", brief: "", effectiveBrief: "analyst的能力", capability: "analyst的能力", agentRevision: 2, suggestedWaitSeconds: 60, facts: facts.analyst });
  expect(fixer).toMatchObject({ role: "修复员", brief: "团队内修复", effectiveBrief: "团队内修复", capability: "" });
  expect(fixer!.facts).toBeUndefined();
  expect(effectiveBriefOf("", "")).toBe(CAPABILITY_MISSING_TEXT);
  expect(effectiveBriefOf("  ", "能力")).toBe("能力");
});

test("buildTeamSnapshot refuses a team Agent the host did not verify", () => {
  expect(() => buildTeamSnapshot(team, r => r.agentId === "fixer" ? null : { agentRevision: 1, name: r.agentId, capability: "" })).toThrow();
});

test("the envelope round-trips; SQL NULL is null, a stored team:null is an explicit ordinary task", () => {
  const frozen = snapshot();
  expect(parseTeamContext(serializeTeamContext(frozen))).toEqual({ schemaVersion: 1, team: frozen });
  expect(serializeTeamContext(null)).toBe('{"schemaVersion":1,"team":null}');
  expect(parseTeamContext(serializeTeamContext(null))).toEqual({ schemaVersion: 1, team: null });
  expect(parseTeamContext(null)).toBeNull();
});

test("malformed or unsupported envelopes are refused with UNAVAILABLE, never read as an ordinary task", () => {
  const frozen = snapshot();
  const bad = [
    "not json", "", "[]", "null", "{}", '{"schemaVersion":2,"team":null}', '{"schemaVersion":1}', '{"schemaVersion":1,"team":null,"extra":1}',
    JSON.stringify({ schemaVersion: 1, team: { ...frozen, schemaVersion: 2 } }),
    JSON.stringify({ schemaVersion: 1, team: { ...frozen, extra: true } }),
    JSON.stringify({ schemaVersion: 1, team: { ...frozen, teamId: "nope" } }),
    JSON.stringify({ schemaVersion: 1, team: { ...frozen, members: [{ ...frozen.members[0], role: "" }] } }),
  ];
  for (const json of bad) expect(() => parseTeamContext(json)).toThrow(expect.objectContaining({ name: "PersonalControlError", code: "UNAVAILABLE" }));
});

test("roleOf and memberOf: coordinator, member, and anyone else is a temporary collaborator", () => {
  const frozen = snapshot();
  expect(roleOf(frozen, ref("lead"))).toBe("coordinator");
  expect(roleOf(frozen, ref("analyst"))).toBe("member");
  expect(roleOf(frozen, ref("fixer", OTHER))).toBe("member");
  expect(roleOf(frozen, ref("fixer", OWNER))).toBe("collaborator"); // same id, other owner
  expect(roleOf(frozen, ref("someone"))).toBe("collaborator");
  expect(memberOf(frozen, ref("analyst"))?.role).toBe("分析员");
  expect(memberOf(frozen, ref("lead"))).toBeUndefined();
});

test("teamSummary exposes only owner, id, revision and name", () => {
  expect(teamSummary(snapshot())).toEqual({ ownerAccountId: OWNER, teamId: TEAM_ID, revision: 4, name: "PM 团队" });
});

test("card-derived facts round-trip through the stored envelope, and envelopes frozen with the old facts shape still parse", () => {
  const rich = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "能力",
    ...(r.agentId === "analyst" ? { facts: { skills: ["s"], strengths: ["检索"], whenToCall: "查资料", knowledge: ["kb"], tools: ["mcp"] } } : {}) }));
  expect(parseTeamContext(serializeTeamContext(rich))!.team!.members[0]!.facts).toEqual({ skills: ["s"], strengths: ["检索"], whenToCall: "查资料", knowledge: ["kb"], tools: ["mcp"] });
  const old = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "能力", ...(r.agentId === "analyst" ? { facts: { capabilities: [], skills: ["s"] } } : {}) }));
  expect(parseTeamContext(serializeTeamContext(old))!.team!.members[0]!.facts).toEqual({ capabilities: [], skills: ["s"] });
  const tooMany = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "能力", ...(r.agentId === "analyst" ? { facts: { skills: [], strengths: Array.from({ length: 9 }, () => "x") } } : {}) }));
  expect(() => parseTeamContext(serializeTeamContext(tooMany))).toThrow();
});
