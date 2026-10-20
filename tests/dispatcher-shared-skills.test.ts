import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
const stores: GrantStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = (prefix: string): string => { const r = realpathSync(mkdtempSync(join(tmpdir(), prefix))); roots.push(r); return r; };

function skillDir(name: string): string {
  const dir = join(tmp("vox-src-"), name);
  mkdirSync(dir);
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\nbody\n`);
  return dir;
}
const ALICE = "11111111-1111-4111-8111-111111111111";

function setup(options: { kind?: "group" | "direct"; withGrants?: boolean; ownerSkills?: string[]; sourceSkills?: string[] } = {}) {
  const f = makeDispatchFixture();
  const root = tmp("voxloom-shared-skills-");
  const paths = resolvePaths(root);
  for (const name of options.ownerSkills ?? []) SkillLibrary.open(root).install({ kind: "path", path: skillDir(name) }, { actor: "t" });
  const aliceRoot = join(root, "users", ALICE);
  mkdirSync(aliceRoot, { recursive: true });
  for (const name of options.sourceSkills ?? []) SkillLibrary.open(aliceRoot).install({ kind: "path", path: skillDir(name) }, { actor: "t" });
  const kind = options.kind ?? "group";
  const installation = f.bind("conv", "Assistant", "Answer", { conversationKind: kind });
  const other = f.bind("other-conv", "Assistant", "Answer", { conversationKind: "group" });
  const grants = GrantStore.open(root);
  stores.push(grants);
  const connection = f.registry.getConnection("c1")!;
  const eventFor = (msgId: string) => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: kind === "direct" ? "1" : "2", conversationId: "conv", msgId, senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "hi" }, isInAtList: true,
  }), 1, connection).event;
  const event = eventFor("msg-1");
  const dispatcher = new Dispatcher({
    ...f.dependencies, paths,
    sharedSkills: { grants: options.withGrants === false ? null : new GrantResolver(grants, { accountEnabled: () => true }), hostAccountId: PLATFORM_OWNER_ACCOUNT_ID },
  });
  const share = (target: typeof installation, items: Parameters<GrantStore["create"]>[1]["items"]) => grants.create({ kind: "operator" }, {
    family: "skill", principal: { kind: "account", accountId: ALICE },
    audience: { kind: "installation_members", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, ref: target.installationId, bindingEpoch: target.bindingEpoch }, items,
  }, { acknowledged: ["grant:skill"] });
  return { f, root, installation, other, event, eventFor, dispatcher, grants, share, aliceRoot };
}
const names = (run: { extraSkillScope?: { refs: ReadonlyArray<{ name: string }> } | undefined } | undefined) => run?.extraSkillScope?.refs.map(r => r.name).sort();

test("a shared subset of the source library reaches a member's foreground run, owner library skills too", async () => {
  const h = setup({ ownerSkills: ["own-one"], sourceSkills: ["alpha", "beta", "gamma"] });
  h.share(h.installation, [{ kind: "skill", name: "alpha" }, { kind: "skill", name: "gamma" }]);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  const run = h.f.runtime.calls[0]! as unknown as { extraSkillScope?: { refs: Array<{ name: string; origin: string; owner: unknown; digest: string }> }; instructions: string[] };
  expect(names(run)).toEqual(["alpha", "gamma", "own-one"]);
  expect(run.extraSkillScope!.refs.find(r => r.name === "alpha")).toMatchObject({ origin: "group_grant", owner: { kind: "account", accountId: ALICE } });
  expect(run.extraSkillScope!.refs.find(r => r.name === "own-one")).toMatchObject({ origin: "account_library", owner: { kind: "platform" } });
  const text = run.instructions.join("\n");
  expect(text).toContain("SKILL 位置");
  expect(text).toContain("群共享：alpha[写]、gamma[写]");
  expect(text).not.toContain(ALICE);
});

test("skill_library item shares the whole library; a revoked grant hides it", async () => {
  const h = setup({ sourceSkills: ["alpha", "beta"] });
  const grant = h.share(h.installation, [{ kind: "skill_library", all: true }]);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(names(h.f.runtime.calls[0] as never)).toEqual(["alpha", "beta"]);
  h.grants.revoke({ kind: "operator" }, grant.grantId, grant.revision);
  h.f.registry.acceptEvent(h.eventFor("msg-2"));
  await h.dispatcher.tick();
  expect(names(h.f.runtime.calls.at(-1) as never)).toBeUndefined();
});

test("another group and a direct chat get no shared skills", async () => {
  const h = setup({ sourceSkills: ["alpha"] });
  h.share(h.other, [{ kind: "skill", name: "alpha" }]);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(names(h.f.runtime.calls[0] as never)).toBeUndefined();

  const d = setup({ kind: "direct", sourceSkills: ["alpha"] });
  d.share(d.installation, [{ kind: "skill", name: "alpha" }]);
  d.f.registry.acceptEvent(d.event);
  await d.dispatcher.tick();
  expect(names(d.f.runtime.calls[0] as never)).toBeUndefined();
});

test("an account worker (no grant resolver) still sees its own library", async () => {
  const h = setup({ ownerSkills: ["own-one"], withGrants: false });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(names(h.f.runtime.calls[0] as never)).toEqual(["own-one"]);
});


test("each installation adds its own prompt and filters automatic skill layers", async () => {
  const h = setup({ ownerSkills: ["own-one"], sourceSkills: ["alpha", "beta"] });
  h.share(h.installation, [{ kind: "skill_library", all: true }]);
  h.f.registry.setInstallationRunPolicy(h.installation.installationId, { extraPrompt: "仅对当前群解释 CI 事实", skillMode: "selected", skills: ["alpha"] }, h.installation.revision);
  h.f.registry.acceptEvent(h.event); await h.dispatcher.tick();
  const run = h.f.runtime.calls[0]! as unknown as { extraSkillScope?: { refs: { name: string }[] }; instructions: string[] };
  expect(names(run)).toEqual(["alpha"]);
  expect(run.instructions.join("\n")).toContain("仅对当前群解释 CI 事实");
  expect(h.f.registry.getInstallation(h.other.installationId)?.runPolicy?.extraPrompt).toBe("");
});
