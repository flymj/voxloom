import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectWorkerRunEvents, stampPersonalRunRound } from "../src/app.ts";
import { bindParentLinkRunEventsSink, parentLinkRunEventsSink, parentLinkRunEventsSinkBound } from "../src/accounts/parent-link-run-events.ts";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { AccountWorkerManager, type AccountWorkerProcess, type AccountWorkerSpawnOptions } from "../src/accounts/worker-manager.ts";
import * as tenantLayout from "../src/accounts/tenant-layout.ts";
import * as proxyModule from "../src/admin/llm-proxy.ts";
import { attachWorkerPrivateTask, PrivateTaskParentLink } from "../src/accounts/private-task-channel.ts";
import { RUN_USER_EVENTS_ENVELOPE_TYPE } from "../src/accounts/personal-tools/parent-port.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { createCachedSyncStreamPort, type StreamCapabilities } from "../src/accounts/personal-tools/run-events/stream-port-cache.ts";
import type { PrivateTaskIpcPort } from "../src/accounts/private-task-channel.ts";
import type { FinalizedSend, MessageTarget, StreamStart, StreamUpdate } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import type { RuntimeOutputEvent } from "../src/domain.ts";
import type { RuntimePort } from "../src/dispatch/dispatcher.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* already gone */ } } });

type IpcListener = (message: unknown) => void;

interface IpcSide extends PrivateTaskIpcPort {
  readonly listeners: Set<IpcListener>;
}

function ipcPair(): [IpcSide, IpcSide] {
  const lanes: [Set<IpcListener>, Set<IpcListener>] = [new Set(), new Set()];
  const make = (own: 0 | 1): IpcSide => {
    const side: IpcSide = {
      listeners: lanes[own],
      connected: true,
      send(message: unknown) {
        lanes[own === 0 ? 1 : 0].forEach(listener => listener(message));
        return true;
      },
      on(event, listener) {
        if (event === "message") lanes[own].add(listener);
        return side;
      },
      removeListener(event, listener) {
        if (event === "message") lanes[own].delete(listener);
        return side;
      },
    };
    return side;
  };
  return [make(0), make(1)];
}

const target: MessageTarget = {
  connectionId: "c1", conversationId: "conv-1", conversationKind: "direct",
  senderId: "staff-1", inboundTransportEventId: "inbound-1",
};

test("worker onOutput projects through sendRunEvents into the root service sink", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-rew-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const layout = prepareAccountTenant(resolvePaths(root, {}), crypto.randomUUID());
  const [workerSide, rootSide] = ipcPair();
  const workerLink = attachWorkerPrivateTask({ send: async () => ({ providerMessageId: "m1", mode: "proactive" as const }) }, workerSide, {});
  const pushed: Array<{ runRef: string; envelope: unknown }> = [];
  const service = { pushRunUserEvents(runRef: string, envelope: unknown): void { pushed.push({ runRef, envelope }); } };
  const rootLink = new PrivateTaskParentLink({
    accountId: layout.accountId,
    layout,
    ledger: () => null,
    allowed: () => true,
    send: () => {},
    runEvents: parentLinkRunEventsSink(service),
  });
  rootSide.on("message", message => { rootLink.handle(message); });
  const event: RuntimeOutputEvent = { kind: "delta", outputId: "out-1", delta: "hello", sequence: 1, occurredAt: 1 };
  const base: RuntimePort = {
    resolveIntake: async () => { throw new Error("unused"); },
    run: async (input, options) => {
      await options?.onOutput?.(event);
      return { correlationId: input.correlationId, runtimeSessionId: "s1", runtimeRunId: "r1", status: "completed", resultText: "", errorText: "" };
    },
  };
  const input: GenericRunInput = {
    correlationId: "task-42", sessionScopeId: "scope-1", workspaceId: "ws-1",
    instructionRevision: 1, requestedCapabilities: [], instructions: [], modelId: "m", message: "hi",
  };
  await projectWorkerRunEvents(base, workerLink).run(input, { onOutput: async () => {} });
  expect(pushed.length).toBe(1);
  expect(pushed[0]?.runRef).toBe("task-42");
  expect(pushed[0]?.envelope).toEqual({
    taskId: "task-42",
    runRound: 1,
    events: [{ kind: "body.delta", outputId: "out-1", delta: "hello" }],
  });
  workerLink.close();
  rootLink.stop();
});

class FakeChild implements AccountWorkerProcess {
  pid = 123456789; stderr = null; finished = Promise.withResolvers<number>(); exited = this.finished.promise; sent: unknown[] = [];
  constructor(readonly options: AccountWorkerSpawnOptions) {}
  send(message: unknown) { this.sent.push(message); }
  disconnect() { this.options.onDisconnect(); this.finished.resolve(0); }
  kill() { this.finished.resolve(0); }
}

test("worker-manager ParentLink forwards worker run-event envelopes into the bound root sink", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-rew-mgr-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA);
  cleanups.push(() => db.close());
  const accounts = new AccountStore(db);
  const id = crypto.randomUUID();
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)").run(id, "tenant", "Test", "unused");
  const command = spyOn(tenantLayout, "accountWorkerCommand").mockImplementation(() => ["fake-worker"]);
  const proxy = spyOn(proxyModule, "ensureLlmProxy").mockReturnValue({
    url: "http://127.0.0.1:1", issueToken: () => "synthetic", revokeToken() {}, grantPrivateModel: () => "synthetic", revokePrivateModel() {}, async stop() {},
  } as never);
  cleanups.push(() => { command.mockRestore(); proxy.mockRestore(); });
  const received: Array<{ runRef: string; envelope: unknown }> = [];
  bindParentLinkRunEventsSink({ pushRunUserEvents(runRef, envelope) { received.push({ runRef, envelope }); } });
  cleanups.push(() => bindParentLinkRunEventsSink(null));
  const children: FakeChild[] = [];
  const manager = new AccountWorkerManager({ paths: resolvePaths(root, {}), accounts, kind: "serve", provisions: false, privateTaskLedger: () => null,
    spawn(options) {
      const child = new FakeChild(options);
      children.push(child);
      queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:12345", token: "a".repeat(32) }));
      return child;
    } });
  cleanups.push(() => manager.close());
  await manager.ensure(id);
  children[0]!.options.ipc({ type: RUN_USER_EVENTS_ENVELOPE_TYPE, taskId: "task-77", runRound: 2, events: [{ kind: "body.delta", outputId: "o1", delta: "hi" }] });
  await new Promise<void>(r => setTimeout(r, 20));
  expect(received.length).toBe(1);
  expect(received[0]?.runRef).toBe("task-77");
  expect(received[0]?.envelope).toEqual({ taskId: "task-77", runRound: 2, events: [{ kind: "body.delta", outputId: "o1", delta: "hi" }] });
});

test("resume round 2 worker envelope survives the service round filter", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-rew-round-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "k".repeat(24), apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const paths = resolvePaths(root, {});
  const wires: GenericRunInput[] = [];
  const round1 = Promise.withResolvers<{ status: string; waitingStatus: string; resultText: string }>();
  const round2 = Promise.withResolvers<{ status: string; resultText: string }>();
  let awaits = 0;
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async ({ input }) => {
      wires.push(input as unknown as GenericRunInput);
      return { runRef: "executor-ref-not-the-task-id", runtimeRunId: "rt-1", taskId: "tk-1" };
    },
    resumeRun: async (_ref, input) => { wires.push(input as unknown as GenericRunInput); return { runtimeRunId: "rt-1", taskId: "tk-1" }; },
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: async () => {
      awaits += 1;
      return awaits === 1 ? round1.promise : round2.promise;
    },
    releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] }) as never,
    execution: { paths, executor: { link: () => link, boundaryVerified: () => true }, loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never },
  });
  cleanups.push(() => service.close());
  const user = crypto.randomUUID();
  const created = await service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Task MARK-R", idempotencyKey: randomUUID() });
  const taskId = created.request.requestId;
  const until = async (pick: (view: PersonalTaskView) => boolean): Promise<PersonalTaskView> => {
    for (let i = 0; i < 200; i += 1) { const view = await service.task(user, taskId); if (pick(view)) return view; await Bun.sleep(10); }
    throw new Error("timeout: " + (await service.task(user, taskId)).status);
  };
  await until(() => wires.length === 1);
  const envelopes: Array<{ type: string; taskId: string; runRound: number; events: unknown }> = [];
  const sink = parentLinkRunEventsSink(service);
  const workerLink = { sendRunEvents: (envelope: unknown) => { envelopes.push(envelope as never); sink(envelope as never); return true; } };
  const base: RuntimePort = {
    resolveIntake: async () => { throw new Error("unused"); },
    run: async (input, options) => {
      await options?.onOutput?.({ kind: "delta", outputId: `out-${wires.length}`, delta: `hello-r${wires.length}`, sequence: 1, occurredAt: 1 });
      return { correlationId: input.correlationId, runtimeSessionId: "s1", runtimeRunId: "rt-1", status: "completed", resultText: "", errorText: "" };
    },
  };
  await projectWorkerRunEvents(base, workerLink).run(wires[0]!, { onOutput: async () => {} });
  expect(envelopes[0]).toEqual({ type: RUN_USER_EVENTS_ENVELOPE_TYPE, taskId, runRound: 1, events: [{ kind: "body.delta", outputId: "out-1", delta: "hello-r1" }] });
  round1.resolve({ status: "waiting", waitingStatus: "waiting_user", resultText: "Which project?" });
  await until(view => view.status === "waiting_for_input");
  void service.replyChannelTask(user, taskId, "the blue one");
  await until(() => wires.length === 2);
  expect(wires[1]?.correlationId).toBe(`${wires[0]?.correlationId}:reply:1`);
  await projectWorkerRunEvents(base, workerLink).run(wires[1]!, { onOutput: async () => {} });
  expect(envelopes[1]).toEqual({ type: RUN_USER_EVENTS_ENVELOPE_TYPE, taskId, runRound: 2, events: [{ kind: "body.delta", outputId: "out-2", delta: "hello-r2" }] });
  round2.resolve({ status: "completed", resultText: "Done." });
  await until(view => view.status === "completed");
  const page = service.runEventLog.readPage(taskId, 0, 100);
  const blob = JSON.stringify(page.events);
  expect(blob).toContain("hello-r1");
  expect(blob).toContain("hello-r2");
});

test("cached sync stream port prefetches over IPC and invalidates on verdict mtime change", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vox-rsc-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const verdictPath = join(dir, "verdict.json");
  writeFileSync(verdictPath, "{}\n");
  const caps: StreamCapabilities = {
    reaction: false, streamingMessage: true, directSend: true, nativeReply: false,
    finalizedResultCard: false, feedbackActions: false, templateRevision: null, templateDigest: null,
    isolatesStaleUpdates: true,
  };
  let capabilityCalls = 0;
  const ops: string[] = [];
  const port = {
    capabilities: async (_connectionId: string): Promise<StreamCapabilities> => {
      capabilityCalls += 1;
      return caps;
    },
    startStream: async (_input: StreamStart): Promise<void> => { ops.push("start"); },
    updateStream: async (_input: StreamUpdate): Promise<void> => { ops.push("update"); },
    sendFinalized: async (_input: FinalizedSend) => ({ providerMessageId: "p1", mode: "proactive" as const }),
  };
  const cached = await createCachedSyncStreamPort({ port, verdictPath, connectionIds: ["c1"] });
  expect(capabilityCalls).toBe(1);
  expect(cached.capabilities("c1")).toEqual(caps);
  expect(capabilityCalls).toBe(1);
  const start: StreamStart = { target, streamId: "s1", templateId: "t", contentKey: "k", content: "c", title: "t", feedbackEnabled: false };
  await cached.startStream(start);
  const update: StreamUpdate = { connectionId: "c1", streamId: "s1", operationId: "o1", contentKey: "k", content: "c2", full: true, final: false, error: false };
  await cached.updateStream(update);
  expect(ops).toEqual(["start", "update"]);
  const later = new Date(Date.now() + 5_000);
  utimesSync(verdictPath, later, later);
  expect(() => cached.capabilities("c1")).toThrow("stream_capabilities_unavailable");
  await cached.prefetch(["c1"]);
  expect(capabilityCalls).toBeGreaterThanOrEqual(2);
  expect(cached.capabilities("c1")).toEqual(caps);
});

test("console assembly binds the production sink and the root service receives worker envelopes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-rew-bind-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "k".repeat(24), apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const paths = resolvePaths(root, {});
  const wires: GenericRunInput[] = [];
  const round1 = Promise.withResolvers<{ status: string; resultText: string }>();
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async ({ input }) => {
      wires.push(input as unknown as GenericRunInput);
      return { runRef: "executor-ref-not-the-task-id", runtimeRunId: "rt-1", taskId: "tk-1" };
    },
    resumeRun: async (_ref, input) => { wires.push(input as unknown as GenericRunInput); return { runtimeRunId: "rt-1", taskId: "tk-1" }; },
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: async () => round1.promise,
    releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.todo.self.create"] }) as never,
    execution: { paths, executor: { link: () => link, boundaryVerified: () => true }, loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: [] }) as never },
  });
  cleanups.push(() => service.close());
  bindParentLinkRunEventsSink(service);
  cleanups.push(() => bindParentLinkRunEventsSink(null));
  const user = crypto.randomUUID();
  const created = await service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Task BIND", idempotencyKey: randomUUID() });
  const taskId = created.request.requestId;
  for (let i = 0; i < 200 && wires.length === 0; i += 1) await Bun.sleep(10);
  expect(wires.length).toBe(1);
  const workerLink = {
    sendRunEvents: (envelope: unknown) => {
      const sink = parentLinkRunEventsSinkBound();
      if (sink !== null) sink(envelope as never);
      return true;
    },
  };
  const base: RuntimePort = {
    resolveIntake: async () => { throw new Error("unused"); },
    run: async (input, options) => {
      await options?.onOutput?.({ kind: "delta", outputId: "out-1", delta: "hello-bind", sequence: 1, occurredAt: 1 });
      return { correlationId: input.correlationId, runtimeSessionId: "s1", runtimeRunId: "rt-1", status: "completed", resultText: "", errorText: "" };
    },
  };
  await projectWorkerRunEvents(base, workerLink).run(wires[0]!, { onOutput: async () => {} });
  round1.resolve({ status: "completed", resultText: "Done." });
  for (let i = 0; i < 200; i += 1) {
    const page = service.runEventLog.readPage(taskId, 0, 100);
    if (JSON.stringify(page.events).includes("hello-bind")) return;
    await Bun.sleep(10);
  }
  throw new Error("timeout: the worker envelope never reached the root run-event log");
});

test("explicit runRound dispatch param wins over the correlationId reply suffix", async () => {
  expect(stampPersonalRunRound({ correlationId: "c:reply:5", sessionScopeId: "personal:t-9" }))
    .toEqual({ correlationId: "c:reply:5", sessionScopeId: "personal:t-9", runRound: 6 });
  expect(stampPersonalRunRound({ correlationId: "c:reply:inbox-1", sessionScopeId: "coding-task:x" }))
    .toEqual({ correlationId: "c:reply:inbox-1", sessionScopeId: "coding-task:x" });
  const envelopes: Array<{ taskId: string; runRound: number }> = [];
  const workerLink = { sendRunEvents: (envelope: unknown) => { envelopes.push(envelope as never); return true; } };
  const base: RuntimePort = {
    resolveIntake: async () => { throw new Error("unused"); },
    run: async (_input, options) => {
      await options?.onOutput?.({ kind: "delta", outputId: "o", delta: "d", sequence: 1, occurredAt: 1 });
      return { correlationId: "c", runtimeSessionId: "s", runtimeRunId: "r", status: "completed", resultText: "", errorText: "" };
    },
  };
  const wire = (extra: Record<string, unknown>): GenericRunInput => ({
    correlationId: "c:reply:5", sessionScopeId: "personal:t-9", workspaceId: "w",
    instructionRevision: 1, requestedCapabilities: [], instructions: [], modelId: "m", message: "hi", ...extra,
  } as unknown as GenericRunInput);
  await projectWorkerRunEvents(base, workerLink).run(wire({ runRound: 7 }), { onOutput: async () => {} });
  await projectWorkerRunEvents(base, workerLink).run(wire({}), { onOutput: async () => {} });
  await projectWorkerRunEvents(base, workerLink).run({ ...wire({}), sessionScopeId: "coding-task:x" } as GenericRunInput, { onOutput: async () => {} });
  expect(envelopes.map(e => e.runRound)).toEqual([7, 6, 1]);
  expect(envelopes.map(e => e.taskId)).toEqual(["t-9", "t-9", "c"]);
});

test("unbound root sink warns instead of silently dropping, and a repeat bind keeps the first binding", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-rew-warn-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = new Database(":memory:"); db.exec(ACCOUNT_SCHEMA);
  cleanups.push(() => db.close());
  const accounts = new AccountStore(db);
  const id = crypto.randomUUID();
  db.query("INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)").run(id, "tenant", "Test", "unused");
  const command = spyOn(tenantLayout, "accountWorkerCommand").mockImplementation(() => ["fake-worker"]);
  const proxy = spyOn(proxyModule, "ensureLlmProxy").mockReturnValue({
    url: "http://127.0.0.1:1", issueToken: () => "synthetic", revokeToken() {}, grantPrivateModel: () => "synthetic", revokePrivateModel() {}, async stop() {},
  } as never);
  cleanups.push(() => { command.mockRestore(); proxy.mockRestore(); });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const children: FakeChild[] = [];
  const manager = new AccountWorkerManager({ paths: resolvePaths(root, {}), accounts, kind: "serve", provisions: false, privateTaskLedger: () => null,
    spawn(options) {
      const child = new FakeChild(options);
      children.push(child);
      queueMicrotask(() => options.ipc({ type: "ready", origin: "http://127.0.0.1:12345", token: "a".repeat(32) }));
      return child;
    } });
  cleanups.push(() => manager.close());
  await manager.ensure(id);
  children[0]!.options.ipc({ type: RUN_USER_EVENTS_ENVELOPE_TYPE, taskId: "task-1", runRound: 1, events: [] });
  await new Promise<void>(r => setTimeout(r, 20));
  expect(warn.mock.calls.some(call => String(call[0]).includes("run events sink is unbound"))).toBe(true);
  const first: string[] = [];
  const second: string[] = [];
  bindParentLinkRunEventsSink({ pushRunUserEvents(runRef) { first.push(runRef); } });
  cleanups.push(() => bindParentLinkRunEventsSink(null));
  bindParentLinkRunEventsSink({ pushRunUserEvents(runRef) { second.push(runRef); } });
  expect(warn.mock.calls.some(call => String(call[0]).includes("already bound"))).toBe(true);
  children[0]!.options.ipc({ type: RUN_USER_EVENTS_ENVELOPE_TYPE, taskId: "task-2", runRound: 1, events: [] });
  await new Promise<void>(r => setTimeout(r, 20));
  expect(first).toEqual(["task-2"]);
  expect(second).toEqual([]);
});
test("worker raw public progress and native stages reach the parent without analysis or tool payloads", async () => {
  const messages: unknown[] = [], observed: string[] = [];
  const base: RuntimePort = {
    resolveIntake: async () => { throw new Error("unused"); },
    run: async (input, options) => {
      await options?.onOutput?.({ kind:"delta",outputId:"turn-1",sequence:1,occurredAt:1,delta:"Next, verify the connection." });
      options?.onEvent?.({type:"run.output.progress",data:{output_id:"turn-1"}});
      options?.onEvent?.({type:"tool.requested",data:{secret:"NEVER_FORWARD"}});
      options?.onEvent?.({type:"model.reasoning",data:{text:"NEVER_FORWARD"}});
      return {correlationId:input.correlationId,runtimeSessionId:"s",runtimeRunId:"r",status:"completed",resultText:"done",errorText:""};
    },
  };
  await projectWorkerRunEvents(base, {sendRunEvents: message => { messages.push(message); return true; }}).run({correlationId:"task-42",sessionScopeId:"s",workspaceId:"w",instructionRevision:1,requestedCapabilities:[],instructions:[],modelId:"m",message:"hi"}, {onEvent: event => observed.push(String(event.type))});
  expect(messages).toHaveLength(3);
  expect(JSON.stringify(messages)).toContain('"kind":"body.commit"');
  expect(JSON.stringify(messages)).toContain('"code":"tool_batch"');
  expect(JSON.stringify(messages)).not.toContain("NEVER_FORWARD");
  expect(observed).toEqual(["run.output.progress","tool.requested","model.reasoning"]);
});
