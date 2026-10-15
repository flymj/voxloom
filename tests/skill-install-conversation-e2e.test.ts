// K4 end to end: DingTalk private task -> host_skills.install (https archive, injected fetch) + enable -> owner replies 「确认 CODE」
// -> the Agent revision updates -> the next DingTalk run is dispatched with the new skill in its scope.
// Real: PersonalToolsService, ChannelTaskCoordinator, ChannelTaskLedger, SelfApprovals, hostSkillsRoute, AgentSkillManagerService,
// the archive resolver and the registry. Faked: the executor link (no real executor subprocess or model is involved) and the HTTPS fetch.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { hostSkillsRoute } from "../src/admin/host-skills-route.ts";
import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import type { InvokeAgentSkills } from "../src/accounts/personal-tools/self-skills.ts";
import type { SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { SkillsExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { AgentSkillManagerService } from "../src/skills/agent-skill-manager.ts";
import { createAgentSkillSourceResolver } from "../src/skills/agent-skill-source.ts";
import { Registry } from "../src/storage/registry.ts";
import { agentHomePath } from "../src/workspaces/agent-workspaces.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { buildZip, SKILL_MD } from "./helpers/archive-builders.ts";

const U1 = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const ctx = (callId: string) => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-install-e2e-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  // U1 owns the Agent: like production, its registry and skills live in U1's tenant root (users/<U1>).
  const ownerPaths = prepareAccountTenant(paths, U1).paths;
  const registry = Registry.open(ownerPaths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const other = registry.createAgent({ displayName: "Other", modelId: "fixture.model", instructions: "Other." });
  const zip = buildZip([{ name: "SKILL.md", data: SKILL_MD("demo-skill") }, { name: "guide.md", data: "guide" }]);
  const fetched: string[] = [];
  const manager = new AgentSkillManagerService({ paths: ownerPaths, registry, sourceResolver: createAgentSkillSourceResolver(ownerPaths, {
    fetch: async (url) => { fetched.push(url); return new Response(zip); },
  }) });
  const invokeAgentSkills: InvokeAgentSkills = (_owner, agentId, body) =>
    hostSkillsRoute({ manager, agentId, body, signal: new AbortController().signal });
  // The owner worker's /self-apply: classification, acknowledgement and the registry write.
  const updateAgent: SelfUpdateAgent = async (_owner, agentId, body) => {
    const current = registry.getAgent(agentId)!;
    if (body.expectedRevision !== current.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: current.revision } };
    const { items } = classifyAgentChange(current, { ...current, ...body.patch } as typeof current);
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    const next = registry.updateAgent(agentId, body.expectedRevision, body.patch as never);
    return { status: 200, body: { revision: next.revision, items } };
  };
  const dispatches: Array<{ skills: SkillsExecutionPort | null; agentSkills: string[] }> = [];
  const hold = { resolve: (_: { status: string }) => {}, promise: Promise.resolve({ status: "completed" }) };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => {
      dispatches.push({ skills: a.skills ?? null, agentSkills: (a.skillPackages?.agent ?? []).map(ref => ref.name) });
      const gate = Promise.withResolvers<{ status: string }>(); hold.resolve = gate.resolve; hold.promise = gate.promise;
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => hold.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, updateAgent, invokeAgentSkills,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const known = new Map<string, string>([["app|corpA|staff|id1", U1]]);
  const ports: ChannelTaskCoordinatorPorts = {
    ledger, tasks: service,
    resolveSender: (s: ChannelSender) => { const u = known.get([s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|")); return u === undefined ? null : { userId: u }; },
    admission: () => ({ allowed: true }),
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
  };
  const coordinator = new ChannelTaskCoordinator({ ...ports, owner: "t" });
  let n = 0; let lastIntake = "";
  const submit = (text: string) => (lastIntake = ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: agent.agentId, agentRevision: registry.getAgent(agent.agentId)!.revision, ingressRobotCode: "robot", text,
  } as SubmitIntakeInput).intakeId);
  const pump = async (done: () => boolean) => { for (let i = 0; i < 400; i += 1) { await coordinator.tick(); if (done()) return; await Bun.sleep(20); } throw new Error("timeout " + JSON.stringify(ledger.getIntake(lastIntake))); };
  const bodyOf = (intakeId: string, dedupe: string): string => {
    for (let more = true; more;) {
      const batch = ledger.claimDeliveries("test", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 100 });
      more = batch.length > 0;
      for (const d of batch) { seen.set(`${d.intakeId}|${d.dedupeKey}`, d.text); ledger.settleDelivery("test", d.deliveryId, { status: "sent" }); }
    }
    const hit = seen.get(`${intakeId}|${dedupe}`);
    if (hit === undefined) throw new Error("no delivery " + dedupe);
    return hit;
  };
  const seen = new Map<string, string>();
  return { root, paths: ownerPaths, platformPaths: paths, registry, agent, other, service, ledger, manager, submit, pump, bodyOf, dispatches, hold, fetched, invokeAgentSkills };
}

describe("skill install in a DingTalk conversation", () => {
  test("archive install + enable, owner confirms with 「确认 CODE」, the next run sees the skill", async () => {
    const f = await fixture();
    const first = f.submit("请安装 https://skills.example/demo.zip 这个 skill");
    await f.pump(() => f.dispatches.length === 1);
    const port = f.dispatches[0]!.skills!;
    expect(f.dispatches[0]!.agentSkills).toEqual([]);

    // The model calls install (with enable) once; the install itself only stages the package.
    const result = await port.invoke("install", { source: "https://skills.example/demo.zip", enable: true }, ctx("c-install"));
    expect(result).toMatchObject({ status: "awaiting_user_approval", effective: "after_user_approval" });
    expect(f.fetched).toEqual(["https://skills.example/demo.zip"]);
    expect(f.registry.getAgent(f.agent.agentId)!.skills).toEqual([]);

    await f.pump(() => f.ledger.listDeliveries({ intakeId: first }).some(d => d.dedupeKey.startsWith("self:")));
    const hint = f.ledger.listDeliveries({ intakeId: first }).find(d => d.dedupeKey.startsWith("self:"))!;
    expect(hint).toMatchObject({ kind: "approval_needed", targetKind: "direct", audience: "initiator" });
    const text = f.bodyOf(first, hint.dedupeKey);
    const code = /确认 ([A-Z0-9]{6})」/u.exec(text)![1]!;
    expect(text).toContain("安装并启用 skill demo-skill");
    expect(text).toContain(`「取消 ${code}」拒绝`);
    expect(text).toContain("分钟内有效");

    const confirm = f.submit(`确认 ${code}`);
    await f.pump(() => f.ledger.getIntake(confirm)?.state === "settled");
    expect(f.ledger.getIntake(confirm)).toMatchObject({ outcome: "command", reason: "self_confirmed", userId: U1 });
    expect(f.bodyOf(confirm, "mcp_reply")).toContain("下一条消息");
    const updated = f.registry.getAgent(f.agent.agentId)!;
    expect(updated.revision).toBe(f.agent.revision + 1);
    expect(updated.skills.map(s => s.name)).toEqual(["demo-skill"]);

    // The first run finishes; the next message gets a run whose frozen scope has the new skill.
    f.hold.resolve({ status: "completed" });
    const firstTask = f.ledger.getIntake(first)!.requestId!;
    for (let i = 0; i < 200 && (await f.service.channelTaskOutcome(U1, firstTask)).status !== "completed"; i += 1) await Bun.sleep(20);
    expect((await f.service.channelTaskOutcome(U1, firstTask)).status).toBe("completed");
    const second = f.submit("现在用它");
    await f.pump(() => f.dispatches.length === 2);
    expect(f.dispatches[1]!.agentSkills).toEqual(["demo-skill"]);
    expect(f.ledger.getIntake(second)!.outcome).toBe("task");
    f.hold.resolve({ status: "completed" });
  }, 60_000);

  test("取消 CODE leaves the Agent unchanged", async () => {
    const f = await fixture();
    const first = f.submit("install");
    await f.pump(() => f.dispatches.length === 1);
    await f.dispatches[0]!.skills!.invoke("install", { source: "https://skills.example/demo.zip", enable: true }, ctx("c1"));
    await f.pump(() => f.ledger.listDeliveries({ intakeId: first }).some(d => d.dedupeKey.startsWith("self:")));
    const code = /取消 ([A-Z0-9]{6})」/u.exec(f.bodyOf(first, f.ledger.listDeliveries({ intakeId: first }).find(d => d.dedupeKey.startsWith("self:"))!.dedupeKey))![1]!;
    const cancel = f.submit(`取消 ${code}`);
    await f.pump(() => f.ledger.getIntake(cancel)?.state === "settled");
    expect(f.ledger.getIntake(cancel)).toMatchObject({ reason: "self_cancelled" });
    expect(f.registry.getAgent(f.agent.agentId)!.skills).toEqual([]);
    f.hold.resolve({ status: "completed" });
  }, 60_000);

  test("sources: own agent-homes path installs; another Agent's home and http archives are refused", async () => {
    const f = await fixture();
    const own = join(agentHomePath(f.paths, f.agent.agentId), "mine"); mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "SKILL.md"), "---\nname: mine\ndescription: mine\n---\nBody\n");
    const theirs = join(agentHomePath(f.paths, f.other.agentId), "theirs"); mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, "SKILL.md"), "---\nname: theirs\ndescription: theirs\n---\nBody\n");
    const call = (source: string, id: string) => f.invokeAgentSkills(U1, f.agent.agentId, {
      context: { subject_revision: f.agent.revision, session_id: "personal:11111111-1111-4111-8111-111111111111", run_id: "run-1", call_id: id },
      operation: "install", args: { source },
    });
    const ok = await call(own, "ok");
    expect(ok.status).toBe(200);
    expect((ok.body as { installed: { name: string } }).installed.name).toBe("mine");
    expect((await call(theirs, "bad")).status).toBe(400);
    const http = await call("http://skills.example/demo.zip", "http");
    expect(http).toMatchObject({ status: 400, body: { code: "skill_source_denied" } });
    expect(f.fetched).toEqual([]);
  }, 30_000);
});
