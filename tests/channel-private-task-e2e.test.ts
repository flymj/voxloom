import { Database } from "bun:sqlite";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
// C12: DingTalk private-task mode end to end. REAL: Dispatcher, ledger, ChannelTaskCoordinator, PrivateTaskDeliveryPump,
// PersonalToolsService and the REAL agent-executor child process. Fakes: the DingTalk channel adapter (records sends),
// the upstream model behind the real LLM proxy, the provider action driver and the identity table.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, chownSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { decideChannelAdmission } from "../src/accounts/personal-tools/channel-admission.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PrivateTaskDeliveryPump, createChannelDeliverySend } from "../src/dispatch/private-task-delivery.ts";
import { createLedgerIntakePort } from "../src/dispatch/private-task-intake.ts";
import type { ChannelEvent } from "../src/domain.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222", U3 = "33333333-3333-4333-8333-333333333333";
const SECRET = "channel-e2e-secret-0123456789abcdef";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-e2e-9f8e7d6c5b4a39281716";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const cleanups: Array<() => void | Promise<void>> = [];
const releases: Array<() => void> = [];
// Unblock simulated upstream requests before stopping services that await them.
afterEach(async () => { for (const release of releases.splice(0)) release(); const errors: unknown[] = []; for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch (error) { errors.push(error); } } if (errors.length) throw new AggregateError(errors, "fixture cleanup failed"); });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => removeAccountTestRoot(dir)); return dir; };

type Step = "search" | "ask" | "fail" | "hold" | 'robot_send';
/** Upstream script per marker found in the conversation text; the final answer is `Done <marker>`. */
function fakeUpstream(scripts: Record<string, Step[]>) {
  const log = { requests: [] as string[], deliveries: [] as string[] };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      let confirmation: Record<string, unknown> | null = null;
      try { confirmation = JSON.parse(String(body.messages.findLast(message => message.role === "user")?.content)); } catch {}
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.final_answer === "string" && Array.isArray(confirmation?.goals) && Array.isArray(confirmation?.actions)) {
        const message = { role: "assistant", content: '{"aligned":true,"gaps":[]}' };
        if (body.stream === false) return Response.json({ id: "confirmation", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] });
        const event = { id: "confirmation", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: message, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const checkedAnswer = checkedDeliveryAnswer(body.messages, body.tools);
      if (checkedAnswer !== null) {
        log.deliveries.push(JSON.stringify(body.messages));
        const message = { role: "assistant", content: checkedAnswer };
        if (body.stream === false) return Response.json({ id: "delivery", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: "stop" }] });
        const chunk = { id: "delivery", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: message, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const text = JSON.stringify(body.messages);
      log.requests.push(text);
      const marker = Object.keys(scripts).filter((m) => text.includes(m)).sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a))[0];
      const plan = marker === undefined ? undefined : scripts[marker]!;
      const index = body.messages.filter((m) => m.role === "tool").length;
      const step = plan?.[index];
      if (step === "fail") return new Response("upstream down", { status: 500 });
      if (step === "hold") await gate;
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === 'robot_send' ? names.find(n => n.includes('send_dingtalk_message')) : step === "search" ? names.find((n) => n.startsWith("personal_tools_execute")) : step === "ask" ? names.find((n) => n.startsWith("ask_user_question")) : undefined;
      const args = step === 'robot_send' ? { user_id: '172049', text: '雪君你好\n1. 注册\n2. 绑定', idempotency_key: 'onboarding' } : step === "search" ? { actionId: "dws.doc.search", arguments: { query: "roadmap" } } : { prompt: "Which project?" };
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const chunks = name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: `Done ${marker ?? "plain"}` }, null), chunk({}, "stop")];
      if (body.stream === false) return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: chunks[0]!.choices[0]!.delta, finish_reason: name ? "tool_calls" : "stop" }] });
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log };
}

async function harness(scripts: Record<string, Step[]>) {
  const dispatch = makeDispatchFixture({ provider: "dingtalk" });
  const root = tmp("channel-e2e-");
  const paths = resolvePaths(root);
  const upstream = fakeUpstream(scripts);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root); cleanups.push(() => proxy.stop());
  const registry = dispatch.registry;
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const driver: PersonalActionDriver = { async *execute() { yield { kind: "completed", payload: { ok: true } }; } };
  let server: ExecutorLinkServer | null = null;
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, executor: { link: () => server, boundaryVerified: () => true }, driver, loadAgent: (_p, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const linkDir = tmp("exe-link-");
  // macOS temporary directories inherit the parent group; use the configured link group.
  chownSync(linkDir, process.getuid!(), GID); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("exe-root-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  server = await startPersonalExecutorLink({
    config: { linkDir, linkGroupGid: GID, secretFile },
    callbacks: service.executorCallbacks()!, platformRoot: root,
  });
  expect(server).not.toBeNull();
  cleanups.push(() => server!.stop());


  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
  await (async () => {
    const stderr = { text: "" };
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    const entry = process.env.VOXLOOM_TEST_EXECUTOR_BINARY ? [process.env.VOXLOOM_TEST_EXECUTOR_BINARY] : [process.execPath, join(REPO, 'src/main.ts')];
    proc = Bun.spawn([...entry, "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc!.kill("SIGKILL"); });
    let exited: number | null = null;
    void proc.exited.then(code => { exited = code; });
    void (async () => { for await (const c of proc!.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (exited !== null || Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(-2000)); await Bun.sleep(25); }
  })();
  const connectFor = (user: string, provider: PersonalProvider) => {
    installBuiltinFixture(side,user,provider);    const claim = side.claimProvider(user, provider, "auth");
    const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
    side.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
    side.releaseClaim(claim);
  };

  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const clientId = "client-e2e";
  const connection = dispatch.registry.getConnection("c1")!;
  const known = new Map<string, string>();
  /** Task-permission rows: absent = no row = enabled by default; carol's row is disabled. */
  const permissions = new Map<string, boolean>();
  const bind = (conversationId: string, kind: "direct" | "group", mode: "private_task" | "conversation") => {
    registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId, conversationKind: kind, displayName: conversationId, seenAt: 1 });
    const bound = registry.bindGroup("c1", conversationId, agent.agentId, null, {});
    return mode === "private_task" ? registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision) : bound;
  };
  const identKey = (s: ChannelSender) => [s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|");
  // R2: "on" provisions a fresh account for any unknown staff; "disabled" refuses like the operator switch.
  const provision = { mode: "on" as "on" | "disabled", created: [] as string[] };
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "e2e",
    resolveSender: (s) => { const u = known.get(identKey(s)); return u === undefined ? null : { userId: u }; },
    provisionDingTalkAccount: (identity) => {
      if (provision.mode === "disabled") return { refused: "disabled" };
      const userId = randomUUID(); known.set(identKey(identity), userId); provision.created.push(userId);
      return { userId, outcome: "created" };
    },
    admission: ({ userId, intake }) => decideChannelAdmission({ userId, intake, accountTaskPermission: permissions.get(userId) ?? null, settings: { isolation: { mode: "shared_host", localExecution: "allowed" } },
      consoleIsolated: false, isolation: { dedicated: false, live: false, boundaryVerified: false } }),
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
  });
  service.setChannelPublisher(coordinator);
  const pump = new PrivateTaskDeliveryPump({ ledger, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, send: createChannelDeliverySend(dispatch.channel, undefined, undefined, id => registry.getConnection(id)), owner: "e2e-pump" });
  // R6-2: the host vouches for the sender exactly as the Console wires it: bound, provisionable (switch on) or open.
  const inspectSender = (input: { sender: ChannelSender }) => known.has(identKey(input.sender))
    ? { bound: true, personalExecution: true, selfRoute: "sender_registered" as const }
    : { bound: false, personalExecution: false, selfRoute: provision.mode === "on" ? "sender_provisionable" as const : "provision_disabled" as const };
  const dispatcher = new Dispatcher({ ...dispatch.dependencies, privateTaskIntake: { port: createLedgerIntakePort(ledger, inspectSender), hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  let n = 0;
  const say = (conversationId: string, kind: "direct" | "group", sender: string, text: string, mentioned = kind === "direct") =>
    registry.acceptEvent({
      provider: "dingtalk", connectionId: "c1", transportEventId: `e-${++n}`, conversationId, conversationKind: kind, conversationTitle: conversationId,
      recipientClientId: connection.clientId, recipientRobotCode: connection.robotCode,
      senderId: sender, senderDisplayName: sender, senderCorpId: "corp", senderSubjectKind: "staff", mentioned, messageType: "text", text, occurredAt: 0, receivedAt: 0,
    } as ChannelEvent);
  const sends = () => dispatch.channel.sent.map((s) => ({ target: JSON.stringify(s.target), kind: (s.target as { conversationKind?: string }).conversationKind ?? "", text: s.message.text }));
  const tick = async () => { await dispatcher.tick(); await coordinator.tick(); await pump.tick(); };
  const settle = async (done: () => boolean, ms = 90_000) => {
    const end = Date.now() + ms;
    for (;;) { await tick(); if (done()) return; if (Date.now() > end) throw new Error("timeout; sends=" + JSON.stringify(sends())); await Bun.sleep(25); }
  };
  const quiet = async (rounds = 12) => { for (let i = 0; i < rounds; i += 1) { await tick(); await Bun.sleep(25); } };
  const intakes = () => ledger.listIntake({ limit: 100 });
  const taskIds = () => intakes().map((r) => r.requestId).filter((id): id is string => id !== null);
  const trace = async (user: string, id: string) => (await service.trace(user, id, { after: 0, limit: 500 })).steps.map((s) => s.kind);
  const user = (who: string, userId: string, allow = true) => { known.set(identKey({ clientId: connection.clientId, corpId: "corp", subjectKind: "staff", subjectId: who, displayName: who }), userId); if (!allow) permissions.set(userId, false); };
  void clientId;
  cleanups.push(async () => {
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try {
      const active = db.query<{ user_id: string; request_id: string }, []>("SELECT r.user_id,r.request_id FROM personal_requests r JOIN personal_runtime_slots s USING(request_id) WHERE s.phase <> 'closed'").all();
      for (const row of active) await service.cancelTask(row.user_id, row.request_id);
      const end = Date.now() + 10_000;
      while ((db.query("SELECT count(*) AS count FROM personal_runtime_slots WHERE phase <> 'closed'").get() as { count: number }).count) {
        if (Date.now() > end) throw new Error("private-task fixture runtime closure not observed");
        await Bun.sleep(10);
      }
      await service.drain();
    } finally { db.close(); }
  });
  const runtimePhase = (requestId: string) => {
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try { return db.query<{ phase: string }, [string]>("SELECT phase FROM personal_runtime_slots WHERE request_id=?").get(requestId)?.phase; }
    finally { db.close(); }
  };
  return { dispatch, registry, service, ledger, coordinator, upstream, bind, say, sends, settle, quiet, tick, intakes, taskIds, trace, user, connectFor, permissions, dispatcher, provision, runtimePhase };
}

const textsTo = (h: Awaited<ReturnType<typeof harness>>, needle: string) => h.sends().filter((s) => s.target.includes(needle)).map((s) => s.text);

test('robot message crosses the real executor and is sent by the source channel to a new userId', async () => {
  const h = await harness({ 'M-ROBOT': ['robot_send'] });
  h.bind('d-owner', 'direct', 'private_task'); h.user('alice', U1);
  h.say('d-owner', 'direct', 'alice', 'M-ROBOT 用机器人给 172049 发指南');
  await h.settle(() => h.sends().some(row => row.target.includes('172049')));
  const sent = h.sends().filter(row => row.target.includes('172049'));
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toBe('雪君你好\n1. 注册\n2. 绑定');
  expect(JSON.parse(sent[0]!.target)).toMatchObject({ connectionId: 'c1', conversationKind: 'direct', senderId: '172049', expectedDingTalkBot: { robotCode: 'robot' } });
  const [intake] = h.intakes();
  const delivery = h.ledger.listDeliveries({ intakeId: intake!.intakeId }).find(row => row.dedupeKey === 'dingtalk-send:onboarding')!;
  expect(h.coordinator.dingTalkMessageStatus(U1, intake!.requestId!, delivery.deliveryId)).toMatchObject({ status: 'sent', sender: 'channel_robot' });
  await h.settle(() => h.upstream.log.requests.some(text => text.includes('channel_robot')));
  expect(h.upstream.log.requests.some(text => text.includes('channel_robot'))).toBe(true);
  // Receipt consumption starts another model turn; it does not prove that
  // turn or its Runtime owner closed. Finish the scenario before teardown.
  await h.settle(() => h.sends().some(row => row.text === 'Done M-ROBOT') && h.runtimePhase(intake!.requestId!) === 'closed', 5000);
  expect((await h.service.task(U1, intake!.requestId!)).status).toBe('completed');
  expect(h.runtimePhase(intake!.requestId!)).toBe('closed');
}, 90000);

describe("DingTalk private tasks end to end (real executor child)", () => {
  test("direct, memory, question, failure and continue, cancel, unbound, not allowed, two users, group audience, conversation mode", async () => {
    const h = await harness({
      "M-HELLO": [], "M-MEM": [], "M-ASK": ["ask"], "M-BREAK": ["fail"], "M-RECOVER": [], "M-HOLD": ["hold"],
      "M-SEARCH": ["search"], "M-GROUP-PLAIN": [], "M-TWO-A": [], "M-TWO-B": [], "M-CONVERSATION": [],
    });
    h.connectFor(U1, "dws");
    h.user("alice", U1); h.user("bob", U2); h.user("carol", U3, false);
    h.bind("d-alice", "direct", "private_task"); h.bind("d-carol", "direct", "private_task"); h.bind("d-dave", "direct", "private_task"); h.bind("d-erin", "direct", "private_task");
    h.bind("g1", "group", "private_task"); h.bind("g-conv", "group", "conversation");
    const results = (conversation: string) => textsTo(h, conversation);

    // direct: the result in the 1:1 chat, without a separate acceptance message; full trace
    h.say("d-alice", "direct", "alice", "M-HELLO please");
    await h.settle(() => results("d-alice").some((t) => t.includes("Done M-HELLO")));
    expect(results("d-alice")).toEqual(["Done M-HELLO"]);
    const first = h.taskIds()[0]!;
    await h.quiet(4);
    const steps = await h.trace(U1, first);
    for (const kind of ["channel.ingress", "task.admitted", "run.settled", "channel.delivered"]) expect(steps).toContain(kind);
    expect(steps.some((k) => k.startsWith("executor."))).toBe(true);

    // memory: the same chat continues the session
    h.say("d-alice", "direct", "alice", "M-MEM follow up");
    await h.settle(() => results("d-alice").some((t) => t.includes("Done M-MEM")));
    const second = h.upstream.log.requests.filter((r) => r.includes("M-MEM")).at(-1)!;
    expect(second).toContain("M-HELLO");

    // question -> the next message answers it, same task completes
    h.say("d-alice", "direct", "alice", "M-ASK start");
    await h.settle(() => results("d-alice").some((t) => t.includes("Which project?")));
    const asked = h.taskIds().length;
    h.say("d-alice", "direct", "alice", "Project Atlas");
    await h.settle(() => results("d-alice").some((t) => t.includes("Done M-ASK")));
    expect(h.taskIds().filter((id, i, all) => all.indexOf(id) === i).length).toBe(asked);

    // honest failure, then continue by sending another message
    h.say("d-alice", "direct", "alice", "M-BREAK now");
    await h.settle(() => results("d-alice").some((t) => t.includes("继续")));
    const failure = results("d-alice").find((t) => t.includes("继续"))!;
    expect(failure).toContain("provider_http_error");
    const before = h.taskIds().length;
    h.say("d-alice", "direct", "alice", "M-RECOVER again");
    await h.settle(() => results("d-alice").some((t) => t.includes("Done M-RECOVER")));
    expect(h.taskIds().length).toBeGreaterThan(before);

    // R2: an unregistered staff (dave) is provisioned on first contact and his request simply runs; the welcome comes first.
    const tasksBefore = h.taskIds().length;
    h.say("d-dave", "direct", "dave", "M-HELLO");
    await h.settle(() => results("d-dave").some((t) => t.includes("Done M-HELLO")));
    expect(results("d-dave")[0]).toContain("我已经认出你的钉钉企业身份并为你创建了 VoxLoom 帐号");
    expect(results("d-dave").join("\n")).not.toContain("30 分钟");
    expect(h.provision.created).toHaveLength(1);
    expect(h.ledger.listIntake({ limit: 50 }).find((r) => r.conversationId === "d-dave")).toMatchObject({ outcome: "task", userId: h.provision.created[0] });
    expect(h.taskIds().length).toBe(tasksBefore + 1);
    // the second message of dave is plain: no second welcome, no second account
    h.say("d-dave", "direct", "dave", "M-MEM again");
    await h.settle(() => results("d-dave").some((t) => t.includes("Done M-MEM")));
    expect(results("d-dave").filter((t) => t.includes("为你创建了 VoxLoom 帐号"))).toHaveLength(1);
    expect(h.provision.created).toHaveLength(1);

    // provisioning off (operator switch): an unregistered sender is not a task, in a direct chat or a group. The read-only shared run answers
    // (read capability only); no park, no guide, no receipt. Bound but with a disabled task-permission row still meets the coordinator's gate: no task.
    h.provision.mode = "disabled";
    const tasksBeforeGuide = h.taskIds().length;
    h.dispatch.runtime.calls.length = 0;
    h.say("d-erin", "direct", "erin", "M-HELLO");
    h.say("d-carol", "direct", "carol", "M-HELLO");
    await h.settle(() => h.dispatch.runtime.calls.length === 1 && results("d-carol").some(t => t.includes("管理员已关闭你的钉钉任务权限")));
    expect(h.dispatch.runtime.calls[0]!.requestedCapabilities).toEqual(["read"]);
    expect(results("d-erin").join("\n")).not.toContain("30 分钟");
    expect(h.ledger.listIntake({ limit: 50 }).some((r) => r.conversationId === "d-erin")).toBe(false);
    expect(results("d-carol").join("\n")).toContain("管理员已关闭你的钉钉任务权限");
    expect(h.ledger.listIntake({ limit: 50 }).find((r) => r.conversationId === "d-carol")).toMatchObject({ state: "settled", outcome: "rejected", reason: "sender_not_allowed", requestId: null });
    expect(h.taskIds().length).toBe(tasksBeforeGuide);
    // R6-2 scene G: the same unregistered staff asking in a GROUP is not a task either; the shared run tells them to DM the bot.
    h.say("g1", "group", "frida", "M-R3-GROUP hello", true);
    await h.settle(() => h.dispatch.runtime.calls.length === 2);
    expect(h.dispatch.runtime.calls[1]!.instructions.join("\n")).toContain("请私聊我（点我的头像），我会在私聊里引导你注册并继续。");
    expect(results("g1").join("\n")).not.toContain("这件事需要用你自己的身份来做");
    expect(h.ledger.listIntake({ limit: 50 }).some((r) => r.conversationId === "g1")).toBe(false);
    // erin registers (the exact identity becomes known): her next message is her own task
    h.user("erin", U2);
    h.say("d-erin", "direct", "erin", "M-HELLO again");
    await h.settle(() => results("d-erin").some((t) => t.includes("Done M-HELLO")));
    expect(h.ledger.listIntake({ limit: 50 }).find((r) => r.conversationId === "d-erin")).toMatchObject({ outcome: "task", userId: U2 });
    expect(h.taskIds().length).toBe(tasksBeforeGuide + 1);

    // two users in the same group each get their own task and delivery
    h.say("g1", "group", "alice", "M-TWO-A", true);
    h.say("g1", "group", "bob", "M-TWO-B", true);
    await h.settle(() => ["Done M-TWO-A", "Done M-TWO-B"].every((t) => results("g1").some((x) => x.includes(t))));
    const owners = new Set(h.intakes().filter((r) => r.conversationId === "g1" && r.requestId !== null).map((r) => r.userId));
    expect(owners).toEqual(new Set([U1, U2]));

    // group, no personal tool: result goes to the group; unmentioned: nothing at all
    const groupSends = h.sends().length;
    h.say("g1", "group", "alice", "M-GROUP-PLAIN", false);
    await h.quiet();
    expect(h.sends().length).toBe(groupSends);
    h.say("g1", "group", "alice", "M-GROUP-PLAIN", true);
    await h.settle(() => results("g1").some((t) => t.includes("Done M-GROUP-PLAIN")));
    expect(h.sends().find((s) => s.text.includes("Done M-GROUP-PLAIN"))!.kind).toBe("group");

    // group with a personal read: the group only sees the safe status, the sender gets the full text 1:1
    const mark = h.sends().length;
    h.say("g1", "group", "alice", "M-SEARCH roadmap", true);
    await h.settle(() => h.sends().slice(mark).some((s) => s.text.includes("Done M-SEARCH")));
    await h.quiet();
    const fresh = h.sends().slice(mark);
    const toGroup = fresh.filter((s) => s.kind === "group");
    expect(fresh.some((s) => s.text.includes("Done M-SEARCH"))).toBe(true);
    // The full text only ever goes to the sender's 1:1 (direct) target, never to a group-addressed send.
    expect(fresh.filter((s) => s.text.includes("Done M-SEARCH")).every((s) => s.kind === "direct")).toBe(true);
    expect(toGroup.length).toBeGreaterThan(0);
    for (const s of toGroup) { expect(s.text).not.toContain("Done M-SEARCH"); expect(s.text).not.toContain("M-SEARCH"); expect(s.text).not.toContain("roadmap"); }
    expect(toGroup.some((s) => s.text.includes("完整结果已私信"))).toBe(true);

    // the initiator's explicit Console decision (a digest of the exact text) is the only way that text reaches the group
    const searchRequest = h.intakes().find((r) => r.requestId !== null && r.conversationId === "g1" && h.ledger.listDeliveries({ intakeId: r.intakeId }).some((d) => d.dedupeKey === "result:private" && d.bodyDigest.length > 0) && r.state === "settled")!.requestId!;
    const held = (await h.service.channelTaskOutcome(U1, searchRequest)).resultText!;
    const digest = new Bun.CryptoHasher("sha256").update(held).digest("hex");
    const offered = await h.service.channelPublishState(U1, searchRequest);
    expect(offered).toMatchObject({ available: true, tainted: true, digest });
    await expect(h.service.publishChannelResult(U1, searchRequest, { target: "conversation", digest: "0".repeat(64) })).rejects.toMatchObject({ code: "CONFLICT" });
    const beforePublish = h.sends().length;
    await h.service.publishChannelResult(U1, searchRequest, { target: "conversation", digest });
    await h.settle(() => h.sends().slice(beforePublish).some((s) => s.kind === "group" && s.text === held));
    expect(h.sends().slice(beforePublish).filter((s) => s.text === held)).toHaveLength(1);
    await h.quiet();
    const kinds = await h.trace(U1, searchRequest);
    expect(kinds).toContain("channel.published");
    expect(kinds.filter((k) => k === "channel.delivered").length).toBeGreaterThanOrEqual(3);
    expect(h.coordinator.publishState(U1, searchRequest)!.targets).toEqual([{ target: "conversation", state: "sent" }]);

    // Ordinary DingTalk mode uses the same identity gate as private tasks.
    const rows = h.intakes().length;
    h.dispatch.runtime.calls.length = 0;
    h.say("g-conv", "group", "alice", "M-CONVERSATION hello there", true);
    await h.settle(() => results("g-conv").some(t => t.includes("Done M-CONVERSATION")));
    expect(h.intakes().length).toBe(rows + 1);
    expect(h.dispatch.runtime.calls).toEqual([]);
  }, 300_000);

  test("cancel while a task is held running delivers the cancelled text", async () => {
    const h = await harness({ "M-HOLD": ["hold"] });
    h.user("alice", U1); h.bind("d-alice", "direct", "private_task");
    h.say("d-alice", "direct", "alice", "M-HOLD long job");
    await h.settle(() => h.taskIds().length === 1);
    const id = h.taskIds()[0]!;
    await h.quiet(8);
    h.say("d-alice", "direct", "alice", "取消");
    await h.settle(() => textsTo(h, "d-alice").some((t) => t.includes("取消")), 60_000);
    expect(textsTo(h, "d-alice")).not.toContain("已接收，正在为你处理。");
    expect((await h.service.task(U1, id)).status).toBe("cancelled");
  }, 120_000);
});
