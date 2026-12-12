// Workbench private tasks, slice W3, coordinator half: the running-state delivery (latest only, host step titles), one approval card
// per pending approval (DWS and self configuration), and the owner's decision path through the ledger. REAL: PersonalToolsService
// (stub executor link, like personal-self-approval.test.ts), ChannelTaskLedger and ChannelTaskCoordinator.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { decideWorkbenchAdmission, resolveWorkbenchSender } from "../src/accounts/personal-tools/channel-admission.ts";
import { ChannelTaskCoordinator, trimNarrationSteps, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, type ClaimedDelivery } from "../src/accounts/personal-tools/channel-ledger.ts";
import { WORKBENCH_APPROVAL_TEXT } from "../src/accounts/personal-tools/channel-messages.ts";
import type { SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import type { TraceStep } from "../src/trace/run-trace.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 600; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wb-coordinator-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  // The owner worker, reduced to revision CAS, classification and acknowledgement.
  const writes: Array<{ patch: Record<string, unknown>; actor: string }> = [];
  let def = structuredClone(agent) as typeof agent;
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (body.expectedRevision !== def.revision) return { status: 409, body: { code: "revision_conflict" } };
    const next = { ...def, ...body.patch } as typeof def;
    const { items } = classifyAgentChange(def, next);
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    def = { ...next, revision: def.revision + 1 };
    writes.push({ patch: body.patch, actor: body.actor });
    return { status: 200, body: { revision: def.revision, items } };
  };
  const held = Promise.withResolvers<{ status: string }>();
  const state = { onDispatch: null as null | ((port: import("../src/loops/protocol.ts").LoopExecutionPort | null) => Promise<void>), loop: null as import("../src/loops/protocol.ts").LoopExecutionPort | null, self: null as SelfExecutionPort | null, skills: null as unknown, inputs: [] as string[] };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { state.loop = a.loop ?? null; state.self = a.self ?? null; state.inputs.push(String(a.input.message)); await state.onDispatch?.(state.loop); return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true, updateAgent,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const clock = { t: 1_800_000_000_000 };
  const ports = (over: Partial<ChannelTaskCoordinatorPorts> = {}): ChannelTaskCoordinatorPorts => ({
    ledger, tasks: service, owner: "wb-coord", now: () => clock.t,
    resolveSender: (s, intake) => intake.provider === "workbench" ? resolveWorkbenchSender(s, intake, id => id === A || id === B) : null,
    admission: ({ userId, intake }) => decideWorkbenchAdmission({ userId, intake, userEnabled: true }),
    loadAgent: ref => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    ...over,
  });
  let n = 0;
  const submit = (text = "go", over: Record<string, unknown> = {}) => ledger.submitIntake({
    provider: "workbench", hostAccountId: A, connectionId: "c1", installationId: "inst", conversationId: "priv", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "c1", corpId: A, subjectKind: "account", subjectId: A, displayName: "Op" }, agentOwnerId: A, agentId: agent.agentId, agentRevision: agent.revision, text, ...over,
  } as never).intakeId;
  /** Hands out and settles every outstanding delivery (the pump's job), returning what was sent in order. */
  const drain = (): ClaimedDelivery[] => {
    const out: ClaimedDelivery[] = [];
    for (let more = true; more;) {
      const batch = ledger.claimDeliveries("pump", { hostAccountId: A, limit: 100 });
      more = batch.length > 0;
      for (const d of batch) { out.push(d); ledger.settleDelivery("pump", d.deliveryId, { status: "sent" }); }
    }
    return out;
  };
  const start = async (coordinator: ChannelTaskCoordinator, text = "go") => {
    const intakeId = submit(text);
    await until(async () => { await coordinator.tick(); return ledger.getIntake(intakeId)?.requestId != null; });
    await until(() => state.self !== null);
    return { intakeId, requestId: ledger.getIntake(intakeId)!.requestId! };
  };
  const tick = async (coordinator: ChannelTaskCoordinator, times = 1) => { for (let i = 0; i < times; i += 1) { clock.t += 3_000; await coordinator.tick(); } };
  let renames = 0;
  /** A direct-only self change: it writes at once and leaves the task running, so it adds exactly one new host step. */
  const rename = async (name: string) => { await state.self!.invoke("update_config", { expected_revision: def.revision, patch: { displayName: name } }, ctx(`rename-${++renames}`)); };
  return { registry, agent, service, ledger, clock, ports, rename, submit, drain, start, tick, state, writes, held, def: () => def };
}
/** The real service with `trace` replaced by a script, so a test chooses the steps (any origin) the narration sees. */
function scripted(f: ReturnType<typeof fixture>, over: { status?: () => string } = {}) {
  const steps: TraceStep[] = [];
  const state = { fail: false, reads: 0 };
  const trace = async (_user: string, _id: string, options: { after: number; limit: number }) => {
    state.reads += 1;
    if (state.fail) throw new Error("trace unavailable");
    const page = steps.filter(s => s.seq > options.after).slice(0, options.limit);
    const last = page.at(-1)?.seq ?? options.after;
    return { taskId: "t", steps: page, nextAfter: last, hasMore: steps.some(s => s.seq > last), total: steps.length };
  };
  const tasks = {
    admitChannelTask: f.service.admitChannelTask.bind(f.service), recordChannelStep: f.service.recordChannelStep.bind(f.service),
    replyChannelTask: f.service.replyChannelTask.bind(f.service), cancelTask: f.service.cancelTask.bind(f.service), trace,
    channelTaskOutcome: async (...a: Parameters<typeof f.service.channelTaskOutcome>) => {
      const real = await f.service.channelTaskOutcome(...a);
      return over.status === undefined ? real : { ...real, status: over.status() as never };
    },
    task: f.service.task.bind(f.service), decideApproval: f.service.decideApproval.bind(f.service),
  };
  const push = (kind: string, detail: Record<string, unknown> = {}, origin: "host" | "runtime" = "runtime") => {
    steps.push({ seq: steps.length + 1, at: 0, origin, kind, level: "info", title: kind, detail: detail as never } as TraceStep);
  };
  return { tasks, push, steps, state };
}
const statuses = (sent: ClaimedDelivery[]) => sent.filter(d => d.kind === "status").map(d => JSON.parse(d.cardJson!) as Record<string, any>);
const cards = (sent: ClaimedDelivery[]) => sent.filter(d => d.kind === "approval_needed");

test("tool-free Workbench shares survive ledger reopen and keep the first source on replay", () => {
  const root = mkdtempSync(join(tmpdir(), "wb-empty-share-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let ledger = ChannelTaskLedger.open(root);
  cleanups.push(() => ledger.close());
  const source = { accountId: B, pluginIds: [], bindingEpoch: 7 };
  const input = {
    provider: "workbench" as const, hostAccountId: A, connectionId: "c1", installationId: "shared:test",
    conversationId: "shared:test", conversationKind: "direct" as const, messageId: "m1",
    sender: { clientId: "c1", corpId: A, subjectKind: "account" as const, subjectId: A, displayName: "Op" },
    agentOwnerId: B, agentId: "agent", agentRevision: 1, text: "hello", capabilitySource: source,
  };
  const first = ledger.submitIntake(input);
  expect(ledger.getIntake(first.intakeId)?.capabilitySource).toEqual(source);
  ledger.close();
  ledger = ChannelTaskLedger.open(root);
  expect(ledger.submitIntake({ ...input, capabilitySource: { ...source, pluginIds: ["dws"], bindingEpoch: 8 } })).toEqual({ ...first, created: false });
  expect(ledger.claimIntakeById("worker", first.intakeId)?.capabilitySource).toEqual(source);
  expect(ledger.getIntake(first.intakeId)?.capabilitySource).toEqual(source);
});

test("room commands use the raw addressed message while new tasks receive Group context", async () => {
  const f = fixture();
  let raw = "go";
  const c = new ChannelTaskCoordinator(f.ports({
    resolveCapabilitySource: () => ({ accountId: B, pluginIds: ["dws"] }), admission: () => ({ allowed: true }),
    workbenchRoomInput: () => ({ message: raw, input: "Group context for new task" }),
  }));
  const scope = { agentOwnerId: B, conversationId: "roomtask:test", conversationKind: "group", capabilitySource: { accountId: B, pluginIds: ["dws"], bindingEpoch: 1 } };
  const first = f.submit("wrapped Group context go", scope);
  await until(async () => { await c.tick(); return f.ledger.getIntake(first)?.requestId != null; });
  await until(() => f.state.inputs.length === 1);
  expect(f.state.inputs[0]).toBe("Group context for new task");
  raw = "取消";
  const cancel = f.submit("wrapped Group context cancel", scope);
  await f.tick(c);
  expect(f.ledger.getIntake(cancel)?.outcome).toBe("command");
  expect((await f.service.task(B, f.ledger.getIntake(first)!.requestId!)).request.revokedAt).not.toBeNull();
  f.held.resolve({ status: "cancelled" });
});

test("Group-shared Workbench calls use the owner's principal and cancel when sharing is withdrawn", async () => {
  const f = fixture();
  let shared = true;
  const c = new ChannelTaskCoordinator(f.ports({
    resolveCapabilitySource: () => shared ? { accountId: B, pluginIds: ["dws"] } : { refused: "share_changed" },
    admission: () => ({ allowed: true }),
  }));
  const intakeId = f.submit("go", { agentOwnerId: B, capabilitySource: { accountId: B, pluginIds: ["dws"], bindingEpoch: 1 } });
  await until(async () => { await c.tick(); return f.ledger.getIntake(intakeId)?.requestId != null; });
  expect(f.ledger.getIntake(intakeId)!.userId).toBe(B);
  const requestId = f.ledger.getIntake(intakeId)!.requestId!;
  shared = false;
  await f.tick(c);
  expect((await f.service.task(B, requestId)).request.revokedAt).not.toBeNull();
  f.held.resolve({ status: "cancelled" });
});

describe("running state", () => {
  test("a status delivery carries state, constant start time and the latest host step; only the latest survives; terminal states add none", async () => {
    const f = fixture();
    const c = new ChannelTaskCoordinator(f.ports());
    const { intakeId, requestId } = await f.start(c);
    await f.tick(c, 2);
    // nothing was sent yet: however many passes ran, one row holds the latest state
    const rows = f.ledger.listDeliveries({ intakeId }).filter(d => d.dedupeKey === `status:${requestId}`);
    expect(rows).toHaveLength(1);
    const first = statuses(f.drain());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: "status", requestId, state: "running", since: f.ledger.getIntake(intakeId)!.receivedAt });
    expect(first[0]!.step).toBe("先理一下这个问题，看看相关上下文…"); // calm human monologue fallback until the model speaks
    expect(first[0]!.recent).toBeUndefined();
    // a host step that the narration does not read changes nothing: no new card
    await f.rename("N1");
    await f.tick(c);
    expect(statuses(f.drain())).toEqual([]);
    // bookkeeping steps never show: the delivery receipts the coordinator writes itself are skipped
    await f.tick(c, 2);
    expect(statuses(f.drain())).toEqual([]);
    expect(f.ledger.listDeliveries({ intakeId }).filter(d => d.dedupeKey.startsWith("status:"))).toHaveLength(1);
    // unchanged state and step queue nothing; a model-looking channel step is skipped
    f.service.recordChannelStep(A, requestId, { kind: "channel.reply", title: "助手说：我搞定了", detail: {} });
    await f.tick(c);
    expect(statuses(f.drain())).toEqual([]);
    // the task ends: the result is delivered and no status follows it
    f.held.resolve({ status: "completed" });
    await until(async () => { await f.tick(c); return f.ledger.listDeliveries({ intakeId }).some(d => d.dedupeKey === "result"); });
    const tail = f.drain();
    expect(tail.at(-1)!.dedupeKey).toBe("result");
    await f.tick(c, 3);
    expect(f.drain()).toEqual([]);
  });

  test("the status is re-offered after a restart and a status row being sent is never changed under the pump", async () => {
    const f = fixture();
    const script = scripted(f);
    script.push("run.started");
    const c = new ChannelTaskCoordinator(f.ports({ tasks: script.tasks as never }));
    const { intakeId, requestId } = await f.start(c);
    await f.tick(c);
    const [sending] = f.ledger.claimDeliveries("pump", { hostAccountId: A, limit: 5 });
    expect(sending!.dedupeKey).toBe(`status:${requestId}`);
    expect(JSON.parse(sending!.cardJson!).step).toBe("先理一下这个问题，看看相关上下文…");
    script.push("model.text", { text: "我先查一下资料。" });
    script.push("model.tool.request.completed", { name: "web_search", arguments: { query: "q" } });
    await f.tick(c);
    // being sent: untouched; the new step is offered again once the send settled
    expect(JSON.parse(sending!.cardJson!).step).toBe("先理一下这个问题，看看相关上下文…");
    f.ledger.settleDelivery("pump", sending!.deliveryId, { status: "sent" });
    await f.tick(c);
    expect(statuses(f.drain()).map(s => s.step)).toEqual(["我先查一下资料。"]);
    // a coordinator that restarted re-offers the current state once (idempotent, one row)
    const again = new ChannelTaskCoordinator(f.ports({ owner: "wb-coord-2", tasks: script.tasks as never }));
    await f.tick(again, 2);
    expect(statuses(f.drain()).map(s => s.step)).toEqual(["我先查一下资料。"]);
    expect(f.ledger.listDeliveries({ intakeId }).filter(d => d.dedupeKey.startsWith("status:"))).toHaveLength(1);
  });

  test("narration: human intent monologue hides tool/skill chatter and rolls up to 4 thoughts", async () => {
    const f = fixture();
    const script = scripted(f);
    script.push("task.admitted", {}, "host"); script.push("run.started");
    const c = new ChannelTaskCoordinator(f.ports({ tasks: script.tasks as never }));
    await f.start(c);
    await f.tick(c);
    expect(statuses(f.drain()).map(s => s.step)).toEqual(["先理一下这个问题，看看相关上下文…"]);
    // silent tool calls never emit raw tool/skill chatter
    script.push("model.requested"); script.push("model.tool.request.completed", { projected_tool_name: "web_search", arguments: { query: "季度财报" } });
    await f.tick(c);
    expect(statuses(f.drain())).toEqual([]);
    // model intent monologue surfaces cleanly
    script.push("model.requested"); script.push("model.text", { text: "先查一下本季度的财务口径。" });
    script.push("model.tool.request.completed", { name: "skill.activate", arguments: { name: "finance" } });
    await f.tick(c);
    expect(statuses(f.drain())[0]).toMatchObject({ state: "running", step: "先查一下本季度的财务口径。" });
    // subsequent thoughts roll into recent (up to 3 earlier + 1 current = 4)
    script.push("model.requested"); script.push("model.text", { text: "我对比一下去年的数字。" });
    script.push("model.tool.request.completed", { name: "read", arguments: { path: "/ws/data/q3.csv" } });
    await f.tick(c);
    expect(statuses(f.drain())[0]).toMatchObject({ step: "我对比一下去年的数字。", recent: ["先查一下本季度的财务口径。"] });
    // plan findings also surface cleanly while hiding control.update_plan_item plumbing
    script.push("model.requested");
    script.push("model.tool.request.completed", { name: "control.update_plan_item", arguments: { status: "completed", note: "去年同期基线已核对完毕，差异主要在三季度研发投入。" } });
    await f.tick(c);
    expect(statuses(f.drain())[0]).toMatchObject({
      step: "去年同期基线已核对完毕，差异主要在三季度研发投入。",
      recent: ["先查一下本季度的财务口径。", "我对比一下去年的数字。"],
    });
    // no change, no card (the dedup key covers step and recent)
    await f.tick(c, 3);
    expect(statuses(f.drain())).toEqual([]);
  });

  test("narration privacy: answer-like prose, tool plumbing and secret-looking arguments never reach the status card", async () => {
    const f = fixture();
    const script = scripted(f);
    script.push("run.started");
    const answer = "# 结论\n\n根据 SECRET-ANSWER-TEXT 的分析，我们应当在第四季度削减预算并重组团队。详细理由如下：第一，成本过高；第二，收益不足。";
    script.push("model.requested"); script.push("model.text", { text: answer });
    const c = new ChannelTaskCoordinator(f.ports({ tasks: script.tasks as never }));
    await f.start(c);
    const all: string[] = [];
    await f.tick(c); all.push(...f.drain().map(d => d.cardJson ?? ""));
    // answer text of a turn without tools is never a note
    expect(all.join("")).not.toContain("SECRET-ANSWER-TEXT");
    // a long note-shaped prose that came with a tool request is refused too; a secret in the arguments is not echoed
    script.push("model.requested"); script.push("model.text", { text: answer });
    script.push("model.tool.request.completed", { name: "bash", arguments: { command: "curl -H 'Authorization: Bearer sk-live-SECRETARG123456789' https://x.test" } });
    await f.tick(c); all.push(...f.drain().map(d => d.cardJson ?? ""));
    script.push("model.requested");
    script.push("model.tool.request.completed", { name: "web_fetch", arguments: { url: "https://user:SECRETURLPASS@host.example/path?token=SECRETQUERY" } });
    await f.tick(c); all.push(...f.drain().map(d => d.cardJson ?? ""));
    script.push("model.requested");
    script.push("model.tool.request.completed", { name: "mcp__srv__lookup_deadbeef", arguments: { api_key: "SECRETKEYVALUE" } });
    await f.tick(c); all.push(...f.drain().map(d => d.cardJson ?? ""));
    const text = all.join("\n");
    expect(text).not.toContain("正在使用工具");
    for (const secret of ["SECRET-ANSWER-TEXT", "SECRETARG", "SECRETURLPASS", "SECRETQUERY", "SECRETKEYVALUE", "curl", "结论", "host.example"]) expect(text).not.toContain(secret);
  });

  test("narration: waiting states show no step, a delegated viewer gets anonymous fallback, trace errors keep the last line", async () => {
    const f = fixture();
    let status = "running";
    const script = scripted(f, { status: () => status });
    script.push("run.started");
    const c = new ChannelTaskCoordinator(f.ports({ tasks: script.tasks as never }));
    await f.start(c);
    await f.tick(c);
    expect(statuses(f.drain()).map(s => s.step)).toEqual(["先理一下这个问题，看看相关上下文…"]);
    // a failing trace read: the previous line stands, the pass survives, no card
    script.state.fail = true;
    script.push("model.requested"); script.push("model.text", { text: "我去查一下最新的发布记录。" });
    script.push("model.tool.request.completed", { name: "web_search", arguments: { query: "x" } });
    await f.tick(c, 2);
    expect(statuses(f.drain())).toEqual([]);
    script.state.fail = false;
    await f.tick(c);
    expect(statuses(f.drain()).map(s => s.step)).toEqual(["我去查一下最新的发布记录。"]);
    // waiting for the person: the old line would mislead, so the step is empty
    status = "waiting_for_input";
    await f.tick(c);
    expect(statuses(f.drain())).toMatchObject([{ state: "waiting_for_input", step: "" }]);
    status = "running";
    await f.tick(c);
    expect(statuses(f.drain()).map(s => s.step)).toEqual(["我去查一下最新的发布记录。"]);
  });

  test("narration: a Group-shared (delegated) task never leaks owner tool names or arguments", async () => {
    const f = fixture();
    const script = scripted(f);
    script.push("run.started");
    script.push("model.requested"); script.push("model.tool.request.completed", { name: "web_search", arguments: { query: "OWNER-PRIVATE-QUERY" } });
    const c = new ChannelTaskCoordinator(f.ports({ tasks: script.tasks as never, resolveCapabilitySource: () => ({ accountId: B, pluginIds: ["dws"] }), admission: () => ({ allowed: true }) }));
    const intakeId = f.submit("go", { agentOwnerId: B, capabilitySource: { accountId: B, pluginIds: ["dws"], bindingEpoch: 1 } });
    await until(async () => { await c.tick(); return f.ledger.getIntake(intakeId)?.requestId != null; });
    await f.tick(c, 2);
    const sent = statuses(f.drain());
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toContain("OWNER-PRIVATE-QUERY");
    expect(sent.at(-1)!.step).toBe("先理一下这个问题，看看相关上下文…");
    f.held.resolve({ status: "cancelled" });
  });

  test("narration memory: lifecycle steps and only the newest others are kept", () => {
    const mk = (seq: number, kind: string): TraceStep => ({ seq, at: 0, origin: "runtime", kind, level: "info", title: "" });
    const steps = [mk(1, "task.admitted"), mk(2, "run.started"), ...Array.from({ length: 5_000 }, (_, i) => mk(3 + i, "model.tool.request.completed")), mk(5_003, "run.completed")];
    const trimmed = trimNarrationSteps(steps);
    expect(trimmed.length).toBe(400 + 3);
    expect(trimmed.slice(0, 2).map(s => s.kind)).toEqual(["task.admitted", "run.started"]);
    expect(trimmed.at(-1)!.kind).toBe("run.completed");
    expect(trimmed[2]!.seq).toBe(5_003 - 400);
    expect(trimNarrationSteps(steps.slice(0, 10))).toHaveLength(10);
  });

  test("a DingTalk task gets no status delivery", async () => {
    const f = fixture();
    const c = new ChannelTaskCoordinator(f.ports({
      resolveSender: () => ({ userId: A }), admission: () => ({ allowed: true }),
    }));
    const intakeId = f.submit("hello", { provider: "dingtalk", hostAccountId: A, sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "Ada" } });
    await until(async () => { await c.tick(); return f.ledger.getIntake(intakeId)?.requestId != null; });
    await f.tick(c, 3);
    expect(f.ledger.listDeliveries({ intakeId }).filter(d => d.kind === "status")).toEqual([]);
  });
});

describe("approval cards", () => {
  // The proposing call waits for the owner, so it is started and the card is read from what the coordinator delivers meanwhile.
  const propose = async (f: ReturnType<typeof fixture>, requestId: string, patch: Record<string, unknown>, callId: string) => {
    void f.state.self!.invoke("update_config", { expected_revision: 1, patch }, ctx(callId));
    await until(async () => ((await f.service.task(A, requestId)).selfApprovals ?? []).length === 1);
  };

  test("a self-configuration approval is delivered once as a card with host-rendered items; a second one does not change the status", async () => {
    const f = fixture();
    const c = new ChannelTaskCoordinator(f.ports());
    const { intakeId, requestId } = await f.start(c);
    await f.tick(c, 2); f.drain();
    await propose(f, requestId, { modelId: "fixture.other", displayName: "Renamed" }, "c1");
    await f.tick(c, 2);
    const sent = f.drain();
    expect(statuses(sent).map(s => s.state)).toEqual(["waiting_for_approval"]);
    const first = cards(sent);
    expect(first).toHaveLength(1);
    const approval = (await f.service.task(A, requestId)).selfApprovals![0]!;
    expect(first[0]).toMatchObject({ dedupeKey: `approval:${approval.approvalId}`, text: WORKBENCH_APPROVAL_TEXT });
    const card = JSON.parse(first[0]!.cardJson!);
    expect(card).toMatchObject({ kind: "approval", requestId, approvalId: approval.approvalId, approvalKind: "agent_config", revision: 1, expiresAt: approval.expiresAt });
    expect(card.items).toContainEqual({ label: "模型", action: "set", tier: "confirm", before: "fixture.model", after: "fixture.other" });
    expect(card.items).toContainEqual(expect.objectContaining({ label: "显示名称", tier: "direct", before: "Assistant", after: "Renamed" }));
    // no numbered DingTalk-style text beside the card
    expect(f.ledger.listDeliveries({ intakeId }).filter(d => /^approval:\d+$/u.test(d.dedupeKey))).toEqual([]);
    // checked on every pass: nothing more is queued while it is the same approval
    await f.tick(c, 3);
    expect(f.drain()).toEqual([]);
    // a second approval while still waiting: a second card, the status row untouched (still sent, not re-queued)
    await propose(f, requestId, { knowloomKbs: ["kb-1"] }, "c2");
    await f.tick(c, 2);
    const later = f.drain();
    expect(cards(later)).toHaveLength(1);
    expect(statuses(later)).toEqual([]);
    expect(JSON.parse(cards(later)[0]!.cardJson!).approvalId).not.toBe(approval.approvalId);
    expect(f.ledger.listDeliveries({ intakeId }).filter(d => d.dedupeKey.startsWith("approval:") && d.kind === "approval_needed")).toHaveLength(2);
    // a restarted coordinator offers the same two cards again without duplicating them
    const restarted = new ChannelTaskCoordinator(f.ports({ owner: "wb-coord-2" }));
    await f.tick(restarted, 3);
    expect(cards(f.drain())).toEqual([]);
    expect(f.ledger.listDeliveries({ intakeId }).filter(d => d.kind === "approval_needed")).toHaveLength(2);
  });

  test("a DWS approval is delivered as a card with its summary, revision and expiry", async () => {
    const f = fixture();
    const dws = { approvalId: "dws-ap-1", operationId: "o", requestId: "", actionId: "dws.todo.self.create", digest: "d", provider: "dws", bindingGeneration: 1, approvalClass: "caller_exact",
      targetSummary: "我的待办", effectSummary: "创建待办「评审路线图」", operationRevision: 1, revision: 7, state: "pending", createdAt: f.clock.t, expiresAt: f.clock.t + 600_000 };
    let pending = true;
    const tasks = {
      admitChannelTask: f.service.admitChannelTask.bind(f.service), recordChannelStep: f.service.recordChannelStep.bind(f.service),
      replyChannelTask: f.service.replyChannelTask.bind(f.service), cancelTask: f.service.cancelTask.bind(f.service), trace: f.service.trace.bind(f.service),
      channelTaskOutcome: async (...a: Parameters<typeof f.service.channelTaskOutcome>) => ({ ...(await f.service.channelTaskOutcome(...a)), status: pending ? "waiting_for_approval" as const : "running" as const }),
      task: async (...a: Parameters<typeof f.service.task>) => ({ ...(await f.service.task(...a)), approvals: pending ? [{ ...dws, requestId: a[1] }] : [] }),
      decideApproval: async (...a: Parameters<typeof f.service.decideApproval>) => { pending = false; return f.service.task(a[0], a[1]); },
    };
    const c = new ChannelTaskCoordinator(f.ports({ tasks: tasks as never }));
    const { intakeId, requestId } = await f.start(c);
    await f.tick(c, 3);
    const sent = f.drain();
    expect(statuses(sent).map(s => s.state)).toEqual(["waiting_for_approval"]);
    expect(cards(sent)).toHaveLength(1);
    expect(cards(sent)[0]).toMatchObject({ dedupeKey: "approval:dws-ap-1", text: WORKBENCH_APPROVAL_TEXT });
    expect(JSON.parse(cards(sent)[0]!.cardJson!)).toEqual({ kind: "approval", requestId, approvalId: "dws-ap-1", approvalKind: "dws", revision: 7,
      summary: { target: "我的待办", effect: "创建待办「评审路线图」" }, expiresAt: dws.expiresAt });
    expect(f.ledger.listDeliveries({ intakeId }).some(d => d.dedupeKey === "approval:1")).toBe(false);
  });
});

describe("the owner's decision", () => {
  const setup = async () => {
    const f = fixture();
    const c = new ChannelTaskCoordinator(f.ports());
    const { intakeId, requestId } = await f.start(c);
    // The proposing call waits for the owner's decision; the card is what the coordinator delivers while it waits.
    void f.state.self!.invoke("update_config", { expected_revision: 1, patch: { modelId: "fixture.other", displayName: "Renamed" } }, ctx());
    await until(async () => ((await f.service.task(A, requestId)).selfApprovals ?? []).length === 1);
    await f.tick(c, 2); f.drain();
    const approval = (await f.service.task(A, requestId)).selfApprovals![0]!;
    const decide = (over: Record<string, unknown> = {}) => f.ledger.submitDecision({ requestId, approvalId: approval.approvalId, userId: A, conversationId: "priv", decision: "approve", expectedRevision: approval.revision, ...over } as never);
    const outcome = () => f.ledger.listDeliveries({ intakeId }).find(d => d.dedupeKey === `decision:${approval.approvalId}`);
    return { f, c, intakeId, requestId, approval, decide, outcome };
  };

  test("approve writes the frozen change as the owner, settles approved and queues a notice that updates the card", async () => {
    const { f, c, requestId, approval, decide, outcome } = await setup();
    const { decisionId } = decide();
    await f.tick(c);
    expect(f.writes).toEqual([{ patch: { modelId: "fixture.other", displayName: "Renamed" }, actor: A }]);
    expect(f.ledger.listDecisions({ requestId })).toMatchObject([{ decisionId, state: "settled", outcome: "approved" }]);
    expect(outcome()).toMatchObject({ kind: "notice", state: "queued" });
    const notice = f.drain().find(d => d.dedupeKey === `decision:${approval.approvalId}`)!;
    expect(notice.text).toBe("已批准");
    expect(JSON.parse(notice.cardJson!)).toEqual({ kind: "approval_outcome", requestId, approvalId: approval.approvalId, outcome: "approved" });
    expect((await f.service.trace(A, requestId, { after: 0, limit: 200 })).steps.map(s => s.kind)).toContain("channel.approval_decision");
  });

  test("the task completes while the approval is still pending: nothing settles it, and a later decision still applies", async () => {
    const { f, c, intakeId, requestId, approval, decide } = await setup();
    f.held.resolve({ status: "completed" });
    await until(async () => { await f.tick(c); return f.ledger.listDeliveries({ intakeId }).some(d => d.dedupeKey === "result"); });
    // the result is out, the approval is not touched: no outcome notice, no write, no decision row
    expect(f.drain().some(d => d.dedupeKey.startsWith("decision:"))).toBe(false);
    expect(f.writes).toEqual([]);
    expect((await f.service.task(A, requestId)).selfApprovals![0]).toMatchObject({ approvalId: approval.approvalId, state: "pending" });
    // the owner decides after the result (the Workbench route -> ledger decision): it applies as usual
    const { decisionId } = decide();
    await f.tick(c, 2);
    expect(f.writes).toEqual([{ patch: { modelId: "fixture.other", displayName: "Renamed" }, actor: A }]);
    expect(f.ledger.listDecisions({ requestId })).toMatchObject([{ decisionId, state: "settled", outcome: "approved" }]);
  });

  test("reject writes nothing", async () => {
    const { f, c, requestId, approval, decide } = await setup();
    decide({ decision: "reject" });
    await f.tick(c);
    expect(f.writes).toEqual([]);
    expect(f.ledger.listDecisions({ requestId })[0]).toMatchObject({ outcome: "rejected" });
    expect(JSON.parse(f.drain().find(d => d.dedupeKey === `decision:${approval.approvalId}`)!.cardJson!).outcome).toBe("rejected");
  });

  test("a stale revision, a moved Agent or an unknown approval settles 已过期或已变化 and writes nothing", async () => {
    for (const mode of ["revision", "moved", "unknown"] as const) {
      const { f, c, requestId, approval, decide } = await setup();
      if (mode === "moved") {
        // the Agent changed under the approval: the frozen write fails closed
        (f.def() as { revision: number }).revision += 1;
      }
      decide(mode === "revision" ? { expectedRevision: approval.revision + 4 } : mode === "unknown" ? { approvalId: "no-such-approval" } : {});
      await f.tick(c);
      expect(f.writes).toEqual([]);
      const row = f.ledger.listDecisions({ requestId })[0]!;
      expect(row.outcome).toBe("expired");
      const notice = f.drain().find(d => d.dedupeKey.startsWith("decision:"))!;
      expect(notice.text).toBe("已过期或已变化");
      expect(JSON.parse(notice.cardJson!).outcome).toBe("expired");
      cleanups.splice(0).reverse().forEach(cleanup => { try { cleanup(); } catch { /* best effort */ } });
    }
  });

  test("a decision for another account, another conversation or a DingTalk task is refused with no effect", async () => {
    const { f, c, requestId, approval, decide } = await setup();
    decide({ userId: B });
    await f.tick(c);
    expect(f.ledger.listDecisions({ requestId })[0]).toMatchObject({ outcome: "refused" });
    expect(f.writes).toEqual([]);
    const other = await setup();
    other.decide({ conversationId: "someone-elses" });
    await f.tick(other.c); await other.f.tick(other.c);
    expect(other.f.ledger.listDecisions({ requestId: other.requestId })[0]).toMatchObject({ outcome: "refused" });
    expect(other.f.writes).toEqual([]);
    expect(other.f.drain().some(d => d.dedupeKey.startsWith("decision:"))).toBe(false);
    // the approval is still pending and can still be decided by the right owner
    expect((await other.f.service.task(A, other.requestId)).selfApprovals![0]!.state).toBe("pending");
    void approval;
  });

  test("two coordinators never decide the same row twice", async () => {
    const { f, c, decide } = await setup();
    const second = new ChannelTaskCoordinator(f.ports({ owner: "wb-coord-2" }));
    decide();
    await Promise.all([f.tick(c), f.tick(second)]);
    await f.tick(c, 2);
    expect(f.writes).toHaveLength(1);
  });
});

test("queued Workbench loop revalidates its source and admits a generation as an ordinary Agent run", async () => {
  const f=fixture();
  f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});
  const c=new ChannelTaskCoordinator(f.ports());
  const anchorId=f.submit("monitor issues");
  const claimed=f.ledger.claimIntakeById("anchor",anchorId)!;
  f.ledger.settleIntake("anchor",anchorId,{outcome:"command",userId:A});
  const view=await c.reserveWorkbenchLoop(f.ledger.getIntake(anchorId)!,A,"monitor issues");
  const loop=f.service.loops().claimDue(f.clock.t)!;
  expect(loop.loopId).toBe(view.loopId);
  expect(await c.validateLoopSource(loop)).toBe(true);
  await c.admitLoopCycle(loop);
  await until(async()=>{await c.tick();return f.state.inputs.length>0;});
  expect(f.state.inputs[0]).toContain("monitor issues");
  expect(f.service.loops().get(loop.loopId)?.requestId).toBe(loop.requestId);
  f.held.resolve({status:"failed"});
});


test("production service binds the loop to the current run and seals wait only after closure", async () => {
  const f=fixture();
  const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});
  const c=new ChannelTaskCoordinator(f.ports());
  const intake=f.submit("Keep monitoring issues",{agentRevision:enabled.revision});
  await until(async()=>{await c.tick();return f.state.loop !== null;});
  const context={toolCallId:"call",signal:new AbortController().signal,deadlineAt:null};
  const started=await f.state.loop!.invoke("start",{goal:"Keep monitoring issues"},context);
  const loopId=String(started.loopId);
  await f.state.loop!.invoke("wait",{delay_seconds:15,checkpoint:"checked",summary:"unchanged"},context);
  expect(f.service.loops().get(loopId)?.status).toBe("running");
  f.held.resolve({status:"completed"});
  await until(()=>f.service.loops().get(loopId)?.status === "waiting");
  expect(f.service.loops().get(loopId)?.checkpoint).toBe("checked");
});

test("disabling continuous tasks pauses a queued loop before its first Agent run", async () => {
  const f=fixture();
  const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});
  const c=new ChannelTaskCoordinator(f.ports());
  const anchor=f.ledger.registerLoopAnchor({provider:"workbench",hostAccountId:A,connectionId:"c1",installationId:"inst",conversationId:"priv",conversationKind:"direct",messageId:"create-loop",sender:{clientId:"c1",corpId:A,subjectKind:"account",subjectId:A,displayName:"Op"},agentOwnerId:A,agentId:f.agent.agentId,agentRevision:enabled.revision,text:"monitor"});
  const view=await c.reserveWorkbenchLoop(anchor,A,"monitor");
  f.registry.updateAgent(f.agent.agentId,enabled.revision,{continuousTask:{enabled:false}});
  const { LoopScheduler }=await import("../src/loops/scheduler.ts");
  const scheduler=new LoopScheduler(f.service.loops(),{authorize:loop=>c.validateLoopSource(loop),admit:loop=>c.admitLoopCycle(loop)});
  await scheduler.tick(f.clock.t);
  expect(f.service.loops().get(view.loopId)?.status).toBe("paused");
  expect(f.state.inputs).toEqual([]);
});


test("two due cycles execute the Agent in the same session even when the checkpoint is unchanged", async () => {
  const f=fixture();
  const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});
  const c=new ChannelTaskCoordinator(f.ports());
  const anchor=f.ledger.registerLoopAnchor({provider:"workbench",hostAccountId:A,connectionId:"c1",installationId:"inst",conversationId:"priv",conversationKind:"direct",messageId:"cycle-create",sender:{clientId:"c1",corpId:A,subjectKind:"account",subjectId:A,displayName:"Op"},agentOwnerId:A,agentId:f.agent.agentId,agentRevision:enabled.revision,text:"monitor"});
  const view=await c.reserveWorkbenchLoop(anchor,A,"monitor");
  const { LoopScheduler }=await import("../src/loops/scheduler.ts");
  const scheduler=new LoopScheduler(f.service.loops(),{authorize:loop=>c.validateLoopSource(loop),admit:loop=>c.admitLoopCycle(loop)});
  f.state.onDispatch=async port=>{if(!port) throw new Error("loop missing"); await port.invoke("wait",{delay_seconds:15,checkpoint:"same",summary:"unchanged"},{toolCallId:"wait",signal:new AbortController().signal,deadlineAt:null});};
  await scheduler.tick(f.clock.t);
  await until(async()=>{await c.tick();return f.state.inputs.length===1;});
  f.held.resolve({status:"completed"});
  await until(()=>f.service.loops().get(view.loopId)?.status === "waiting");
  await scheduler.tick(f.clock.t+100000);
  await until(async()=>{await c.tick();return f.state.inputs.length===2;});
  await until(()=>f.service.loops().get(view.loopId)?.status === "waiting");
  expect(f.service.loops().get(view.loopId)?.generation).toBe(2);
  expect(f.state.inputs[1]).toContain("same");
});

test("shared Workbench source revocation pauses a queued loop without falling back to the member account", async () => {
  const f=fixture();
  const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});
  let shared=true;
  const c=new ChannelTaskCoordinator(f.ports({resolveCapabilitySource:()=>shared ? {accountId:B,pluginIds:["dws"]} : {refused:"revoked"},admission:()=>({allowed:true})}));
  const anchor=f.ledger.registerLoopAnchor({provider:"workbench",hostAccountId:A,connectionId:"c1",installationId:"shared",conversationId:"shared:1",conversationKind:"direct",messageId:"shared-loop",sender:{clientId:"c1",corpId:A,subjectKind:"account",subjectId:A,displayName:"Op"},agentOwnerId:B,agentId:f.agent.agentId,agentRevision:enabled.revision,text:"monitor",capabilitySource:{accountId:B,pluginIds:["dws"],bindingEpoch:1}});
  const view=await c.reserveWorkbenchLoop(anchor,A,"monitor");
  shared=false;
  const { LoopScheduler }=await import("../src/loops/scheduler.ts");
  const scheduler=new LoopScheduler(f.service.loops(),{authorize:loop=>c.validateLoopSource(loop),admit:loop=>c.admitLoopCycle(loop)});
  await scheduler.tick(f.clock.t);
  expect(f.service.loops().get(view.loopId)?.status).toBe("paused");
  expect(f.state.inputs).toEqual([]);
});

test("capability revocation during a cycle pauses it after the run closes", async () => {
  const f=fixture();
  const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});
  const c=new ChannelTaskCoordinator(f.ports());
  f.submit("Keep monitoring",{agentRevision:enabled.revision});
  await until(async()=>{await c.tick();return f.state.loop !== null;});
  const ctx={toolCallId:"call",signal:new AbortController().signal,deadlineAt:null};
  const started=await f.state.loop!.invoke("start",{goal:"monitor"},ctx);
  f.registry.updateAgent(f.agent.agentId,enabled.revision,{continuousTask:{enabled:false}});
  await expect(f.state.loop!.invoke("wait",{delay_seconds:15,checkpoint:"x",summary:"x"},ctx)).rejects.toThrow();
  f.held.resolve({status:"completed"});
  await until(()=>f.service.loops().get(String(started.loopId))?.status === "paused");
  expect(f.service.loops().get(String(started.loopId))?.status).toBe("paused");
});

test("disabling the capability before an uncooperative run exits leaves the loop paused", async () => {
 const f=fixture(); const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}}); const c=new ChannelTaskCoordinator(f.ports());
 f.submit("monitor",{agentRevision:enabled.revision}); await until(async()=>{await c.tick();return f.state.loop!==null;});
 const started=await f.state.loop!.invoke("start",{goal:"monitor"},{toolCallId:"x",signal:new AbortController().signal,deadlineAt:null});
 f.registry.updateAgent(f.agent.agentId,enabled.revision,{continuousTask:{enabled:false}});f.held.resolve({status:"completed"});
 await until(()=>!["running","pausing"].includes(f.service.loops().get(String(started.loopId))?.status ?? "running"));
 expect(f.service.loops().get(String(started.loopId))?.status).toBe("paused");
});

test("a human cancellation stops the active loop and its underlying run", async()=>{
 const f=fixture();const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});const c=new ChannelTaskCoordinator(f.ports());
 f.submit("monitor",{agentRevision:enabled.revision});await until(async()=>{await c.tick();return f.state.loop!==null;});
 const created=await f.state.loop!.invoke("start",{goal:"monitor"},{toolCallId:"x",signal:new AbortController().signal,deadlineAt:null});
 f.submit("取消",{agentRevision:enabled.revision});await c.tick();
 expect(f.service.loops().get(String(created.loopId))?.status).toBe("stopping");
 f.held.resolve({status:"cancelled"});
 await until(()=>f.service.loops().get(String(created.loopId))?.status === "stopped");
});

test("a run whose scheduler lease was taken over can no longer use loop tools",async()=>{
 const f=fixture();const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});const c=new ChannelTaskCoordinator(f.ports());
 f.submit("monitor",{agentRevision:enabled.revision});await until(async()=>{await c.tick();return f.state.loop!==null;});
 const ctx={toolCallId:"x",signal:new AbortController().signal,deadlineAt:null};
 await f.state.loop!.invoke("start",{goal:"monitor"},ctx);
 f.service.setLoopLeaseGuard(()=>false);
 await expect(f.state.loop!.invoke("wait",{delay_seconds:15,checkpoint:"x",summary:"x"},ctx)).rejects.toThrow();
 f.held.resolve({status:"cancelled"});
});

test("a human cancellation stops a sleeping loop even without a live task",async()=>{
 const f=fixture();const enabled=f.registry.updateAgent(f.agent.agentId,f.agent.revision,{continuousTask:{enabled:true}});const c=new ChannelTaskCoordinator(f.ports());
 const anchorId=f.submit("monitor",{agentRevision:enabled.revision});f.ledger.claimIntakeById("anchor",anchorId);f.ledger.settleIntake("anchor",anchorId,{outcome:"command",userId:A});
 const anchor=f.ledger.getIntake(anchorId)!;
 const {loopConversationKey}=await import("../src/loops/channel-steering.ts");
 const key=loopConversationKey({principal:A,provider:anchor.provider,connectionScope:anchor.connectionScope,conversationId:anchor.conversationId,ownerAccountId:anchor.agentOwnerId,agentId:anchor.agentId});
 const loop=f.service.loops().start({conversationKey:key,agentId:anchor.agentId,goal:"monitor",source:{},sessionKey:"s",requestId:crypto.randomUUID(),now:f.clock.t});
 f.service.loops().wait(loop.loopId,1,{wakeAt:f.clock.t+30000,checkpoint:"x",summary:"x"},f.clock.t);f.service.loops().settle(loop.loopId,1,loop.requestId!,f.clock.t);
 const cancel=f.submit("取消",{agentRevision:enabled.revision});await c.tick();
 expect(f.ledger.getIntake(cancel)?.reason).toBe("cancelled");expect(f.service.loops().get(loop.loopId)?.status).toBe("stopped");
});
