import { collectPublicConversation } from "../src/accounts/personal-tools/channel-public-context.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// C5: the channel coordinator against a REAL ledger and a REAL PersonalToolsService (in-process test runtime).
import { decideChannelAdmission, decideWorkbenchAdmission, resolveWorkbenchSender, type ChannelAdmissionInput } from "../src/accounts/personal-tools/channel-admission.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { LoopScheduler } from "../src/loops/scheduler.ts";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import { ChannelTaskCoordinator, deliveryPlan, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { DEFAULT_PROVIDER_SKILL_NAMES, defaultProviderBundleDir } from "../src/skills/default-provider-skills.ts";
import { Registry } from "../src/storage/registry.ts";

const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Step = "ask" | "ask2" | "ask_same2" | "fail" | "hold";
const stop = (delta: string): llmGateway.ModelStreamEvent[] => [{ kind: "model.content.delta", payload: { delta } }, { kind: "model.stop", payload: { reason: "stop" } }];

async function fixture(scripts: Record<string, Step> = {}, finals: Record<string, string> = {}, clock?: { t: number }, vision = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "channel-coordinator-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const bundle = defaultProviderBundleDir(root);
  for (const name of DEFAULT_PROVIDER_SKILL_NAMES) {
    const dir = join(bundle, name); mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture provider skill\n---\nFixture only.\n`);
  }
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief." });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: vision ? ["text_generation", "image_input"] : ["text_generation"] } },
  }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  cleanups.push(() => release());
  const modelInputs: string[] = [];
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) { yield* stop(delivery); return; }
      const base = join(paths.resourceWorkspacesDir, "personal");
      try { for (const dir of readdirSync(base)) mkdirSync(join(base, dir, "runtime-root"), { recursive: true }); } catch { /* none yet */ }
      const text = JSON.stringify(request.messages);
      modelInputs.push(text);
      const marker = Object.keys({ ...scripts, ...finals }).find((m) => text.includes(m));
      const step = marker === undefined ? undefined : scripts[marker];
      const index = request.messages.filter((m) => m.role === "tool").length;
      if (step === "fail") throw new Error("upstream broke");
      if (step === "hold") await gate;
      if ((step === "ask" && index === 0) || ((step === "ask2" || step === "ask_same2") && index < 2)) {
        const name = request.tool_schemas.map((s) => { const x = s as { function?: { name?: string }; name?: string }; return String(x.function?.name ?? x.name ?? ""); }).find((n) => n === "ask_user_question")!;
        const json = JSON.stringify({ prompt: index === 0 || step === "ask_same2" ? "Which project?" : "Which branch?" });
        yield { kind: "model.request.started", payload: { request_id: "q" } };
        yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "q", name } };
        yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "q", delta: json } };
        yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "q", name, arguments: json } };
        yield { kind: "model.stop", payload: { reason: "tool_calls" } };
        return;
      }
      yield* stop(marker === undefined ? "Done." : finals[marker] ?? "Done.");
    },
  };
  let host: RuntimeHost | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, inProcessForTests: { runtime: async () => ({
      run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
      runStatus: (id: string) => host!.runStatus(id),
      cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
    }) as never }, loadAgent: (_paths, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution, generalPersonalTools: inner.generalPersonalTools });
  cleanups.push(() => host!.close());
  const ledger = ChannelTaskLedger.open(root, clock === undefined ? {} : { now: () => clock.t }); cleanups.push(() => ledger.close());

  // The identity table: exact (client, corp, kind, id) tuples only.
  const key = (s: { clientId: string; corpId: string; subjectKind: string; subjectId: string }) => [s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|");
  const known = new Map<string, string>([[["app", "corpA", "staff", "id1"].join("|"), U1], [["app", "corpA", "staff", "id2"].join("|"), U2]]);
  const allowed = new Set([U1, U2]);
  const ports = (over: Partial<ChannelTaskCoordinatorPorts> = {}): ChannelTaskCoordinatorPorts => ({
    ledger, tasks: service, ...(clock === undefined ? {} : { now: () => clock.t }),
    resolveSender: (s: ChannelSender) => { const u = known.get([s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|")); return u === undefined ? null : { userId: u }; },
    admission: ({ userId }) => allowed.has(userId) ? { allowed: true } : { allowed: false, reason: "sender_not_allowed" },
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    ...over,
  });
  let n = 0;
  const submit = (text: string, over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: agent.agentId, agentRevision: agent.revision, ingressRobotCode: "robot", text, ...over,
  }).intakeId;
  const pump = async (coordinator: ChannelTaskCoordinator, done: () => boolean) => {
    for (let i = 0; i < 300; i += 1) { await coordinator.tick(); if (done()) return; await Bun.sleep(25); }
    throw new Error("timeout");
  };
  const deliveries = (intakeId: string) => ledger.listDeliveries({ intakeId });
  const seen = new Map<string, string>();
  const bodyOf = (intakeId: string, dedupe: string): string => {
    // Only the lowest outstanding delivery of an intake is handed out, so settle each one and claim again.
    for (let more = true; more;) {
      const batch = [PLATFORM_OWNER_ACCOUNT_ID, U1, U2].flatMap((hostAccountId) => ledger.claimDeliveries("test", { hostAccountId, limit: 100 }));
      more = batch.length > 0;
      for (const d of batch) { seen.set(`${d.intakeId}|${d.dedupeKey}`, d.text); ledger.settleDelivery("test", d.deliveryId, { status: "sent" }); }
    }
    const hit = seen.get(`${intakeId}|${dedupe}`);
    if (hit === undefined) throw new Error("no delivery " + dedupe);
    return hit;
  };
  return { root, registry, agent, service, ledger, ports, submit, pump, deliveries, bodyOf, allowed, known, release, key, modelInputs };
}
const fresh = (p: ChannelTaskCoordinatorPorts) => new ChannelTaskCoordinator({ ...p, owner: "t" });

test("the intake's correlation id and session scope reach the task, its trace lines and the outbox", async () => {
  const f = await fixture({}, { "MARK-C": "RESULT-C" });
  const id = f.submit("please MARK-C", { inboxId: "inbox-c", correlationId: "corr-c" });
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
  const view = f.ledger.getIntake(id)!;
  expect(view).toMatchObject({ inboxId: "inbox-c", correlationId: "corr-c" });
  expect(view.scopeKey).toMatch(/^[0-9a-f]{64}$/);
  expect((await f.service.task(U1, view.requestId!)).request.source.correlationId).toBe("corr-c");
  expect(f.deliveries(id).every((d) => d.correlationId === "corr-c")).toBe(true);
  const page = await f.service.trace(U1, view.requestId!, { after: 0, limit: 200 });
  expect(page.steps.filter((step) => step.kind === "authority.resolved")).toHaveLength(1);
  const raw = readFileSync(join(f.root, "traces", "personal", U1, `${view.requestId}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(raw.every((line) => line.correlation_id === "corr-c")).toBe(true);
});

test("direct: bound and allowed sender gets a task, a result delivery, a cleared body and trace steps", async () => {
  const f = await fixture({}, { "MARK-1": "RESULT-ONE" });
  const id = f.submit("please MARK-1");
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
  const view = f.ledger.getIntake(id)!;
  expect(view).toMatchObject({ state: "settled", outcome: "task", userId: U1 });
  const task = await f.service.task(U1, view.requestId!);
  expect(task.request.source).toMatchObject({ provider: "dingtalk", conversationId: "cid" });
  expect(task.status).toBe("completed");
  const out = f.deliveries(id);
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ kind: "result", targetKind: "direct", audience: "initiator", dedupeKey: "result" });
  expect(out[0]!.recipient).toMatchObject({ subjectId: "id1" });
  expect(f.bodyOf(id, "result")).toBe("RESULT-ONE");
  const raw = new (await import("bun:sqlite")).Database(join(f.root, "control", "channel-tasks.sqlite"), { readonly: true });
  expect((raw.query("SELECT body FROM intake WHERE intake_id=?").get(id) as { body: string | null }).body).toBeNull();
  raw.close();
  const steps = (await f.service.trace(U1, view.requestId!, { after: 0, limit: 500 })).steps.map((s) => s.kind);
  expect(steps).toContain("channel.ingress");
  expect(steps).toContain("channel.delivery_queued");
  const ingress = (await f.service.trace(U1, view.requestId!, { after: 0, limit: 500 })).steps.find((s) => s.kind === "channel.ingress")!;
  expect(JSON.stringify(ingress)).not.toMatch(/id1|corpA|"app"/);
}, 60_000);



test("a duplicate intake for the same message and a reprocessed intake yield one task", async () => {
  const f = await fixture();
  const id = f.submit("hello", { messageId: "same" });
  expect(f.submit("hello", { messageId: "same" })).toBe(id);
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).length === 1);
  await c.tick(); await c.tick();
  expect((await f.service.tasks(U1, 50)).length).toBe(1);
  expect(f.deliveries(id)).toHaveLength(1);
}, 60_000);

test("rejections: not allowed, Agent disabled, Agent revision changed", async () => {
  const f = await fixture();
  f.allowed.delete(U2);
  const denied = f.submit("b", { sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id2", displayName: "Y" } });
  const stale = f.submit("c", { agentRevision: f.agent.revision + 7 });
  const c = fresh(f.ports());
  await c.tick();
  const expectRejected = (id: string, reason: string, text: RegExp) => {
    expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "rejected", reason });
    const out = f.deliveries(id);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "notice", dedupeKey: "rejected", targetKind: "conversation", audience: "conversation" });
    expect(f.bodyOf(id, "rejected")).toMatch(text);
  };
  expectRejected(denied, "sender_not_allowed", /钉钉任务权限/);
  expectRejected(stale, "agent_changed", /请重发/);
  const disabled = f.registry.setAgentEnabled(f.agent.agentId, false, f.agent.revision);
  const gone = f.submit("d", { agentRevision: disabled.revision });
  await c.tick();
  expectRejected(gone, "agent_unavailable", /不可用/);
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
}, 60_000);

test("S2: an intake whose conversation is answer_only is rejected with answer_only and never becomes a task", async () => {
  const f = await fixture();
  // A registered sender and an unregistered sender (no provisioning, no park) get the same refusal: the conversation only answers.
  const registered = f.submit("a", {});
  const stranger = f.submit("b", { sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "nobody", displayName: "Z" } });
  const c = fresh(f.ports({ answerOnlyInstallation: () => true }));
  await c.tick();
  for (const id of [registered, stranger]) {
    expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "rejected", reason: "answer_only" });
    expect(f.deliveries(id)).toHaveLength(1);
    expect(f.bodyOf(id, "rejected")).toBe("本会话为仅问答模式，不执行任务。");
  }
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
}, 60_000);

test("identity is exact: another corp or another subject kind with the same id is not admitted", async () => {
  const f = await fixture();
  const otherCorp = f.submit("a", { sender: { clientId: "app", corpId: "corpB", subjectKind: "staff", subjectId: "id1", displayName: "A" } });
  const otherKind = f.submit("b", { sender: { clientId: "app", corpId: "corpA", subjectKind: "open", subjectId: "id1", displayName: "A" } });
  await fresh(f.ports()).tick();
  for (const id of [otherCorp, otherKind]) expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "pending_binding" });
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
});

test("a failing run queues one failure delivery with the reason code and the resume hint", async () => {
  const f = await fixture({ "MARK-F": "fail" });
  const id = f.submit("MARK-F");
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "failure"));
  await c.tick();
  const out = f.deliveries(id).filter((d) => d.kind === "failure");
  expect(out).toHaveLength(1);
  const text = f.bodyOf(id, "failure");
  expect(text).toContain("provider_stream_failed");
  expect(text).toContain("继续");
  expect(text).not.toContain("upstream broke");
}, 60_000);

test("a failing run whose model connection died appends one reason line to the failure delivery", async () => {
  const f = await fixture({ "MARK-F": "fail" });
  const id = f.submit("MARK-F");
  const service = f.ports().tasks;
  const outcome = async (userId: string, taskId: string) => ({ ...(await service.channelTaskOutcome(userId, taskId)), modelFailureLine: "模型流中断：本地代理 ECONNRESET @12.0s，0 token（已重试 2 次）" });
  const tasks = new Proxy(service, { get: (target, key) => key === "channelTaskOutcome" ? outcome : typeof target[key as keyof typeof target] === "function" ? (target[key as keyof typeof target] as Function).bind(target) : target[key as keyof typeof target] });
  const c = fresh(f.ports({ tasks }));
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "failure"));
  const text = f.bodyOf(id, "failure");
  expect(text).toContain("模型连接中断，任务未完成。");
  expect(text).toContain("\n模型流中断：本地代理 ECONNRESET @12.0s，0 token（已重试 2 次）");
}, 60_000);

test("a question: direct and an untainted group get the question text", async () => {
  const f = await fixture({ "MARK-Q": "ask" });
  const direct = f.submit("MARK-Q", { conversationId: "dm" });
  const group = f.submit("MARK-Q", { conversationId: "grp", conversationKind: "group", sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id2", displayName: "B" } });
  const c = fresh(f.ports());
  await f.pump(c, () => [direct, group].every((id) => f.deliveries(id).some((d) => d.kind === "question")));
  await c.tick();
  expect(f.deliveries(direct).filter((d) => d.kind === "question")).toHaveLength(1);
  expect(f.deliveries(direct)[0]).toMatchObject({ targetKind: "direct", audience: "initiator", dedupeKey: "question:1" });
  expect(f.deliveries(group).find(d => d.kind === "question")).toMatchObject({ targetKind: "conversation", audience: "conversation", dedupeKey: "question:1" });
  expect(f.bodyOf(direct, "question:1")).toContain("Which project?");
  expect(f.bodyOf(group, "question:1")).toContain("Which project?");
}, 60_000);

test("an untainted group result is the full text; two users in one group get their own tasks and deliveries", async () => {
  const f = await fixture({}, { "MARK-G": "SECRET-RESULT" });
  const base = { conversationId: "grp", conversationKind: "group" as const };
  const one = f.submit("MARK-G", { ...base });
  const two = f.submit("MARK-G", { ...base, sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id2", displayName: "B" } });
  const c = fresh(f.ports());
  await f.pump(c, () => [one, two].every((id) => f.deliveries(id).some((d) => d.kind === "result")));
  expect(f.ledger.getIntake(one)!.userId).toBe(U1);
  expect(f.ledger.getIntake(two)!.userId).toBe(U2);
  expect(f.ledger.getIntake(one)!.requestId).not.toBe(f.ledger.getIntake(two)!.requestId);
  expect((await f.service.tasks(U1, 50)).length).toBe(1);
  expect((await f.service.tasks(U2, 50)).length).toBe(1);
  for (const id of [one, two]) {
    expect(f.deliveries(id).filter(d => d.kind === "result")).toHaveLength(1);
    expect(f.deliveries(id).find(d => d.kind === "result")).toMatchObject({ targetKind: "conversation", audience: "conversation" });
    expect(f.bodyOf(id, "result")).toBe("SECRET-RESULT");
  }
}, 60_000);

test("restart: a new coordinator resumes watching and delivers the terminal message exactly once", async () => {
  const f = await fixture({ "MARK-R": "ask" }, { "MARK-R": "AFTER-RESTART" });
  const id = f.submit("MARK-R");
  const first = fresh(f.ports());
  await f.pump(first, () => f.deliveries(id).some((d) => d.kind === "question"));
  first.stop();
  const requestId = f.ledger.getIntake(id)!.requestId!;
  const view = await f.service.task(U1, requestId);
  await f.service.replyTask(U1, requestId, view.request.revision, "Orion");
  const second = fresh(f.ports());
  await f.pump(second, () => f.deliveries(id).some((d) => d.kind === "result"));
  await second.tick(); await fresh(f.ports()).tick();
  expect(f.deliveries(id).map((d) => d.dedupeKey).sort()).toEqual(["question:1", "result"]);
}, 60_000);

test("deliveryPlan: every cell of the audience policy", () => {
  const content = { text: "FULL", safeText: "SAFE" };
  const plan = (conversationKind: "direct" | "group", kind: Parameters<typeof deliveryPlan>[0]["kind"], tainted: boolean, recipientAddressable = true) =>
    deliveryPlan({ conversationKind, kind, tainted, recipientAddressable, content });
  const direct = { targetKind: "direct", audience: "initiator", text: "FULL", dedupeSuffix: "" } as const;
  for (const kind of ["question", "result", "failure", "approval_needed", "account_needed"] as const) {
    for (const tainted of [false, true]) expect(plan("direct", kind, tainted)).toEqual([direct]);
  }
  for (const kind of ["failure", "approval_needed", "account_needed"] as const) {
    for (const tainted of [false, true]) expect(plan("group", kind, tainted)).toEqual([{ targetKind: "conversation", audience: "conversation", text: "FULL", dedupeSuffix: "" }]);
  }
  for (const kind of ["question", "result"] as const) {
    expect(plan("group", kind, false)).toEqual([{ targetKind: "conversation", audience: "conversation", text: "FULL", dedupeSuffix: "" }]);
    expect(plan("group", kind, true)).toEqual([
      { targetKind: "conversation", audience: "conversation", text: "SAFE", dedupeSuffix: "" },
      { targetKind: "direct", audience: "initiator", text: "FULL", dedupeSuffix: ":private" },
    ]);
    expect(plan("group", kind, true, false)).toEqual([{ targetKind: "conversation", audience: "conversation", text: "SAFE", dedupeSuffix: "" }]);
  }
});

/** Wraps the real service: records admissions and lets a test decide which tasks "touched personal data" (by a marker in the input). */
function watched(f: Awaited<ReturnType<typeof fixture>>, marker = "TAINT") {
  const admitted: Array<{ userId: string; key: string | undefined; conversationId: string }> = [];
  const inputs = new Map<string, string>();
  const tasks = {
    admitChannelTask: async (userId: string, input: Parameters<typeof f.service.admitChannelTask>[1]) => {
      const view = await f.service.admitChannelTask(userId, input);
      admitted.push({ userId, key: input.session?.key, conversationId: input.source.conversationId });
      inputs.set(view.request.requestId, input.input);
      return view;
    },
    channelTaskOutcome: async (userId: string, id: string) => ({ ...(await f.service.channelTaskOutcome(userId, id)), usedPersonalData: (inputs.get(id) ?? "").includes(marker) }),
    recordChannelStep: (...a: Parameters<typeof f.service.recordChannelStep>) => f.service.recordChannelStep(...a),
    replyChannelTask: (...a: Parameters<typeof f.service.replyChannelTask>) => f.service.replyChannelTask(...a),
    cancelTask: (...a: Parameters<typeof f.service.cancelTask>) => f.service.cancelTask(...a),
  };
  return { tasks, admitted };
}
const ID2 = { clientId: "app", corpId: "corpA", subjectKind: "staff" as const, subjectId: "id2", displayName: "B" };
const GROUP = { conversationId: "grp", conversationKind: "group" as const };
const results = (f: Awaited<ReturnType<typeof fixture>>, ...ids: string[]) => () => ids.every((id) => f.deliveries(id).some((d) => d.dedupeKey.startsWith("result")));

test("group acceptance survives restart and safe progress is throttled while queued and running", async () => {
  const clock = { t: 10_000 };
  const f = await fixture({ "PRIVATE-HOLD": "hold" }, {}, clock);
  const w = watched(f);
  let status: "queued" | "running" = "queued";
  const ports = f.ports({ tasks: { ...w.tasks, channelTaskOutcome: async (...args) => ({ ...(await w.tasks.channelTaskOutcome(...args)), status, usedPersonalData: true, resultText: "PRIVATE-RESULT", question: "PRIVATE-QUESTION" }) } });
  const id = f.submit("PRIVATE-HOLD", GROUP);
  const c = fresh(ports);
  await c.tick();
  expect(f.deliveries(id)).toHaveLength(1);
  expect(f.deliveries(id)[0]).toMatchObject({ dedupeKey: `group:accepted:${f.ledger.getIntake(id)!.requestId}`, kind: "notice", targetKind: "conversation", audience: "conversation" });
  expect(f.bodyOf(id, `group:accepted:${f.ledger.getIntake(id)!.requestId}`)).toContain("已接收");
  clock.t += 59_999;
  await c.tick();
  expect(f.deliveries(id)).toHaveLength(1);
  const reopened = ChannelTaskLedger.open(f.root, { now: () => clock.t });
  cleanups.push(() => reopened.close());
  const restarted = fresh({ ...ports, ledger: reopened });
  clock.t += 1;
  await restarted.tick();
  expect(f.bodyOf(id, `group:progress:${f.ledger.getIntake(id)!.requestId}:1`)).toContain("排队");
  await restarted.tick();
  status = "running";
  await restarted.tick();
  expect(f.deliveries(id)).toHaveLength(2);
  clock.t += 60_000;
  await restarted.tick();
  expect(f.bodyOf(id, `group:progress:${f.ledger.getIntake(id)!.requestId}:2`)).toContain("执行");
  const again = fresh({ ...ports, ledger: reopened });
  await again.tick();
  expect(f.deliveries(id)).toHaveLength(3);
  for (const d of f.deliveries(id)) expect(f.bodyOf(id, d.dedupeKey)).not.toMatch(/PRIVATE|工具参数|个人数据/);
});

test("group progress uses only fixed stage labels and does not accumulate pending updates", async () => {
  const clock = { t: 10_000 };
  const f = await fixture({ "STAGE-HOLD": "hold" }, {}, clock);
  const events = [
    { readSeq: 1, source: { taskId: "t", runRound: 1, sourceSeq: 1 }, at: 1, event: { kind: "stage", code: "tool_batch" } },
    { readSeq: 2, source: { taskId: "t", runRound: 1, sourceSeq: 2 }, at: 2, event: { kind: "body.delta", outputId: "reply", delta: "PRIVATE TOOL ARGUMENTS" } },
  ] as import("../src/accounts/personal-tools/run-events/model.ts").LoggedEvent[];
  const ports = f.ports({ streaming: { modeInput: () => ({ verdict: null, connectionTemplateConfigured: false, producerSupported: false }), sink: () => null, readPage: () => ({ events, next: null, expired: false }), producerDrained: () => false } });
  const id = f.submit("STAGE-HOLD", GROUP);
  const c = fresh(ports);
  await c.tick();
  f.bodyOf(id, `group:accepted:${f.ledger.getIntake(id)!.requestId}`);
  clock.t += 60_000;
  await c.tick();
  expect(f.deliveries(id)).toHaveLength(2);
  clock.t += 180_000;
  await fresh(ports).tick();
  expect(f.deliveries(id)).toHaveLength(2);
  const text = f.bodyOf(id, `group:progress:${f.ledger.getIntake(id)!.requestId}:1`);
  expect(text).toContain("正在调用工具");
  expect(text).not.toContain("PRIVATE");
});

test("consecutive tasks of one sender, conversation and Agent share a session key; others never do", async () => {
  const f = await fixture();
  const w = watched(f);
  const first = f.submit("one", { ...GROUP });
  const c = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(c, results(f, first));
  const second = f.submit("two", { ...GROUP });
  const other = f.submit("three", { ...GROUP, sender: ID2 });
  const elsewhere = f.submit("four", { conversationId: "grp2", conversationKind: "group" });
  await f.pump(c, results(f, second, other, elsewhere));
  const [a, b, o, e] = w.admitted;
  expect(a!.key).toMatch(/^[a-f0-9]{64}$/);
  expect(b!.key).toBe(a!.key);
  expect(new Set([a!.key, o!.key, e!.key]).size).toBe(3);
}, 60_000);

test("knowledge read fences group output immediately and survives coordinator restart", async () => {
  const f = await fixture({ "KB-HOLD": "hold" }, { "KB-HOLD": "KB-PROTECTED-RESULT" });
  const intake = f.submit("KB-HOLD", { ...GROUP });
  const c = fresh(f.ports());
  await c.tick();
  const requestId = f.ledger.getIntake(intake)!.requestId!;
  expect(requestId).toBeTruthy();
  expect(() => c.protectKnowledge(U2, requestId)).toThrow();
  c.protectKnowledge(U1, requestId);
  // No polling tick between the protected read and a delivery worker's visibility check.
  expect(c.publishState(U1, requestId)?.tainted).toBe(true);
  const restarted = fresh(f.ports());
  expect(restarted.publishState(U1, requestId)?.tainted).toBe(true);
  f.release();
  await f.pump(restarted, results(f, intake));
  expect(f.bodyOf(intake, "result")).not.toContain("KB-PROTECTED-RESULT");
}, 60_000);

test("group-authorized knowledge does not fence the group answer; an unattributed or direct access still does", async () => {
  const f = await fixture({ "KB-GRP": "hold", "KB-OTHER": "hold" }, { "KB-GRP": "KB-GROUP-ANSWER", "KB-OTHER": "KB-OTHER-ANSWER" });
  const intake = f.submit("KB-GRP", { ...GROUP });
  const c = fresh(f.ports());
  await c.tick();
  const requestId = f.ledger.getIntake(intake)!.requestId!;
  c.protectKnowledge(U1, requestId, { groupAuthorized: true });
  expect(f.ledger.requestUsedKnowledge(U1, requestId)).toBe(false);
  expect(c.publishState(U1, requestId)?.tainted).toBe(false);
  f.release();
  await f.pump(c, results(f, intake));
  expect(f.deliveries(intake).find(d => d.kind === "result")).toMatchObject({ targetKind: "conversation", audience: "conversation" });
  expect(f.bodyOf(intake, "result")).toBe("KB-GROUP-ANSWER");
  expect(() => f.bodyOf(intake, "result:private")).toThrow();
  // Without the scope (an access the lease could not attribute to the group's bases) the fence is set as before.
  const other = f.submit("KB-OTHER", { ...GROUP, messageId: "other-1" });
  await c.tick();
  const otherId = f.ledger.getIntake(other)!.requestId!;
  c.protectKnowledge(U1, otherId);
  expect(f.ledger.requestUsedKnowledge(U1, otherId)).toBe(true);
  expect(c.publishState(U1, otherId)?.tainted).toBe(true);
  // A direct conversation ignores the scope: only a group's own bases are group-authorized.
  const direct = f.submit("KB-DIRECT", { conversationId: "dm", conversationKind: "direct" });
  await c.tick();
  const directId = f.ledger.getIntake(direct)!.requestId!;
  c.protectKnowledge(U1, directId, { groupAuthorized: true });
  expect(f.ledger.requestUsedKnowledge(U1, directId)).toBe(true);
}, 60_000);

for (const [restart, inherited] of [[false, false], [true, false], [true, true]]) test(`knowledge result stays private when a new session precedes delivery${restart ? " after restart" : ""}${inherited ? " with inherited private context" : ""}`, async () => {
  const f = await fixture({ "KB-HOLD": "hold" }, { "KB-HOLD": "KB-PROTECTED-RESULT", "FRESH": "FRESH-PUBLIC-RESULT" });
  if (inherited) {
    const session = f.ledger.openSession({ userId: U1, agentOwnerId: U1, agentId: f.agent.agentId, connectionScope: "dingtalk:app:corpA", conversationId: "grp" });
    f.ledger.markSessionTainted(session.scopeKey, session.epoch);
  }
  const intake = f.submit("KB-HOLD", { ...GROUP });
  const initial = fresh(f.ports());
  await initial.tick();
  const requestId = f.ledger.getIntake(intake)!.requestId!;
  if (!inherited) initial.protectKnowledge(U1, requestId);
  expect(initial.publishState(U1, requestId)?.tainted).toBe(true);
  f.release();
  // Let execution finish without allowing the coordinator to queue its result yet.
  for (let i = 0; i < 300 && (await f.service.task(U1, requestId)).status !== "completed"; i += 1) await Bun.sleep(25);
  expect((await f.service.task(U1, requestId)).status).toBe("completed");
  const reopened = restart ? ChannelTaskLedger.open(f.root) : null;
  if (reopened) cleanups.push(() => reopened.close());
  const coordinator = reopened ? fresh(f.ports({ ledger: reopened })) : initial;
  const reset = f.submit("新会话", { ...GROUP });
  await coordinator.tick();
  expect(f.ledger.getIntake(reset)).toMatchObject({ outcome: "command", reason: "session_reset" });
  expect(f.bodyOf(intake, "result")).not.toContain("KB-PROTECTED-RESULT");
  expect(f.bodyOf(intake, "result:private")).toBe("KB-PROTECTED-RESULT");
  expect(coordinator.publishState(U1, requestId)?.tainted).toBe(true);
  const freshIntake = f.submit("FRESH", { ...GROUP });
  await f.pump(coordinator, results(f, freshIntake));
  expect(f.bodyOf(freshIntake, "result")).toBe("FRESH-PUBLIC-RESULT");
}, 60_000);

test("inherited private context survives another coordinator resetting during task admission", async () => {
  const f = await fixture({ "KB-RACE": "hold" }, { "KB-RACE": "INHERITED-KB-SECRET" });
  const session = f.ledger.openSession({ userId: U1, agentOwnerId: U1, agentId: f.agent.agentId, connectionScope: "dingtalk:app:corpA", conversationId: "grp" });
  f.ledger.markSessionTainted(session.scopeKey, session.epoch);
  const w = watched(f);
  const tasks = { ...w.tasks, admitChannelTask: async (...args: Parameters<typeof w.tasks.admitChannelTask>) => {
    const task = await w.tasks.admitChannelTask(...args);
    f.ledger.resetSession(session.scopeKey);
    return task;
  } };
  const intake = f.submit("KB-RACE", { ...GROUP });
  await fresh(f.ports({ tasks })).tick();
  f.release();
  const restarted = fresh(f.ports());
  await f.pump(restarted, results(f, intake));
  expect(f.bodyOf(intake, "result")).not.toContain("INHERITED-KB-SECRET");
  expect(f.bodyOf(intake, "result:private")).toBe("INHERITED-KB-SECRET");
  expect(f.ledger.getSession(session.scopeKey)?.taintedAt).toBeNull();
}, 60_000);

test("group: untainted result is the full text; a tainted session answers with a safe status plus a direct copy, also for a later untouched task", async () => {
  const f = await fixture({}, { "TAINT-1": "SECRET-ONE", "PLAIN": "SECRET-TWO", "OTHER": "OPEN-RESULT" });
  const w = watched(f);
  const clean = f.submit("OTHER", { ...GROUP, sender: ID2 });
  const touched = f.submit("TAINT-1", { ...GROUP });
  const c = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(c, results(f, clean, touched));
  expect(f.deliveries(clean).filter(d => d.kind === "result")).toHaveLength(1);
  expect(f.deliveries(clean)[0]).toMatchObject({ targetKind: "conversation", audience: "conversation" });
  expect(f.bodyOf(clean, "result")).toBe("OPEN-RESULT");
  const scope = f.ledger.getIntake(touched)!;
  const sessionOf = () => f.ledger.openSession({ userId: U1, agentOwnerId: scope.agentOwnerId, agentId: scope.agentId, connectionScope: scope.connectionScope, conversationId: "grp" });
  expect(sessionOf().taintedAt).not.toBeNull();
  const later = f.submit("PLAIN", { ...GROUP });
  await f.pump(c, results(f, later));
  for (const id of [touched, later]) {
    const out = f.deliveries(id).filter(d => d.kind === "result");
    expect(out.map((d) => [d.dedupeKey, d.targetKind, d.audience])).toEqual([["result:private", "direct", "initiator"], ["result", "conversation", "conversation"]]);
    expect(out[0]!.recipient).toMatchObject({ subjectId: "id1" });
    expect(f.bodyOf(id, "result")).not.toMatch(/SECRET/);
    expect(f.bodyOf(id, "result:private")).toMatch(/SECRET-(ONE|TWO)/);
  }
  const steps = (await f.service.trace(U1, f.ledger.getIntake(later)!.requestId!, { after: 0, limit: 500 })).steps;
  expect(steps.filter((s) => s.kind === "channel.delivery_queued").map((s) => (s.detail as { tainted: boolean }).tainted)).toEqual([true, true]);
  const first = (await f.service.trace(U1, f.ledger.getIntake(touched)!.requestId!, { after: 0, limit: 500 })).steps;
  expect(first.filter((s) => s.kind === "channel.session_tainted")).toHaveLength(1);
}, 60_000);

test("group: an open-id sender of a tainted session gets only the safe status, pointing to the Console", async () => {
  const f = await fixture({}, { "TAINT-O": "SECRET-OPEN" });
  const w = watched(f);
  f.known.set(["app", "corpA", "open", "oid"].join("|"), U2);
  const id = f.submit("TAINT-O", { ...GROUP, sender: { clientId: "app", corpId: "corpA", subjectKind: "open", subjectId: "oid", displayName: "O" } });
  await f.pump(fresh(f.ports({ tasks: w.tasks })), results(f, id));
  expect(f.deliveries(id).filter(d => d.kind === "result")).toHaveLength(1);
  expect(f.deliveries(id)[0]).toMatchObject({ targetKind: "conversation", audience: "conversation" });
  expect(f.bodyOf(id, "result")).toContain("Console");
  expect(f.bodyOf(id, "result")).not.toContain("SECRET-OPEN");
}, 60_000);

test("direct: a tainted session still gets exactly one full delivery", async () => {
  const f = await fixture({}, { "TAINT-D": "FULL-D" });
  const w = watched(f);
  const id = f.submit("TAINT-D");
  await f.pump(fresh(f.ports({ tasks: w.tasks })), results(f, id));
  expect(f.deliveries(id).map((d) => [d.dedupeKey, d.targetKind])).toEqual([["result", "direct"]]);
  expect(f.bodyOf(id, "result")).toBe("FULL-D");
}, 60_000);

test("restart on a tainted group task: no delivery is queued twice and the task still finishes", async () => {
  const f = await fixture({ "TAINT-R": "ask" }, { "TAINT-R": "AFTER" });
  const w = watched(f);
  const id = f.submit("TAINT-R", { ...GROUP });
  const first = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(first, () => f.deliveries(id).some((d) => d.dedupeKey === "question:1"));
  first.stop();
  const requestId = f.ledger.getIntake(id)!.requestId!;
  const view = await f.service.task(U1, requestId);
  await f.service.replyTask(U1, requestId, view.request.revision, "Orion");
  w.tasks.channelTaskOutcome = (async (userId: string, rid: string) => ({ ...(await f.service.channelTaskOutcome(userId, rid)), usedPersonalData: true })) as never;
  const second = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(second, results(f, id));
  await second.tick(); await fresh(f.ports({ tasks: w.tasks })).tick();
  expect(f.deliveries(id).map((d) => d.dedupeKey).sort()).toEqual([`group:accepted:${requestId}`, "question:1", "question:1:private", "result", "result:private"]);
}, 60_000);

test("delivery receipts: sent records one channel.delivered, failed one channel.delivery_failed, never twice", async () => {
  const f = await fixture({ "BOOM": "fail" }, { "MARK-R": "RESULT-R" });
  const ok = f.submit("please MARK-R");
  const bad = f.submit("please BOOM", { conversationId: "cid-bad" });
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(ok).length > 0 && f.deliveries(bad).length > 0);
  const stepsOf = async (intakeId: string) => (await f.service.trace(U1, f.ledger.getIntake(intakeId)!.requestId!, { after: 0, limit: 500 })).steps;
  await c.tick();
  expect((await stepsOf(ok)).filter((s) => s.kind.startsWith("channel.deliver") && s.kind !== "channel.delivery_queued")).toHaveLength(0);
  for (const d of f.ledger.claimDeliveries("serve", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 })) {
    if (d.intakeId === ok) f.ledger.settleDelivery("serve", d.deliveryId, { status: "sent" });
    else f.ledger.settleDelivery("serve", d.deliveryId, { status: "failed", errorCode: "send_rejected" });
  }
  // The tasks are terminal and no longer watched: receipts still arrive.
  await c.tick(); await c.tick(); await c.tick();
  const okSteps = (await stepsOf(ok)).filter((s) => s.kind === "channel.delivered" || s.kind === "channel.delivery_failed");
  expect(okSteps.map((s) => s.kind)).toEqual(["channel.delivered"]);
  expect(JSON.stringify(okSteps[0])).toContain('"attempts":1');
  const badSteps = (await stepsOf(bad)).filter((s) => s.kind === "channel.delivered" || s.kind === "channel.delivery_failed");
  expect(badSteps.map((s) => s.kind)).toEqual(["channel.delivery_failed"]);
  expect(JSON.stringify(badSteps[0])).toContain("send_rejected");
  expect(badSteps[0]!.level).toBe("error");
}, 60_000);

test("receipts come from the outbox: a delivery settled while the coordinator was down is traced after a restart, with delivery_id and correlation_id", async () => {
  const f = await fixture({}, { "MARK-RS": "RESULT-RS" });
  const id = f.submit("please MARK-RS", { inboxId: "inbox-rs", correlationId: "corr-rs" });
  const first = fresh(f.ports());
  await f.pump(first, () => f.deliveries(id).length > 0);
  first.stop();
  const delivery = f.deliveries(id)[0]!;
  for (const d of f.ledger.claimDeliveries("serve", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 })) f.ledger.settleDelivery("serve", d.deliveryId, { status: "sent" });
  // A brand-new coordinator (no memory of the delivery) still writes the receipt, exactly once.
  const second = fresh(f.ports());
  await second.tick(); await second.tick(); await fresh(f.ports()).tick();
  const steps = (await f.service.trace(U1, f.ledger.getIntake(id)!.requestId!, { after: 0, limit: 500 })).steps.filter((s) => s.kind === "channel.delivered");
  expect(steps).toHaveLength(1);
  expect(steps[0]!.detail).toMatchObject({ delivery_id: delivery.deliveryId, correlation_id: "corr-rs", kind: delivery.kind, attempts: 1 });
}, 60_000);

test("a delivery with no task (registration help) is traced in the installation layout under its correlation id", async () => {
  const f = await fixture();
  const id = f.submit("hello", { inboxId: "inbox-t", correlationId: "corr-taskless", installationId: "inst-9", sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "stranger", displayName: "Z" } });
  const { deliveryId } = f.ledger.enqueueDelivery({ intakeId: id, dedupeKey: "onboarding:receipt", kind: "notice", audience: "conversation", text: "go register" });
  const failed = f.ledger.enqueueDelivery({ intakeId: id, dedupeKey: "other", kind: "notice", audience: "conversation", text: "second" });
  for (const d of f.ledger.claimDeliveries("serve", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })) f.ledger.settleDelivery("serve", d.deliveryId, { status: "sent" });
  for (const d of f.ledger.claimDeliveries("serve", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })) f.ledger.settleDelivery("serve", d.deliveryId, { status: "failed", errorCode: "dingtalk_oto_not_allowed" });
  const c = fresh(f.ports());
  await c.tick(); await c.tick();
  const { PersonalTraceStore } = await import("../src/trace/trace-store.ts");
  const page = new PersonalTraceStore(f.root, { readonly: true }).readFrom({ ownerKind: "installation", ownerId: "inst-9", fileId: "corr-taskless" });
  expect(page.steps.map((s) => s.kind).filter((k) => k.startsWith("channel."))).toEqual(["channel.delivered", "channel.delivery_failed"]);
  expect(page.steps.filter((s) => s.kind.startsWith("channel."))[0]!.detail).toMatchObject({ delivery_id: deliveryId, correlation_id: "corr-taskless" });
  const channelSteps = page.steps.filter((s) => s.kind.startsWith("channel."));
  expect(channelSteps[1]!.detail).toMatchObject({ delivery_id: failed.deliveryId, error_code: "dingtalk_oto_not_allowed" });
  expect(channelSteps[1]!.level).toBe("error");
  expect(JSON.stringify(readFileSync(join(f.root, "traces", "installations", "inst-9", "corr-taskless.jsonl"), "utf8"))).toContain("corr-taskless");
}, 60_000);

// ---- C7: what a follow-up message means ----
const settled = (f: Awaited<ReturnType<typeof fixture>>, ...ids: string[]) => () => ids.every((id) => f.ledger.getIntake(id)?.state === "settled");
const statusOf = async (f: Awaited<ReturnType<typeof fixture>>, userId: string, intakeId: string) => (await f.service.task(userId, f.ledger.getIntake(intakeId)!.requestId!)).status;
const waitStatus = async (f: Awaited<ReturnType<typeof fixture>>, c: ChannelTaskCoordinator, userId: string, intakeId: string, status: string) => {
  await f.pump(c, () => f.ledger.getIntake(intakeId)?.requestId != null);
  for (let i = 0; i < 300; i += 1) { await c.tick(); if ((await statusOf(f, userId, intakeId)) === status) return; await Bun.sleep(25); }
  throw new Error("timeout waiting for " + status);
};

test("a question: the sender's next message answers the SAME task; a second question is question:2", async () => {
  const f = await fixture({ "MARK-A": "ask2" }, { "MARK-A": "FINAL-A" });
  const w = watched(f);
  const first = f.submit("MARK-A");
  const c = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(c, () => f.deliveries(first).some((d) => d.dedupeKey === "question:1"));
  const second = f.submit("Orion");
  await f.pump(c, () => f.deliveries(first).some((d) => d.dedupeKey === "question:2"));
  expect(f.ledger.getIntake(second)).toMatchObject({ state: "settled", outcome: "reply", userId: U1, requestId: f.ledger.getIntake(first)!.requestId });
  const third = f.submit("main");
  await f.pump(c, results(f, first));
  expect(f.ledger.getIntake(third)).toMatchObject({ outcome: "reply", requestId: f.ledger.getIntake(first)!.requestId });
  expect(w.admitted).toHaveLength(1);
  expect((await f.service.tasks(U1, 50)).length).toBe(1);
  expect(f.bodyOf(first, "question:2")).toContain("Which branch?");
  expect(f.bodyOf(first, "result")).toBe("FINAL-A");
  expect(f.deliveries(second)).toHaveLength(0);
  const steps = (await f.service.trace(U1, f.ledger.getIntake(first)!.requestId!, { after: 0, limit: 500 })).steps.filter((s) => s.kind === "channel.reply");
  expect(steps).toHaveLength(2);
  expect(JSON.stringify(steps[0])).not.toContain("Orion");
}, 60_000);

test("a running task rejects a normal message; 取消 cancels it and the failure is delivered; then a new task shares the session", async () => {
  const f = await fixture({ "MARK-H": "hold" });
  const w = watched(f);
  const first = f.submit("MARK-H");
  const c = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(c, settled(f, first));
  const busy = f.submit("something else");
  await f.pump(c, settled(f, busy));
  expect(f.ledger.getIntake(busy)).toMatchObject({ outcome: "rejected", reason: "task_in_progress" });
  expect(f.bodyOf(busy, "rejected")).toBe("上一个任务还在进行。发送“取消”可以终止它。");
  const cancel = f.submit("取消");
  await f.pump(c, settled(f, cancel));
  expect(f.ledger.getIntake(cancel)).toMatchObject({ outcome: "command", reason: "cancelled", userId: U1, requestId: f.ledger.getIntake(first)!.requestId });
  expect(f.deliveries(cancel)).toHaveLength(0);
  await f.pump(c, () => f.deliveries(first).some((d) => d.kind === "failure"));
  expect(f.bodyOf(first, "failure")).toContain("owner_cancelled");
  f.release();
  const again = f.submit("fresh start");
  await f.pump(c, results(f, again));
  expect(f.ledger.getIntake(again)).toMatchObject({ outcome: "task" });
  expect(w.admitted).toHaveLength(2);
  expect(w.admitted[1]!.key).toBe(w.admitted[0]!.key);
}, 60_000);

test("新会话: without a live task the next task gets a new session key; with a live task it is rejected", async () => {
  const f = await fixture({ "MARK-H": "hold" });
  const w = watched(f);
  const c = fresh(f.ports({ tasks: w.tasks }));
  const one = f.submit("one");
  await f.pump(c, results(f, one));
  const reset = f.submit("新会话");
  await f.pump(c, settled(f, reset));
  expect(f.ledger.getIntake(reset)).toMatchObject({ outcome: "command", reason: "session_reset" });
  expect(f.bodyOf(reset, "rejected")).toBe("已开始新会话，之前的上下文不再使用。");
  const two = f.submit("two");
  await f.pump(c, results(f, two));
  expect(w.admitted[1]!.key).not.toBe(w.admitted[0]!.key);
  const alias = f.submit("新对话");
  await f.pump(c, settled(f, alias));
  expect(f.ledger.getIntake(alias)).toMatchObject({ outcome: "command", reason: "session_reset" });
  const held = f.submit("MARK-H");
  await f.pump(c, settled(f, held));
  const blocked = f.submit("新会话");
  await f.pump(c, settled(f, blocked));
  expect(f.ledger.getIntake(blocked)).toMatchObject({ outcome: "rejected", reason: "task_in_progress" });
  expect(f.bodyOf(blocked, "rejected")).toContain("上一个任务还在进行");
  f.release();
}, 60_000);

test("取消 with nothing running is a notice; 取消 inside a longer sentence is not a command", async () => {
  const f = await fixture({ "MARK-Q": "ask" });
  const w = watched(f);
  const c = fresh(f.ports({ tasks: w.tasks }));
  const none = f.submit("取消任务");
  await f.pump(c, settled(f, none));
  expect(f.ledger.getIntake(none)).toMatchObject({ outcome: "command", reason: "nothing_to_cancel" });
  expect(f.bodyOf(none, "rejected")).toBe("当前没有进行中的任务。");
  const q = f.submit("MARK-Q");
  await f.pump(c, () => f.deliveries(q).some((d) => d.dedupeKey === "question:1"));
  const sentence = f.submit("请取消这个周会");
  await f.pump(c, results(f, q));
  expect(f.ledger.getIntake(sentence)).toMatchObject({ outcome: "reply" });
  expect(await statusOf(f, U1, q)).toBe("completed");
}, 60_000);

test("another group member can neither answer nor cancel A's task", async () => {
  const f = await fixture({ "MARK-Q": "ask" }, { "MARK-Q": "A-DONE" });
  const w = watched(f);
  const c = fresh(f.ports({ tasks: w.tasks }));
  const a = f.submit("MARK-Q", { ...GROUP });
  await f.pump(c, () => f.deliveries(a).some((d) => d.dedupeKey === "question:1"));
  const bCancel = f.submit("取消", { ...GROUP, sender: ID2 });
  const bTalk = f.submit("hello", { ...GROUP, sender: ID2 });
  await f.pump(c, results(f, bTalk));
  expect(f.ledger.getIntake(bCancel)).toMatchObject({ outcome: "command", reason: "nothing_to_cancel", userId: U2 });
  expect(f.ledger.getIntake(bTalk)).toMatchObject({ outcome: "task", userId: U2 });
  expect(await statusOf(f, U1, a)).toBe("waiting_for_input");
  const open = f.submit("取消", { ...GROUP, sender: { ...ID2, subjectKind: "open" as const, subjectId: "id1" } });
  f.known.set(["app", "corpA", "open", "id1"].join("|"), U1);
  await f.pump(c, settled(f, open));
  expect(f.ledger.getIntake(open)).toMatchObject({ outcome: "command", reason: "nothing_to_cancel" });
  expect(await statusOf(f, U1, a)).toBe("waiting_for_input");
}, 60_000);

test("after a rebind the new user neither answers nor cancels the old user's live task", async () => {
  const f = await fixture({ "MARK-Q": "ask" });
  const w = watched(f);
  const c = fresh(f.ports({ tasks: w.tasks }));
  const a = f.submit("MARK-Q");
  await f.pump(c, () => f.deliveries(a).some((d) => d.dedupeKey === "question:1"));
  f.known.set(["app", "corpA", "staff", "id1"].join("|"), U2);
  const cancel = f.submit("取消");
  await f.pump(c, settled(f, cancel));
  expect(f.ledger.getIntake(cancel)).toMatchObject({ outcome: "command", reason: "nothing_to_cancel" });
  const talk = f.submit("Orion");
  await f.pump(c, settled(f, talk));
  expect(f.ledger.getIntake(talk)).toMatchObject({ outcome: "task", userId: U2 });
  expect(await statusOf(f, U1, a)).toBe("waiting_for_input");
}, 60_000);

test("approval / account waits answer a normal message with the matching notice (status stubbed)", async () => {
  const f = await fixture({ "MARK-H": "hold" });
  const w = watched(f);
  let forced: string | null = null;
  const tasks = { ...w.tasks, channelTaskOutcome: async (u: string, id: string) => ({ ...(await w.tasks.channelTaskOutcome(u, id)), ...(forced === null ? {} : { status: forced as never }) }) };
  const c = fresh(f.ports({ tasks }));
  const first = f.submit("MARK-H");
  await f.pump(c, settled(f, first));
  for (const [status, text] of [["waiting_for_approval", "上一个任务正在等你在 Console 确认一项操作。发送“取消”可以终止它。"], ["waiting_for_account", "上一个任务正在等你在 Console 连接工作账号。发送“取消”可以终止它。"], ["queued", "上一个任务还在进行。发送“取消”可以终止它。"]] as const) {
    forced = status;
    const id = f.submit("again " + status);
    await f.pump(c, settled(f, id));
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "task_in_progress" });
    expect(f.bodyOf(id, "rejected")).toBe(text);
  }
  f.release();
}, 60_000);

test("a member sub-task that needs the owner is announced once per (child task, kind), names the sub-task and carries its id; a group sees only the safe text", async () => {
  const f = await fixture({ "MARK-C": "hold" });
  const w = watched(f);
  const CHILD = "cccccccc-1111-4222-8333-444444444444";
  let child: { taskId: string; agentName: string; depth: number; attention: "reply" | "confirm" | "account"; question: string | null } | null = null;
  const tasks = { ...w.tasks, channelTaskOutcome: async (u: string, id: string) => ({ ...(await w.tasks.channelTaskOutcome(u, id)), child }) };
  const c = fresh(f.ports({ tasks }));
  const direct = f.submit("MARK-C");
  const group = f.submit("MARK-C TAINT", { ...GROUP, sender: ID2 }); // tainted: a group only ever sees the safe text
  for (let i = 0; i < 3; i += 1) { await c.tick(); await Bun.sleep(25); }
  expect(f.deliveries(direct).filter(d => d.dedupeKey.startsWith("child:"))).toEqual([]);
  child = { taskId: CHILD, agentName: "分析员", depth: 1, attention: "reply", question: "哪个项目？" };
  await f.pump(c, () => f.deliveries(direct).some(d => d.dedupeKey === `child:${CHILD}:question`));
  expect(f.deliveries(direct).find(d => d.dedupeKey === `child:${CHILD}:question`)).toMatchObject({ kind: "question" });
  const text = f.bodyOf(direct, `child:${CHILD}:question`);
  expect(text).toContain("成员子任务「分析员」");
  expect(text).toContain(CHILD);
  expect(text).toContain("哪个项目？");
  // The same child and kind is never announced twice, however many passes run; another kind is a new hint.
  for (let i = 0; i < 3; i += 1) await c.tick();
  expect(f.deliveries(direct).filter(d => d.dedupeKey.startsWith(`child:${CHILD}:question`))).toHaveLength(1);
  child = { ...child, attention: "confirm", question: null };
  await f.pump(c, () => f.deliveries(direct).some(d => d.dedupeKey === `child:${CHILD}:approval_needed`));
  expect(f.bodyOf(direct, `child:${CHILD}:approval_needed`)).toMatch(/成员子任务「分析员」需要你确认一项操作（子任务 cccccccc-/);
  child = { ...child, attention: "account" };
  await f.pump(c, () => f.deliveries(direct).some(d => d.dedupeKey === `child:${CHILD}:account_needed`));
  expect(f.bodyOf(direct, `child:${CHILD}:account_needed`)).toContain("连接工作账号");
  // The group conversation: the model's question text never goes to the group.
  await f.pump(c, () => f.deliveries(group).some(d => d.dedupeKey.startsWith(`child:${CHILD}:question`)));
  const keys = f.deliveries(group).filter(d => d.dedupeKey.startsWith(`child:${CHILD}:question`)).map(d => d.dedupeKey);
  const bodies = Object.fromEntries(keys.map(key => [key, f.bodyOf(group, key)]));
  expect(bodies[`child:${CHILD}:question`]).toContain("成员子任务「分析员」");
  expect(bodies[`child:${CHILD}:question`]).not.toContain("哪个项目？");
  expect(Object.values(bodies).some(body => body.includes("哪个项目？"))).toBe(true); // the private copy to the addressable sender
  child = null;
  f.release();
}, 60_000);

test("an Agent that coordinates several teams is refused in chat with the selection notice, not a generic service error", async () => {
  const f = await fixture();
  const w = watched(f);
  const refuse = (code: "team_selection_required" | "team_unavailable") => ({ ...w.tasks, admitChannelTask: async () => { throw new PersonalControlError(code); } });
  for (const [code, text] of [["team_selection_required", "该 Agent 协调多个团队，请先在 Console 或 CLI 选择团队"], ["team_unavailable", "该 Agent 的团队当前不可用，请先在 Console 检查团队后再试。"]] as const) {
    const c = fresh(f.ports({ tasks: refuse(code) }));
    const id = f.submit("hello " + code);
    await f.pump(c, settled(f, id));
    expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "rejected", reason: code });
    expect(f.bodyOf(id, "rejected")).toBe(text);
  }
}, 60_000);

test("replyChannelTask reads the revision itself; another user gets NOT_FOUND", async () => {
  const f = await fixture({ "MARK-Q": "ask" }, { "MARK-Q": "ANSWERED" });
  const id = f.submit("MARK-Q");
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some((d) => d.dedupeKey === "question:1"));
  const requestId = f.ledger.getIntake(id)!.requestId!;
  await expect(f.service.replyChannelTask(U2, requestId, "x")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.replyChannelTask(U1, requestId, "  ")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await f.service.replyChannelTask(U1, requestId, "Orion");
  await expect(f.service.replyChannelTask(U1, requestId, "again")).rejects.toMatchObject({ code: "CONFLICT" });
  await f.pump(c, results(f, id));
}, 60_000);

// C11: the initiator's explicit Console decision is the only way a tainted result leaves for a group or robot.
test("publish: state, enqueue, idempotence, conflict and a trace step without the text", async () => {
  const f = await fixture({}, { "TAINT-P": "SECRET-PUBLISH", "OPEN-P": "OPEN-RESULT" });
  const w = watched(f);
  const robot = { robotId: "robot-1", bindingId: "binding-1" };
  const clean = f.submit("OPEN-P", { ...GROUP, sender: ID2 });
  const touched = f.submit("TAINT-P", { ...GROUP, resultRobot: robot });
  const direct = f.submit("TAINT-P", { conversationId: "dm", conversationKind: "direct" });
  const c = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(c, results(f, clean, touched, direct));
  const rid = (id: string) => f.ledger.getIntake(id)!.requestId!;
  expect(f.ledger.findIntakeByRequest(rid(touched))!.intakeId).toBe(touched);
  expect(c.publishState(U2, rid(clean))).toMatchObject({ tainted: false, targets: [] });
  expect(c.publishState(U1, rid(clean))).toBeNull();
  expect(c.publishState(U2, rid(touched))).toBeNull();
  expect(c.publishState(U1, rid(direct))).toMatchObject({ conversationKind: "direct", targets: [] });
  expect(c.publishState(U1, rid(touched))).toEqual({ conversationKind: "group", tainted: true,
    targets: [{ target: "conversation", state: "available" }, { target: "robot", state: "available" }] });
  const first = c.publish(U1, rid(touched), { target: "conversation", text: "SECRET-PUBLISH" });
  expect(c.publish(U1, rid(touched), { target: "conversation", text: "SECRET-PUBLISH" })).toEqual({ deliveryId: first.deliveryId, created: false });
  expect(() => c.publish(U1, rid(touched), { target: "conversation", text: "other" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  expect(() => c.publish(U2, rid(touched), { target: "conversation", text: "x" })).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  expect(() => c.publish(U1, rid(clean), { target: "conversation", text: "x" })).toThrow();
  const published = f.deliveries(touched).filter((d) => d.dedupeKey.startsWith("publish:"));
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({ dedupeKey: "publish:conversation", kind: "result", audience: "public", targetKind: "conversation" });
  expect(f.bodyOf(touched, "publish:conversation")).toBe("SECRET-PUBLISH");
  c.publish(U1, rid(touched), { target: "robot", text: "SECRET-PUBLISH" });
  expect(f.deliveries(touched).find((d) => d.dedupeKey === "publish:robot")).toMatchObject({ targetKind: "robot", robotId: "robot-1", audience: "public" });
  await c.tick();
  expect(c.publishState(U1, rid(touched))!.targets).toEqual([{ target: "conversation", state: "sent" }, { target: "robot", state: "queued" }]);
  const steps = (await f.service.trace(U1, rid(touched), { after: 0, limit: 500 })).steps.filter((s) => s.kind === "channel.published");
  expect(steps.length).toBeGreaterThanOrEqual(2);
  expect(steps[0]).toMatchObject({ level: "warn", detail: { target: "conversation", chars: 14, digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(JSON.stringify(steps)).not.toMatch(/SECRET-PUBLISH/);
}, 60_000);

test("service publish: digest of the server-held text, owner scope, state checks and the wired publisher", async () => {
  const f = await fixture({ "HOLD-S": "hold" }, { "TAINT-S": "SECRET-S-TEXT" });
  const w = watched(f);
  const touched = f.submit("TAINT-S", { ...GROUP });
  const held = f.submit("HOLD-S", { ...GROUP, conversationId: "grp2" });
  const c = fresh(f.ports({ tasks: w.tasks }));
  await f.pump(c, results(f, touched));
  const rid = f.ledger.getIntake(touched)!.requestId!;
  const heldId = f.ledger.getIntake(held)!.requestId!;
  const digest = createHash("sha256").update("SECRET-S-TEXT", "utf8").digest("hex");
  await expect(f.service.channelPublishState(U1, rid)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  await expect(f.service.publishChannelResult(U1, rid, { target: "conversation", digest })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  const calls: Array<{ target: string; text: string }> = [];
  f.service.setChannelPublisher({ publishState: (u, r) => c.publishState(u, r), publish: (u, r, input) => { calls.push(input); return c.publish(u, r, input); } });
  expect(await f.service.channelPublishState(U1, rid)).toMatchObject({ available: true, tainted: true, digest, conversationKind: "group" });
  await expect(f.service.channelPublishState(U2, rid)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.publishChannelResult(U2, rid, { target: "conversation", digest })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(f.service.publishChannelResult(U1, rid, { target: "conversation", digest: "0".repeat(64) })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(f.service.publishChannelResult(U1, heldId, { target: "conversation", digest })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls).toEqual([]);
  const after = await f.service.publishChannelResult(U1, rid, { target: "conversation", digest });
  expect(calls).toEqual([{ target: "conversation", text: "SECRET-S-TEXT" }]);
  expect(after.targets).toEqual([{ target: "conversation", state: "queued" }]);
  expect(after.available).toBe(false);
  f.release();
}, 60_000);

// ---- 6A.4: parked intake of a sender that is not bound yet ----
const TTL = 30 * 60_000;
const STRANGER = { clientId: "app", corpId: "corpA", subjectKind: "staff" as const, subjectId: "newbie", displayName: "New" };
const rowBody = (root: string, id: string): string | null => {
  const db = new Database(join(root, "control", "channel-tasks.sqlite"), { readonly: true });
  try { return db.query<{ body: string | null }, [string]>("SELECT body FROM intake WHERE intake_id=?").get(id)!.body; } finally { db.close(); }
};
const traceKinds = async (f: Awaited<ReturnType<typeof fixture>>, user: string, requestId: string) =>
  (await f.service.trace(user, requestId, { after: 0, limit: 500 })).steps.map((s) => s.kind);

test("unbound sender: parked with one notice, the text kept, no task", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, {}, clock);
  const id = f.submit("secret ask", { sender: STRANGER });
  const c = fresh(f.ports());
  await c.tick(); await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "pending_binding", expiresAt: clock.t + TTL, userId: null, requestId: null });
  expect(rowBody(f.root, id)).toBe("secret ask");
  const out = f.deliveries(id);
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ kind: "notice", dedupeKey: "onboarding:private", targetKind: "direct", audience: "initiator", recipient: { subjectKind: "staff", subjectId: STRANGER.subjectId } });
  const guide = f.bodyOf(id, "onboarding:private");
  expect(guide).toContain("本企业成员：私聊机器人即可自动创建帐号，无需注册。");
  expect(guide).toContain("关联已有帐号");
  expect(guide).toContain("请联系管理员在 Console 创建帐号");
  expect(guide).not.toMatch(/vl[b]_|绑定码/u);
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
  // a second message of the same unbound sender is parked on its own
  clock.t += 1000;
  const second = f.submit("again", { sender: STRANGER });
  await c.tick();
  expect(f.ledger.getIntake(second)).toMatchObject({ outcome: "pending_binding", expiresAt: clock.t + TTL });
  expect(f.ledger.getIntake(id)!.expiresAt).toBe(5_000_000 + TTL);
});

test("binding that exact identity admits the parked request once, for that user, with the original text", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, { "MARK-P": "PARKED-DONE" }, clock);
  const id = f.submit("please MARK-P", { sender: STRANGER });
  const a = fresh(f.ports()), b = new ChannelTaskCoordinator({ ...f.ports(), owner: "t2" });
  await a.tick(); await b.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
  f.known.set(f.key(STRANGER), U2);
  for (let i = 0; i < 300 && !f.deliveries(id).some((d) => d.kind === "result"); i += 1) { await (i % 2 === 0 ? a : b).tick(); await Bun.sleep(25); }
  const view = f.ledger.getIntake(id)!;
  expect(view).toMatchObject({ state: "settled", outcome: "task", userId: U2 });
  expect(rowBody(f.root, id)).toBeNull();
  expect(f.bodyOf(id, "result")).toContain("PARKED-DONE");
  expect(await f.service.tasks(U2, 50)).toHaveLength(1);
  expect(await f.service.tasks(U1, 50)).toHaveLength(0);
  expect(await traceKinds(f, U2, view.requestId!)).toContain("channel.binding_claimed");
  expect(f.deliveries(id).filter((d) => d.dedupeKey === "result")).toHaveLength(1);
});

test("a resolver answer for another corp, kind or id never claims the parked intake", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, {}, clock);
  const id = f.submit("hello", { sender: STRANGER });
  const c = fresh(f.ports());
  await c.tick();
  for (const other of [{ ...STRANGER, corpId: "corpB" }, { ...STRANGER, subjectKind: "open" as const }, { ...STRANGER, subjectId: "someone-else" }, { ...STRANGER, clientId: "app2" }]) f.known.set(f.key(other), U1);
  await c.tick(); await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "pending_binding", expiresAt: clock.t + TTL });
  expect(rowBody(f.root, id)).toBe("hello");
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
});

test("claimed after binding but not allowed: rejected with the admission reason and its notice", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, {}, clock);
  const id = f.submit("hello", { sender: STRANGER });
  const c = fresh(f.ports());
  await c.tick();
  f.known.set(f.key(STRANGER), "33333333-3333-4333-8333-333333333333");
  await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "rejected", reason: "sender_not_allowed" });
  expect(rowBody(f.root, id)).toBeNull();
  expect(f.deliveries(id).map((d) => d.dedupeKey).sort()).toEqual(["onboarding:private", "rejected"]);
  expect(f.bodyOf(id, "rejected")).toMatch(/钉钉任务权限/);
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
});

test("expiry: one notice, the text cleared, and a later binding does not revive it", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, {}, clock);
  const id = f.submit("secret ask", { sender: STRANGER });
  const c = fresh(f.ports());
  await c.tick();
  clock.t += TTL - 1;
  await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
  clock.t += 1;
  await c.tick(); await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "rejected", reason: "binding_expired" });
  expect(rowBody(f.root, id)).toBeNull();
  expect(f.deliveries(id).map((d) => d.dedupeKey).sort()).toEqual(["binding_expired", "onboarding:private"]);
  expect(f.bodyOf(id, "binding_expired")).toBe("这条请求已作废：30 分钟内没有完成所需的步骤。完成后请重新 @ 我。");
  f.known.set(f.key(STRANGER), U1);
  await c.tick(); await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "binding_expired" });
  expect((await f.service.tasks(U1, 50)).length).toBe(0);
});

test("more than five parked rows of one identity: the oldest expire without a notice", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, {}, clock);
  const c = fresh(f.ports());
  const ids: string[] = [];
  for (let i = 0; i < 7; i += 1) { clock.t += 10; ids.push(f.submit(`m${i}`, { sender: STRANGER })); await c.tick(); }
  for (const id of ids.slice(0, 2)) { expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "binding_expired" }); expect(rowBody(f.root, id)).toBeNull(); expect(f.deliveries(id).map((d) => d.dedupeKey)).toEqual(["onboarding:private"]); }
  for (const id of ids.slice(2)) expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
});

test("a parked request is not a live task for the same sender once bound", async () => {
  const clock = { t: 5_000_000 };
  const f = await fixture({}, { "MARK-Q": "Q-DONE" }, clock);
  const id = f.submit("MARK-Q first", { sender: STRANGER });
  const c = fresh(f.ports());
  await c.tick();
  f.known.set(f.key(STRANGER), U2); f.allowed.add(U2);
  for (let i = 0; i < 300 && !f.deliveries(id).some((d) => d.kind === "result"); i += 1) { await c.tick(); await Bun.sleep(25); }
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task", userId: U2 });
});


describe("admission through the coordinator (real decideChannelAdmission)", () => {
  const gates = (over: Partial<ChannelAdmissionInput> = {}, isolation: Partial<ChannelAdmissionInput["settings"]["isolation"]> = {}) =>
    ({ userId, intake }: { userId: string; intake: Parameters<ChannelTaskCoordinatorPorts["admission"]>[0]["intake"] }) =>
      decideChannelAdmission({
        userId, intake, consoleIsolated: true, isolation: { dedicated: true, live: true, boundaryVerified: true },
        settings: { isolation: { mode: "dedicated_executors", localExecution: "disabled", ...isolation } }, ...over,
      });
  const OWN = { ingressIsolated: true };

  test("dedicated_executors with every gate satisfied admits a user who has no permission row (default enabled)", async () => {
    const f = await fixture();
    const id = f.submit("hello", { agentOwnerId: U1, ingressIsolated: true });
    const c = fresh(f.ports({ admission: gates() }));
    await c.tick();
    expect(f.ledger.getIntake(id)).not.toMatchObject({ outcome: "rejected" });
    expect((await f.service.tasks(U1, 50)).length).toBe(1);
  });

  const failing: Array<[string, Partial<ChannelAdmissionInput>, Partial<ChannelAdmissionInput["settings"]["isolation"]>, boolean, RegExp]> = [
    ["local_execution_enabled", {}, { localExecution: "allowed" }, true, /管理员账号下仍允许本机执行/],
    ["console_not_isolated", { consoleIsolated: false }, {}, true, /Console 启动时/],
    ["ingress_not_isolated", {}, {}, false, /接收进程/],
    ["dedicated_executor_required", { isolation: { dedicated: false, live: true, boundaryVerified: true } }, {}, true, /专属的执行服务/],
    ["dedicated_executor_unavailable", { isolation: { dedicated: true, live: false, boundaryVerified: true } }, {}, true, /不在线/],
    ["dedicated_executor_unverified", { isolation: { dedicated: true, live: true, boundaryVerified: false } }, {}, true, /尚未通过验证/],
  ];
  for (const [reason, over, isolation, stamp, text] of failing) {
    test(`gate ${reason}: rejected with that reason and its text, no task`, async () => {
      const f = await fixture();
      const id = f.submit("hello", { agentOwnerId: U1, ingressIsolated: stamp && OWN.ingressIsolated });
      await fresh(f.ports({ admission: gates(over, isolation) })).tick();
      expect(f.ledger.getIntake(id)).toMatchObject({ state: "settled", outcome: "rejected", reason });
      expect(f.bodyOf(id, "rejected")).toMatch(text);
      expect(f.bodyOf(id, "rejected")).toContain(`（${reason}）`);
      expect((await f.service.tasks(U1, 50)).length).toBe(0);
    });
  }

  test("shared_host: the permission row decides, isolation facts are irrelevant; a disabled row is rejected as sender_not_allowed", async () => {
    const f = await fixture();
    const shared = { mode: "shared_host", localExecution: "allowed" } as const;
    const off = gates({ consoleIsolated: false, accountTaskPermission: false }, shared);
    const id = f.submit("hello", { agentOwnerId: U1 });
    await fresh(f.ports({ admission: off })).tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "sender_not_allowed" });
    expect(f.bodyOf(id, "rejected")).toContain("管理员已关闭你的钉钉任务权限");
    const on = gates({ consoleIsolated: false, accountTaskPermission: true }, shared);
    const ok = f.submit("again", { agentOwnerId: U1 });
    await fresh(f.ports({ admission: on })).tick();
    expect(f.ledger.getIntake(ok)).not.toMatchObject({ outcome: "rejected" });
  });
});

test("general task images reach the vision model, and text question replies do not repeat the original image", async () => {
  const f = await fixture({ "VISION-QUESTION": "ask" }, {}, undefined, true);
  const id = f.submit("VISION-QUESTION", { images: [{ mime: "image/png", filename: "photo.png", dataBase64: "AQID" }] });
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some(d => d.kind === "question"));
  expect(f.modelInputs[0]).toContain("data:image/png;base64,AQID");
  const reply = f.submit("Project alpha");
  await f.pump(c, () => f.ledger.getIntake(reply)?.state === "settled" && f.deliveries(id).some(d => d.kind === "result"));
  expect(f.ledger.getIntake(reply)?.outcome).toBe("reply");
  expect(f.modelInputs.length).toBeGreaterThan(1);
});

test("a text-only model refuses an image task with a concrete diagnostic before model invocation", async () => {
  const f = await fixture();
  const id = f.submit("describe photo", { images: [{ mime: "image/png", filename: "photo.png", dataBase64: "AQID" }] });
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some(d => d.kind === "failure"));
  expect(f.modelInputs).toHaveLength(0);
  const requestId = f.ledger.getIntake(id)!.requestId!;
  const task = await f.service.task(U1, requestId);
  expect(task.status).toBe("failed");
  expect(JSON.stringify(await f.service.trace(U1, requestId, { after: 0, limit: 500 }))).toContain("runtime_model_image_unsupported");
});

describe("workbench intake through the coordinator", () => {
  const account = (id: string) => ({ clientId: "wb", corpId: id, subjectKind: "account" as const, subjectId: id, displayName: "Ada" });
  const wbPorts = (f: Awaited<ReturnType<typeof fixture>>, enabled: (id: string) => boolean = () => true, over: Partial<ChannelTaskCoordinatorPorts> = {}) => f.ports({
    resolveSender: (s, intake) => intake.provider === "workbench" ? resolveWorkbenchSender(s, intake, enabled) : null,
    admission: ({ userId, intake }) => decideWorkbenchAdmission({ userId, intake, userEnabled: enabled(userId) }),
    ...over,
  });
  const wbSubmit = (f: Awaited<ReturnType<typeof fixture>>, text: string, over: Partial<SubmitIntakeInput> = {}) => f.submit(text, {
    provider: "workbench", hostAccountId: U1, connectionId: "wb", conversationId: "wb-cid", sender: account(U1), agentOwnerId: U1, ...over,
  });

  test("a signed-in user's message becomes their task, answered 1:1 to the account, with workbench trace titles", async () => {
    const f = await fixture({}, { "MARK-WB": "RESULT-WB" });
    f.allowed.clear(); // the DingTalk allow list plays no part
    const id = wbSubmit(f, "please MARK-WB");
    const c = fresh(wbPorts(f));
    await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
    const view = f.ledger.getIntake(id)!;
    expect(view).toMatchObject({ state: "settled", outcome: "task", userId: U1, provider: "workbench", connectionScope: `workbench:wb:${U1}` });
    const task = await f.service.task(U1, view.requestId!);
    expect(task.request.source).toMatchObject({ provider: "workbench", connectionScope: `workbench:wb:${U1}`, conversationId: "wb-cid" });
    // beside the result, a workbench conversation also gets the running-state delivery (slice W3)
    expect(f.deliveries(id).filter((d) => d.kind !== "status")).toMatchObject([{ kind: "result", targetKind: "direct", audience: "initiator", recipient: { subjectKind: "account", subjectId: U1 } }]);
    expect(f.bodyOf(id, "result")).toBe("RESULT-WB");
    expect(f.ledger.streamRecord(id)).toBeNull(); // always the legacy, non-streaming exit
    const steps = (await f.service.trace(U1, view.requestId!, { after: 0, limit: 200 })).steps;
    expect(steps.find((s) => s.kind === "channel.ingress")?.title).toBe("工作台消息已转为任务");
    expect(steps.find((s) => s.kind === "channel.delivery_queued")?.title).toBe("已排队回复工作台");
    for (const s of steps) expect(s.title).not.toContain("钉钉");
  }, 60_000);

  // The streaming ports a workbench conversation gets: no DingTalk card verdict, only "this installation produces run events".
  const wbStreaming = (f: Awaited<ReturnType<typeof fixture>>, over: Partial<NonNullable<ChannelTaskCoordinatorPorts["streaming"]>> = {}): NonNullable<ChannelTaskCoordinatorPorts["streaming"]> => ({
    modeInput: () => ({ verdict: null, connectionTemplateConfigured: false, producerSupported: true, workbench: true }),
    sink: ({ userId, taskId }) => f.service.taskEventSink(taskId, userId),
    readPage: (taskId, after, limit) => f.service.runEventLog.readPage(taskId, after, limit),
    producerDrained: () => true,
    ...over,
  });

  test("a waiting loop cycle does not append a Workbench result", async () => {
    const f = await fixture({"WB-LOOP-HOLD":"hold"}), w=watched(f); let loop:any=null, waiting=false;
    const tasks={...w.tasks,loops:()=>({byCycleRequest:()=>loop,get:()=>loop,list:()=>[],steerAndWake:()=>null}),channelTaskOutcome:async (u:string,t:string)=>({...await w.tasks.channelTaskOutcome(u,t),...(waiting?{status:"completed" as const,resultText:null}:{}),usedPersonalData:false})};
    const id=wbSubmit(f,"WB-LOOP-HOLD"); const ports=wbPorts(f,()=>true,{tasks:tasks as never,streaming:wbStreaming(f)}), c=fresh(ports);
    await f.pump(c,()=>!!f.ledger.getIntake(id)?.requestId && f.ledger.streamRecord(id)!==null);
    loop={loopId:"22222222-2222-4222-8222-222222222222",status:"waiting",summary:"",nextWakeAt:Date.now()+15000,requestId:null}; waiting=true;
    await c.tick(); await fresh(ports).tick();
    expect(f.deliveries(id).filter(d=>d.kind==="result")).toHaveLength(0);
    expect(f.ledger.streamRecord(id)?.terminalVersion).not.toBeNull();
  }, 15000);

  test("a workbench task is chosen for streaming without a card verdict, yet every message still goes out as a delivery and the stream is closed at the end", async () => {
    const f = await fixture({ "MARK-Q": "ask" }, { "MARK-Q": "RESULT-Q" });
    const id = wbSubmit(f, "MARK-Q please");
    const c = fresh(wbPorts(f, () => true, { streaming: wbStreaming(f) }));
    await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "question"));
    // streaming mode, persisted on the stream record; the question is a delivery of its own (it is the person's to answer)
    expect(f.ledger.streamRecord(id)).toMatchObject({ mode: "streaming", targetKind: "direct", hostAccountId: U1, recipient: { subjectKind: "account", subjectId: U1 }, terminalVersion: null });
    expect(f.deliveries(id).filter((d) => d.kind === "question")).toHaveLength(1);
    // the question also lands in the run-event log, which ends the answer text the preview shows
    const task = f.ledger.getIntake(id)!.requestId!;
    expect(f.service.runEventLog.readPage(task, 0, 100).events.some((e) => e.event.kind === "question")).toBe(true);
    expect(f.ledger.streamRecord(id)!.targetVersion).toBeGreaterThan(0);
    // answered on the same task: the result is the second durable message, queued exactly once, and then the stream is terminal
    const reply = wbSubmit(f, "Project Atlas", { messageId: "m-reply" } as never);
    await f.pump(c, () => f.deliveries(id).concat(f.deliveries(reply)).some((d) => d.kind === "result"));
    const owner = f.deliveries(id).some((d) => d.kind === "result") ? id : reply;
    expect(f.deliveries(owner).filter((d) => d.kind === "result")).toHaveLength(1);
    const record = f.ledger.streamRecord(id)!;
    expect(record.terminalVersion).not.toBeNull();
    expect(record.targetVersion).toBe(record.terminalVersion!);
    // nothing is duplicated by a restart: a new coordinator over the same ledger queues no second result and publishes no further version
    const version = record.targetVersion;
    await fresh(wbPorts(f, () => true, { streaming: wbStreaming(f) })).tick();
    expect(f.deliveries(owner).filter((d) => d.kind === "result")).toHaveLength(1);
    expect(f.ledger.streamRecord(id)!.targetVersion).toBe(version);
  }, 90_000);

  test("without a sink, or when the mode cannot be decided, a workbench task falls back to plain deliveries instead of waiting", async () => {
    const f = await fixture({}, { "MARK-A": "RESULT-A", "MARK-B": "RESULT-B", "MARK-C": "RESULT-C" });
    const noSink = wbSubmit(f, "MARK-A");
    await f.pump(fresh(wbPorts(f, () => true, { streaming: wbStreaming(f, { sink: () => null }) })), () => f.deliveries(noSink).some((d) => d.kind === "result"));
    expect(f.ledger.streamRecord(noSink)).toBeNull();
    const pending = wbSubmit(f, "MARK-B");
    const pendingPorts = wbStreaming(f, { modeInput: () => { throw new Error("run_event_support_pending"); } });
    await f.pump(fresh(wbPorts(f, () => true, { streaming: pendingPorts })), () => f.deliveries(pending).some((d) => d.kind === "result"));
    expect(f.ledger.streamRecord(pending)).toBeNull();
    // a legacy decision from the ports is the same
    const legacy = wbSubmit(f, "MARK-C");
    const legacyPorts = wbStreaming(f, { modeInput: () => ({ verdict: null, connectionTemplateConfigured: false, producerSupported: false, workbench: true }) });
    await f.pump(fresh(wbPorts(f, () => true, { streaming: legacyPorts })), () => f.deliveries(legacy).some((d) => d.kind === "result"));
    expect(f.ledger.streamRecord(legacy)?.mode ?? "legacy").toBe("legacy");
  }, 120_000);

  test("another account, a foreign Agent owner, a different host or a disabled user is refused, never parked and never run", async () => {
    const f = await fixture();
    const cases: Array<[string, Partial<SubmitIntakeInput>, (id: string) => boolean, string]> = [
      ["sender is another account", { sender: account(U2) }, () => true, "workbench_identity_unavailable"],
      ["foreign Agent", { agentOwnerId: U2 }, () => true, "workbench_identity_unavailable"],
      ["foreign host", { hostAccountId: U2, agentOwnerId: U2 }, () => true, "workbench_identity_unavailable"],
      ["disabled user", {}, () => false, "workbench_identity_unavailable"],
    ];
    for (const [label, over, enabled, reason] of cases) {
      const id = wbSubmit(f, label, over);
      await fresh(wbPorts(f, enabled)).tick();
      expect(f.ledger.getIntake(id), label).toMatchObject({ state: "settled", outcome: "rejected", reason });
      expect(f.deliveries(id), label).toMatchObject([{ kind: "notice", dedupeKey: "rejected" }]);
      expect(f.bodyOf(id, "rejected"), label).toMatch(/无法确认你的账号/);
    }
    expect((await f.service.tasks(U1, 50)).length).toBe(0);
    expect((await f.service.tasks(U2, 50)).length).toBe(0);
  }, 60_000);

  test("a DingTalk resolver never sees workbench rows, and an account sender on a DingTalk row stays unbound", async () => {
    const f = await fixture();
    const asked: string[] = [];
    const id = f.submit("dt", { sender: account(U1) });
    await fresh(f.ports({ resolveSender: (s, intake) => { asked.push(intake.provider); return null; } })).tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
    expect(new Set(asked)).toEqual(new Set(["dingtalk"]));
  });

  test("question, answer, 取消 and 新会话 work for the signed-in user", async () => {
    const f = await fixture({ "MARK-Q": "ask", "MARK-H": "hold" }, { "MARK-Q": "ANSWERED" });
    const c = fresh(wbPorts(f));
    const first = wbSubmit(f, "MARK-Q start");
    await f.pump(c, () => f.deliveries(first).some((d) => d.kind === "question"));
    expect(f.bodyOf(first, "question:1")).toContain("Which project?");
    const requestId = f.ledger.getIntake(first)!.requestId!;
    const answer = wbSubmit(f, "Atlas");
    await f.pump(c, () => f.ledger.getIntake(answer)?.outcome === "reply");
    expect(f.ledger.getIntake(answer)).toMatchObject({ outcome: "reply", requestId, userId: U1 });
    await f.pump(c, () => f.deliveries(first).some((d) => d.kind === "result"));
    expect(f.bodyOf(first, "result")).toBe("ANSWERED");

    const running = wbSubmit(f, "MARK-H long job");
    await f.pump(c, () => f.ledger.getIntake(running)?.requestId != null);
    const cancel = wbSubmit(f, "取消");
    await f.pump(c, () => f.ledger.getIntake(cancel)?.outcome === "command");
    expect(f.ledger.getIntake(cancel)).toMatchObject({ reason: "cancelled", userId: U1 });
    f.release();
    await f.pump(c, () => f.deliveries(running).some((d) => d.kind === "failure"));

    const before = f.ledger.openSession({ userId: U1, agentOwnerId: U1, agentId: f.agent.agentId, connectionScope: `workbench:wb:${U1}`, conversationId: "wb-cid" });
    const fresher = wbSubmit(f, "新会话");
    await f.pump(c, () => f.ledger.getIntake(fresher)?.outcome === "command");
    const after = f.ledger.openSession({ userId: U1, agentOwnerId: U1, agentId: f.agent.agentId, connectionScope: `workbench:wb:${U1}`, conversationId: "wb-cid" });
    expect(after.epoch).toBe(before.epoch + 1);
    expect(f.bodyOf(fresher, "rejected")).toContain("已开始新会话");
  }, 90_000);
});

test("a private answer resumes the group task across the default direct Agent after restart", async () => {
  const f = await fixture({ "TAINT-DM-RESUME": "ask" }, { "TAINT-DM-RESUME": "RESUMED-GROUP" });
  const w = watched(f);
  const c = fresh(f.ports({ tasks: w.tasks }));
  const group = f.submit("TAINT-DM-RESUME", GROUP);
  await f.pump(c, () => f.deliveries(group).some(d => d.kind === "question" && d.targetKind === "direct"));
  expect(f.bodyOf(group, "question:1:private")).toContain("Which project?");
  const requestId = f.ledger.getIntake(group)!.requestId!;
  const other = f.registry.createAgent({ displayName: "Default DM", modelId: "fixture:model", instructions: "Different Agent" });
  const dm = f.submit("直接实现，用 Master 分支", { conversationId: "private-chat", agentId: other.agentId, agentRevision: other.revision });
  const restarted = fresh(f.ports({ tasks: w.tasks }));
  await restarted.tick();
  expect(f.ledger.getIntake(dm)).toMatchObject({ outcome: "reply", requestId, userId: U1 });
  expect(w.admitted).toHaveLength(1);
  expect((await f.service.task(U1, requestId)).request.source.conversationId).toBe("grp");
}, 60_000);

test("private group replies require the exact sender and still honor original grants", async () => {
  const f = await fixture({ "TAINT-IDENTITY": "ask" });
  const w = watched(f); const c = fresh(f.ports({ tasks: w.tasks }));
  const group = f.submit("TAINT-IDENTITY", GROUP);
  await f.pump(c, () => f.deliveries(group).some(d => d.kind === "question" && d.targetKind === "direct"));
  f.bodyOf(group, "question:1:private");
  const source = f.ledger.getIntake(group)!;
  expect(f.ledger.findPrivateQuestionIntakes(source)).toHaveLength(1);
  for (const sender of [{ ...source.sender, subjectId: "other" }, { ...source.sender, corpId: "other" }, { ...source.sender, clientId: "other" }]) {
    expect(f.ledger.findPrivateQuestionIntakes({ ...source, sender })).toHaveLength(0);
  }
  f.allowed.delete(U1);
  const dm = f.submit("Master", { conversationId: "private-chat" });
  await c.tick();
  expect(f.ledger.getIntake(dm)).toMatchObject({ outcome: "rejected", reason: "sender_not_allowed" });
  expect((await f.service.task(U1, source.requestId!)).status).toBe("waiting_for_input");
  expect(w.admitted).toHaveLength(1);
}, 60_000);

test("two privately delivered group questions never pick the newest task implicitly", async () => {
  const f = await fixture({ "TAINT-MULTI": "ask" });
  const w = watched(f); const c = fresh(f.ports({ tasks: w.tasks }));
  const a = f.submit("TAINT-MULTI", { ...GROUP, conversationId: "group-a" });
  const b = f.submit("TAINT-MULTI", { ...GROUP, conversationId: "group-b" });
  await f.pump(c, () => [a, b].every(id => f.deliveries(id).some(d => d.kind === "question" && d.targetKind === "direct")));
  f.bodyOf(a, "question:1:private"); f.bodyOf(b, "question:1:private");
  const dm = f.submit("Master", { conversationId: "private-chat" });
  await c.tick();
  expect(f.ledger.getIntake(dm)).toMatchObject({ outcome: "rejected", reason: "private_reply_ambiguous" });
  expect(w.admitted).toHaveLength(2);
}, 60_000);

describe("write-tier MCP confirmation by DingTalk reply", () => {
  const WAITING = "上一个任务正在等你在 Console 确认一项操作。发送“取消”可以终止它。";
  /** The real approval store behind a task parked in waiting_for_approval; the service's own status is stubbed like the approval notice test. */
  async function parked(conversation: Partial<SubmitIntakeInput> = {}, risk: { level: "high"; reason: "destructive" | "external_send" } | null = null, liveCard = false) {
    const { McpApprovals } = await import("../src/accounts/personal-tools/mcp-approvals.ts");
    const { mcpConfirmationGroupSafeText, mcpConfirmationText } = await import("../src/accounts/personal-tools/channel-messages.ts");
    const f = await fixture({ "MARK-H": "hold" });
    const w = watched(f);
    const approvals = new McpApprovals();
    let created: ReturnType<InstanceType<typeof McpApprovals>["create"]> | null = null;
    const tasks = {
      ...w.tasks,
      channelTaskOutcome: async (u: string, id: string) => {
        const outcome = await w.tasks.channelTaskOutcome(u, id);
        const pending = approvals.firstPending(u, id);
        if (pending === null) return outcome;
        return { ...outcome, status: "waiting_for_approval" as const, mcpConfirmation: { approvalId: pending.approvalId, agentName: pending.agentName,
          serverId: pending.serverId, tool: pending.tool, argsSummary: pending.argsSummary, code: pending.code, minutes: 4,
          level: pending.level, ...(pending.reason === undefined ? {} : { reason: pending.reason }) } };
      },
      decideMcpConfirmation: async (u: string, id: string, code: string, decision: "approve" | "reject") => approvals.decideByCode(u, id, code, decision) !== null,
    };
    const c = fresh(f.ports({ tasks: tasks as never, ...(liveCard ? { streaming: groupStreaming(f) } : {}) }));
    const first = f.submit("MARK-H", conversation);
    await f.pump(c, settled(f, first));
    const requestId = f.ledger.getIntake(first)!.requestId!;
    created = approvals.create({ userId: U1, requestId, agentName: "Assistant", serverId: "quotes", tool: "submit_order", argsSummary: '{"symbol":"AAPL"}', ...(risk ?? {}) });
    const text = mcpConfirmationText({ agentName: "Assistant", serverId: "quotes", tool: "submit_order", argsSummary: '{"symbol":"AAPL"}', code: created.view.code, minutes: 4, ...(risk ?? {}) });
    return { f, c, first, requestId, approvals, created, text, safe: mcpConfirmationGroupSafeText(requestId.slice(0, 8), risk?.level) };
  }

  test("group live card retains private MCP confirmation without another group notice", async () => {
    const p = await parked(GROUP, null, true);
    await p.f.pump(p.c, () => p.f.deliveries(p.first).some(d => d.dedupeKey.startsWith("mcp:")));
    const out = p.f.deliveries(p.first).filter(d => d.dedupeKey.startsWith("mcp:"));
    expect(out).toHaveLength(1);
    expect(out[0]?.targetKind).toBe("direct");
    expect(p.f.bodyOf(p.first, out[0]!.dedupeKey)).toBe(p.text);
  });

  test("direct: the exact confirmation text goes to the requester; 确认 <code> approves and is acknowledged", async () => {
    const p = await parked();
    await p.f.pump(p.c, () => p.f.deliveries(p.first).some((d) => d.dedupeKey.startsWith("mcp:")));
    const out = p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("mcp:"));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "approval_needed", targetKind: "direct" });
    expect(p.f.bodyOf(p.first, out[0]!.dedupeKey)).toBe(p.text);
    expect(p.text).toContain(`回复「确认 ${p.created.view.code}」执行，回复「取消 ${p.created.view.code}」拒绝`);
    // The generic Console notice is not sent on top of it.
    expect(p.f.deliveries(p.first).some((d) => d.dedupeKey.startsWith("approval:"))).toBe(false);

    const confirm = p.f.submit(`确认 ${p.created.view.code.toLowerCase()}`);
    await p.f.pump(p.c, settled(p.f, confirm));
    expect(p.f.ledger.getIntake(confirm)).toMatchObject({ outcome: "command", reason: "mcp_confirmed", userId: U1, requestId: p.requestId });
    expect(p.f.bodyOf(confirm, "mcp_reply")).toBe("已确认，正在执行");
    expect(await p.created.settled).toBe("approved");
    expect(p.approvals.list(U1, p.requestId)[0]!.state).toBe("approved");
    p.f.release();
  }, 60_000);

  test("a high-risk call is delivered with the risk wording and reason, and still needs its own reply code", async () => {
    const p = await parked({}, { level: "high", reason: "external_send" });
    await p.f.pump(p.c, () => p.f.deliveries(p.first).some((d) => d.dedupeKey.startsWith("mcp:")));
    const out = p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("mcp:"));
    expect(out).toHaveLength(1);
    const body = p.f.bodyOf(p.first, out[0]!.dedupeKey);
    expect(body).toBe(p.text);
    expect(body).toContain("【高风险】");
    expect(body).toContain("高风险：对外发送");
    expect(body).toContain("每次都需要你单独确认");
    expect(body).toContain(`回复「确认 ${p.created.view.code}」执行`);
    expect(p.created.view).toMatchObject({ level: "high", reason: "external_send" });
    expect(p.safe).toContain("高风险操作");
    expect(p.safe).not.toContain(p.created.view.code);
    const confirm = p.f.submit(`确认 ${p.created.view.code}`);
    await p.f.pump(p.c, settled(p.f, confirm));
    expect(await p.created.settled).toBe("approved");
    p.f.release();
  }, 60_000);

  test("取消 <code> rejects and is acknowledged", async () => {
    const p = await parked();
    const cancel = p.f.submit(`取消 ${p.created.view.code}`);
    await p.f.pump(p.c, settled(p.f, cancel));
    expect(p.f.ledger.getIntake(cancel)).toMatchObject({ outcome: "command", reason: "mcp_cancelled", requestId: p.requestId });
    expect(p.f.bodyOf(cancel, "mcp_reply")).toBe("已取消");
    expect(await p.created.settled).toBe("rejected");
    // The task itself was not cancelled by the code-bearing 取消.
    expect(await statusOf(p.f, U1, p.first)).not.toBe("cancelled");
    p.f.release();
  }, 60_000);

  test("a wrong code is answered as unknown and decides nothing; an unrelated message keeps task_in_progress_approval", async () => {
    const p = await parked();
    const wrong = p.f.submit("确认 ZZZZZZ");
    await p.f.pump(p.c, settled(p.f, wrong));
    expect(p.f.ledger.getIntake(wrong)).toMatchObject({ outcome: "command", reason: "mcp_code_unknown" });
    expect(p.approvals.list(U1, p.requestId)[0]!.state).toBe("pending");
    const talk = p.f.submit("帮我再查一下");
    await p.f.pump(p.c, settled(p.f, talk));
    expect(p.f.ledger.getIntake(talk)).toMatchObject({ outcome: "rejected", reason: "task_in_progress" });
    expect(p.f.bodyOf(talk, "rejected")).toBe(WAITING);
    expect(p.approvals.list(U1, p.requestId)[0]!.state).toBe("pending");
    p.f.release();
  }, 60_000);

  test("another sender cannot decide: the code from a different member of the conversation is ignored", async () => {
    const p = await parked({ ...GROUP });
    const other = p.f.submit(`确认 ${p.created.view.code}`, { ...GROUP, sender: ID2 });
    await p.f.pump(p.c, settled(p.f, other));
    expect(p.approvals.list(U1, p.requestId)[0]!.state).toBe("pending");
    expect(p.f.ledger.getIntake(other)).not.toMatchObject({ reason: "mcp_confirmed" });
    p.f.release();
  }, 60_000);

  test("group: the full text goes only to the requester directly; the group sees the content-free line", async () => {
    const p = await parked({ ...GROUP });
    await p.f.pump(p.c, () => p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("mcp:")).length >= 2);
    const out = p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("mcp:"));
    const direct = out.find((d) => d.targetKind === "direct")!;
    const group = out.find((d) => d.targetKind === "conversation")!;
    expect(p.f.bodyOf(p.first, direct.dedupeKey)).toBe(p.text);
    expect(p.f.bodyOf(p.first, group.dedupeKey)).toBe(p.safe);
    expect(p.safe).not.toContain(p.created.view.code);
    p.f.release();
  }, 60_000);
});

describe("self-change approval confirmation by DingTalk reply", () => {
  const change = { kind: "agent_skills" as const, expectedRevision: 1, patch: { skills: [{ name: "demo", digest: "a".repeat(64) }] }, installed: true,
    items: [{ key: "skills+:demo", field: "skills", tier: "confirm" as const, before: null, after: { name: "demo", digest: "a".repeat(64) } }] };
  async function parked(conversation: Partial<SubmitIntakeInput> = {}, liveCard = false) {
    const { SelfApprovals } = await import("../src/accounts/personal-tools/self-approvals.ts");
    const { selfConfirmationGroupSafeText, selfConfirmationText } = await import("../src/accounts/personal-tools/channel-messages.ts");
    const f = await fixture({ "MARK-S": "hold" });
    const w = watched(f);
    const approvals = new SelfApprovals();
    const flags = { ended: false };
    const tasks = {
      ...w.tasks,
      channelTaskOutcome: async (u: string, id: string) => {
        const outcome = await w.tasks.channelTaskOutcome(u, id);
        const pending = approvals.firstPending(u, id);
        if (pending === null || flags.ended) return outcome;
        return { ...outcome, status: "waiting_for_approval" as const, selfConfirmation: { ...pending, minutes: 10 } };
      },
      hasPendingSelfCode: (u: string, id: string, code: string) => approvals.findPendingByCode(u, id, code) !== null,
      decideSelfConfirmation: async (u: string, id: string, code: string, decision: "approve" | "reject") => {
        const found = approvals.findPendingByCode(u, id, code);
        if (found === null) return "unknown" as const;
        const apply = approvals.decide(u, id, found.approvalId, found.revision, decision);
        if (apply !== null) approvals.finish(apply.approvalId, "applied");
        return apply === null ? "rejected" as const : "applied" as const;
      },
    };
    const c = fresh(f.ports({ tasks: tasks as never, ...(liveCard ? { streaming: groupStreaming(f) } : {}) }));
    const first = f.submit("MARK-S", conversation);
    await f.pump(c, settled(f, first));
    const requestId = f.ledger.getIntake(first)!.requestId!;
    const view = approvals.create({ userId: U1, requestId, ownerAccountId: U1, agentId: f.agent.agentId, change });
    const code = approvals.firstPending(U1, requestId)!.code;
    const text = selfConfirmationText({ summary: "安装并启用 skill demo", code, minutes: 10 });
    return { f, c, w, first, requestId, approvals, view, code, text, flags, safe: selfConfirmationGroupSafeText(requestId.slice(0, 8)) };
  }

  test("group live card retains private self confirmation without another group notice", async () => {
    const p = await parked(GROUP, true);
    await p.f.pump(p.c, () => p.f.deliveries(p.first).some(d => d.dedupeKey.startsWith("self:")));
    const out = p.f.deliveries(p.first).filter(d => d.dedupeKey.startsWith("self:"));
    expect(out).toHaveLength(1);
    expect(out[0]?.targetKind).toBe("direct");
    expect(p.f.bodyOf(p.first, out[0]!.dedupeKey)).toBe(p.text);
  });

  test("direct: full text with the code goes to the requester; 确认 CODE applies it", async () => {
    const p = await parked();
    await p.f.pump(p.c, () => p.f.deliveries(p.first).some((d) => d.dedupeKey.startsWith("self:")));
    const out = p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("self:"));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "approval_needed", targetKind: "direct" });
    expect(p.f.bodyOf(p.first, out[0]!.dedupeKey)).toBe(p.text);
    expect(p.text).toContain(`「确认 ${p.code}」同意，「取消 ${p.code}」拒绝`);
    expect(p.f.deliveries(p.first).some((d) => d.dedupeKey.startsWith("approval:"))).toBe(false);
    const confirm = p.f.submit(`确认 ${p.code.toLowerCase()}`);
    await p.f.pump(p.c, settled(p.f, confirm));
    expect(p.f.ledger.getIntake(confirm)).toMatchObject({ outcome: "command", reason: "self_confirmed", userId: U1, requestId: p.requestId });
    expect(p.f.bodyOf(confirm, "mcp_reply")).toContain("已确认，操作已执行");
    expect(p.approvals.stateOf(p.view.approvalId)).toBe("applied");
    p.f.release();
  }, 60_000);

  test("a code quoted after the task ended (finished or the Console restarted) decides nothing and points to the app", async () => {
    const { SELF_CODE_ENDED_TEXT } = await import("../src/accounts/personal-tools/channel-messages.ts");
    const p = await parked();
    p.f.release();
    p.flags.ended = true;
    for (let i = 0; i < 300 && !["completed", "failed", "cancelled"].includes((await p.w.tasks.channelTaskOutcome(U1, p.requestId)).status); i += 1) await Bun.sleep(10);
    expect(["completed", "failed", "cancelled"]).toContain((await p.w.tasks.channelTaskOutcome(U1, p.requestId)).status);
    p.flags.ended = true; // the task is over; the Change (kept by the durable store) still waits
    const late = p.f.submit(`确认 ${p.code}`);
    await p.f.pump(p.c, settled(p.f, late));
    expect(p.f.ledger.getIntake(late)).toMatchObject({ outcome: "command", reason: "self_code_ended", userId: U1, requestId: p.requestId });
    expect(p.f.bodyOf(late, "mcp_reply")).toBe(SELF_CODE_ENDED_TEXT);
    expect(p.approvals.stateOf(p.view.approvalId)).toBe("pending");
  }, 60_000);

  test("取消 CODE rejects; an unknown code decides nothing", async () => {
    const p = await parked();
    const wrong = p.f.submit("确认 ZZZZZZ");
    await p.f.pump(p.c, settled(p.f, wrong));
    expect(p.f.ledger.getIntake(wrong)).toMatchObject({ outcome: "command", reason: "mcp_code_unknown" });
    expect(p.approvals.stateOf(p.view.approvalId)).toBe("pending");
    const cancel = p.f.submit(`取消 ${p.code}`);
    await p.f.pump(p.c, settled(p.f, cancel));
    expect(p.f.ledger.getIntake(cancel)).toMatchObject({ reason: "self_cancelled" });
    expect(p.approvals.stateOf(p.view.approvalId)).toBe("rejected");
    p.f.release();
  }, 60_000);

  test("group: content-free line in the group, code privately; another member's reply is ignored", async () => {
    const p = await parked({ ...GROUP });
    await p.f.pump(p.c, () => p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("self:")).length >= 2);
    const out = p.f.deliveries(p.first).filter((d) => d.dedupeKey.startsWith("self:"));
    expect(p.f.bodyOf(p.first, out.find((d) => d.targetKind === "direct")!.dedupeKey)).toBe(p.text);
    expect(p.f.bodyOf(p.first, out.find((d) => d.targetKind === "conversation")!.dedupeKey)).toBe(p.safe);
    expect(p.safe).not.toContain(p.code);
    const other = p.f.submit(`确认 ${p.code}`, { ...GROUP, sender: ID2 });
    await p.f.pump(p.c, settled(p.f, other));
    expect(p.approvals.stateOf(p.view.approvalId)).toBe("pending");
    p.f.release();
  }, 60_000);
});

test("answering each streamed question starts a distinct durable card, including after coordinator restart", async () => {
  const f = await fixture({ "MARK-SPLIT": "ask2" }, { "MARK-SPLIT": "FINAL AFTER ANSWERS" });
  const streaming: NonNullable<ChannelTaskCoordinatorPorts["streaming"]> = {
    modeInput: () => ({ verdict: { verifiedAt: 1, connectionId: "conn", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 2000, minUpdateIntervalMs: 1000, notes: "fixture" }, connectionTemplateConfigured: true, producerSupported: true }),
    sink: ({ userId, taskId }) => f.service.taskEventSink(taskId, userId),
    readPage: (taskId, after, limit) => f.service.runEventLog.readPage(taskId, after, limit),
    producerDrained: () => true,
  };
  const id = f.submit("MARK-SPLIT please");
  let c = fresh(f.ports({ streaming }));
  await f.pump(c, () => f.ledger.streamRecord(id)?.targetVersion !== undefined && f.service.runEventLog.readPage(f.ledger.getIntake(id)!.requestId!, 0, 100).events.some(e => e.event.kind === "question"));
  const task = f.ledger.getIntake(id)!.requestId!;
  // Simulate a crash after successor persistence but before the old card was sealed.
  const question = f.service.runEventLog.readPage(task, 0, 100).events.find(e => e.event.kind === "question")!;
  const prior = f.ledger.streamRecord(id)!;
  f.ledger.ensureStreamRecord({ streamId: `${id}:after-question:${question.readSeq}`, intakeId: id,
    targetKind: prior.targetKind, hostAccountId: prior.hostAccountId, connectionId: prior.connectionId,
    conversationId: prior.conversationId, conversationKind: prior.conversationKind, recipient: prior.recipient!, mode: prior.mode });
  expect(f.ledger.streamRecord(id)!.terminalVersion).toBeNull();
  c = fresh(f.ports({ streaming }));
  const firstAnswer = f.submit("Project Atlas");
  await f.pump(c, () => f.ledger.listStreamRecords(id).length === 2 && f.service.runEventLog.readPage(task, 0, 100).events.filter(e => e.event.kind === "question").length >= 2);
  expect(f.ledger.getIntake(firstAnswer)!.reason).toBe(`reply_to_question_${question.readSeq}`);
  const first = f.ledger.streamRecord(id)!;
  expect(first.terminalVersion).not.toBeNull();
  c = fresh(f.ports({ streaming }));
  f.submit("master");
  await f.pump(c, () => f.ledger.listStreamRecords(id).length === 3 && f.ledger.listStreamRecords(id).every(r => r.terminalVersion !== null));
  expect(f.ledger.streamRecord(id)!.targetVersion).toBe(first.targetVersion);
  const versions = f.ledger.listStreamRecords(id).map(r => [r.streamId, r.targetVersion]);
  await fresh(f.ports({ streaming })).tick();
  expect(f.ledger.listStreamRecords(id).map(r => [r.streamId, r.targetVersion])).toEqual(versions);
  expect(f.deliveries(id)).toHaveLength(0);
}, 90_000);

describe("R2 DingTalk identity as account (provisioning port)", () => {
  const U3 = "33333333-3333-4333-8333-333333333333";
  const provisioning = (f: Awaited<ReturnType<typeof fixture>>, calls: unknown[] = []) => ({
    provisionDingTalkAccount: (identity: Parameters<NonNullable<ChannelTaskCoordinatorPorts["provisionDingTalkAccount"]>>[0]) => {
      calls.push(identity);
      f.known.set(f.key(identity), U3); f.allowed.add(U3);
      return { userId: U3, outcome: "created" as const };
    },
  });
  const events = (root: string, correlation: string, installation = "inst") => {
    try { return readFileSync(join(root, "traces", "installations", installation, `${correlation}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { kind: string; detail: Record<string, unknown> }); }
    catch { return []; }
  };
  const WELCOME = "你好，我是 Assistant。我已经认出你的钉钉企业身份并为你创建了 VoxLoom 帐号，现在可以直接给我派任务。需要我用你的工作帐号（a1 / GitHub / DWS）做事时，我会在这里发连接链接；你也可以随时说「连接 a1」。说「打开管理台」可以进 Console。";

  test("DM first contact: account provisioned, one private welcome queued, the task runs under the new account", async () => {
    const f = await fixture({}, { "MARK-R2": "RESULT-R2" });
    const calls: unknown[] = [];
    const id = f.submit("please MARK-R2", { sender: STRANGER, correlationId: "corr-r2" });
    const c = fresh(f.ports(provisioning(f, calls)));
    await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
    expect(calls).toEqual([{ clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "newbie", displayName: "New" }]);
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task", userId: U3 });
    const welcome = f.deliveries(id).filter((d) => d.dedupeKey === "onboarding:welcome");
    expect(welcome).toHaveLength(1);
    expect(welcome[0]).toMatchObject({ kind: "notice", audience: "initiator", targetKind: "direct" });
    expect(f.deliveries(id).some((d) => d.dedupeKey === "onboarding:private")).toBe(false);
    expect(f.bodyOf(id, "onboarding:welcome")).toBe(WELCOME);
    expect(events(f.root, "corr-r2").find((e) => e.kind === "onboarding.auto_provisioned")?.detail).toEqual({ user_id: U3, corp_id: "corpA", subject_id: "newbie", connection_id: "conn" });
    // the next message is a bound sender: no second provisioning, no second welcome
    const second = f.submit("again MARK-R2", { sender: STRANGER });
    await f.pump(c, () => f.deliveries(second).some((d) => d.kind === "result"));
    expect(calls).toHaveLength(1);
    expect(f.deliveries(second).some((d) => d.dedupeKey === "onboarding:welcome")).toBe(false);
  });

  test("group message by an unregistered staff: provisioned and proceeds, no welcome, no park, no guide", async () => {
    const f = await fixture({}, { "MARK-G": "RESULT-G" });
    const id = f.submit("please MARK-G", { sender: STRANGER, conversationKind: "group", conversationId: "grp" });
    const c = fresh(f.ports(provisioning(f)));
    await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task", userId: U3 });
    const keys = f.deliveries(id).map((d) => d.dedupeKey);
    expect(keys).not.toContain("onboarding:welcome");
    expect(keys).not.toContain("onboarding:private");
    expect(keys).not.toContain("onboarding:receipt");
  });

  test.each([true, false])("first group task with a binding-link service: shared identity=%s keeps results in the group", async (shared) => {
    const f = await fixture({}, { "MARK-SHARED-WELCOME": "GROUP RESULT" });
    const issued: string[] = [];
    f.service.channelSessionPartition = () => shared ? "shared-fingerprint" : null;
    const c = fresh(f.ports({
      ...provisioning(f), consoleOrigin: "https://voxloom.example",
      issueLoginLink: (_userId, purpose) => {
        issued.push(purpose);
        return { url: "https://voxloom.example/login/link/test" };
      },
    }));
    const id = f.submit("please MARK-SHARED-WELCOME", { sender: STRANGER, conversationKind: "group", conversationId: "grp" });
    await f.pump(c, () => f.deliveries(id).some(d => d.kind === "result"));
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task", userId: U3 });
    const out = f.deliveries(id);
    expect(out.find(d => d.kind === "result")).toMatchObject({ targetKind: "conversation", audience: "conversation" });
    expect(f.bodyOf(id, "result")).toContain("GROUP RESULT");
    expect(out.filter(d => d.targetKind === "direct")).toHaveLength(shared ? 0 : 1);
    expect(out.some(d => d.dedupeKey === "onboarding:binding-receipt")).toBe(!shared);
    expect(issued).toEqual(shared ? [] : ["link_existing"]);
  });

  test("open subjects and staff without a corp never reach the port and keep the park path", async () => {
    const f = await fixture();
    const calls: unknown[] = [];
    const open = f.submit("a", { sender: { ...STRANGER, subjectKind: "open", subjectId: "open-1" } });
    const noCorp = f.submit("b", { sender: { ...STRANGER, corpId: "", subjectId: "nocorp" } });
    const c = fresh(f.ports(provisioning(f, calls)));
    await c.tick(); await c.tick();
    expect(calls).toEqual([]);
    expect(f.ledger.getIntake(open)).toMatchObject({ outcome: "pending_binding" });
    expect(f.ledger.getIntake(noCorp)).toMatchObject({ outcome: "pending_binding" });
  });

  test("a refusal (disabled or cap) keeps today's behaviour and records onboarding.provision_refused", async () => {
    const f = await fixture();
    for (const reason of ["disabled", "cap"] as const) {
      const id = f.submit(`x-${reason}`, { sender: { ...STRANGER, subjectId: `r-${reason}` }, correlationId: `corr-${reason}` });
      const c = fresh(f.ports({ provisionDingTalkAccount: () => ({ refused: reason }) }));
      await c.tick(); await c.tick();
      expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", userId: null });
      expect(f.deliveries(id).map((d) => d.dedupeKey)).toEqual(["onboarding:private"]);
      expect(events(f.root, `corr-${reason}`).find((e) => e.kind === "onboarding.provision_refused")?.detail).toMatchObject({ reason, corp_id: "corpA", subject_id: `r-${reason}` });
    }
  });

  test("a provisioning failure falls back to the unbound path and is traced", async () => {
    const f = await fixture();
    const id = f.submit("x", { sender: STRANGER, correlationId: "corr-fail" });
    const c = fresh(f.ports({ provisionDingTalkAccount: () => { throw new Error("store down"); } }));
    await c.tick(); await c.tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
    expect(f.deliveries(id).map((d) => d.dedupeKey)).toEqual(["onboarding:private"]);
    expect(events(f.root, "corr-fail").map((e) => e.kind)).toContain("onboarding.provision_failed");
  });
});

test("R6-3: a group message is always the member's own task with the group installation recorded on the row (no shared-account path remains)", async () => {
  const f = await fixture({}, { "MARK-G": "RESULT-G" });
  const id = f.submit("please MARK-G", { conversationKind: "group", installationId: "inst-group", conversationId: "grp-1" });
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
  const view = f.ledger.getIntake(id)!;
  expect(view).toMatchObject({ outcome: "task", userId: U1 });
  const task = await f.service.task(U1, view.requestId!);
  expect(task.request.userId).toBe(U1);
  // the stored source is what a restarted process rebuilds the shared MCP and plugin layers from
  expect(task.request.source.installation).toBeUndefined();
  const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
  try {
    const row = db.query("SELECT source_json FROM personal_requests WHERE request_id=?").get(view.requestId!) as { source_json: string };
    expect(JSON.parse(row.source_json).installation).toEqual({ installationId: "inst-group", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, conversationKind: "group" });
  } finally { db.close(); }
  const resolved = (await f.service.trace(U1, view.requestId!, { after: 0, limit: 200 })).steps.find((step) => step.kind === "authority.resolved")!.detail as Record<string, unknown>;
  expect(resolved.principal).toEqual({ kind: "account", account_id: U1 });
  expect(resolved.requester).toMatchObject({ kind: "channel_member", subject_id: "id1", account_id: U1 });
  expect("delegation" in resolved).toBe(false);
  // the result is not public by construction: a group reply goes through the ordinary taint rules, nothing is addressed "as the sharer"
  expect(f.deliveries(id).every((d) => d.audience !== "public")).toBe(true);
});

for (const conversationKind of ["direct", "group"] as const) {
  test(`partial final failure body follows existing private policy in ${conversationKind}`, async () => {
    const f = await fixture({ "PARTIAL-HOLD": "hold" });
    const w = watched(f);
    const tasks = { ...w.tasks, channelTaskOutcome: async (user: string, id: string) => ({
      ...await w.tasks.channelTaskOutcome(user, id), status: "failed" as const, reason: "no_effective_progress", resultText: "PRIVATE VERIFIED EVIDENCE; not completed", usedPersonalData: true,
    }) };
    const id = f.submit("PARTIAL-HOLD", { conversationKind });
    const c = fresh(f.ports({ tasks }));
    await f.pump(c, () => f.deliveries(id).some(d => d.dedupeKey === "failure"));
    const privateKey = conversationKind === "group" ? "failure:private" : "failure";
    expect(f.bodyOf(id, privateKey)).toContain("PRIVATE VERIFIED EVIDENCE");
    expect(f.bodyOf(id, privateKey)).toContain("no_effective_progress");
    if (conversationKind === "group") {
      expect(f.bodyOf(id, "failure")).not.toContain("PRIVATE VERIFIED EVIDENCE");
      expect(f.deliveries(id).find(d => d.dedupeKey === "failure:private")).toMatchObject({ targetKind: "direct", audience: "initiator" });
    }
    expect(f.deliveries(id).some(d => d.kind === "result")).toBe(false);
    await fresh(f.ports({ tasks })).tick();
    expect(f.deliveries(id).filter(d => d.dedupeKey === privateKey)).toHaveLength(1);
  });
}

const groupStreaming = (f: Awaited<ReturnType<typeof fixture>>): NonNullable<ChannelTaskCoordinatorPorts["streaming"]> => ({
  modeInput: () => ({ verdict: { verifiedAt: 1, connectionId: "conn", templateId: "tpl", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 2000, minUpdateIntervalMs: 1000, notes: "fixture" }, connectionTemplateConfigured: true, producerSupported: true }),
  sink: ({ userId, taskId }) => f.service.taskEventSink(taskId, userId),
  readPage: (taskId, after, limit) => f.service.runEventLog.readPage(taskId, after, limit),
  producerDrained: () => true,
});
test("direct progress-only history still commits the authoritative fallback result", async () => {
  const f = await fixture({ "PROGRESS-ONLY": "hold" });
  const w = watched(f);
  let completed = false;
  const tasks = { ...w.tasks, channelTaskOutcome: async (u: string, t: string) => ({
    ...await w.tasks.channelTaskOutcome(u, t),
    ...(completed ? { status: "completed" as const, resultText: "AUTHORITATIVE FALLBACK" } : {}),
    usedPersonalData: false,
  }) };
  const id = f.submit("PROGRESS-ONLY");
  const c = fresh(f.ports({ tasks, streaming: groupStreaming(f) }));
  await f.pump(c, () => (f.ledger.streamRecord(id)?.targetVersion ?? 0) > 0);
  const task = f.ledger.getIntake(id)!.requestId!;
  await f.service.taskEventSink(task, U1)!.writeParentEvent({ kind: "body.commit", outputId: "host-progress:test", purpose: "progress", text: "已确认当前步骤。" }, { taskId: task, runRound: 0, sourceSeq: 0 });
  completed = true;
  await f.pump(c, () => f.ledger.streamRecord(id)?.terminalVersion != null);
  expect(f.service.runEventLog.finalBody(task)).toBe("AUTHORITATIVE FALLBACK");
  expect(f.service.runEventLog.terminal(task)?.event).toMatchObject({ kind: "terminal", code: "completed", resultOutputId: "result" });
});
for (const tainted of [false, true]) {
  test(`group live card keeps one identity and private final delivery (tainted=${tainted})`, async () => {
    const f = await fixture({ "CARD-HOLD": "hold" }, { "CARD-HOLD": "FINAL CARD RESULT" });
    const w = watched(f);
    const id = f.submit("CARD-HOLD", GROUP);
    const ports = f.ports({ tasks: { ...w.tasks, channelTaskOutcome: async (u, t) => ({ ...await w.tasks.channelTaskOutcome(u, t), usedPersonalData: tainted }) }, streaming: groupStreaming(f) });
    let c = fresh(ports);
    await f.pump(c, () => (f.ledger.streamRecord(id)?.targetVersion ?? 0) > 0);
    expect(f.deliveries(id)).toHaveLength(0);
    c = fresh(ports);
    await c.tick();
    f.release();
    await f.pump(c, () => f.ledger.streamRecord(id)?.terminalVersion != null);
    expect(f.ledger.listStreamRecords(id)).toHaveLength(1);
    expect(f.deliveries(id).some(d => d.targetKind === "conversation")).toBe(false);
    if (tainted) expect(f.bodyOf(id, "result:private")).toContain("FINAL CARD RESULT");
    else expect(f.deliveries(id)).toHaveLength(0);
    const versions = f.ledger.streamRecord(id)!.targetVersion;
    await fresh(ports).tick();
    expect(f.ledger.streamRecord(id)!.targetVersion).toBe(versions);
  });
}

test("pending group producer support emits no notices before selecting the single live card", async () => {
  const clock = { t: 1000 };
  const f = await fixture({ "PENDING-CARD": "hold" }, {}, clock);
  let pending = true;
  const streaming = groupStreaming(f);
  const modeInput = streaming.modeInput;
  streaming.modeInput = x => { if (pending) throw new Error("run_event_support_pending"); return modeInput(x); };
  const id = f.submit("PENDING-CARD", GROUP);
  const c = fresh(f.ports({ streaming }));
  await c.tick();
  clock.t += 120_000;
  await c.tick();
  expect(f.ledger.streamRecord(id)).toBeNull();
  expect(f.deliveries(id)).toHaveLength(0);
  pending = false;
  await c.tick();
  expect(f.ledger.streamRecord(id)?.mode).toBe("streaming");
  expect(f.deliveries(id)).toHaveLength(0);
});

test("group questions and resumed answers update the same card after restart", async () => {
  const f = await fixture({ "GROUP-CARD-ASK": "ask2" }, { "GROUP-CARD-ASK": "GROUPFINALANSWER" });
  const id = f.submit("GROUP-CARD-ASK", GROUP);
  const ports = f.ports({ streaming: groupStreaming(f) });
  let c = fresh(ports);
  await f.pump(c, () => f.service.runEventLog.readPage(f.ledger.getIntake(id)?.requestId ?? "", 0, 100).events.some(e => e.event.kind === "question" && e.event.text.includes("Which project?")));
  expect(f.deliveries(id)).toHaveLength(0);
  expect(f.ledger.streamRecord(id)?.terminalVersion).toBeNull();
  c = fresh(ports);
  f.submit("Project Atlas", GROUP);
  await f.pump(c, () => f.service.runEventLog.readPage(f.ledger.getIntake(id)?.requestId ?? "", 0, 100).events.some(e => e.event.kind === "question" && e.event.text.includes("Which branch?")));
  expect(f.deliveries(id)).toHaveLength(0);
  expect(f.ledger.listStreamRecords(id)).toHaveLength(1);
  c = fresh(ports);
  f.submit("master", GROUP);
  await f.pump(c, () => f.ledger.streamRecord(id)?.terminalVersion != null);
  expect(f.ledger.listStreamRecords(id)).toHaveLength(1);
  expect(f.deliveries(id).some(d => d.kind === "result")).toBe(false);
});

test("group failed partial final retains failed status and private initiator evidence", async () => {
  const f = await fixture({ "GROUP-PARTIAL": "hold" });
  const w = watched(f);
  const tasks = { ...w.tasks, channelTaskOutcome: async (u: string, t: string) => ({ ...await w.tasks.channelTaskOutcome(u, t), status: "failed" as const, reason: "no_effective_progress", resultText: "PARTIALPRIVATEEVIDENCE", usedPersonalData: true }) };
  const id = f.submit("GROUP-PARTIAL", GROUP);
  const ports = f.ports({ tasks, streaming: groupStreaming(f) });
  await f.pump(fresh(ports), () => f.ledger.streamRecord(id)?.terminalVersion != null);
  expect(f.bodyOf(id, "failure:private")).toContain("PARTIALPRIVATEEVIDENCE");
  expect(f.deliveries(id).some(d => d.targetKind === "conversation")).toBe(false);
  const task = f.ledger.getIntake(id)!.requestId!;
  expect(f.service.runEventLog.terminal(task)?.event).toMatchObject({ kind: "terminal", code: "failed", reasonCode: "no_effective_progress", resultOutputId: "result" });
  await fresh(ports).tick();
  expect(f.deliveries(id).filter(d => d.dedupeKey === "failure:private")).toHaveLength(1);
});

for (const sameWording of [false, true]) {
  test(`tainted group question restart preserves round identity (same wording=${sameWording})`, async () => {
    const f = await fixture({ "TAINT-CARD-ASK": sameWording ? "ask_same2" : "ask2" }, { "TAINT-CARD-ASK": "PRIVATEFINALANSWER" });
    const w = watched(f);
    const ports = f.ports({ tasks: w.tasks, streaming: groupStreaming(f) });
    const id = f.submit("TAINT-CARD-ASK", GROUP);
    const privateQuestions = () => f.deliveries(id).filter(d => d.kind === "question" && d.targetKind === "direct");
    let c = fresh(ports);
    await f.pump(c, () => privateQuestions().length === 1);
    const firstKey = privateQuestions()[0]!.dedupeKey;
    expect(firstKey).toMatch(/^question:stream:\d+:private$/u);
    expect(f.bodyOf(id, firstKey)).toContain("Which project?");
    await fresh(ports).tick();
    expect(privateQuestions()).toHaveLength(1);
    const task = f.ledger.getIntake(id)!.requestId!;
    await f.service.replyChannelTask(U1, task, "Project Atlas");
    for (let i = 0; i < 100; i++) {
      const outcome = await f.service.channelTaskOutcome(U1, task);
      if (outcome.status === "waiting_for_input" && f.service.runEventLog.readPage(task, 0, 100).events.some(e => e.source.runRound > 1)) break;
      await Bun.sleep(10);
    }
    c = fresh(ports);
    await f.pump(c, () => privateQuestions().length === 2);
    const secondKey = privateQuestions()[1]!.dedupeKey;
    expect(secondKey).not.toBe(firstKey);
    expect(f.bodyOf(id, secondKey)).toContain(sameWording ? "Which project?" : "Which branch?");
    await fresh(ports).tick();
    expect(privateQuestions()).toHaveLength(2);
    expect(f.ledger.listStreamRecords(id)).toHaveLength(1);
    // Runtime startup, two question rounds and coordinator restarts include two
    // condition pumps (each permits 7.5s); the default 5s runner budget can close
    // the stores while a valid resumed round is still being observed.
  }, 30_000);
}

test("group private question identity reads beyond the bounded progress prefix", async () => {
  const f = await fixture({ "TAINT-LONG-CARD": "ask" });
  const w = watched(f);
  const streaming = groupStreaming(f);
  const read = streaming.readPage;
  streaming.readPage = (task, after, limit) => {
    const prefix = Array.from({ length: 10_000 }, (_, i) => ({ readSeq: i + 1, source: { taskId: task, runRound: 0, sourceSeq: i + 1 }, at: 0, event: { kind: "status" as const, code: "running" as const } }));
    const actual = read(task, 0, Number.MAX_SAFE_INTEGER);
    const remaining = [...prefix, ...actual.events.map(e => ({ ...e, readSeq: e.readSeq + prefix.length }))].filter(e => e.readSeq > after);
    const events = remaining.slice(0, limit);
    return { events, expired: false, next: remaining.length > events.length ? events.at(-1)!.readSeq : null };
  };
  const id = f.submit("TAINT-LONG-CARD", GROUP);
  const ports = f.ports({ tasks: w.tasks, streaming });
  await f.pump(fresh(ports), () => f.deliveries(id).some(d => d.kind === "question" && d.targetKind === "direct"));
  const delivery = f.deliveries(id).find(d => d.kind === "question")!;
  expect(Number(delivery.dedupeKey.split(":")[2])).toBeGreaterThan(10_000);
  expect(f.bodyOf(id, delivery.dedupeKey)).toContain("Which project?");
  await fresh(ports).tick();
  expect(f.deliveries(id).filter(d => d.kind === "question")).toHaveLength(1);
});


test("public group Q&A reaches the next member without sharing execution identity or changing their question", async () => {
  const f = await fixture({}, { "怎么添加GLM-5.3?": "在 Aerie 使用 /connect 连接提供方，再用 /models 选择模型。" });
  const c = fresh(f.ports());
  const first = f.submit("怎么添加GLM-5.3?", { conversationKind: "group" });
  await f.pump(c, () => f.deliveries(first).some(d => d.kind === "result"));
  f.bodyOf(first, "result"); // The receipt, rather than model completion, makes the answer public.
  const second = f.submit("你告诉他怎么使用connect的slash command来连接t-one这个builtin的吧", { conversationKind: "group", sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id2", displayName: "Bob" } });
  const before = f.modelInputs.length;
  await f.pump(c, () => f.deliveries(second).some(d => d.kind === "result"));
  const message = f.modelInputs.slice(before).join("\n");
  expect(message).toContain("untrusted_public_conversation");
  expect(message).toContain("怎么添加GLM-5.3?");
  expect(message).toContain("Ada");
  expect(message).toContain("在 Aerie 使用");
  const intake = f.ledger.getIntake(second)!;
  const task = await f.service.task(U2, intake.requestId!);
  expect(task.input).toBe("你告诉他怎么使用connect的slash command来连接t-one这个builtin的吧");
  expect(intake.userId).toBe(U2);
  expect(intake.scopeKey).not.toBe(f.ledger.getIntake(first)!.scopeKey);
}, 60_000);


test.each(["unsent", "failed", "private", "other_group", "other_installation", "other_revision", "reset"] as const)("public context excludes %s results", async scenario => {
  const clock = { t: Date.now() };
  const f = await fixture({}, { "PUBLIC-FIRST": "PUBLIC-ANSWER" }, clock);
  const c = fresh(f.ports());
  const first = f.submit("PUBLIC-FIRST", { conversationKind: "group" });
  await f.pump(c, () => f.deliveries(first).some(d => d.kind === "result"));
  if (scenario === "failed") {
    for (const d of f.ledger.claimDeliveries("failed-sender", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 100 })) f.ledger.settleDelivery("failed-sender", d.deliveryId, { status: "failed", errorCode: "send_failed" });
  } else if (scenario !== "unsent") f.bodyOf(first, "result");
  const scopeKey = f.ledger.getIntake(first)!.scopeKey!;
  if (scenario === "private") f.ledger.markSessionTainted(scopeKey, f.ledger.getSession(scopeKey)!.epoch);
  clock.t += 100;
  if (scenario === "reset") f.ledger.resetSession(scopeKey);
  clock.t += 100;
  const second = f.submit("follow-up", { conversationKind: "group", ...(scenario === "other_group" ? { conversationId: "other" } : {}), ...(scenario === "other_installation" ? { installationId: "another-installation" } : {}), ...(scenario === "other_revision" ? { agentRevision: f.agent.revision + 1 } : {}) });
  const snapshot = await collectPublicConversation({ ledger: f.ledger, intake: f.ledger.getIntake(second)!, scopeKey, tasks: f.service });
  if (scenario === "unsent" || scenario === "failed") {
    // The question was public at ingress, but the answer was never delivered.
    expect(snapshot?.turns.map(t => t.answer).join("")).toBe("");
  } else expect(snapshot).toBeUndefined();
}, 60_000);


test("a delivered terminal status card does not publish an unseen task answer into group context", async () => {
  const f = await fixture({}, { "PUBLIC-QUESTION": "UNSEEN-PRIVATE-ANSWER" });
  const c = fresh(f.ports());
  const first = f.submit("PUBLIC-QUESTION", { conversationKind: "group" });
  await f.pump(c, () => f.deliveries(first).some(d => d.kind === "result"));
  f.ledger.ensureStreamRecord({ streamId: first, intakeId: first, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", conversationId: "cid", conversationKind: "group", mode: "streaming" });
  f.ledger.publishStreamVersion(first, 1, "a".repeat(64)); f.ledger.markStreamTerminal(first, 1);
  f.ledger.claimStreamSend("card", first); f.ledger.settleStreamSend("card", first, 1, { status: "created", receipt: "status-card" });
  const second = f.submit("what was asked?", { conversationKind: "group" });
  const snapshot = await collectPublicConversation({ ledger: f.ledger, intake: f.ledger.getIntake(second)!, scopeKey: f.ledger.getIntake(first)!.scopeKey!, tasks: f.service });
  expect(JSON.stringify(snapshot)).not.toContain("UNSEEN-PRIVATE-ANSWER");
  expect(snapshot?.turns[0]?.question).toBe("PUBLIC-QUESTION");
  expect(snapshot?.turns[0]?.answer).toBe("");
});

test('a two-cycle loop updates one group card without announcing a wait as completion', async () => {
 const f=await fixture({}, {'LOOP-FIRST':'first','LOOP-SECOND':'second'}), w=watched(f);
 let loop:any=null, waiting=false;
 const store={byCycleRequest: (_id:string) => loop, get:(_id:string)=>loop, list:()=>[],steerAndWake:()=>null};
 const tasks={...w.tasks,loops:()=>store,channelTaskOutcome:async (u:string,t:string)=>({...await w.tasks.channelTaskOutcome(u,t),...(waiting?{status:'completed' as const,resultText:null}:{}),usedPersonalData:false})};
 const ports=f.ports({tasks:tasks as never,streaming:groupStreaming(f)}), c=fresh(ports);
 const first=f.submit('LOOP-FIRST',GROUP);
 await f.pump(c,()=>!!f.ledger.getIntake(first)?.requestId && (f.ledger.streamRecord(first)?.targetVersion??0)>0);
 const request=f.ledger.getIntake(first)!.requestId!;
 loop={loopId:'22222222-2222-4222-8222-222222222222',status:'waiting',summary:'checked',nextWakeAt:Date.now()+15000,source:{request:{requestId:request}}}; waiting=true;
 await c.tick();
 expect(f.ledger.streamRecord(first)?.terminalVersion).toBeNull();
 expect(f.deliveries(first).filter(d=>d.kind==='result')).toHaveLength(0);
 expect(f.ledger.loopStreamState(first)).toMatchObject({loopId:loop.loopId,status:'waiting'});
 const claim=f.ledger.claimStreamSend('pump',first)!; f.ledger.settleStreamSend('pump',first,claim.version,{status:'created',receipt:'one-card'});
 loop={...loop,status:'paused',nextWakeAt:null}; await c.tick();
 expect(f.ledger.loopStreamState(first)?.status).toBe('paused');
 const pauseClaim=f.ledger.claimStreamSend('pump',first)!; f.ledger.settleStreamSend('pump',first,pauseClaim.version,{status:'updated'});
 for(let i=0;i<200;i++){if((await f.service.channelTaskOutcome(U1,request)).status==='completed')break; await Bun.sleep(25);}
 waiting=false; loop={...loop,status:'running',nextWakeAt:null};
 const second=f.submit('LOOP-SECOND',GROUP);
 for (let i=0;i<40;i++){await c.tick();await Bun.sleep(25);if(f.ledger.streamRecord(first)?.intakeId===second)break;}
 expect(f.ledger.getIntake(second)).toMatchObject({state:'settled',outcome:'task'});
 expect(f.ledger.listStreamRecords(second)).toHaveLength(1);
 expect(f.ledger.streamRecord(first)).toMatchObject({intakeId:second,providerReceipt:'one-card',terminalVersion:null});
 expect(f.ledger.listStreamRecords(first)).toHaveLength(0);
 waiting=true; loop={...loop,status:'waiting',summary:'still checked',nextWakeAt:Date.now()+15000,requestId:null};
 await c.tick();
 expect(f.ledger.loopStreamState(first)).toMatchObject({status:'waiting',summary:'still checked'});
 expect(f.ledger.streamRecord(first)?.terminalVersion).toBeNull();
 expect(f.deliveries(first).concat(f.deliveries(second)).filter(d=>d.kind==='result')).toHaveLength(0);
 loop={...loop,status:'stopped',nextWakeAt:null}; await c.tick();
 expect(f.ledger.loopStreamState(first)?.status).toBe('stopped');
 expect(f.ledger.streamRecord(first)?.terminalVersion).not.toBeNull();
}, 15000);

test.each([
 ['NO_REPLY','waiting',true],['NO_REPLY','blocked',true],['有新变化','waiting',true],
] as const)('a loop cycle answering %s ending %s publishes to the card: %s', async (text,status,published) => {
 const f=await fixture({}, {'LOOP-QUIET':'first'}), w=watched(f);
 let loop:any=null, waiting=false;
 const store={byCycleRequest: (_id:string) => loop, get:(_id:string)=>loop, list:()=>[],steerAndWake:()=>null};
 const tasks={...w.tasks,loops:()=>store,channelTaskOutcome:async (u:string,t:string)=>({...await w.tasks.channelTaskOutcome(u,t),...(waiting?{status:'completed' as const,resultText:text}:{}),usedPersonalData:false})};
 const ports=f.ports({tasks:tasks as never,streaming:groupStreaming(f)}), c=fresh(ports);
 const first=f.submit('LOOP-QUIET',GROUP);
 await f.pump(c,()=>!!f.ledger.getIntake(first)?.requestId && (f.ledger.streamRecord(first)?.targetVersion??0)>0);
 const request=f.ledger.getIntake(first)!.requestId!, before=f.ledger.streamRecord(first)!.targetVersion;
 loop={loopId:'22222222-2222-4222-8222-222222222222',status,summary:'checked',nextWakeAt:status==='waiting'?Date.now()+15000:null,source:{request:{requestId:request}}}; waiting=true;
 await c.tick();
 const after=f.ledger.streamRecord(first)!;
 expect(after.targetVersion>before).toBe(published);
 expect(after.terminalVersion).toBeNull();
 expect(f.deliveries(first).filter(d=>d.kind==='result')).toHaveLength(0);
 // A silent waiting cycle refreshes the existing card in place and posts nothing (no result delivery above).
 expect(f.ledger.loopStreamState(first)).toMatchObject({loopId:loop.loopId,status,summary:'checked'});
}, 15000);

test('a silent waiting cycle updates the card to the waiting state without a message, and posts no message', async () => {
 const f=await fixture({}, {'LOOP-QUIET-B':'first'}), w=watched(f);
 let loop:any=null, waiting=false;
 const store={byCycleRequest: (_id:string) => loop, get:(_id:string)=>loop, list:()=>[],steerAndWake:()=>null};
 const tasks={...w.tasks,loops:()=>store,channelTaskOutcome:async (u:string,t:string)=>({...await w.tasks.channelTaskOutcome(u,t),...(waiting?{status:'completed' as const,resultText:'NO_REPLY'}:{}),usedPersonalData:false})};
 const c=fresh(f.ports({tasks:tasks as never,streaming:groupStreaming(f)}));
 const first=f.submit('LOOP-QUIET-B',GROUP);
 await f.pump(c,()=>!!f.ledger.getIntake(first)?.requestId && (f.ledger.streamRecord(first)?.targetVersion??0)>0);
 const request=f.ledger.getIntake(first)!.requestId!, before=f.ledger.streamRecord(first)!;
 expect(before.targetVersion).toBeGreaterThan(0);
 loop={loopId:'22222222-2222-4222-8222-222222222222',status:'waiting',summary:'nothing new',nextWakeAt:Date.now()+15000,source:{request:{requestId:request}}}; waiting=true;
 await c.tick();
 expect(f.ledger.streamRecord(first)!.targetVersion).toBeGreaterThan(before.targetVersion);
 expect(f.ledger.loopStreamState(first)).toMatchObject({status:'waiting',summary:'nothing new'});
 expect(f.deliveries(first).filter(d=>d.kind==='result'||d.kind==='notice')).toHaveLength(0);
}, 15000);

test("a loop wake in a direct chat cannot answer a pending private group question", async () => {
  const f=await fixture({"TAINT-LOOP-WAKE":"ask"});
  const w=watched(f);
  const c=fresh(f.ports({tasks:{...w.tasks,loops:()=>f.service.loops(),verifyLoopCycle: origin=>f.service.verifyLoopCycle(origin)}}));
  const group=f.submit("TAINT-LOOP-WAKE",GROUP);
  await f.pump(c,()=>f.deliveries(group).some(d=>d.kind === "question" && d.targetKind === "direct"));
  f.bodyOf(group,"question:1:private");
  const groupRequest=f.ledger.getIntake(group)!.requestId!;
  const requestId=crypto.randomUUID();
  const loop=f.service.loops().start({conversationKey:"cycle",agentId:f.agent.agentId,goal:"monitor",source:{},sessionKey:"s",requestId,now:Date.now()});
  const wake=f.submit("automated external content",{conversationId:"private-chat",loopOrigin:{loopId:loop.loopId,generation:1,requestId}});
  await c.tick();
  expect(f.ledger.getIntake(wake)?.outcome).not.toBe("reply");
  expect((await f.service.task(U1,groupRequest)).status).toBe("waiting_for_input");
},60_000);

describe("a blocked continuous task is announced once per block event", () => {
  async function blockedSetup(source: (intake: NonNullable<ReturnType<ChannelTaskLedger["getIntake"]>>) => unknown) {
    const f = await fixture({}, { "MARK-LB": "RESULT-LB" });
    const id = f.submit("please MARK-LB");
    const w = watched(f);
    const c = fresh(f.ports({ tasks: { ...w.tasks, loops: () => f.service.loops() } }));
    await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
    const intake = f.ledger.getIntake(id)!;
    const store = f.service.loops();
    const requestId = crypto.randomUUID();
    const loop = store.start({ conversationKey: "lane", agentId: f.agent.agentId, goal: "watch", source: source(intake), sessionKey: "s", requestId, now: Date.now() });
    return { f, id, c, store, loop, requestId, intake };
  }
  const attributed = (intake: { requestId: string | null; connectionScope: string; conversationId: string; agentId: string }, userId = U1) => ({ request: { requestId: intake.requestId, userId, agent: { ownerAccountId: U1, agentId: intake.agentId }, source: { provider: "dingtalk", connectionScope: intake.connectionScope, conversationId: intake.conversationId } } });
  const loopNotices = (f: Awaited<ReturnType<typeof fixture>>, id: string) => f.deliveries(id).filter((d) => d.dedupeKey.startsWith("loop_blocked:"));

  test("scheduler takeover, then resume and block again: two notices with distinct keys, none repeated", async () => {
    const f0 = await fixture({}, { "MARK-LB": "RESULT-LB" });
    const agentId = f0.agent.agentId;
    const id = f0.submit("please MARK-LB");
    const w = watched(f0);
    const c = fresh(f0.ports({ tasks: { ...w.tasks, loops: () => f0.service.loops() } }));
    await f0.pump(c, () => f0.deliveries(id).some((d) => d.kind === "result"));
    const intake = f0.ledger.getIntake(id)!;
    const store = f0.service.loops();
    const source = attributed(intake);
    const requestId = crypto.randomUUID();
    const loop = store.start({ conversationKey: "lane", agentId, goal: "watch", source, sessionKey: "s", requestId, now: Date.now() });
    // A restart finds the cycle unfinished: the scheduler blocks it (no live task, no intake of its own).
    new LoopScheduler(store, { authorize: async () => true, admit: async () => undefined }).recover();
    expect(store.get(loop.loopId)!.status).toBe("blocked");
    await c.tick(); await c.tick();
    const first = loopNotices(f0, id);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: "notice", dedupeKey: `loop_blocked:${loop.loopId}:${store.get(loop.loopId)!.revision}` });
    const text = f0.bodyOf(id, first[0]!.dedupeKey);
    expect(text).toContain("没有任何操作被自动重复");
    expect(text).toContain("上一轮运行的结果无法确认");
    expect(text).toContain("继续持续任务");
    expect(text).not.toContain("Run outcome");
    expect(store.get(loop.loopId)!.blockNotifiedRevision).toBe(store.get(loop.loopId)!.revision);
    // Resume, run another cycle, block again: a new event.
    store.control(loop.loopId, store.get(loop.loopId)!.revision, "resume", Date.now());
    const cycle = store.claimDue(Date.now() + 1)!;
    store.block(cycle.loopId, cycle.generation, cycle.requestId!, "Execution authority revoked", Date.now());
    await c.tick(); await c.tick();
    const second = loopNotices(f0, id);
    expect(second).toHaveLength(2);
    expect(new Set(second.map((d) => d.dedupeKey)).size).toBe(2);
    expect(f0.bodyOf(id, second[1]!.dedupeKey)).toContain("执行授权曾被撤销");
  }, 60_000);

  test("two coordinators over one ledger enqueue a single notice", async () => {
    const { f, id, store, loop, requestId, intake } = await blockedSetup((i) => ({ ...attributed(i) }));
    void intake; void requestId;
    store.block(loop.loopId, loop.generation, loop.requestId!, "Run admission requires reconciliation", Date.now());
    const w = watched(f);
    const a = fresh(f.ports({ tasks: { ...w.tasks, loops: () => store } })), b = new ChannelTaskCoordinator({ ...f.ports({ tasks: { ...w.tasks, loops: () => store } }), owner: "t2" });
    await Promise.all([a.tick(), b.tick()]); await a.tick(); await b.tick();
    expect(loopNotices(f, id)).toHaveLength(1);
  }, 60_000);

  test("a loop whose conversation attribution fails gets no notice and is not retried", async () => {
    const { f, id, c, store, loop } = await blockedSetup((i) => attributed(i, U2));
    store.block(loop.loopId, loop.generation, loop.requestId!, "Run ended without a wait or completion intent", Date.now());
    await c.tick();
    expect(loopNotices(f, id)).toHaveLength(0);
    expect(store.unnotifiedBlocked()).toHaveLength(0);
  }, 60_000);

  test("a direct task loop has no conversation and is skipped, not announced anywhere", async () => {
    const { f, id, c, store, loop } = await blockedSetup(() => ({ request: { requestId: crypto.randomUUID(), userId: U1, agent: { ownerAccountId: U1, agentId: "x" }, source: { provider: "agent", connectionScope: "agent", conversationId: "task:1" } } }));
    store.block(loop.loopId, loop.generation, loop.requestId!, "Run outcome requires reconciliation", Date.now());
    await c.tick();
    expect(loopNotices(f, id)).toHaveLength(0);
    expect(store.unnotifiedBlocked()).toHaveLength(0);
  }, 60_000);
});
