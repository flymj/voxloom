import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorityForAccount } from "../src/accounts/run-authority.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import type { CapabilityGrant, GrantItem } from "../src/grants/model.ts";
import { libraryEntriesAt, materializeExtraSkillScope, resolveRunSkillScope, skillLocationAwareness, type LibraryEntryInfo, type SkillOwner } from "../src/skills/run-skill-scope.ts";
import { GROUP_SKILL_INSTALL_RULE, skillInstallRoutes } from "../src/skills/skill-install-rule.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";

const roots: string[] = [];
const stores: GrantStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = (p: string): string => { const r = realpathSync(mkdtempSync(join(tmpdir(), p))); roots.push(r); return r; };
const X = "22222222-2222-4222-8222-222222222222";
const Y = "33333333-3333-4333-8333-333333333333";
const entry = (name: string, digest = `d-${name}`): LibraryEntryInfo => ({ name, digest, description: `${name} desc` });

function grant(principal: SkillOwner, items: GrantItem[], id = "g1"): CapabilityGrant {
  return { grantId: id, schemaVersion: 1, revision: 1, family: "skill", status: "active", statusReason: null, principal,
    audience: { kind: "installation_members", hostAccountId: "h", ref: "i", bindingEpoch: 1 }, items,
    policy: { confirmWrites: "none", delivery: "audience_public", budgets: {}, network: true }, bindings: {},
    issuedBy: { kind: "operator" }, createdAt: 0, updatedAt: 0 };
}
const libs: Record<string, LibraryEntryInfo[]> = { platform: [entry("p-one")], [X]: [entry("x-one"), entry("x-two"), entry("shared")], [Y]: [entry("shared", "d-y-shared"), entry("y-one")] };
const libraryOf = (o: SkillOwner) => libs[o.kind === "platform" ? "platform" : o.accountId] ?? [];

test("order: builtin > agent > owner library > group grants; same name keeps the first claimant", () => {
  const r = resolveRunSkillScope({
    agentSkills: [{ name: "x-one", digest: "a" }], builtinNames: ["voxloom-guide"],
    ownerLibrary: { owner: { kind: "platform" }, entries: [entry("p-one"), entry("voxloom-guide"), entry("shared")] },
    groupGrants: [grant({ kind: "account", accountId: X }, [{ kind: "skill_library", all: true }])], libraryOf,
  });
  expect(r.extraSkillScope!.refs.map(x => [x.name, x.origin])).toEqual([["p-one", "account_library"], ["shared", "account_library"], ["x-two", "group_grant"]]);
  expect(r.shadowed).toEqual([
    { name: "voxloom-guide", origin: "account_library", by: "builtin" },
    { name: "shared", origin: "group_grant", by: "account_library" },
    { name: "x-one", origin: "group_grant", by: "agent" },
  ]);
  expect(r.awareness).toContain("被同名遮蔽");
  expect(r.awareness).toContain("shared（群共享，被账号级库遮蔽）");
});

test("selected names only; names missing from the source library are ignored", () => {
  const r = resolveRunSkillScope({
    agentSkills: [], builtinNames: [], ownerLibrary: null,
    groupGrants: [grant({ kind: "account", accountId: X }, [{ kind: "skill", name: "x-two" }, { kind: "skill", name: "gone" }])], libraryOf,
  });
  expect(r.extraSkillScope!.refs).toEqual([{ name: "x-two", digest: "d-x-two", origin: "group_grant", owner: { kind: "account", accountId: X } }]);
  expect(r.shadowed).toEqual([]);
});

test("two grants: the first by grant id wins a conflicting name", () => {
  const r = resolveRunSkillScope({ agentSkills: [], builtinNames: [], ownerLibrary: null, libraryOf, groupGrants: [
    grant({ kind: "account", accountId: Y }, [{ kind: "skill", name: "shared" }], "g2"),
    grant({ kind: "account", accountId: X }, [{ kind: "skill", name: "shared" }], "g1"),
  ] });
  expect(r.extraSkillScope!.refs[0]).toMatchObject({ name: "shared", digest: "d-shared", owner: { accountId: X } });
  expect(r.shadowed).toEqual([{ name: "shared", origin: "group_grant", by: "group_grant" }]);
});

test("nothing visible: null scope, awareness still explains where skills live", () => {
  const r = resolveRunSkillScope({ agentSkills: [], builtinNames: [], ownerLibrary: null, groupGrants: [], libraryOf });
  expect(r.extraSkillScope).toBeNull();
  for (const phrase of ["SKILL 位置", "查找顺序", "群内，安装默认写入唯一共享来源账号", "带 enable: true 时直接启用，不需要所有者确认", "operator 在 Console 配置", "安装不会扩大它", "下一条消息起生效"]) {
    expect(r.awareness).toContain(phrase);
  }
  // The sources and the hand-placed-folder rule are one text, rendered by the run awareness, not repeated here.
  expect(r.awareness).not.toContain("相对路径");
  expect(r.awareness).not.toContain("不得自行搜索陌生来源");
});

test("revoked grant and binding epoch change make the shared skills invisible (real GrantStore)", () => {
  const root = tmp("vox-grants-");
  const store = GrantStore.open(root); stores.push(store);
  const resolver = new GrantResolver(store, { accountEnabled: () => true });
  const g = store.create({ kind: "operator" }, { family: "skill", principal: { kind: "account", accountId: X },
    audience: { kind: "installation_members", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, ref: "inst", bindingEpoch: 3 }, items: [{ kind: "skill", name: "x-one" }] }, { acknowledged: ["grant:skill"] });
  const visible = (epoch: number) => resolveRunSkillScope({ agentSkills: [], builtinNames: [], ownerLibrary: null, libraryOf,
    groupGrants: resolver.forRun(authorityForAccount(X), { installationId: "inst", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, bindingEpoch: epoch }, "skill") }).extraSkillScope?.refs.map(r => r.name);
  expect(visible(3)).toEqual(["x-one"]);
  expect(visible(4)).toBeUndefined();
  store.revoke({ kind: "operator" }, g.grantId, g.revision);
  expect(visible(3)).toBeUndefined();
});

test("materialize resolves snapshot roots strictly and skips unreachable owners", () => {
  const data = tmp("vox-lib-");
  const src = join(tmp("vox-src-"), "alpha"); mkdirSync(src);
  writeFileSync(join(src, "SKILL.md"), "---\nname: alpha\ndescription: d\n---\nb\n");
  const installed = SkillLibrary.open(data).install({ kind: "path", path: src }, { actor: "t" });
  expect(libraryEntriesAt(data).map(e => e.name)).toEqual(["alpha"]);
  expect(libraryEntriesAt(null)).toEqual([]);
  const ref = { name: "alpha", digest: installed.digest, origin: "account_library" as const, owner: { kind: "platform" as const } };
  const warnings: string[] = [];
  const out = materializeExtraSkillScope({ refs: [ref, { ...ref, name: "beta", owner: { kind: "account", accountId: X } }] }, { dataRootOf: o => o.kind === "platform" ? data : null, warn: m => warnings.push(m) });
  expect(out.refs.map(r => r.name)).toEqual(["alpha"]);
  expect(out.roots).toHaveLength(1);
  expect(warnings).toHaveLength(1);
  expect(() => materializeExtraSkillScope({ refs: [{ ...ref, digest: "stale" }] }, { dataRootOf: () => data })).toThrow(/changed since/);
});

const lvl = (name: string, level: "read" | "write" | "high"): LibraryEntryInfo => ({ ...entry(name), level });
const withMax = (g: CapabilityGrant, maxLevel?: "read" | "write" | "high"): CapabilityGrant => maxLevel === undefined ? g : { ...g, policy: { ...g.policy, maxLevel } };
const leveled: Record<string, LibraryEntryInfo[]> = { [X]: [lvl("r-skill", "read"), lvl("w-skill", "write"), lvl("h-skill", "high"), entry("unknown-level")] };
const leveledLib = (o: SkillOwner) => o.kind === "account" ? leveled[o.accountId] ?? [] : [];
const groupOf = (grants: CapabilityGrant[]) => resolveRunSkillScope({ agentSkills: [], builtinNames: [], ownerLibrary: null, libraryOf: leveledLib, groupGrants: grants });
const XA: SkillOwner = { kind: "account", accountId: X };

test("refs carry the level; the awareness marks write and high skills; loadedLevels lists them", () => {
  const r = resolveRunSkillScope({
    agentSkills: [], builtinNames: [], libraryOf: leveledLib, groupGrants: [withMax(grant(XA, [{ kind: "skill_library", all: true }]), "high")],
    ownerLibrary: { owner: { kind: "platform" }, entries: [lvl("own-r", "read"), lvl("own-h", "high")] },
  });
  expect(r.extraSkillScope!.refs.map(x => [x.name, x.level])).toEqual([
    ["own-h", "high"], ["own-r", "read"], ["h-skill", "high"], ["r-skill", "read"], ["unknown-level", undefined], ["w-skill", "write"]]);
  expect(r.awareness).toContain("账号级库：own-h[高]、own-r");
  expect(r.awareness).toContain("群共享：h-skill[高]、r-skill、unknown-level、w-skill[写]");
  expect(r.awareness).toContain("[写] 表示");
  expect(r.loadedLevels).toEqual([
    { name: "own-h", level: "high", origin: "account_library" }, { name: "h-skill", level: "high", origin: "group_grant" }, { name: "w-skill", level: "write", origin: "group_grant" }]);
  const onlyRead = resolveRunSkillScope({ agentSkills: [], builtinNames: [], libraryOf: leveledLib, groupGrants: [], ownerLibrary: { owner: { kind: "platform" }, entries: [lvl("a", "read")] } });
  expect(onlyRead.loadedLevels).toEqual([]);
  // loadedSkills (the `skills.levels` trace step) lists every level; a skill without a level counts as write.
  expect(r.loadedSkills.map(x => [x.name, x.level, x.origin])).toEqual([
    ["own-h", "high", "account_library"], ["own-r", "read", "account_library"], ["h-skill", "high", "group_grant"], ["r-skill", "read", "group_grant"],
    ["unknown-level", "write", "group_grant"], ["w-skill", "write", "group_grant"]]);
  expect(onlyRead.loadedSkills).toEqual([{ name: "a", level: "read", origin: "account_library" }]);
  expect(onlyRead.awareness).not.toContain("[写] 表示");
});

test("maxLevel filters a library grant and an items grant alike; a grant without maxLevel keeps up to write", () => {
  const all = [{ kind: "skill_library", all: true } as const];
  const names = (gs: CapabilityGrant[]) => groupOf(gs).extraSkillScope?.refs.map(r => r.name).sort();
  expect(names([withMax(grant(XA, [...all]), "read")])).toEqual(["r-skill"]);
  expect(names([withMax(grant(XA, [...all]), "write")])).toEqual(["r-skill", "unknown-level", "w-skill"]);
  expect(names([withMax(grant(XA, [...all]), "high")])).toEqual(["h-skill", "r-skill", "unknown-level", "w-skill"]);
  expect(names([grant(XA, [...all])])).toEqual(["r-skill", "unknown-level", "w-skill"]);
  const items: GrantItem[] = [{ kind: "skill", name: "r-skill" }, { kind: "skill", name: "h-skill" }];
  expect(names([withMax(grant(XA, items), "write")])).toEqual(["r-skill"]);
  expect(names([withMax(grant(XA, items), "high")])).toEqual(["h-skill", "r-skill"]);
  // a skill above the ceiling is not "shadowed", it is simply not shared
  expect(groupOf([withMax(grant(XA, [...all]), "read")]).shadowed).toEqual([]);
});

test("libraryEntriesAt reports the effective level", () => {
  const data = tmp("vox-lib-");
  const src = join(tmp("vox-src-"), "reader"); mkdirSync(src);
  writeFileSync(join(src, "SKILL.md"), "---\nname: reader\ndescription: d\nvoxloom-access: read\n---\nb\n");
  SkillLibrary.open(data).install({ kind: "path", path: src }, { actor: "t" });
  expect(libraryEntriesAt(data)).toEqual([expect.objectContaining({ name: "reader", level: "read" })]);
});


test("installation selection filters automatic account and group skills, not only Agent refs", () => {
  const common = { agentSkills: [{ name: "agent-skill", digest: "d" }], builtinNames: ["voxloom-guide"], ownerLibrary: { owner: { kind: "platform" as const }, entries: [entry("p-one")] }, groupGrants: [grant({ kind: "account", accountId: X }, [{ kind: "skill_library" as const, all: true as const }])], libraryOf };
  const selected = resolveRunSkillScope({ ...common, selection: { extraPrompt: "", skillMode: "selected", skills: ["x-two"] } });
  expect(selected.extraSkillScope?.refs.map(r => r.name)).toEqual(["x-two"]);
  expect(selected.loadedSkills.map(r => r.name)).toEqual(["x-two"]);
  expect(selected.awareness).not.toContain("agent-skill");
  expect(selected.awareness).not.toContain("p-one");
  const none = resolveRunSkillScope({ ...common, selection: { extraPrompt: "", skillMode: "none", skills: [] } });
  expect(none.extraSkillScope).toBeNull(); expect(none.loadedSkills).toEqual([]);
});

test("selecting an ungranted skill cannot grant access or fall back to all", () => {
  const r = resolveRunSkillScope({ agentSkills: [], builtinNames: [], ownerLibrary: null, groupGrants: [], libraryOf, selection: { extraPrompt: "", skillMode: "selected", skills: ["x-two"] } });
  expect(r.extraSkillScope).toBeNull(); expect(r.loadedSkills).toEqual([]);
});

test("the location block carries only the group install rule and points at the one text", () => {
  const text = skillLocationAwareness({ agent: [], account: [], group: [], shadowed: [] });
  expect(text).toContain(GROUP_SKILL_INSTALL_RULE);
  expect(text).not.toContain(skillInstallRoutes());
  expect(text).not.toContain("相对路径");
});

