// K2: a personal run's account-library and group-shared skills. REAL: PersonalToolsService (in-process), GrantStore, SkillLibrary.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const OWNER = "22222222-2222-4222-8222-222222222222";
const SOURCE = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

function skillDir(base: string, name: string): string {
  const dir = join(base, "src", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\nbody\n`);
  return dir;
}

async function world(guards?: (installationId: string) => import("../src/domain.ts").InstallationTextGuards | null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-shared-skills-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const ownerRoot = join(root, "users", OWNER);
  const sourceRoot = join(root, "users", SOURCE);
  for (const dir of [ownerRoot, sourceRoot]) mkdirSync(dir, { recursive: true });
  SkillLibrary.open(ownerRoot).install({ kind: "path", path: skillDir(root, "own-one") }, { actor: "t" });
  for (const name of ["alpha", "beta"]) SkillLibrary.open(sourceRoot).install({ kind: "path", path: skillDir(root, name) }, { actor: "t" });
  const grants = GrantStore.open(root); cleanups.push(() => grants.close());
  grants.create({ kind: "operator" }, { family: "skill", principal: { kind: "account", accountId: SOURCE },
    audience: { kind: "installation_members", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, ref: "inst-1", bindingEpoch: 1 }, items: [{ kind: "skill", name: "alpha" }] }, { acknowledged: ["grant:skill"] });
  const runs: Array<Record<string, any>> = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    ...(guards === undefined ? {} : { installationTextGuards: guards }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    skillSharing: { grants: new GrantResolver(grants, { accountEnabled: () => true }), bindingEpoch: id => id === "inst-1" ? 1 : null },
    execution: {
      paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: { runtime: async () => ({
        run: async (input: Record<string, any>) => { runs.push(input); return { runtimeRunId: `rt-${runs.length}`, runtimeSessionId: "s", status: "completed", resultText: "ok" }; },
        runStatus: async () => ({ status: "completed" }),
        cancelCodingTask: async () => {},
      }) as never },
    },
  });
  cleanups.push(() => service.close());
  const agentRef = { ownerAccountId: OWNER, agentId: agent.agentId, revision: agent.revision };
  const policy = { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as never };
  return { service, runs, agentRef, policy, registry };
}

test("Workbench sharing does not inherit the owner's unselected skill library", async () => {
  const w = await world();
  await w.service.admitChannelTask(OWNER, { agent: w.agentRef, policy: w.policy, input: "work", idempotencyKey: randomUUID(),
    source: { provider: "workbench", connectionScope: "wb:shared", conversationId: "shared-session", messageId: randomUUID() },
    delegation: { kind: "account_share", installationId: "shared", pluginIds: [], requester: { subjectKind: "account", subjectId: SOURCE, displayName: "Member" } },
  });
  await until(() => w.runs.length === 1);
  expect(w.runs[0]!.extraSkillScope).toBeUndefined();
});
const names = (run: Record<string, any>): string[] | undefined => run.extraSkillScope?.refs.map((r: { name: string }) => r.name).sort();

test("a private task from the group installation gets the shared skills, frozen with roots, plus the owner's library", async () => {
  const w = await world();
  await w.service.admitChannelTask(OWNER, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() },
    agent: w.agentRef, input: "go", policy: w.policy, idempotencyKey: randomUUID(),
    installation: { installationId: "inst-1", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID },
  });
  await until(() => w.runs.length === 1);
  const run = w.runs[0]!;
  expect(names(run)).toEqual(["alpha", "own-one"]);
  expect(run.extraSkillScope.roots).toHaveLength(2);
  expect(run.extraSkillScope.refs.find((r: any) => r.name === "alpha")).toMatchObject({ origin: "group_grant", owner: { kind: "account", accountId: SOURCE } });
  const text = run.instructions.join("\n");
  expect(text).toContain("SKILL 位置");
  expect(text).toContain("群共享：alpha");
  expect(text).toContain("账号级库：own-one");
});

test("a Console task, and a task from another installation, get the owner's library only", async () => {
  const w = await world();
  await w.service.createTask(OWNER, { agent: w.agentRef, input: "go", idempotencyKey: randomUUID() });
  await w.service.admitChannelTask(OWNER, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g2", messageId: randomUUID() },
    agent: w.agentRef, input: "go", policy: w.policy, idempotencyKey: randomUUID(),
    installation: { installationId: "inst-2", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID },
  });
  await until(() => w.runs.length === 2);
  for (const run of w.runs) expect(names(run)).toEqual(["own-one"]);
});


test("channel tasks read the ingress prompt and none selection without changing a Console task", async () => {
  const w = await world();
  w.registry.createConnection({ connectionId: "policy-c", displayName: "Policy", clientId: "app", robotCode: "robot", secretRef: "unused", secretGeneration: 1 });
  w.registry.discover({ provider: "dingtalk", connectionId: "policy-c", conversationId: "g1", conversationKind: "group", displayName: "Group", seenAt: 1 });
  const binding = w.registry.bindGroup("policy-c", "g1", w.agentRef.agentId, null);
  w.registry.setInstallationRunPolicy(binding.installationId, { extraPrompt: "本群先列出可验证的事实", skillMode: "none", skills: [] }, binding.revision);
  await w.service.admitChannelTask(OWNER, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "g1", messageId: randomUUID() },
    agent: w.agentRef, input: "go", policy: w.policy, idempotencyKey: randomUUID(), installation: { installationId: binding.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID },
  });
  await until(() => w.runs.length === 1);
  expect(w.runs[0]!.instructions.join("\n")).toContain("本群先列出可验证的事实");
  expect(w.runs[0]!.skills).toEqual([]);
  expect(w.runs[0]!.extraSkillScope).toBeUndefined();
  await w.service.createTask(OWNER, { agent: w.agentRef, input: "console", idempotencyKey: randomUUID() });
  await until(() => w.runs.length === 2);
  expect(w.runs[1]!.instructions.join("\n")).not.toContain("本群先列出可验证的事实");
  expect(names(w.runs[1]!)).toEqual(["own-one"]);
});

test("a private task from a group runs under the originating installation's text guards; others and Console tasks get none", async () => {
  const on = { incompleteTurn: true, language: false, fragmentary: false, emptyDeliveryWording: false, conversationCollapse: false };
  const w = await world(id => id === "inst-1" ? on : null);
  const from = (installationId: string, conversationId: string) => w.service.admitChannelTask(OWNER, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId, messageId: randomUUID() },
    agent: w.agentRef, input: "go", policy: w.policy, idempotencyKey: randomUUID(),
    installation: { installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID },
  });
  await from("inst-1", "g1");
  await until(() => w.runs.length === 1);
  await from("inst-2", "g2");
  await w.service.createTask(OWNER, { agent: w.agentRef, input: "go", idempotencyKey: randomUUID() });
  await until(() => w.runs.length === 3);
  expect(w.runs[0]!.textGuards).toEqual(on);
  expect(w.runs[1]).not.toHaveProperty("textGuards");
  expect(w.runs[2]).not.toHaveProperty("textGuards");
});

