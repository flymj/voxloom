import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { narrowCallables, TeamResolver, TEAM_CACHE_TTL_MS } from "../src/accounts/agent-teams.ts";
import { renderTeamInstruction } from "../src/accounts/personal-tools/agent-run.ts";
import { buildTeamSnapshot, roleOf, type TeamSnapshot } from "../src/accounts/personal-tools/team-snapshot.ts";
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
  // New teams are unrestricted by default (owner decision 2026-11-12); the owner can still restrict explicitly.
  expect(agentTeamCreateSchema.parse(base).policy).toEqual({ restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true });
  expect(agentTeamCreateSchema.parse({ ...base, policy: { maxDepth: 2 } }).policy).toEqual({ restrictCalls: false, maxChildrenPerTask: null, maxDepth: 2, allowMemberToMember: true });
  expect(agentTeamCreateSchema.parse({ ...base, policy: { restrictCalls: true, allowMemberToMember: false } }).policy).toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false });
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
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")], policy: { restrictCalls: true, allowMemberToMember: false }, instructionsAddendum: "x" });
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
  expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  expect(upgraded.listAgents()).toHaveLength(1);
  expect(upgraded.createTeam({ name: "After", coordinator: ref("c"), members: [] }).revision).toBe(1);
});

test("TeamResolver: first enabled coordinated team, member lookup, 5 s cache, failures not cached", async () => {
  const root = tmp("voxloom-teams-resolver-");
  const paths = resolvePaths(root);
  const platform = open(paths.registryDb);
  const accounts = platform.accounts();
  const user = (await accounts.register({ username: "alice", password: "Password-123456" })).user.userId;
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

/** A frozen snapshot of `team` with deterministic names/capabilities, like the Console builds at admission. */
const snapshotOf = (team: Parameters<typeof buildTeamSnapshot>[0], names: Record<string, string> = {}): TeamSnapshot =>
  buildTeamSnapshot(team, r => ({ agentRevision: 1, name: names[r.agentId] ?? r.agentId, capability: `${r.agentId}能力` }));
const parentOf = (snapshot: TeamSnapshot, agentId: string) => ({ ref: ref(agentId), team: snapshot, role: roleOf(snapshot, ref(agentId)) });

test("narrowCallables and renderTeamInstruction are pure over the snapshot", () => {
  const registry = open(join(tmp("voxloom-teams-pure-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", description: "d", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")], policy: { restrictCalls: true, allowMemberToMember: false, maxChildrenPerTask: 2 }, instructionsAddendum: "ADD\n多行" });
  const snapshot = snapshotOf(team, { a: "小研" });
  const all = ["a", "b", "c", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: agentId }));
  expect(narrowCallables(all, parentOf(snapshot, "c")).map(x => x.agentId)).toEqual(["a", "b"]); // members ∩ available
  expect(narrowCallables(all.filter(x => x.agentId !== "b"), parentOf(snapshot, "c")).map(x => x.agentId)).toEqual(["a"]);
  // Member-to-member is off: a member gets nothing, and so does a temporary collaborator.
  expect(narrowCallables(all, parentOf(snapshot, "a"))).toEqual([]);
  expect(narrowCallables(all, parentOf(snapshot, "z"))).toEqual([]);
  // No team at all: the set is unchanged.
  expect(narrowCallables(all, { ref: ref("z"), team: null, role: null })).toEqual(all);
  const text = renderTeamInstruction({ snapshot, role: "coordinator", self: ref("c") });
  for (const needle of ["团队工作流：PM", "角色「研究」", "小研", "角色「写作」", "data", "artifacts", "handoff", "最多 2 次子调用", "深度最多 4 层", "ADD\n多行"]) expect(text).toContain(needle);
  expect(text).not.toContain("本次协作记录");
  expect(renderTeamInstruction({ snapshot, role: "coordinator", self: ref("c"), deepLink: "https://vox.example/#tasks/t1/collab" })).toContain("本次协作记录：https://vox.example/#tasks/t1/collab");
});

test("member instructions carry the full roster, the member's own role, the hand-back rule and the member-to-member rule", () => {
  const registry = open(join(tmp("voxloom-teams-member-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究"), { ...member("b", "写作"), brief: "" }], policy: { restrictCalls: true, allowMemberToMember: false } });
  const snapshot = snapshotOf(team, { a: "小研", b: "小写", c: "老大" });
  const text = renderTeamInstruction({ snapshot, role: "member", self: ref("a") });
  expect(text).toContain("你在团队「PM」中担任「研究」：研究职责");
  expect(text).toContain("你的角色：成员「研究」");
  for (const needle of ["协调者：老大", "角色「研究」（你）：小研", "角色「写作」：小写", "职责：b能力" /* an inherited duty shows the capability */, "交回调用你的 Agent", "不要自行调用其他成员"]) expect(text).toContain(needle);
  const allowed = snapshotOf(registry.updateTeam(team.teamId, 1, { policy: { allowMemberToMember: true } }), { a: "小研" });
  const allowedText = renderTeamInstruction({ snapshot: allowed, role: "member", self: ref("a") });
  expect(allowedText).toContain("可以用 agent_call 调用上面的其他团队成员");
  expect(allowedText).not.toContain("不要自行调用其他成员");
  const collaborator = renderTeamInstruction({ snapshot, role: "collaborator", self: ref("z") });
  expect(collaborator).toContain("临时协作");
  expect(collaborator).toContain("团队「PM」");
  expect(collaborator).toContain("不要调用其他 Agent");
});

test("narrowCallables: roster summary keeps capability and team duty apart, both coordinator branches annotate members", () => {
  const registry = open(join(tmp("voxloom-teams-roster-"), "registry.sqlite"));
  const inherit = { ...member("a", "研究"), brief: "" };
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [inherit, member("b", "写作")], policy: { restrictCalls: true, allowMemberToMember: false } });
  const all = ["a", "b", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: `${agentId}能力` }));
  const restricted = narrowCallables(all, parentOf(snapshotOf(team), "c"));
  expect(restricted.map(x => [x.agentId, x.summary, x.role])).toEqual([["a", "能力：a能力", "研究"], ["b", "能力：b能力；本队职责：写作职责", "写作"]]);
  const unrestricted = snapshotOf(registry.updateTeam(team.teamId, 1, { policy: { restrictCalls: false } }));
  const open_ = narrowCallables(all, parentOf(unrestricted, "c"));
  expect(open_.map(x => x.agentId)).toEqual(["a", "b", "z"]);
  expect(open_[1]).toMatchObject({ summary: "能力：b能力；本队职责：写作职责", role: "写作", whenToCall: "", suggestedWaitSeconds: null });
  expect(open_[2]).toEqual(all[2]!); // a non-member row is untouched
  const long = [{ ownerAccountId: U1, agentId: "b", summary: "长".repeat(500) }];
  const [row] = narrowCallables(long, parentOf(unrestricted, "c"));
  expect(Array.from(row!.summary).length).toBeLessThanOrEqual(400);
});

test("member-to-member on: a member gets the other members, never itself, the coordinator or outsiders", () => {
  const registry = open(join(tmp("voxloom-teams-m2m-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")], policy: { allowMemberToMember: true } });
  const snapshot = snapshotOf(team);
  const all = ["a", "b", "c", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: agentId }));
  expect(narrowCallables(all, parentOf(snapshot, "a")).map(x => x.agentId)).toEqual(["b"]);
  expect(narrowCallables(all.filter(x => x.agentId !== "b"), parentOf(snapshot, "a"))).toEqual([]); // intersected with the usable set
});

test("a member's ordinary task (no team) sees the full directory: membership no longer restricts it (design §8)", () => {
  const registry = open(join(tmp("voxloom-teams-loosen-"), "registry.sqlite"));
  registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")], policy: { restrictCalls: true, allowMemberToMember: false } }); // member-to-member off
  const all = ["a", "b", "c", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: agentId }));
  expect(narrowCallables(all, { ref: ref("a"), team: null, role: null })).toEqual(all);
});

test("renderTeamInstruction prints the effective limits: min(team, global, ceiling)", () => {
  const registry = open(join(tmp("voxloom-teams-limits-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究")], policy: { maxChildrenPerTask: 5 } });
  const snapshot = snapshotOf(team);
  const text = renderTeamInstruction({ snapshot, role: "coordinator", self: ref("c"), limits: { maxChildrenPerTask: 8, maxDepth: 3 } });
  expect(text).toContain("最多 5 次子调用");
  expect(text).toContain("深度最多 3 层");
  expect(renderTeamInstruction({ snapshot, role: "coordinator", self: ref("c") })).toContain("深度最多 4 层"); // defaults = the ceilings
});

test("TeamResolver.teamsOfFresh bypasses the cache and throws on a failed read; coordinatedEnabledTeams lists every enabled coordinated team", async () => {
  const root = tmp("voxloom-teams-fresh-");
  const paths = resolvePaths(root);
  const platform = open(paths.registryDb);
  const accounts = platform.accounts();
  const user = (await accounts.register({ username: "bob", password: "Password-123456" })).user.userId;
  const resolver = new TeamResolver(paths, accounts, () => 1_000_000);
  // No tenant registry: nothing to read is "no teams", an unknown / disabled owner is a failure.
  expect(resolver.teamsOfFresh(user)).toEqual([]);
  expect(() => resolver.teamsOfFresh("99999999-9999-4999-8999-999999999999")).toThrow();
  mkdirSync(join(root, "users", user), { recursive: true });
  const tenant = open(join(root, "users", user, "registry.sqlite"));
  const coordinator = { ownerAccountId: user, agentId: "c" };
  const one = tenant.createTeam({ name: "One", coordinator, members: [] });
  expect(resolver.coordinatedEnabledTeams(user, "c").map(t => t.teamId)).toEqual([one.teamId]);
  const two = tenant.createTeam({ name: "Two", coordinator, members: [] });
  tenant.createTeam({ name: "Off", enabled: false, coordinator, members: [] });
  tenant.createTeam({ name: "Other", coordinator: { ownerAccountId: user, agentId: "x" }, members: [] });
  // The cached view still has one team, the fresh read sees both enabled ones.
  expect(resolver.teamsOf(user).length).toBeGreaterThan(0);
  expect(resolver.coordinatedEnabledTeams(user, "c").map(t => t.teamId)).toEqual([one.teamId, two.teamId]);
  // An unreadable registry is a thrown failure (never "no teams"), while the cached lookup degrades to nothing.
  const other = (await accounts.register({ username: "carol", password: "Password-123456" })).user.userId;
  mkdirSync(join(root, "users", other), { recursive: true });
  writeFileSync(join(root, "users", other, "registry.sqlite"), "this is not a sqlite database");
  expect(() => resolver.teamsOfFresh(other)).toThrow();
  expect(resolver.teamsOf(other)).toEqual([]);
  accounts.setUserEnabled(user, false);
  expect(() => resolver.teamsOfFresh(user)).toThrow();
});

test("registry: teams created in the same millisecond list in creation order", () => {
  const registry = open(join(tmp("voxloom-teams-order-"), "registry.sqlite"));
  const realNow = Date.now;
  Date.now = () => 1_700_000_000_000; // force created_at ties
  try {
    const names = Array.from({ length: 12 }, (_, i) => `team-${i}`);
    for (const name of names) registry.createTeam({ name, coordinator: ref("c"), members: [] });
    expect(registry.listTeams().map(t => t.name)).toEqual(names);
    expect(registry.teamsCoordinatedBy(U1, "c").map(t => t.name)).toEqual(names);
  } finally { Date.now = realNow; }
});

test("the coordinator's roster shows what the card knows, not an empty capability line", () => {
  const registry = open(join(tmp("voxloom-teams-facts-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "PM", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")] });
  const snapshot = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: `${r.agentId}能力`,
    ...(r.agentId === "a" ? { facts: { skills: ["issue-tracker"], strengths: ["文献检索", "对比分析"], whenToCall: "需要查资料时", knowledge: ["kb-papers"], tools: ["scholar-mcp"] } }
      : r.agentId === "b" ? { facts: { skills: [] } } : {}) }));
  const text = renderTeamInstruction({ snapshot, role: "coordinator", self: ref("c") });
  expect(text).toContain("擅长：文献检索、对比分析；已启用技能：issue-tracker；知识库：kb-papers；工具：scholar-mcp");
  expect(text).toContain("自述适合：需要查资料时");
  expect(text).not.toContain("能力类型");
  expect(text).not.toContain("（无）；");
  // A member with nothing to add gets no facts line at all.
  expect(text).not.toMatch(/已启用技能：（无）/u);
  // Snapshots frozen before the card existed (capabilities, skills only) still parse and render their old content.
  const legacy = buildTeamSnapshot(team, r => ({ agentRevision: 1, name: r.agentId, capability: "x", ...(r.agentId === "a" ? { facts: { capabilities: ["assistant"], skills: ["s1"] } } : {}) }));
  expect(renderTeamInstruction({ snapshot: legacy, role: "coordinator", self: ref("c") })).toContain("能力类型：assistant；已启用技能：s1");
});

test("stored teams keep their stored policy; a stored row lacking policy fields reads with the ORIGINAL meaning, not the new create default", () => {
  const path = join(tmp("voxloom-teams-legacy-"), "registry.sqlite");
  const registry = open(path);
  const restricted = registry.createTeam({ name: "Old", coordinator: ref("c"), members: [member("a", "研究")], policy: { restrictCalls: true, allowMemberToMember: false } });
  const open2 = registry.createTeam({ name: "Open", coordinator: ref("c2"), members: [member("a", "研究")], policy: { restrictCalls: false, allowMemberToMember: true } });
  // Both fields are always written (full parsed policy since the table existed).
  const raw = new Database(path);
  cleanups.push(() => raw.close());
  expect(JSON.parse((raw.query("SELECT policy_json FROM agent_teams WHERE team_id=?").get(restricted.teamId) as { policy_json: string }).policy_json))
    .toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false });
  // Hand-built rows the way an incomplete or very old writer could have left them.
  const set = (teamId: string, policy: unknown) => raw.query("UPDATE agent_teams SET policy_json=? WHERE team_id=?").run(JSON.stringify(policy), teamId);
  set(restricted.teamId, {});
  set(open2.teamId, { restrictCalls: false, maxDepth: 2 });
  expect(registry.getTeam(restricted.teamId)!.policy).toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false });
  expect(registry.getTeam(open2.teamId)!.policy).toEqual({ restrictCalls: false, maxChildrenPerTask: null, maxDepth: 2, allowMemberToMember: false });
  // The frozen snapshot of a running task takes the stored policy as is.
  expect(snapshotOf(registry.getTeam(restricted.teamId)!).policy).toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false });
  // The first edit of such a row writes the full policy back, keeping what it meant.
  const edited = registry.updateTeam(restricted.teamId, 1, { name: "Old2" });
  expect(edited.policy).toEqual({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false });
});

test("a team created without a policy is unrestricted and its coordinator may list non-members", () => {
  const registry = open(join(tmp("voxloom-teams-newdefault-"), "registry.sqlite"));
  const team = registry.createTeam({ name: "New", coordinator: ref("c"), members: [member("a", "研究"), member("b", "写作")] });
  expect(team.policy).toEqual({ restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true });
  const snapshot = snapshotOf(team);
  const all = ["a", "b", "c", "z"].map(agentId => ({ ownerAccountId: U1, agentId, summary: agentId }));
  expect(narrowCallables(all, parentOf(snapshot, "c")).map(x => x.agentId)).toEqual(["a", "b", "c", "z"]);
  expect(narrowCallables(all, parentOf(snapshot, "a")).map(x => x.agentId)).toEqual(["b"]);
  const text = renderTeamInstruction({ snapshot, role: "coordinator", self: ref("c") });
  expect(text).toContain("优先通过 agent_call 调用下列成员");
  expect(text).toContain("成员无法胜任时也可以调用你有权使用的其他 Agent");
  expect(text).toContain("每个任务最多 12 次子调用，调用深度最多 4 层");
  const restricted = registry.createTeam({ name: "Strict", coordinator: ref("c"), members: [member("a", "研究")], policy: { restrictCalls: true } });
  expect(restricted.policy.restrictCalls).toBe(true);
  expect(renderTeamInstruction({ snapshot: snapshotOf(restricted), role: "coordinator", self: ref("c") })).toContain("只能通过 agent_call 调用下列成员");
  expect(renderTeamInstruction({ snapshot: snapshotOf(restricted), role: "coordinator", self: ref("c") })).not.toContain("其他 Agent");
});
