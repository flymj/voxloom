// Workbench private tasks end to end (slices W1+W2): the DingTalk C12 harness with a workbench connection and a signed-in account. REAL: Dispatcher, ledger, ChannelTaskCoordinator, PrivateTaskDeliveryPump,
// PersonalToolsService and the REAL agent-executor child process. Fakes: the DingTalk channel adapter (records sends),
// the upstream model behind the real LLM proxy, the provider action driver and the identity table.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import { decideWorkbenchAdmission, resolveWorkbenchSender } from "../src/accounts/personal-tools/channel-admission.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PrivateTaskDeliveryPump, createChannelDeliverySend } from "../src/dispatch/private-task-delivery.ts";
import { PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT, createLedgerIntakePort } from "../src/dispatch/private-task-intake.ts";
import { WORKBENCH_SENDER_ID } from "../src/channels/workbench/model.ts";
import type { ChannelEvent } from "../src/domain.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222", U3 = "33333333-3333-4333-8333-333333333333";
const SECRET = "channel-e2e-secret-0123456789abcdef";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-e2e-9f8e7d6c5b4a39281716";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const cleanups: Array<() => void | Promise<void>> = [];
const releases: Array<() => void> = [];
// Unblock simulated upstream requests before stopping services that await them.
afterEach(async () => { for (const release of releases.splice(0)) release(); for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

type Step = "search" | "ask" | "fail" | "hold";
/** Upstream script per marker found in the conversation text; the final answer is `Done <marker>`. */
function fakeUpstream(scripts: Record<string, Step[]>) {
  const log = { requests: [] as string[] };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const text = JSON.stringify(body.messages);
      log.requests.push(text);
      const marker = Object.keys(scripts).filter((m) => text.includes(m)).sort((a, b) => text.lastIndexOf(b) - text.lastIndexOf(a))[0];
      const plan = marker === undefined ? undefined : scripts[marker]!;
      const index = body.messages.filter((m) => m.role === "tool").length;
      const step = plan?.[index];
      if (step === "fail") return new Response("upstream down", { status: 500 });
      if (step === "hold") await gate;
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === "search" ? names.find((n) => n.startsWith("personal_tools_execute")) : step === "ask" ? names.find((n) => n.startsWith("ask_user_question")) : undefined;
      const args = step === "search" ? { actionId: "dws.doc.search", arguments: { query: "roadmap" } } : { prompt: "Which project?" };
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
  const dispatch = makeDispatchFixture({ provider: "workbench" });
  const root = tmp("wb-e2e-");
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
  const enabled = new Map<string, boolean>([[U1, true], [U2, true]]);
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: (userId) => enabled.get(userId) === true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, executor: { link: () => server, boundaryVerified: () => true }, driver, loadAgent: (_p, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("exe-root-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: GID, secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root });
  expect(server).not.toBeNull();
  cleanups.push(() => server!.stop());
  await (async () => {
    const stderr = { text: "" };
    const proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc.kill("SIGKILL"); });
    void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }
  })();

  // The ledger is the platform's; this account's serve worker hosts the workbench and the Console consumes the rows.
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const bind = (conversationId: string, mode: "private_task" | "conversation") => {
    registry.discover({ provider: "workbench", connectionId: "c1", conversationId, conversationKind: "direct", displayName: conversationId, seenAt: 1 });
    const bound = registry.bindGroup("c1", conversationId, agent.agentId, null, {});
    return mode === "private_task" ? registry.setInstallationTaskMode(bound.installationId, "private_task", bound.revision) : bound;
  };
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "wb-e2e",
    resolveSender: (s, intake) => intake.provider === "workbench" ? resolveWorkbenchSender(s, intake, (id) => enabled.get(id) === true) : null,
    admission: ({ userId, intake }) => decideWorkbenchAdmission({ userId, intake, userEnabled: enabled.get(userId) === true }),
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
  });
  service.setChannelPublisher(coordinator);
  const pump = new PrivateTaskDeliveryPump({ ledger, hostAccountId: U1, send: createChannelDeliverySend(dispatch.channel), owner: "wb-e2e-pump" });
  // `account: U1` is the account worker's own configuration; the root process / a root bearer session has none.
  const dispatcherFor = (account: string | null) => new Dispatcher({
    ...dispatch.dependencies,
    privateTaskIntake: { port: createLedgerIntakePort(ledger), hostAccountId: U1, ...(account === null ? {} : { workbenchAccountId: account }) },
  });
  const dispatcher = dispatcherFor(U1);
  let n = 0;
  const say = (conversationId: string, text: string, senderId = WORKBENCH_SENDER_ID) => registry.acceptEvent({
    provider: "workbench", connectionId: "c1", transportEventId: `e-${++n}`, conversationId, conversationKind: "direct", conversationTitle: conversationId,
    senderId, senderDisplayName: "Operator", mentioned: true, messageType: "text", text, occurredAt: 0, receivedAt: 0,
  } as ChannelEvent);
  const sends = () => dispatch.channel.sent.map((s) => ({ target: JSON.stringify(s.target), kind: (s.target as { conversationKind?: string }).conversationKind ?? "", text: s.message.text }));
  const tick = async (d: Dispatcher = dispatcher) => { await d.tick(); await coordinator.tick(); await pump.tick(); };
  const settle = async (done: () => boolean, ms = 90_000) => {
    const end = Date.now() + ms;
    for (;;) { await tick(); if (done()) return; if (Date.now() > end) throw new Error("timeout; sends=" + JSON.stringify(sends())); await Bun.sleep(25); }
  };
  const quiet = async (rounds = 12, d: Dispatcher = dispatcher) => { for (let i = 0; i < rounds; i += 1) { await tick(d); await Bun.sleep(25); } };
  const intakes = () => ledger.listIntake({ limit: 100 });
  const taskIds = () => intakes().map((r) => r.requestId).filter((id): id is string => id !== null);
  const trace = async (user: string, id: string) => (await service.trace(user, id, { after: 0, limit: 500 })).steps.map((s) => s.kind);
  return { dispatch, registry, service, ledger, coordinator, upstream, bind, say, sends, settle, quiet, tick, intakes, taskIds, trace, dispatcherFor, enabled, agent };
}

const textsTo = (h: Awaited<ReturnType<typeof harness>>, needle: string) => h.sends().filter((s) => s.target.includes(needle)).map((s) => s.text);

describe("workbench private tasks end to end (real executor child)", () => {
  test("task, memory, question, 新会话, refusals and the untouched conversation mode", async () => {
    const h = await harness({ "M-HELLO": [], "M-MEM": [], "M-ASK": ["ask"], "M-FRESH": [] });
    h.bind("priv", "private_task"); h.bind("plain", "conversation");
    const results = (conversation: string) => textsTo(h, conversation);

    // the signed-in user's message is their own personal task; the answer comes back into the same workbench conversation
    h.say("priv", "M-HELLO please");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-HELLO")));
    expect(results("priv")[0]).not.toContain("Done");
    const first = h.taskIds()[0]!;
    expect(h.intakes()[0]).toMatchObject({ provider: "workbench", userId: U1, hostAccountId: U1, agentOwnerId: U1, outcome: "task",
      connectionScope: "workbench:c1:" + U1, sender: { clientId: "c1", corpId: U1, subjectKind: "account", subjectId: U1 } });
    expect((await h.service.task(U1, first)).request.source).toMatchObject({ provider: "workbench", conversationId: "priv" });
    await h.quiet(4);
    const steps = await h.trace(U1, first);
    for (const kind of ["channel.ingress", "task.admitted", "run.settled", "channel.delivered"]) expect(steps).toContain(kind);
    expect((await h.service.tasks(U2, 50)).length).toBe(0);
    // finalized delivery to the account's 1:1 target, never a group
    expect(h.sends().find((s) => s.text.includes("Done M-HELLO"))!.kind).toBe("direct");
    // the private task never ran the in-process conversation
    expect(h.dispatch.runtime.calls).toHaveLength(0);

    // the same conversation continues the session
    h.say("priv", "M-MEM follow up");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-MEM")));
    expect(h.upstream.log.requests.filter((r) => r.includes("M-MEM")).at(-1)!).toContain("M-HELLO");

    // question -> the next message answers it on the SAME task
    h.say("priv", "M-ASK start");
    await h.settle(() => results("priv").some((t) => t.includes("Which project?")));
    const asked = new Set(h.taskIds()).size;
    h.say("priv", "Project Atlas");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-ASK")));
    expect(new Set(h.taskIds()).size).toBe(asked);

    // 新会话: the next task does not see the earlier context
    h.say("priv", "新会话");
    await h.settle(() => results("priv").some((t) => t.includes("已开始新会话")));
    h.say("priv", "M-FRESH again");
    await h.settle(() => results("priv").some((t) => t.includes("Done M-FRESH")));
    expect(h.upstream.log.requests.filter((r) => r.includes("M-FRESH")).at(-1)!).not.toContain("M-HELLO");

    // another user's account or a foreign Agent never becomes a task (rows as a compromised or confused writer would leave them)
    const tasksBefore = h.taskIds().length;
    const forged = (messageId: string, over: Record<string, unknown>) => h.ledger.submitIntake({
      provider: "workbench", hostAccountId: U1, connectionId: "c1", installationId: "inst", conversationId: "priv", conversationKind: "direct", messageId,
      sender: { clientId: "c1", corpId: U1, subjectKind: "account", subjectId: U1, displayName: "x" }, agentOwnerId: U1, agentId: h.agent.agentId,
      agentRevision: h.agent.revision, text: "M-HELLO forged", ...over,
    } as never).intakeId;
    const foreignSender = forged("f1", { sender: { clientId: "c1", corpId: U2, subjectKind: "account", subjectId: U2, displayName: "x" } });
    const foreignAgent = forged("f2", { agentOwnerId: U2 });
    await h.settle(() => [foreignSender, foreignAgent].every((id) => h.ledger.getIntake(id)?.state === "settled"));
    for (const id of [foreignSender, foreignAgent]) expect(h.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "workbench_identity_unavailable" });
    expect(h.taskIds().length).toBe(tasksBefore);
    expect((await h.service.tasks(U2, 50)).length).toBe(0);

    // a disabled account is refused at admission time
    h.enabled.set(U1, false);
    const disabled = forged("f3", {});
    await h.settle(() => h.ledger.getIntake(disabled)?.state === "settled");
    expect(h.ledger.getIntake(disabled)).toMatchObject({ outcome: "rejected" });
    h.enabled.set(U1, true);

    // a non-private workbench conversation is untouched: no intake row, the conversation runtime runs
    const rows = h.intakes().length;
    h.dispatch.runtime.calls.length = 0;
    h.say("plain", "hello there");
    await h.quiet(20);
    expect(h.intakes().length).toBe(rows);
    expect(h.dispatch.runtime.calls.length).toBeGreaterThan(0);
  }, 300_000);

  test("cancel while a task is held running delivers the cancelled text", async () => {
    const h = await harness({ "M-HOLD": ["hold"] });
    h.bind("priv", "private_task");
    h.say("priv", "M-HOLD long job");
    await h.settle(() => h.taskIds().length === 1);
    const id = h.taskIds()[0]!;
    await h.quiet(8);
    h.say("priv", "取消");
    await h.settle(() => textsTo(h, "priv").some((t) => t.includes("取消")) && textsTo(h, "priv").length >= 3, 60_000);
    expect((await h.service.task(U1, id)).status).toBe("cancelled");
  }, 120_000);

  test("a root bearer session is told to sign in and nothing is written", async () => {
    const h = await harness({});
    h.bind("priv", "private_task");
    const root = h.dispatcherFor(null);
    h.say("priv", "M-HELLO as root");
    for (let i = 0; i < 20 && !textsTo(h, "priv").includes(PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT); i += 1) { await h.tick(root); await Bun.sleep(25); }
    expect(textsTo(h, "priv")).toEqual([PRIVATE_TASK_ACCOUNT_REQUIRED_TEXT]);
    expect(h.intakes()).toEqual([]);
    expect(h.dispatch.runtime.calls).toHaveLength(0);
  }, 120_000);

  test("another operator surface (a teammate peer) is not taken as the account's message", async () => {
    const h = await harness({});
    h.bind("priv", "private_task");
    h.say("priv", "M-HELLO from a peer", "agent:teammate");
    await h.quiet(10);
    expect(h.intakes()).toEqual([]);
  }, 120_000);
});
