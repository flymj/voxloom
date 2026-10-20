// K5 e2e: an operator shares a SUBSET of account X's skill library to a DingTalk group over the grant HTTP API; the group's
// foreground run and a member's channel private task see exactly those skills; X withdrawing removes them from the next run.
// REAL: skill-library HTTP handler, grant HTTP handlers, GrantStore, Dispatcher, PersonalToolsService.
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { createGrantAdminHandler, GrantAccountHttp, GrantAdminService, skillGrantLevelsAt } from "../src/grants/http.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import { createSkillLibraryHandler } from "../src/skills/skill-library-http.ts";
import { Registry } from "../src/storage/registry.ts";
import { SKILL_MD } from "./helpers/archive-builders.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i += 1) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ORIGIN = "http://console.test";
const names = (run: { extraSkillScope?: { refs: ReadonlyArray<{ name: string }> } | undefined } | undefined) => run?.extraSkillScope?.refs.map(r => r.name).sort();

test("share a subset of X's library to a group, see it in a foreground run and a private task, withdraw removes it", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "group-shared-skills-e2e-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const accounts = f.registry.accounts();
  const x = (await accounts.register({ username: "sourcex", password: "Account-password-123" })).user;
  const member = (await accounts.register({ username: "membery", password: "Account-password-123" })).user;
  mkdirSync(join(root, "users", x.userId), { recursive: true });
  mkdirSync(join(root, "users", member.userId), { recursive: true });

  // X's library is filled through the upload route.
  const library = createSkillLibraryHandler({ kind: "root", paths, accountExists: id => accounts.getUser(id) != null });
  for (const name of ["alpha", "beta", "gamma"]) {
    const form = new FormData();
    form.append("skill_md", new File([SKILL_MD(name)], "SKILL.md"));
    const response = await library(new Request(`${ORIGIN}/api/admin/v1/skill-library/upload?owner=account:${x.userId}`, { method: "POST", body: form }));
    expect(response!.status).toBe(201);
  }

  const installation = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const grants = GrantStore.open(root); cleanups.push(() => grants.close());
  const grantApi = createGrantAdminHandler(new GrantAdminService(grants, f.registry));
  const call = (method: string, path: string, body?: unknown) => grantApi(new Request(`${ORIGIN}/api/admin/v1/grants${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const request = { family: "skill", principal: `account:${x.userId}`, audience: { kind: "installation_members", installationId: installation.installationId },
    items: [{ kind: "skill", name: "alpha" }, { kind: "skill", name: "gamma" }] };
  const preview = await call("POST", "", request);
  expect(preview!.status).toBe(409);
  expect(((await preview!.json()) as any).code).toBe("confirmation_required");
  const created = await call("POST", "", { ...request, acknowledged: ["grant:skill"] });
  expect(created!.status).toBe(201);
  const grant = ((await created!.json()) as any).grant;
  const listed = await (await call("GET", `?family=skill&audience=installation:${installation.installationId}`))!.json() as any;
  expect(listed.grants.map((g: any) => g.grantId)).toEqual([grant.grantId]);

  // Group member's foreground run.
  const connection = f.registry.getConnection("c1")!;
  const eventFor = (msgId: string) => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "hi" }, isInAtList: true,
  }), 1, connection).event;
  const resolver = new GrantResolver(grants, { accountEnabled: id => accounts.getUser(id)?.enabled === true });
  const dispatcher = new Dispatcher({ ...f.dependencies, paths, sharedSkills: { grants: resolver, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  f.registry.acceptEvent(eventFor("msg-1"));
  await dispatcher.tick();
  expect(names(f.runtime.calls[0] as never)).toEqual(["alpha", "gamma"]);
  expect(f.runtime.calls[0]!.groupSkillInstall).toMatchObject({ accountId: x.userId, installationId: installation.installationId, bindingEpoch: installation.bindingEpoch });

  // The member's channel private task from the same group.
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const agents = Registry.open(join(root, "agents.sqlite")); cleanups.push(() => agents.close());
  const agent = agents.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const runs: Array<Record<string, any>> = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    skillSharing: { grants: resolver, bindingEpoch: id => f.registry.getInstallation(id)?.bindingEpoch ?? null },
    execution: {
      paths, loadAgent: (_p, ref) => agents.getAgent(ref.agentId),
      inProcessForTests: { runtime: async () => ({
        run: async (input: Record<string, any>) => { runs.push(input); return { runtimeRunId: `rt-${runs.length}`, runtimeSessionId: "s", status: "completed", resultText: "ok" }; },
        runStatus: async () => ({ status: "completed" }), cancelCodingTask: async () => {},
      }) as never },
    },
  });
  cleanups.push(() => service.close());
  const task = async (conversation: string) => {
    return await service.admitChannelTask(member.userId, {
      source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: conversation, messageId: randomUUID() },
      agent: { ownerAccountId: member.userId, agentId: agent.agentId, revision: agent.revision }, input: "go",
      policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as never }, idempotencyKey: randomUUID(),
      installation: { installationId: installation.installationId, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID },
    });
  };
  const first = await task("conv");
  await until(() => runs.length === 1);
  expect(names(runs[0])).toEqual(["alpha", "gamma"]);
  // O5: skills.levels records every loaded library/group skill with its origin and level (read included).
  const levels = (await service.trace(member.userId, first.request.requestId, { after: 0, limit: 200 })).steps.find(step => step.kind === "skills.levels");
  expect(levels?.detail).toEqual({ skills: [{ name: "alpha", level: expect.any(String), origin: "group_grant" }, { name: "gamma", level: expect.any(String), origin: "group_grant" }] });

  // X withdraws over the account API; both paths lose the skills on the next run.
  const mine = new GrantAccountHttp({ auth: { user: () => x as never }, store: grants, registry: f.registry, origin: ORIGIN });
  const withdrawn = await mine.handle(new Request(`${ORIGIN}/api/auth/v1/grants/${grant.grantId}/withdraw`, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}",
  }));
  expect(withdrawn!.status).toBe(204);
  f.registry.acceptEvent(eventFor("msg-2"));
  await dispatcher.tick();
  expect(names(f.runtime.calls.at(-1) as never)).toBeUndefined();
  await task("conv");
  await until(() => runs.length === 2);
  expect(names(runs[1])).toBeUndefined();
});

test("a whole-library grant with maxLevel write does not share a high skill added later; updating with the high ack does", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "group-shared-skills-levels-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const accounts = f.registry.accounts();
  const x = (await accounts.register({ username: "sourcex", password: "Account-password-123" })).user;
  mkdirSync(join(root, "users", x.userId), { recursive: true });
  const library = createSkillLibraryHandler({ kind: "root", paths, accountExists: id => accounts.getUser(id) != null });
  const upload = async (name: string, access?: string) => {
    const form = new FormData();
    form.append("skill_md", new File([`---\nname: ${name}\ndescription: ${name} d\n${access === undefined ? "" : `voxloom-access: ${access}\n`}---\nbody\n`], "SKILL.md"));
    const response = await library(new Request(`${ORIGIN}/api/admin/v1/skill-library/upload?owner=account:${x.userId}`, { method: "POST", body: form }));
    expect(response!.status).toBe(201);
  };
  await upload("reader", "read");
  await upload("runner", "write");

  const installation = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const grants = GrantStore.open(root); cleanups.push(() => grants.close());
  const grantApi = createGrantAdminHandler(new GrantAdminService(grants, f.registry, skillGrantLevelsAt(root)));
  const call = (method: string, path: string, body?: unknown) => grantApi(new Request(`${ORIGIN}/api/admin/v1/grants${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const request = { family: "skill", principal: `account:${x.userId}`, audience: { kind: "installation_members", installationId: installation.installationId },
    items: [{ kind: "skill_library", all: true }] };
  const refused = await call("POST", "", { ...request, acknowledged: ["grant:skill"] });
  expect(refused!.status).toBe(409);
  expect(((await refused!.json()) as any).details.required).toEqual(["grant:skill", "grant:skill:write"]);
  const created = await call("POST", "", { ...request, acknowledged: ["grant:skill", "grant:skill:write"] });
  expect(created!.status).toBe(201);
  const grant = ((await created!.json()) as any).grant;
  expect(grant.policy.maxLevel).toBe("write");

  const connection = f.registry.getConnection("c1")!;
  const eventFor = (msgId: string) => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "hi" }, isInAtList: true,
  }), 1, connection).event;
  const resolver = new GrantResolver(grants, { accountEnabled: id => accounts.getUser(id)?.enabled === true });
  const dispatcher = new Dispatcher({ ...f.dependencies, paths, sharedSkills: { grants: resolver, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  f.registry.acceptEvent(eventFor("lv-1"));
  await dispatcher.tick();
  expect(names(f.runtime.calls.at(-1) as never)).toEqual(["reader", "runner"]);
  expect(f.runtime.calls.at(-1)!.instructions.join("\n")).toContain("runner[写]");

  // X later adds a high skill: the grant's ceiling is write, so it is not shared yet.
  await upload("mailer", "high");
  f.registry.acceptEvent(eventFor("lv-2"));
  await dispatcher.tick();
  expect(names(f.runtime.calls.at(-1) as never)).toEqual(["reader", "runner"]);

  // Raising the ceiling without the high key is refused; with it the skill appears.
  const noAck = await call("PUT", `/${grant.grantId}`, { policy: { maxLevel: "high" }, expectedRevision: 1, acknowledged: ["grant:skill"] });
  expect(noAck!.status).toBe(409);
  expect(((await noAck!.json()) as any).details.required).toEqual(["grant:skill", "grant:skill:high"]);
  const updated = await call("PUT", `/${grant.grantId}`, { policy: { maxLevel: "high" }, expectedRevision: 1, acknowledged: ["grant:skill", "grant:skill:high"] });
  expect(updated!.status).toBe(200);
  f.registry.acceptEvent(eventFor("lv-3"));
  await dispatcher.tick();
  expect(names(f.runtime.calls.at(-1) as never)).toEqual(["mailer", "reader", "runner"]);
  expect(f.runtime.calls.at(-1)!.instructions.join("\n")).toContain("mailer[高]");
});
