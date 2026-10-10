import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { narrowCallables, TeamResolver, TEAM_CACHE_TTL_MS } from "../src/accounts/agent-teams.ts";
import { renderTeamInstruction } from "../src/accounts/personal-tools/agent-run.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { agentTeamCreateSchema } from "../src/domain.ts";
import { Registry, RevisionConflictError, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const ref = (agentId: string, owner = U1) => ({ ownerAccountId: owner, agentId });
const member = (agentId: string, role: string, owner = U1) => ({ ref: ref(agentId, owner), role, brief: `${role}职责`, whenToCall: "", expectedOutputs: "", suggestedWaitSeconds: null });
function tmp(prefix: string) { const root = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => rmSync(root, { recursive: true, force: true })); return root; }
function open(path: string) { const r = Registry.open(path); cleanups.push(() => { try { r.close(); } catch { /* closed */ } }); return r; }

test("domain refinements: coordinator not a member, unique members and roles, bounded policy", () => {
  const base = { name: "T", coordinator: ref("c"), members: [member("a", "研究")] };
  expect(agentTeamCreateSchema.parse(base).policy).toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false });
  expect(() => agentTeamCreateSchema.parse({ ...base, members: [member("c", "自己")] })).toThrow();
  expect(() => agentTeamCreateSchema.parse({ ...base, members: [member("a", "一"), member("a", "二")] })).toThrow();
  expect(() => agentTeamCreateSchema.parse({ ...base, members: [member("a", "同名"), member("b", "同名")] })).toThrow();
  expect(() => agentTeamCreateSchema.parse({ ...base, members: Array.from({ length: 13 }, (_, i) => member(`m${i}`, `r${i}`)) })).toThrow();
  expect(() => agentTeamCreateSchema.parse({ ...base, policy: { maxChildrenPerTask: 13 } })).toThrow(); // hard ceiling is 12
  expect(() => agentTeamCreateSchema.parse({ ...base, policy: { maxDepth: 5 } })).toThrow(); // hard ceiling is 4
  expect(agentTeamCreateSchema.parse({ ...base, policy: { maxChildrenPerTask: 12, maxDepth: 4 } }).policy).toMatchObject({ maxChildrenPerTask: 12, maxDepth: 4 });
  expect(() => agentTeamCreateSchema.parse({ ...base, coordinator: { ownerAccountId: "nope", agentId: "c" } })).toThrow();
});

test("registry: create, get, list, CAS update with wholesale member replacement, delete, lookups", () => {
  const registry = open(join(tmp("voxloom-teams-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")], instructionsAddendum: "x" });
  expect(team).toMatchObject({ revision: 1, enabled: true, name: "PM", instructionsAddendum: "x" });
  expect(team.members.map(m => m.role)).toEqual(["研究", "写作"]);
  expect(registry.getTeam(team.teamId)).toEqual(team);
  expect(registry.listTeams()).toHaveLength(1);
  const updated = registry.updateTeam(team.teamId, 1, { members: [member("b", "写作"), member("d", "审校", U2)], policy: { maxDepth: 1 } });
  expect(updated).toMatchObject({ revision: 2 });
  expect(updated.members.map(m => m.ref.agentId)).toEqual(["b", "d"]);
  expect(updated.policy).toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: 1, allowMemberToMember: false });
  expect(() => registry.updateTeam(team.teamId, 1, { name: "stale" })).toThrow(RevisionConflictError);
  expect(() => registry.updateTeam("00000000-0000-4000-8000-000000000000", 1, { name: "x" })).toThrow(RevisionConflictError);
  // A rejected patch leaves the stored team untouched.
  expect(() => registry.updateTeam(team.teamId, 2, { members: [member("c", "自己")] })).toThrow();
  expect(registry.getTeam(team.teamId)).toEqual(updated);
  expect(registry.teamsCoordinatedBy(U1, "c").map(t => t.teamId)).toEqual([team.teamId]);
  expect(registry.teamsCoordinatedBy(U2, "c")).toEqual([]);
  expect(registry.teamsCoordinatedBy(undefined, "c")).toHaveLength(1);
  expect(registry.teamsWithMember(ref("d", U2))).toHaveLength(1);
  expect(registry.teamsWithMember(ref("a"))).toHaveLength(0);
  // Delete is a compare-and-swap: a stale revision or an unknown team throws and deletes nothing.
  expect(() => registry.deleteTeam(team.teamId, 1)).toThrow(RevisionConflictError);
  expect(registry.getTeam(team.teamId)).not.toBeNull();
  registry.deleteTeam(team.teamId, 2);
  expect(registry.getTeam(team.teamId)).toBeNull();
  expect(() => registry.deleteTeam(team.teamId, 2)).toThrow(RevisionConflictError);
});

test("migrates a v59 registry to v60 and the new tables accept teams", () => {
  const path = join(tmp("voxloom-teams-mig-"), "registry.sqlite");
  const first = open(path);
  first.createAgent({ displayName: "Keep", modelId: "fixture:model" });
  first.close();
  const legacy = new Database(path, { strict: true });
  legacy.exec("DROP TABLE agent_team_members; DROP TABLE agent_teams; UPDATE schema_meta SET version=59 WHERE singleton=1;");
  legacy.close();
  const upgraded = open(path);
  expect(REGISTRY_SCHEMA_VERSION).toBe(61);
  expect(upgraded.schemaVersion()).toBe(61);
  expect(upgraded.listAgents()).toHaveLength(1);
  expect(upgraded.createTeam({ name: "After", coordinator: ref("c"), members: [] }).revision).toBe(1);
});

test("TeamResolver: first enabled coordinated team, member lookup, 5 s cache, failures not cached", async () => {
  const root = tmp("voxloom-teams-resolver-");
  const paths = resolvePaths(root);
  const platform = open(paths.registryDb);
  const accounts = platform.accounts();
  const user = (await accounts.register({ invitationCode: accounts.createInvitation({ maxUses: 9 }).code, username: "alice", password: "Password-123456" })).user.userId;
  const file = join(root, "users", user, "registry.sqlite");
  let clock = 1_000_000;
  const resolver = new TeamResolver(paths, accounts, () => clock);
  expect(resolver.coordinatorTeam(user, "c")).toBeNull(); // no tenant registry yet: a failure, not cached
  mkdirSync(join(root, "users", user), { recursive: true });
  const tenant = open(file);
  const off = tenant.createTeam({ name: "Off", enabled: false, coordinator: { ownerAccountId: user, agentId: "c" }, members: [] });
  const on = tenant.createTeam({ name: "On", coordinator: { ownerAccountId: user, agentId: "c" }, members: [{ ...member("a", "研究", user) }] });
  expect(resolver.coordinatorTeam(user, "c")?.teamId).toBe(on.teamId);
  expect(off.enabled).toBe(false);
  expect(resolver.memberTeams({ ownerAccountId: user, agentId: "a" }).map(t => t.teamId)).toEqual([on.teamId]);
  tenant.updateTeam(on.teamId, 1, { enabled: false });
  expect(resolver.coordinatorTeam(user, "c")?.teamId).toBe(on.teamId); // still cached
  clock += TEAM_CACHE_TTL_MS + 1;
  expect(resolver.coordinatorTeam(user, "c")).toBeNull();
  expect(resolver.memberTeams({ ownerAccountId: user, agentId: "a" })).toEqual([]);
});

test("narrowCallables and renderTeamInstruction are pure over the team", () => {
  const registry = open(join(tmp("voxloom-teams-pure-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", description: "d", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")], policy: { maxChildrenPerTask: 2 }, instructionsAddendum: "ADD\n多行" });
  const lookup = { coordinatorTeam: (o: string, a: string) => registry.teamsCoordinatedBy(o, a)[0] ?? null, memberTeams: (r: { ownerAccountId: string; agentId: string }) => registry.teamsWithMember(r) };
  const all = ["a", "b", "c", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: agentId }));
  expect(narrowCallables(all, ref("c"), lookup).map(x => x.agentId)).toEqual(["a", "b"]); // members ∩ available
  expect(narrowCallables(all.filter(x => x.agentId !== "b"), ref("c"), lookup).map(x => x.agentId)).toEqual(["a"]);
  expect(narrowCallables(all, ref("a"), lookup).map(x => x.agentId)).toEqual(["a", "z"]); // other members and the coordinator are hidden
  expect(narrowCallables(all, ref("z"), lookup)).toEqual(all);
  const text = renderTeamInstruction(team, "coordinator", undefined, { [`${U1}/a`]: "小研" });
  for (const needle of ["团队工作流：PM", "角色「研究」", "小研", "角色「写作」", "data", "artifacts", "handoff", "最多 2 次子调用", "深度最多 2 层", "ADD\n多行"]) expect(text).toContain(needle);
  expect(renderTeamInstruction(team, "member", "研究")).toBe("你在团队「PM」中担任「研究」：研究职责\n结果和产物交回协调者，不要自行调用其他成员。");
});

test("narrowCallables: roster summary keeps capability and team duty apart, both coordinator branches annotate members", () => {
  const registry = open(join(tmp("voxloom-teams-roster-"), "registry.sqlite"));
  const inherit = { ...member("a", "研究"), brief: "" };
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [inherit, member("b", "写作")] });
  const lookup = { coordinatorTeam: (o: string, a: string) => registry.teamsCoordinatedBy(o, a)[0] ?? null, memberTeams: (r: { ownerAccountId: string; agentId: string }) => registry.teamsWithMember(r) };
  const all = ["a", "b", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: `${agentId}能力` }));
  const restricted = narrowCallables(all, ref("c"), lookup);
  expect(restricted.map(x => [x.agentId, x.summary, x.role])).toEqual([["a", "能力：a能力", "研究"], ["b", "能力：b能力；本队职责：写作职责", "写作"]]);
  registry.updateTeam(team.teamId, 1, { policy: { restrictCalls: false } });
  const open_ = narrowCallables(all, ref("c"), lookup);
  expect(open_.map(x => x.agentId)).toEqual(["a", "b", "z"]);
  expect(open_[1]).toMatchObject({ summary: "能力：b能力；本队职责：写作职责", role: "写作", whenToCall: "", suggestedWaitSeconds: null });
  expect(open_[2]).toEqual(all[2]!); // a non-member row is untouched
  const long = [{ ownerAccountId: U1, agentId: "b", summary: "长".repeat(500) }];
  const [row] = narrowCallables(long, ref("c"), lookup);
  expect(Array.from(row!.summary).length).toBeLessThanOrEqual(400);
});

test("renderTeamInstruction prints the effective limits: min(team, global, ceiling)", () => {
  const registry = open(join(tmp("voxloom-teams-limits-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究")], policy: { maxChildrenPerTask: 5 } });
  const text = renderTeamInstruction(team, "coordinator", undefined, {}, { maxChildrenPerTask: 8, maxDepth: 3 });
  expect(text).toContain("最多 5 次子调用");
  expect(text).toContain("深度最多 3 层");
  expect(renderTeamInstruction(team, "coordinator")).toContain("深度最多 2 层"); // defaults
});
