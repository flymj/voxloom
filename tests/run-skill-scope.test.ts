import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorityForAccount } from "../src/accounts/run-authority.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import type { CapabilityGrant, GrantItem } from "../src/grants/model.ts";
import { libraryEntriesAt, materializeExtraSkillScope, resolveRunSkillScope, type LibraryEntryInfo, type SkillOwner } from "../src/skills/run-skill-scope.ts";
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
  for (const phrase of ["SKILL 位置", "查找顺序", "群内，安装默认写入唯一共享来源账号", "启用需所有者确认", "operator 在 Console 配置", "安装不会扩大它", "Git、https 归档、本 Agent 工作目录中的路径", "不得自行搜索陌生来源", "下一条消息起生效"]) {
    expect(r.awareness).toContain(phrase);
  }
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
