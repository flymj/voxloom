import { SelfExecutionError } from "../src/accounts/personal-tools/self-protocol.ts";
import { invokeSelfThroughLink } from "../src/executor/self-forward.ts";
import { invokeAdminThroughLink } from "../src/executor/admin-forward.ts";
import { AGENT_ARTIFACT_LIMITS, AgentArtifactError } from "../src/accounts/personal-tools/agent-artifact-protocol.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { AgentCallError } from "../src/accounts/personal-tools/agent-call-protocol.ts";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import { LinkChannel, bunLinkSocketHandlers } from "../src/executor/link-channel.ts";
import { MAX_FRAME_BYTES } from "../src/executor/link-protocol.ts";
import { linkSchemas, startExecutorLinkServer, type ExecutorLinkServer } from "../src/executor/link-server.ts";
import { describeSelf } from "../src/accounts/personal-tools/self-context.ts";
import { connectedAccountAwareness } from "../src/accounts/personal-tools/account-awareness.ts";
import { addLogSink, type LogRecord } from "../src/observability/logger.ts";

const SECRET = "link-server-secret-0123456789abcdef";
const ADMISSION = "admission-ref-SECRET-0000000000000000";
const GID = process.getgid!();
const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const HEX = "a".repeat(64);
const cleanup: Array<() => void> = [];
afterEach(() => { binds.length = 0; for (const fn of cleanup.splice(0).reverse()) { try { fn(); } catch { /* best effort */ } } });

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timeout"); await tick(5); }
}
function linkDir(mode = 0o750): string {
  const dir = mkdtempSync(join(tmpdir(), "lk-"));
  chmodSync(dir, mode);
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Fake parent port: records what reaches it. Real store wiring is covered by personal-parent-port tests; this suite tests routing and ownership. */
function fakePort() {
  const log: Array<{ op: string; admissionRef: string; args: unknown }> = [];
  const state = { aborted: 0, hold: false, deadline: null as number | null, executeDeadline: null as number | null | undefined };
  const port: PersonalExecutionPort = {
    async bindRun(binding, context) { log.push({ op: "bind", admissionRef: binding.admissionRef, args: { ...context, signal: undefined } }); },
    async authorize(binding, context, action, phase) {
      log.push({ op: "authorize", admissionRef: binding.admissionRef, args: { action, phase, callId: context.callId } });
      state.deadline = context.deadlineAt;
      if (state.hold) {
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => { state.aborted += 1; resolve(); }, { once: true }));
        return { status: "deny", code: "personal_authorization_aborted" };
      }
      return { status: "allow", proofDigest: HEX };
    },
    async *execute(binding, context, action) {
      log.push({ op: "execute", admissionRef: binding.admissionRef, args: { action, callId: context.callId } });
      state.executeDeadline = context.deadlineAt;
      yield { kind: "progress", payload: { note: "working" } };
      yield { kind: "completed", payload: { ok: true } };
    },
  };
  return { port, log, state };
}

async function startServer(over: Partial<Parameters<typeof startExecutorLinkServer>[0]> = {}, fp = fakePort()) {
  const dir = over.linkDir ?? linkDir();
  const ended: string[] = [];
  const dropped: string[] = [];
  const changes: boolean[] = [];
  const readinessCalls: unknown[] = [];
  const server = await startExecutorLinkServer({
    linkDir: dir, linkGroupGid: GID, secret: SECRET, parentPort: fp.port,
    endRun: (ref) => { ended.push(ref); },
    onRunDropped: (ref) => { dropped.push(ref); },
    readiness: (run, actionId) => { readinessCalls.push([run, actionId]); return { state: "connected", capabilityReady: true, reason: null }; },
    modelToken: () => ({ token: "model-token-1", url: "http://127.0.0.1:41234" }),
    onSessionChange: (live) => { changes.push(live); },
    ...over,
  });
  cleanup.push(() => server.stop());
  return { server, dir, fp, ended, dropped, changes, readinessCalls };
}

interface FakeExecutor {
  channel: LinkChannel;
  received: Uint8Array[];
  dispatches: Array<Record<string, unknown>>;
  cancels:string[];
  mute(): void;
  awaitGate: PromiseWithResolvers<{ status: string; resultText?: string }>;
  close(): void;
}
interface FakeExecutorOptions { dispatchParams?: z.ZodTypeAny; dispatchError?: string }
async function connectExecutor(dir: string, secret = SECRET, options: FakeExecutorOptions = {}): Promise<FakeExecutor> {
  const received: Uint8Array[] = [];
  const dispatches: Array<Record<string, unknown>> = [];
  const cancels:string[]=[];
  const awaitGate = Promise.withResolvers<{ status: string; resultText?: string }>();
  let muted = false;
  let channel!: LinkChannel;
  const handlers = bunLinkSocketHandlers((transport) => {
    channel = new LinkChannel({ side: "client", secret, transport, maxQueuedWriteBytes: MAX_FRAME_BYTES + 4 });
    channel.register("run.dispatch", { params: options.dispatchParams ?? z.object({ runRef: z.string() }).passthrough(), codes: options.dispatchError === undefined ? [] : [options.dispatchError],
      handler: (p) => {
        dispatches.push(p);
        if (options.dispatchError !== undefined) throw new Error(options.dispatchError);
        return { runtimeRunId: "rt-1", taskId: "task-1" };
      } });
    channel.register("run.resume", { params: z.object({ runRef: z.string() }).passthrough(), codes: [],
      handler: () => ({ runtimeRunId: "rt-1", taskId: "task-1" }) });
    channel.register("run.status", { params: z.object({ runRef: z.string() }).strict(), codes: [], handler: () => ({ status: "running" }) });
    channel.register("run.cancel", { params: z.object({ runRef: z.string() }).strict(), codes: [], handler: p => {cancels.push(p.runRef);return {};} });
    channel.register("run.await", { params: z.object({ runRef: z.string() }).strict(), codes: [], handler: () => awaitGate.promise });
    return channel;
  });
  const socket = await Bun.connect({
    unix: join(dir, "executor.sock"),
    socket: {
      ...handlers,
      data(s, chunk) { received.push(new Uint8Array(chunk)); if (!muted) handlers.data!(s, chunk); },
    },
  });
  const executor: FakeExecutor = { channel, received, dispatches, cancels, mute: () => { muted = true; }, awaitGate, close: () => socket.end() };
  cleanup.push(() => socket.end());
  return executor;
}
async function connectReady(server: ExecutorLinkServer, dir: string, options: FakeExecutorOptions = {}): Promise<FakeExecutor> {
  const executor = await connectExecutor(dir, SECRET, options);
  await executor.channel.ready;
  await until(() => server.isLive());
  return executor;
}
const binds: Array<{ runtimeRunId: string; executionRunId: string }> = [];
const dispatchArgs = (admissionRef: string | null = ADMISSION, bind?: (ids: { runtimeRunId: string; executionRunId: string }) => Promise<string>) => ({
  input: { message: "hi" },
  personal: admissionRef === null ? null : {
    policyInput: { policy: 1 }, deadlineAt: 4_000_000_000_000,
    bind: bind ?? (async (ids: { runtimeRunId: string; executionRunId: string }) => { binds.push(ids); return admissionRef; }),
  },
});
const IDS = { runtimeRunId: "rt-1", executionRunId: "task-1" };
test("follow-up bridge binds immutable messages to their run and accepts only registered routing receipts", async () => {
  const f = await startServer();
  const executor = await connectReady(f.server, f.dir);
  executor.channel.register("run.followupSupport", { params: z.object({}).strict(), codes: [], handler: () => ({ supported: true }) });
  const forwarded: unknown[] = [];
  executor.channel.register("run.steer", { params: z.object({ runRef: z.string(), followup: z.object({ id: z.string(), text: z.string() }).strict() }).strict(), codes: [], handler: p => {
    forwarded.push(p); return { status: "accepted", followupId: p.followup.id };
  } });
  const receipts: unknown[] = [];
  const run = await f.server.dispatchRun({ ...dispatchArgs(), followupRouted: async route => { receipts.push(route); } });
  const followup = { id: "source-1", text: "只检查 A" };
  expect(await f.server.steerRun(run.runRef, followup)).toEqual({ status: "accepted", followupId: followup.id });
  expect(forwarded).toEqual([{ runRef: run.runRef, followup }]);
  await executor.channel.call("run.followupRouted", { runRef: run.runRef, route: { followup_id: followup.id, kind: "steer", steer_text: followup.text } });
  expect(receipts).toEqual([{ followup_id: followup.id, kind: "steer", steer_text: followup.text }]);
  await expect(executor.channel.call("run.followupRouted", { runRef: run.runRef, route: { followup_id: "another-source", kind: "todo", todo_text: "unbound" } })).rejects.toThrow();
  await expect(f.server.steerRun(run.runRef, { ...followup, text: "changed replay" })).rejects.toThrow();
  f.server.releaseRun(run.runRef);
  await expect(f.server.steerRun(run.runRef, followup)).rejects.toThrow();
});
test("old executors explicitly leave new follow-ups pending", async () => {
  const f = await startServer();
  await connectReady(f.server, f.dir);
  const run = await f.server.dispatchRun(dispatchArgs());
  expect(await f.server.steerRun(run.runRef, { id: "pending-source", text: "new request" })).toEqual({ status: "unsupported", followupId: "pending-source" });
});
test("follow-up recovery polls an owned durable source without a live runRef and verifies receipt identity", async () => {
  const f = await startServer();
  const executor = await connectReady(f.server, f.dir);
  executor.channel.register("run.followupSupport", { params: linkSchemas.empty, codes: [], handler: () => ({ supported: true }) });
  const forwarded: unknown[] = [];
  let response: Record<string, unknown> = { status: "accepted", followupId: "source-1" };
  executor.channel.register("run.recoverFollowup", {
    params: z.object({ runtimeRunId: z.string(), followup: z.object({ id: z.string(), text: z.string() }).strict() }).strict(), codes: [],
    handler: p => { forwarded.push(p); return response; },
  });
  const followup = { id: "source-1", text: "Original source, unchanged" };
  expect(await f.server.recoverFollowup!("owned-runtime-id", followup)).toEqual({ status: "accepted", followupId: "source-1" });
  const routed = { status: "accepted", followupId: "source-1", route: { followup_id: "source-1", kind: "todo", todo_text: "Original source, unchanged" } } as const;
  response = routed;
  expect(await f.server.recoverFollowup!("owned-runtime-id", followup)).toEqual(routed);
  expect(forwarded).toEqual([{ runtimeRunId: "owned-runtime-id", followup }, { runtimeRunId: "owned-runtime-id", followup }]);
  response = { status: "accepted", followupId: "another-source" };
  await expect(f.server.recoverFollowup!("owned-runtime-id", followup)).rejects.toThrow("executor_call_failed");
  response = { status: "accepted", followupId: "source-1", route: { followup_id: "another-source", kind: "clarify" } };
  await expect(f.server.recoverFollowup!("owned-runtime-id", followup)).rejects.toThrow("executor_call_failed");
  // The worker cannot invoke recovery through the parent or select another account.
  await expect(executor.channel.call("run.recoverFollowup", { runtimeRunId: "owned-runtime-id", followup })).rejects.toThrow("link_method_unknown");
});

test("follow-up recovery keeps missing support and failed lookups uncertain", async () => {
  const f = await startServer();
  const executor = await connectReady(f.server, f.dir);
  executor.channel.register("run.followupSupport", { params: linkSchemas.empty, codes: [], handler: () => ({ supported: true }) });
  const followup = { id: "uncertain-source", text: "Original source" };
  // A worker that supports ordinary steering may predate read-only recovery.
  expect(await f.server.recoverFollowup!("owned-runtime-id", followup)).toEqual({ status: "unsupported", followupId: followup.id });
  executor.channel.register("run.recoverFollowup", { params: z.object({}).passthrough(), codes: ["run_failed"], handler: () => { throw new Error("run_failed"); } });
  await expect(f.server.recoverFollowup!("owned-runtime-id", followup)).rejects.toThrow("executor_run_failed");
  executor.close();
  await until(() => !f.server.isLive());
  await expect(f.server.recoverFollowup!("owned-runtime-id", followup)).rejects.toThrow("executor_unavailable");
});

test("a follow-up lookup cannot migrate to a replacement executor while probing support", async () => {
  const f = await startServer();
  const first = await connectReady(f.server, f.dir);
  let probing = false, calledReplacement = false;
  const probe = Promise.withResolvers<{ supported: boolean }>();
  first.channel.register("run.followupSupport", { params: linkSchemas.empty, codes: [], handler: () => { probing = true; return probe.promise; } });
  const pending = f.server.recoverFollowup!("owned-runtime-id", { id: "source", text: "Original" }).catch(error => error);
  await until(() => probing);
  first.close();
  await until(() => !f.server.isLive());
  const second = await connectReady(f.server, f.dir);
  second.channel.register("run.recoverFollowup", { params: z.object({}).passthrough(), codes: [], handler: () => { calledReplacement = true; return { status: "accepted", followupId: "source" }; } });
  probe.resolve({ supported: true });
  expect(await pending).toMatchObject({ code: "executor_disconnected" });
  expect(calledReplacement).toBe(false);
});

test("retained follow-up classification binds the exact historical Runtime and returned source", async () => {
  const f = await startServer();
  const executor = await connectReady(f.server, f.dir);
  executor.channel.register("run.followupSupport", { params: linkSchemas.empty, codes: [], handler: () => ({ supported: true }) });
  const followup = { id: "sleeping-loop-source", text: "Handle this before the next cycle" };
  const sent: unknown[] = [];
  let sourceId = followup.id;
  executor.channel.register("run.classifyRetainedFollowup", {
    params: z.object({ runtimeRunId: z.string(), followup: z.object({ id: z.string(), text: z.string() }).strict() }).strict(), codes: [],
    handler: p => { sent.push(p); return { status: "accepted", followupId: p.followup.id, route: { followup_id: sourceId, kind: "todo", todo_text: p.followup.text } }; },
  });
  expect(await f.server.classifyRetainedFollowup!("prior-cycle-runtime", followup)).toEqual({ status: "accepted", followupId: followup.id, route: { followup_id: followup.id, kind: "todo", todo_text: followup.text } });
  expect(sent).toEqual([{ runtimeRunId: "prior-cycle-runtime", followup }]);
  sourceId = "other-source";
  await expect(f.server.classifyRetainedFollowup!("prior-cycle-runtime", followup)).rejects.toThrow("executor_call_failed");
  await expect(executor.channel.call("run.classifyRetainedFollowup", { runtimeRunId: "prior-cycle-runtime", followup })).rejects.toThrow("link_method_unknown");
});

test("follow-up dispatch rechecks ownership after a delayed support probe", async () => {
  const f = await startServer();
  const executor = await connectReady(f.server, f.dir);
  const probe = Promise.withResolvers<{ supported: boolean }>();
  let probed = false, forwarded = false;
  executor.channel.register("run.followupSupport", { params: linkSchemas.empty, codes: [], handler: () => { probed = true; return probe.promise; } });
  executor.channel.register("run.steer", { params: z.object({}).passthrough(), codes: [], handler: () => { forwarded = true; return { status: "accepted", followupId: "source" }; } });
  const run = await f.server.dispatchRun(dispatchArgs());
  const pending = f.server.steerRun(run.runRef, { id: "source", text: "new task" }).catch(error => error);
  await until(() => probed);
  f.server.releaseRun(run.runRef);
  probe.resolve({ supported: true });
  expect(await pending).toMatchObject({ code: "executor_run_unknown" });
  expect(forwarded).toBe(false);
});
const ACTION = { actionId: "a1.workitem.get", arguments: { id: "WI-1" } };
const CTX = { runtimeRunId: "rt-1", executionRunId: "task-1", callId: "c1", deadlineAt: 123456 };

function bytesOf(chunks: Uint8Array[]): string { return Buffer.concat(chunks).toString("utf8"); }

describe("private model request profile", () => {
  test("backup has an independently scoped grant that is revoked with the run", async () => {
    const grants: unknown[] = [], revoked: string[] = [];
    const { server, dir } = await startServer({ grantPrivateModel: grant => { grants.push(grant); return `grant-${grants.length}`; }, revokePrivateModel: id => { revoked.push(id); } });
    const executor = await connectReady(server, dir, { dispatchParams: linkSchemas.dispatchParams });
    const primary = { route: { tenantRoot: "/owner", modelId: "primary", providerId: "p", model: "m", requestProfile: "standard" as const }, apiFormat: "openai" as const, entry: {} };
    const backup = { ...primary, route: { ...primary.route, modelId: "backup", model: "backup" } };
    const started = await server.dispatchRun({ ...dispatchArgs(), privateModel: primary, backupPrivateModel: backup });
    expect(grants).toHaveLength(2);
    expect(executor.dispatches[0]).toMatchObject({ privateModel: { grantId: "grant-1" }, backupPrivateModel: { grantId: "grant-2", modelId: "backup" } });
    expect(JSON.stringify(executor.dispatches[0])).not.toContain("/owner");
    server.releaseRun(started.runRef);
    expect(revoked.sort()).toEqual(["grant-1", "grant-2"]);
  });
  test("dispatch carries the owner's profile through the strict schema without upstream details", async () => {
    const grants: unknown[] = [];
    const { server, dir } = await startServer({ grantPrivateModel: (grant) => { grants.push(grant); return "test-grant"; } });
    const executor = await connectReady(server, dir, { dispatchParams: linkSchemas.dispatchParams });
    const route = { tenantRoot: "/owner/private-root", modelId: "own", providerId: "renamed", model: "model-free", requestProfile: "opencode-zen" as const };
    await server.dispatchRun({ ...dispatchArgs(), privateModel: { route, apiFormat: "openai", entry: { capabilities: ["text_generation"] } } });
    const wire = executor.dispatches[0]!;
    expect(wire.privateModel).toMatchObject({ grantId: "test-grant", providerId: "renamed", requestProfile: "opencode-zen" });
    expect(JSON.stringify(wire)).not.toContain(route.tenantRoot);
    expect(grants[0]).toEqual({ principal: "agent-executor", route });
    for (const invalid of ["zen", null, 1]) {
      const bad = structuredClone(wire);
      (bad.privateModel as Record<string, unknown>).requestProfile = invalid;
      expect(linkSchemas.dispatchParams.safeParse(bad).success).toBe(false);
    }
  });
});

describe("knowledge dispatch compatibility", () => {
  const knowledge = { serverId: "knowloom-scope-" + "a".repeat(36), url: "http://127.0.0.1:43210/mcp", token: "b".repeat(43), kbIds: ["kb_a"] };
  test("an old strict executor rejects knowledge with a bounded compatibility diagnostic and still accepts ordinary runs", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir, { dispatchParams: linkSchemas.dispatchParams.omit({ knowledge: true }) });
    await expect(server.dispatchRun({ ...dispatchArgs(), knowledge })).rejects.toMatchObject({
      code: "executor_knowledge_unsupported", message: "executor_knowledge_unsupported",
    });
    expect(executor.dispatches).toEqual([]);
    expect(binds).toEqual([]);
    expect(server.isLive()).toBe(true);
    await expect(server.dispatchRun(dispatchArgs())).resolves.toMatchObject({ runtimeRunId: "rt-1", taskId: "task-1" });
    expect(executor.dispatches).toHaveLength(1);
    expect(executor.dispatches[0]).not.toHaveProperty("knowledge");
  });
  test("the current strict executor receives the knowledge grant unchanged", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir, { dispatchParams: linkSchemas.dispatchParams });
    await expect(server.dispatchRun({ ...dispatchArgs(), knowledge })).resolves.toMatchObject({ runtimeRunId: "rt-1", taskId: "task-1" });
    expect(executor.dispatches[0]?.knowledge).toEqual(knowledge);
  });
  test.each([false, true])("ordinary run failure keeps its existing code (knowledge=%s)", async attached => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir, { dispatchParams: linkSchemas.dispatchParams, dispatchError: "run_failed" });
    await expect(server.dispatchRun({ ...dispatchArgs(), ...(attached ? { knowledge } : {}) })).rejects.toMatchObject({ code: "executor_run_failed" });
    expect(executor.dispatches).toHaveLength(1);
  });
  test("schema rejection without knowledge keeps the existing generic diagnostic", async () => {
    const { server, dir } = await startServer();
    await connectReady(server, dir, { dispatchParams: z.object({ runRef: z.string() }).strict() });
    await expect(server.dispatchRun(dispatchArgs())).rejects.toMatchObject({ code: "executor_call_failed" });
  });
  test("malformed local dispatch fields are not mislabeled as executor incompatibility", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir, { dispatchParams: linkSchemas.dispatchParams });
    await expect(server.dispatchRun({ ...dispatchArgs(), knowledge, nativeCliGuidance: "x".repeat(8193) })).rejects.toMatchObject({ code: "executor_call_failed" });
    expect(executor.dispatches).toEqual([]);
  });
});

describe("agent_call bridge", () => {
  const CALL = "11111111-1111-4111-8111-111111111111";
  const status = { call_id: CALL, target: { agent_id: "agent-b", owner_account_id: "22222222-2222-4222-8222-222222222222" }, state: "completed", result_text: "done", depth: 1 };
  test("a bound run invokes its own port with the tool call id; stray runs and keys are refused", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: unknown[] = [];
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), agents: {
      async invoke(operation, args, context) { seen.push({ operation, args, toolCallId: context.toolCallId, deadlineAt: context.deadlineAt }); return status; },
    } });
    expect(executor.dispatches[0]!.agents).toBe(true);
    expect(JSON.stringify(executor.dispatches)).not.toContain("invoke");
    const args = { target: { agent_id: "agent-b" }, message: "go" };
    const invoke = (ref = runRef, extra = {}) => executor.channel.call("agents.invoke", { runRef: ref, toolCallId: "tc-1", operation: "call", args, ...extra });
    await expect(invoke()).rejects.toThrow("agent_call_unavailable");
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(await invoke()).toEqual(status);
    expect(seen).toEqual([{ operation: "call", args, toolCallId: "tc-1", deadlineAt: 4_000_000_000_000 }]);
    await expect(invoke(runRef, { userId: "x" })).rejects.toThrow();
    await expect(invoke(runRef, { operation: "bogus" })).rejects.toThrow();
    await expect(invoke("unknown")).rejects.toThrow("agent_call_unavailable");
    server.releaseRun(runRef);
    await expect(invoke()).rejects.toThrow("agent_call_unavailable");
    expect(seen).toHaveLength(1);
  });
  test("port errors keep fixed codes, bad results and ungranted or expired runs are refused", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    let mode: "budget" | "leak" | "bad" = "budget";
    const port = { async invoke() {
      if (mode === "budget") throw new AgentCallError("agent_call_budget_exceeded");
      if (mode === "leak") throw new Error("/private/secret");
      return { ...status, path: "/private" };
    } };
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), agents: port });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const call = () => executor.channel.call("agents.invoke", { runRef, toolCallId: "tc", operation: "get", args: { call_id: CALL } });
    await expect(call()).rejects.toThrow("agent_call_budget_exceeded");
    mode = "leak";
    await expect(call()).rejects.toThrow("agent_call_failed");
    mode = "bad";
    await expect(call()).rejects.toThrow();
    const plain = await server.dispatchRun(dispatchArgs());
    const expired = await server.dispatchRun({ ...dispatchArgs(), personal: { ...dispatchArgs().personal!, deadlineAt: Date.now() - 1 }, agents: port });
    expect(executor.dispatches[1]!.agents).toBeUndefined();
    for (const ref of [plain.runRef, expired.runRef]) {
      await executor.channel.call("personal.bindRun", { runRef: ref, ...IDS }).catch(() => null);
      await expect(executor.channel.call("agents.invoke", { runRef: ref, toolCallId: "tc", operation: "get", args: { call_id: CALL } })).rejects.toThrow();
    }
    await expect(server.dispatchRun({ ...dispatchArgs(null), agents: port })).rejects.toMatchObject({ code: "executor_call_failed" });
  });
});

describe("agent_artifacts bridge", () => {
  const REV = "33333333-3333-4333-8333-333333333333";
  const view = { artifact_id: REV, revision_id: REV, kind: "text", name: "n", media_type: "text/plain", size_bytes: 2, sha256: "a".repeat(64), origin: "self", state: "available", created_at: 1 };
  const publishText = { kind: "text", name: "n", media_type: "text/plain", text: "hi" };
  test("a bound run invokes its own port; stray runs and keys are refused", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: unknown[] = [];
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), artifacts: {
      async invoke(operation, args, context) { seen.push({ operation, args, toolCallId: context.toolCallId }); return { artifact: view }; },
    } });
    expect(executor.dispatches[0]!.artifacts).toBe(true);
    const invoke = (ref = runRef, extra = {}) => executor.channel.call("artifacts.invoke", { runRef: ref, toolCallId: "tc-1", operation: "publish", args: publishText, ...extra });
    await expect(invoke()).rejects.toThrow("agent_artifact_unavailable");
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(await invoke()).toEqual({ artifact: view });
    expect(seen).toEqual([{ operation: "publish", args: publishText, toolCallId: "tc-1" }]);
    await expect(invoke(runRef, { userId: "x" })).rejects.toThrow();
    await expect(invoke(runRef, { operation: "bogus" })).rejects.toThrow();
    await expect(invoke("unknown")).rejects.toThrow("agent_artifact_unavailable");
    server.releaseRun(runRef);
    await expect(invoke()).rejects.toThrow("agent_artifact_unavailable");
    expect(seen).toHaveLength(1);
  });
  test("handoff travels the link and its result is validated", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: unknown[] = [];
    const handed = { handed: [{ ...view, origin: "child" }] };
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), artifacts: {
      async invoke(operation, args) { seen.push({ operation, args }); return seen.length === 1 ? handed : { handed: [{ bogus: true }] }; },
    } });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const call = () => executor.channel.call("artifacts.invoke", { runRef, toolCallId: "tc-1", operation: "handoff", args: { revision_ids: [view.revision_id] } });
    expect(await call()).toEqual(handed);
    await expect(call()).rejects.toThrow();
    expect(seen).toHaveLength(2);
  });
  test("an oversized file payload is refused before the port; file bytes round trip on read", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: unknown[] = [];
    const fileView = { ...view, kind: "file", media_type: "application/octet-stream" };
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), artifacts: {
      async invoke(operation, args) { seen.push({ operation, args }); return operation === "read" ? { artifact: fileView, bytes_base64: "aGk=" } : { artifact: fileView }; },
    } });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const file = { kind: "file", name: "f", media_type: "application/octet-stream", path: "out/f.bin", sha256: "b".repeat(64) };
    await expect(executor.channel.call("artifacts.invoke", { runRef, toolCallId: "tc", operation: "publish", args: { ...file, bytes_base64: "A".repeat(Math.ceil(AGENT_ARTIFACT_LIMITS.fileMaxBytes / 3) * 4 + 16) } })).rejects.toThrow("agent_artifact_invalid_input");
    expect(seen).toHaveLength(0);
    await executor.channel.call("artifacts.invoke", { runRef, toolCallId: "tc", operation: "publish", args: { ...file, bytes_base64: "aGk=" } });
    expect(await executor.channel.call("artifacts.invoke", { runRef, toolCallId: "tc", operation: "read", args: { revision_id: REV } })).toEqual({ artifact: fileView, bytes_base64: "aGk=" });
    expect(seen).toHaveLength(2);
  });
  test("port errors keep fixed codes, bad results and ungranted or expired runs are refused", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    let mode: "quota" | "leak" | "bad" = "quota";
    const port = { async invoke() {
      if (mode === "quota") throw new AgentArtifactError("agent_artifact_quota_exceeded");
      if (mode === "leak") throw new Error("/private/secret");
      return { artifact: view, path: "/private" };
    } };
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), artifacts: port });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const call = (ref = runRef) => executor.channel.call("artifacts.invoke", { runRef: ref, toolCallId: "tc", operation: "describe", args: { revision_id: REV } });
    await expect(call()).rejects.toThrow("agent_artifact_quota_exceeded");
    mode = "leak";
    await expect(call()).rejects.toThrow("agent_artifact_failed");
    mode = "bad";
    await expect(call()).rejects.toThrow();
    const plain = await server.dispatchRun(dispatchArgs());
    const expired = await server.dispatchRun({ ...dispatchArgs(), personal: { ...dispatchArgs().personal!, deadlineAt: Date.now() - 1 }, artifacts: port });
    expect(executor.dispatches[1]!.artifacts).toBeUndefined();
    for (const ref of [plain.runRef, expired.runRef]) {
      await executor.channel.call("personal.bindRun", { runRef: ref, ...IDS }).catch(() => null);
      await expect(call(ref)).rejects.toThrow();
    }
    await expect(server.dispatchRun({ ...dispatchArgs(null), artifacts: port })).rejects.toMatchObject({ code: "executor_call_failed" });
  });
});

describe("self description compatibility", () => {
  const extended = describeSelf({ displayName: "Demo", agentId: "agent-1", revision: 1, modelId: "model", thinkingEffort: null,
    skillNames: [], knowledgeBaseCount: 0, owned: true, ownerDisplayName: null, sourceProvider: "web", machinesAvailable: false,
    defaultProviderSkills: null, operations: [], connectedAccounts: connectedAccountAwareness({ accounts: [], nativeBridge: false, allowedActionIds: [] }) });

  test("legacy and current executors get compatible describe shapes through the same bound run", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    let calls = 0;
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), self: { async invoke(operation) { expect(operation).toBe("describe"); calls += 1; return extended; } } });
    const modern = (ref = runRef, extra = {}) => executor.channel.call("self.describe_context", { runRef: ref, ...extra });
    await expect(modern()).rejects.toThrow("self_unavailable");
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(await modern()).toEqual(extended);
    const legacy = await executor.channel.call("self.invoke", { runRef, operation: "describe", args: {} });
    const { connected_accounts: _accounts, ...old } = extended;
    expect(legacy).toEqual({ ...old, skills: { ...old.skills, default_provider: false } });
    expect(legacy).not.toHaveProperty("connected_accounts");
    await expect(modern(runRef, { operation: "update_config", args: {} })).rejects.toThrow("link_params_invalid");
    await expect(modern("unknown")).rejects.toThrow("self_unavailable");
    server.releaseRun(runRef);
    await expect(modern()).rejects.toThrow("self_unavailable");
    expect(calls).toBe(2);
  });

  test("the extended describe endpoint retains result validation and the self grant", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const ungranted = await server.dispatchRun(dispatchArgs());
    await executor.channel.call("personal.bindRun", { runRef: ungranted.runRef, ...IDS });
    await expect(executor.channel.call("self.describe_context", { runRef: ungranted.runRef })).rejects.toThrow("self_unavailable");
    const malformed = await server.dispatchRun({ ...dispatchArgs(), self: { async invoke() { return { ...extended, private_path: "/secret" }; } } });
    await executor.channel.call("personal.bindRun", { runRef: malformed.runRef, ...IDS });
    await expect(executor.channel.call("self.describe_context", { runRef: malformed.runRef })).rejects.toThrow("self_failed");
    await expect(executor.channel.call("self.invoke", { runRef: malformed.runRef, operation: "describe", args: {} })).rejects.toThrow("self_failed");
  });
});

describe("account machine bridge", () => {
  const result = { machines: [{ targetId: "machine-a", displayName: "GPU", configVersion: 1, host: "gpu.example", user: "alice", port: 22, timeoutMs: 30_000 }] };
  test("only a live bound run can invoke its own account port", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: unknown[] = [];
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), machines: {
      async invoke(operation, args, context) { seen.push({ operation, args, deadlineAt: context.deadlineAt }); return result; },
    } });
    expect(executor.dispatches[0]!.machines).toBe(true);
    expect(JSON.stringify(executor.dispatches)).not.toContain("invoke");
    const invoke = (ref = runRef, extra = {}) => executor.channel.call("machines.invoke", { runRef: ref, operation: "list", args: {}, ...extra });
    await expect(invoke()).rejects.toThrow("machine_unavailable");
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(await invoke()).toEqual(result);
    expect(seen).toEqual([{ operation: "list", args: {}, deadlineAt: 4_000_000_000_000 }]);
    await expect(invoke(runRef, { userId: "another-user" })).rejects.toThrow();
    await expect(invoke("unknown")).rejects.toThrow("machine_unavailable");
    server.releaseRun(runRef);
    await expect(invoke()).rejects.toThrow("machine_unavailable");
    expect(seen).toHaveLength(1);
  });
  test("ungranted and expired runs cannot reach machine ports", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    let calls = 0;
    const port = { async invoke() { calls += 1; return result; } };
    const plain = await server.dispatchRun(dispatchArgs());
    const expired = await server.dispatchRun({ ...dispatchArgs(), personal: { ...dispatchArgs().personal!, deadlineAt: Date.now() - 1 }, machines: port });
    for (const { runRef } of [plain, expired]) {
      await executor.channel.call("personal.bindRun", { runRef, ...IDS });
      await expect(executor.channel.call("machines.invoke", { runRef, operation: "list", args: {} })).rejects.toThrow();
    }
    expect(calls).toBe(0);
    expect(executor.dispatches[0]!.machines).toBeUndefined();
  });
  test.each(["cancel", "release", "disconnect"] as const)("%s aborts an in-flight remote call", async (action) => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    let signal: AbortSignal | null = null;
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), machines: {
      async invoke(_operation, _args, context) {
        signal = context.signal;
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
        return result;
      },
    } });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const pending = executor.channel.call("machines.invoke", { runRef, operation: "list", args: {} }).catch(() => null);
    await until(() => signal !== null);
    if (action === "cancel") await server.cancelRun(runRef);
    else if (action === "release") server.releaseRun(runRef);
    else executor.close();
    await until(() => signal!.aborted);
    await pending;
    if (action !== "disconnect") await expect(executor.channel.call("machines.invoke", { runRef, operation: "list", args: {} })).rejects.toThrow();
  });
});

describe("directory and socket verification", () => {
  test("refuses a directory with the wrong mode", async () => {
    for (const mode of [0o755, 0o700, 0o770]) {
      await expect(startExecutorLinkServer({ linkDir: linkDir(mode), linkGroupGid: GID, secret: SECRET, parentPort: fakePort().port,
        endRun() {}, readiness: () => ({ state: "unknown", capabilityReady: false, reason: null }), modelToken: () => ({ token: "t", url: "http://127.0.0.1:1" }) })).rejects.toThrow("executor_link_dir_invalid");
    }
  });
  test("refuses a symlink to a good directory", async () => {
    const real = linkDir();
    const holder = mkdtempSync(join(tmpdir(), "lk-"));
    cleanup.push(() => rmSync(holder, { recursive: true, force: true }));
    const link = join(holder, "link");
    symlinkSync(real, link);
    await expect(startServer({ linkDir: link })).rejects.toThrow("executor_link_dir_invalid");
  });
  test("refuses the wrong group and a missing directory", async () => {
    await expect(startServer({ linkGroupGid: GID + 1 })).rejects.toThrow("executor_link_dir_invalid");
    await expect(startServer({ linkDir: join(tmpdir(), "does-not-exist-lk") })).rejects.toThrow("executor_link_dir_invalid");
  });
  test("refuses a non-socket file at the socket path and leaves it alone", async () => {
    const dir = linkDir();
    writeFileSync(join(dir, "executor.sock"), "keep");
    await expect(startServer({ linkDir: dir })).rejects.toThrow("executor_link_socket_invalid");
    expect(lstatSync(join(dir, "executor.sock")).isFile()).toBe(true);
    const dir2 = linkDir();
    mkdirSync(join(dir2, "executor.sock"));
    await expect(startServer({ linkDir: dir2 })).rejects.toThrow("executor_link_socket_invalid");
  });
  test("creates the socket 0660 in the link group and replaces a stale socket of ours", async () => {
    const first = await startServer();
    first.server.stop();
    const again = await startServer({ linkDir: first.dir });
    const st = lstatSync(join(again.dir, "executor.sock"));
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o660);
    expect(st.gid).toBe(GID);
    expect(st.uid).toBe(process.getuid!());
  });
});

describe("sessions", () => {
  test("wrong secret is refused and nothing goes live", async () => {
    const { server, dir, changes } = await startServer();
    const bad = await connectExecutor(dir, "wrong-secret-wrong-secret-wrong-1234");
    await expect(bad.channel.ready).rejects.toBeDefined();
    expect(server.isLive()).toBe(false);
    expect(changes).toEqual([]);
    // A later correct executor still gets in.
    await connectReady(server, dir);
    expect(changes).toEqual([true]);
  });
  test("a second session is refused with link_busy while the first stays live", async () => {
    const { server, dir } = await startServer();
    const first = await connectReady(server, dir);
    const second = await connectExecutor(dir);
    await expect(second.channel.ready).rejects.toMatchObject({ code: "link_busy" });
    expect(server.isLive()).toBe(true);
    expect(first.channel.isClosed).toBe(false);
  });
  test("a new executor takes over a stale session whose channel is closed; the old runs are tombstoned", async () => {
    const { server, dir, ended, dropped } = await startServer();
    const first = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    // Close only the executor's side without letting the parent notice first is racy; the parent's admit must cope either way.
    first.close();
    const second = await connectExecutor(dir);
    await expect(second.channel.ready).resolves.toBeDefined();
    await until(() => server.isLive());
    expect(dropped).toContain(runRef);
    expect(server.failureOf(runRef)).toBe("executor_disconnected");
  });
  test("a genuinely live session with runs is not taken over: link_busy and its runs stay intact", async () => {
    const { server, dir, dropped, ended } = await startServer();
    const first = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    const second = await connectExecutor(dir);
    await expect(second.channel.ready).rejects.toMatchObject({ code: "link_busy" });
    expect(first.channel.isClosed).toBe(false);
    expect(server.isLive()).toBe(true);
    expect(dropped).toEqual([]);
    expect(ended).toEqual([]);
    expect(server.failureOf(runRef)).toBeNull();
  });
  test("every parent API rejects executor_unavailable without a session", async () => {
    const { server } = await startServer();
    expect(server.isLive()).toBe(false);
    await expect(server.dispatchRun(dispatchArgs())).rejects.toThrow("executor_unavailable");
    await expect(server.runStatus("x")).rejects.toThrow("executor_unavailable");
    await expect(server.cancelRun("x")).rejects.toThrow("executor_unavailable");
    await expect(server.awaitRun("x")).rejects.toThrow("executor_unavailable");
    await expect(server.resumeRun("x", {})).rejects.toThrow("executor_unavailable");
  });
});

describe("dispatch and executor -> parent calls", () => {
  test("dispatch hands the executor a random runRef and no admissionRef; callbacks map back to the admissionRef", async () => {
    const { server, dir, fp, readinessCalls } = await startServer();
    const executor = await connectReady(server, dir);
    const dispatched = await server.dispatchRun(dispatchArgs());
    expect(dispatched).toEqual({ runtimeRunId: "rt-1", taskId: "task-1", runRef: expect.any(String) });
    const { runRef } = dispatched;
    expect(runRef).not.toBe(ADMISSION);
    expect(executor.dispatches[0]).toMatchObject({ runRef, personal: { policyInput: { policy: 1 }, deadlineAt: 4_000_000_000_000 } });
    expect(JSON.stringify(executor.dispatches)).not.toContain(ADMISSION);

    const channel = executor.channel;
    await channel.call("personal.bindRun", { runRef, ...IDS });
    expect(binds).toEqual([IDS]);
    const decision = await channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" });
    expect(decision).toEqual({ status: "allow", proofDigest: HEX });
    const events: unknown[] = [];
    for await (const event of channel.stream("personal.execute", { runRef, ...CTX, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0, action: ACTION })) events.push(event);
    expect(events).toEqual([{ kind: "progress", payload: { note: "working" } }, { kind: "completed", payload: { ok: true } }]);
    const view = await channel.call("inspection.readiness", { runRef, actionId: "a1.workitem.get" });
    expect(view).toEqual({ state: "connected", capabilityReady: true, reason: null });
    expect(readinessCalls).toEqual([[{ runRef }, "a1.workitem.get"]]);
    expect(fp.log.map((e) => e.op)).toEqual(["bind", "authorize", "execute"]);
    expect(fp.log[0]!.args).toMatchObject(IDS);
    expect(fp.log.every((e) => e.admissionRef === ADMISSION)).toBe(true);
    expect(fp.state.deadline).toBe(123456);
    expect(await channel.call("model.token", {})).toEqual({ token: "model-token-1", url: "http://127.0.0.1:41234" });

    expect(await server.runStatus(runRef)).toEqual({ status: "running" });
    await server.cancelRun(runRef);
    executor.awaitGate.resolve({ status: "completed", resultText: "done" });
    expect(await server.awaitRun(runRef)).toEqual({ status: "completed", resultText: "done" });

    expect(bytesOf(executor.received)).not.toContain(ADMISSION);
    expect(bytesOf(executor.received)).not.toContain(SECRET);
  });
  test("a late or null deadlineAt from the executor is clamped to the parent's deadline, refreshed on resume", async () => {
    const { server, dir, fp } = await startServer();
    const executor = await connectReady(server, dir);
    const parentDeadline = Date.now() + 60_000;
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), personal: { ...dispatchArgs().personal!, deadlineAt: parentDeadline } });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const authorizeWith = async (deadlineAt: number | null) => {
      await executor.channel.call("personal.authorize", { runRef, ...CTX, deadlineAt, action: ACTION, phase: "pre" });
      return fp.state.deadline;
    };
    expect(await authorizeWith(parentDeadline + 3_600_000)).toBe(parentDeadline); // late
    expect(await authorizeWith(null)).toBe(parentDeadline); // none means the parent's
    expect(await authorizeWith(parentDeadline - 1_000)).toBe(parentDeadline - 1_000); // earlier is the executor's to choose
    for await (const _ of executor.channel.stream("personal.execute", { runRef, ...CTX, deadlineAt: null, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0, action: ACTION })) { /* drain */ }
    expect(fp.state.executeDeadline).toBe(parentDeadline);
    // A reply restarts the parent's deadline; the clamp follows it.
    const refreshed = parentDeadline + 120_000;
    await server.resumeRun(runRef, { message: "answer" }, refreshed);
    expect(await authorizeWith(refreshed + 999_999)).toBe(refreshed);
    expect(await authorizeWith(null)).toBe(refreshed);
  });
  test("unknown, foreign-session, released and malformed runRefs are refused without touching the port", async () => {
    const { server, dir, fp, readinessCalls } = await startServer();
    const first = await connectReady(server, dir);
    const { runRef: oldRef } = await server.dispatchRun(dispatchArgs());
    first.close();
    await until(() => !server.isLive());
    const second = await connectReady(server, dir);
    const { runRef: liveRef } = await server.dispatchRun(dispatchArgs("other-admission-ref-0000000000000000"));
    await second.channel.call("personal.bindRun", { runRef: liveRef, ...IDS });
    fp.log.length = 0;
    const channel = second.channel;
    for (const runRef of ["never-issued-ref", oldRef, ADMISSION]) {
      expect(await channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" })).toEqual({ status: "deny", code: "personal_binding_invalid" });
      await expect(channel.call("personal.bindRun", { runRef, runtimeRunId: "rt-1", executionRunId: "task-1" })).rejects.toMatchObject({ code: "personal_binding_invalid" });
      const events: unknown[] = [];
      for await (const e of channel.stream("personal.execute", { runRef, ...CTX, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0, action: ACTION })) events.push(e);
      expect(events).toEqual([{ kind: "failed", payload: { error_code: "personal_binding_invalid" } }]);
      await expect(channel.call("inspection.readiness", { runRef, actionId: "a1.workitem.get" })).rejects.toMatchObject({ code: "inspection_run_unknown" });
    }
    expect(fp.log).toEqual([]);
    expect(readinessCalls).toEqual([]);
    // After the owner releases the run, the executor can no longer use it.
    server.releaseRun(liveRef);
    expect(await channel.call("personal.authorize", { runRef: liveRef, ...CTX, action: ACTION, phase: "pre" })).toEqual({ status: "deny", code: "personal_binding_invalid" });
    expect(fp.log).toEqual([]);
    // Strict schemas: smuggling an admissionRef field is a params error, not a lookup key.
    await expect(channel.call("personal.authorize", { runRef: liveRef, admissionRef: ADMISSION, ...CTX, action: ACTION, phase: "pre" })).rejects.toMatchObject({ code: "link_params_invalid" });
    await expect(channel.call("personal.authorize", { runRef: liveRef, ...CTX, action: { actionId: "x", arguments: [] }, phase: "pre" })).rejects.toMatchObject({ code: "link_params_invalid" });
  });
});

describe("session end", () => {
  test("disconnect mid-hold releases the hold, fails the run and rejects awaiters", async () => {
    const fp = fakePort();
    fp.state.hold = true;
    const { server, dir, ended, dropped, changes } = await startServer({}, fp);
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const pending = executor.channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" });
    pending.catch(() => {});
    await until(() => fp.log.some((e) => e.op === "authorize"));
    const awaited = server.awaitRun(runRef);
    awaited.catch(() => {});
    await tick(20);
    executor.close();
    await expect(awaited).rejects.toThrow("executor_disconnected");
    await until(() => fp.state.aborted === 1);
    expect(ended).toEqual([ADMISSION]);
    expect(dropped).toEqual([runRef]);
    expect(server.isLive()).toBe(false);
    expect(server.failureOf(runRef)).toBe("executor_disconnected");
    expect(changes).toEqual([true, false]);
    await expect(server.runStatus(runRef)).rejects.toThrow("executor_unavailable");
    await expect(pending).rejects.toBeDefined();
  });
  test("a released run is not ended again on disconnect, and a new session can register afterwards", async () => {
    const { server, dir, ended } = await startServer();
    const first = await connectReady(server, dir);
    const a = await server.dispatchRun(dispatchArgs("ref-a-0000000000000000000000"));
    const b = await server.dispatchRun(dispatchArgs("ref-b-0000000000000000000000"));
    await first.channel.call("personal.bindRun", { runRef: b.runRef, ...IDS });
    server.releaseRun(a.runRef);
    first.close();
    await until(() => !server.isLive());
    expect(ended).toEqual(["ref-b-0000000000000000000000"]);
    expect(server.failureOf(a.runRef)).toBeNull();
    await connectReady(server, dir);
    expect(server.isLive()).toBe(true);
  });
  test("heartbeat loss ends the session like a disconnect", async () => {
    const diagnostics: unknown[] = [];
    const { server, dir, ended } = await startServer({
      heartbeat: { intervalMs: 20, missLimit: 2 },
      onDisconnect: (diagnostic) => { diagnostics.push(diagnostic); },
    });
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const awaited = server.awaitRun(runRef);
    awaited.catch(() => {});
    executor.mute();
    await until(() => !server.isLive(), 3000);
    expect(ended).toEqual([ADMISSION]);
    expect(diagnostics).toEqual([{
      code: "link_heartbeat_lost",
      silenceMs: expect.any(Number),
      affectedRunCount: 1,
    }]);
    expect((diagnostics[0] as { silenceMs: number }).silenceMs).toBeGreaterThanOrEqual(40);
    expect(server.failureOf(runRef)).toBe("executor_disconnected");
    await expect(awaited).rejects.toThrow("executor_disconnected");
    await expect(server.dispatchRun(dispatchArgs())).rejects.toThrow("executor_unavailable");
  });
  test("an infinite missLimit keeps a silent session and its runs; a closed socket still drops them and a new executor connects", async () => {
    const { server, dir, ended, dropped } = await startServer({ heartbeat: { intervalMs: 20, missLimit: Number.POSITIVE_INFINITY } });
    const first = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    await first.channel.call("personal.bindRun", { runRef, ...IDS });
    first.mute();
    await tick(400);
    expect(server.isLive()).toBe(true);
    expect(ended).toEqual([]);
    expect(dropped).toEqual([]);
    expect(server.failureOf(runRef)).toBeNull();
    // A genuinely live (even if silent) session still wins over a newcomer.
    const intruder = await connectExecutor(dir);
    await tick(100);
    expect(server.isLive()).toBe(true);
    intruder.close();
    // The OS closing the socket is what ends the session.
    first.close();
    await until(() => !server.isLive());
    expect(ended).toEqual([ADMISSION]);
    expect(server.failureOf(runRef)).toBe("executor_disconnected");
    await connectReady(server, dir);
    expect(server.isLive()).toBe(true);
  });
  test("a healthy executor stays live across several heartbeats", async () => {
    const { server, dir } = await startServer({ heartbeat: { intervalMs: 20, missLimit: 2 } });
    await connectReady(server, dir);
    await tick(250);
    expect(server.isLive()).toBe(true);
  });
  test("default disconnect diagnostics reach the structured log sink without identifiers", async () => {
    const records: LogRecord[] = [];
    cleanup.push(addLogSink((_line, record) => {
      if (record.component === "executor-link" && record.msg === "session_closed") records.push(record);
    }));
    const { server, dir } = await startServer({ heartbeat: { intervalMs: 20, missLimit: 2 } });
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    executor.mute();
    await until(() => !server.isLive());
    expect(records).toEqual([{
      at: expect.any(String),
      level: "warn",
      component: "executor-link",
      msg: "session_closed",
      code: "link_heartbeat_lost",
      silenceMs: expect.any(Number),
      affectedRunCount: 1,
    }]);
    expect(JSON.stringify(records)).not.toContain(runRef);
    expect(server.failureOf(runRef)).toBe("executor_disconnected");
  });
});

describe("lazy binding", () => {
  test("the first bindRun calls bind(ids) once, even for concurrent bindRuns", async () => {
    const gate = Promise.withResolvers<string>();
    let calls = 0;
    const { server, dir, fp } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs(ADMISSION, (ids) => { calls += 1; binds.push(ids); return gate.promise; }));
    const a = executor.channel.call("personal.bindRun", { runRef, ...IDS });
    const b = executor.channel.call("personal.bindRun", { runRef, ...IDS });
    await tick(30);
    expect(calls).toBe(1);
    expect(fp.log).toEqual([]);
    gate.resolve(ADMISSION);
    await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect(fp.log.length).toBe(2);
    expect(fp.log.every((e) => e.op === "bind" && e.admissionRef === ADMISSION)).toBe(true);
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(calls).toBe(1);
    // Rebinding with other ids is refused and never reaches the port.
    await expect(executor.channel.call("personal.bindRun", { runRef, runtimeRunId: "rt-9", executionRunId: "task-1" })).rejects.toMatchObject({ code: "personal_binding_invalid" });
    expect(fp.log.length).toBe(3);
  });
  test("authorize, execute and readiness before bind are refused without the port", async () => {
    const { server, dir, fp, readinessCalls } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    expect(await executor.channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" })).toEqual({ status: "deny", code: "personal_binding_invalid" });
    const events: unknown[] = [];
    for await (const e of executor.channel.stream("personal.execute", { runRef, ...CTX, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0, action: ACTION })) events.push(e);
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "personal_binding_invalid" } }]);
    await expect(executor.channel.call("inspection.readiness", { runRef, actionId: "a1.workitem.get" })).rejects.toMatchObject({ code: "inspection_run_unknown" });
    expect(fp.log).toEqual([]);
    expect(readinessCalls).toEqual([]);
    expect(binds).toEqual([]);
  });
  test("mismatched Runtime ids are denied after bind without the port", async () => {
    const { server, dir, fp, readinessCalls } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    fp.log.length = 0;
    for (const bad of [{ runtimeRunId: "rt-x" }, { executionRunId: "task-x" }]) {
      expect(await executor.channel.call("personal.authorize", { runRef, ...CTX, ...bad, action: ACTION, phase: "pre" })).toEqual({ status: "deny", code: "personal_binding_invalid" });
      const events: unknown[] = [];
      for await (const e of executor.channel.stream("personal.execute", { runRef, ...CTX, ...bad, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0, action: ACTION })) events.push(e);
      expect(events).toEqual([{ kind: "failed", payload: { error_code: "personal_binding_invalid" } }]);
    }
    expect(fp.log).toEqual([]);
    expect(await executor.channel.call("inspection.readiness", { runRef, actionId: "a1.workitem.get" })).toMatchObject({ capabilityReady: true });
    expect(readinessCalls).toEqual([[{ runRef }, "a1.workitem.get"]]);
  });
  test("a throwing bind refuses the run for good, with no retry and no leak", async () => {
    let calls = 0;
    const { server, dir, fp, ended, dropped } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs(ADMISSION, async () => { calls += 1; throw new Error("slot " + ADMISSION); }));
    for (let i = 0; i < 2; i += 1) {
      await expect(executor.channel.call("personal.bindRun", { runRef, ...IDS })).rejects.toMatchObject({ code: "personal_binding_invalid" });
    }
    expect(calls).toBe(1);
    expect(await executor.channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" })).toEqual({ status: "deny", code: "personal_binding_invalid" });
    expect(fp.log).toEqual([]);
    executor.close();
    await until(() => !server.isLive());
    expect(ended).toEqual([]);
    expect(dropped).toEqual([runRef]);
    expect(bytesOf(executor.received)).not.toContain(ADMISSION);
  });
  test("disconnect before bind drops the run without endRun", async () => {
    const { server, dir, ended, dropped } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    const plain = await server.dispatchRun(dispatchArgs(null));
    executor.close();
    await until(() => !server.isLive());
    expect(ended).toEqual([]);
    expect(dropped.sort()).toEqual([runRef, plain.runRef].sort());
    expect(server.failureOf(runRef)).toBe("executor_disconnected");
  });
  test("a bind still in flight when the session ends is ended, not leaked", async () => {
    const gate = Promise.withResolvers<string>();
    const { server, dir, ended } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs(ADMISSION, () => gate.promise));
    executor.channel.call("personal.bindRun", { runRef, ...IDS }).catch(() => {});
    await tick(30);
    executor.close();
    await until(() => !server.isLive());
    gate.resolve(ADMISSION);
    await until(() => ended.length === 1);
    expect(ended).toEqual([ADMISSION]);
  });
  test("a personal:null run is never bindable", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs(null));
    await expect(executor.channel.call("personal.bindRun", { runRef, ...IDS })).rejects.toMatchObject({ code: "personal_binding_invalid" });
  });
});

describe("run.trace (step trace, observation only)", () => {
  const step = (kind: string, extra: Record<string, unknown> = {}) => ({ at: 1_700_000_000_000, origin: "runtime", kind, level: "info", title: kind, ...extra });
  test("steps reach only the run they were reported for; unknown, released and foreign refs are ignored with the same answer", async () => {
    const { server, dir, fp } = await startServer();
    const executor = await connectReady(server, dir);
    const first: unknown[] = [], second: unknown[] = [];
    const a = await server.dispatchRun({ ...dispatchArgs(), trace: (steps) => { first.push(...steps); } });
    const b = await server.dispatchRun({ ...dispatchArgs("other-admission-ref-0000000000000000"), trace: (steps) => { second.push(...steps); } });
    const plain = await server.dispatchRun(dispatchArgs("third-admission-ref-00000000000000000"));
    fp.log.length = 0;
    expect(await executor.channel.call("run.trace", { runRef: a.runRef, steps: [step("run.started"), step("run.failed", { level: "error", detail: { code: "x" }, runtimeSequence: 9 })] })).toEqual({});
    expect(await executor.channel.call("run.trace", { runRef: b.runRef, steps: [step("run.completed", { origin: "executor" })] })).toEqual({});
    for (const runRef of ["never-issued-ref", ADMISSION, plain.runRef]) expect(await executor.channel.call("run.trace", { runRef, steps: [step("run.started")] })).toEqual({});
    expect(first).toEqual([step("run.started"), step("run.failed", { level: "error", detail: { code: "x" }, runtimeSequence: 9 })]);
    expect(second).toEqual([step("run.completed", { origin: "executor" })]);
    server.releaseRun(a.runRef);
    expect(await executor.channel.call("run.trace", { runRef: a.runRef, steps: [step("run.late")] })).toEqual({});
    expect(first).toHaveLength(2);
    // Tracing never reaches the parent port.
    expect(fp.log).toEqual([]);
  });
  test("the wire shape is strict: no host origin, no extra fields, bounded batch; a throwing observer is contained", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: unknown[] = [];
    const run = await server.dispatchRun({ ...dispatchArgs(), trace: (steps) => { seen.push(...steps); throw new Error("observer bug"); } });
    for (const steps of [
      [step("task.finished", { origin: "host" })], [step("run.started", { admissionRef: ADMISSION })], [step("Bad Kind")], [],
      Array.from({ length: 33 }, () => step("run.started")), [step("run.started", { detail: { big: "z".repeat(40_000) } })],
    ]) await expect(executor.channel.call("run.trace", { runRef: run.runRef, steps })).rejects.toMatchObject({ code: "link_params_invalid" });
    expect(seen).toEqual([]);
    expect(await executor.channel.call("run.trace", { runRef: run.runRef, steps: [step("run.started")] })).toEqual({});
    expect(seen).toHaveLength(1);
    expect(server.isLive()).toBe(true);
  });
});

test("personal bridge traces bind, authorize and execute without arguments or credentials", async () => {
  const fp = fakePort();
  const { server, dir } = await startServer({}, fp);
  const executor = await connectReady(server, dir);
  const steps: any[] = [];
  const { runRef } = await server.dispatchRun({ ...dispatchArgs(), trace: batch => steps.push(...batch) });
  await executor.channel.call("personal.bindRun", { runRef, ...IDS });
  await executor.channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" });
  for await (const _ of executor.channel.stream("personal.execute", { runRef, ...CTX, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0, action: ACTION })) { /* drain */ }
  expect(steps.map(s => s.kind)).toEqual(["personal.bind.started", "personal.bind.completed", "personal.authorize.started", "personal.authorize.completed", "personal.execute.started", "personal.execute.completed"]);
  expect(steps.find(s => s.kind === "personal.execute.started").detail.action_id).toBe(ACTION.actionId);
  expect(steps.find(s => s.kind === "personal.execute.completed").detail.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(steps)).not.toContain(ADMISSION);
  expect(JSON.stringify(steps)).not.toContain('"arguments"');
});

test("personal bridge traces refused binding without changing its safe wire error", async () => {
  const { server, dir } = await startServer();
  const executor = await connectReady(server, dir);
  const steps: any[] = [];
  const { runRef } = await server.dispatchRun({ ...dispatchArgs(ADMISSION, async () => { throw new Error("private-credential-detail"); }), trace: batch => steps.push(...batch) });
  await expect(executor.channel.call("personal.bindRun", { runRef, ...IDS })).rejects.toMatchObject({ code: "personal_binding_invalid" });
  expect(steps.at(-1)).toMatchObject({ kind: "personal.bind.failed", detail: { reason: "binding_rejected" } });
  expect(JSON.stringify(steps)).not.toContain("private-credential-detail");
});

test("personal trace observer failure cannot reject an allowed operation", async () => {
  const fp = fakePort();
  const { server, dir } = await startServer({}, fp);
  const executor = await connectReady(server, dir);
  const { runRef } = await server.dispatchRun({ ...dispatchArgs(), trace: () => { throw new Error("trace unavailable"); } });
  await executor.channel.call("personal.bindRun", { runRef, ...IDS });
  expect(await executor.channel.call("personal.authorize", { runRef, ...CTX, action: ACTION, phase: "pre" })).toMatchObject({ status: "allow" });
});

describe("personal native CLI bridge", () => {
  const wire = { status: "completed", stdout: "ok\n", stderr: "", returncode: 0, truncated: false, reason: null } as const;
  test("a bound run reaches the parent nativeCli callback with its own runRef", async () => {
    const seen: unknown[] = [];
    const { server, dir } = await startServer({ nativeCli: async (run, cli, argv) => { seen.push({ run, cli, argv }); return wire; } });
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    await expect(executor.channel.call("personal.nativeCli", { runRef, cli: "dws", argv: ["agents", "list"] }))
      .rejects.toMatchObject({ code: "personal_native_cli_failed" });
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(await executor.channel.call("personal.nativeCli", { runRef, cli: "dws", argv: ["agents", "list"] })).toEqual(wire);
    expect(seen).toEqual([{ run: { runRef }, cli: "dws", argv: ["agents", "list"] }]);
    await expect(executor.channel.call("personal.nativeCli", { runRef: "nope", cli: "dws", argv: [] }))
      .rejects.toMatchObject({ code: "personal_native_cli_failed" });
    expect(seen).toHaveLength(1);
  });
  test("a parent without nativeCli fails closed with personal_native_cli_failed", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const { runRef } = await server.dispatchRun(dispatchArgs());
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    await expect(executor.channel.call("personal.nativeCli", { runRef, cli: "dws", argv: [] }))
      .rejects.toMatchObject({ code: "personal_native_cli_failed" });
  });
});


test.each(["no_conversation_source", "scheduled_run", "legacy_source"] as const)("schedule refusal reason %s survives the real parent/executor bridge", async reason => {
  const { server, dir } = await startServer();
  const executor = await connectReady(server, dir);
  const { runRef } = await server.dispatchRun({ ...dispatchArgs(), self: { async invoke() {
    throw new SelfExecutionError("self_destination_unsupported", { reason, supported: ["task_page"] });
  } } });
  await executor.channel.call("personal.bindRun", { runRef, ...IDS });
  await expect(invokeSelfThroughLink(executor.channel, runRef, "schedule_create", { message: "m", schedule: { kind: "once", at: "2026-01-01T00:00:00Z" }, destination: "conversation" }, { signal: new AbortController().signal, deadlineAt: null })).rejects.toMatchObject({
    code: "self_destination_unsupported", details: { reason, supported: ["task_page"] },
  });
});


test("question interactions survive the final wire schema while invalid choices and action tokens are refused", () => {
  const questionInteraction = { questionId: "question-current", choices: ["确认创建", "取消"] };
  expect(linkSchemas.final.parse({ status: "partial", waitingStatus: "waiting_user", questionInteraction })).toEqual({ status: "partial", waitingStatus: "waiting_user", questionInteraction });
  expect(linkSchemas.final.parse({ status: "completed" })).toEqual({ status: "completed" });
  const token = "b416466a-ae8a-4d80-baa1-262904702ceb";
  const event = { runRef: "run", runRound: 1, batchSeq: 1, events: [{ kind: "question" as const, text: "确认？", interaction: { token, choices: ["确认创建", "取消"] } }] };
  expect(linkSchemas.eventsParams.parse(event)).toEqual(event);
  for (const choices of [[], [""], [" "], ["x", "x"], [" x"], ["x".repeat(201)], Array.from({ length: 9 }, (_, n) => String(n))]) {
    expect(linkSchemas.final.safeParse({ status: "partial", questionInteraction: { questionId: "q", choices } }).success).toBe(false);
  }
  expect(linkSchemas.eventsParams.safeParse({ ...event, events: [{ kind: "question", text: "q", interaction: { token: "invalid", choices: ["确认"] } }] }).success).toBe(false);
});

describe('agent_loop bridge', () => {
  test('only a bound granted run reaches the port; malformed identity and released calls are refused', async () => {
    const {server, dir} = await startServer(); const executor = await connectReady(server, dir); const calls: unknown[] = [];
    const {runRef} = await server.dispatchRun({...dispatchArgs(), loop:{async invoke(operation,args,context) { calls.push({operation,args,toolCallId:context.toolCallId}); return {ok:true}; }}});
    expect(executor.dispatches[0]!.loop).toBe(true);
    const invoke = (ref=runRef, args:Record<string,unknown>={goal:'follow'}) => executor.channel.call('loops.invoke',{runRef:ref,toolCallId:'tc',operation:'start',args});
    await expect(invoke()).rejects.toThrow('agent_loop_unavailable');
    await executor.channel.call('personal.bindRun',{runRef,...IDS});
    expect(await invoke()).toEqual({ok:true});
    await expect(invoke(runRef,{goal:'follow',account:'other'})).rejects.toThrow('agent_loop_invalid_input');
    await expect(invoke('unknown')).rejects.toThrow('agent_loop_unavailable');
    server.releaseRun(runRef); await expect(invoke()).rejects.toThrow('agent_loop_unavailable');
    expect(calls).toEqual([{operation:'start',args:{goal:'follow'},toolCallId:'tc'}]);
  });
});
describe('task_connector bridge', () => {
  test('only a bound granted run reaches the port; malformed args and released calls are refused', async () => {
    const {server, dir} = await startServer(); const executor = await connectReady(server, dir); const calls: unknown[] = [];
    const {runRef} = await server.dispatchRun({...dispatchArgs(), taskConnector:{async invoke(operation,args,context) { calls.push({operation,args,toolCallId:context.toolCallId}); return {status:'created'}; }}});
    expect(executor.dispatches[0]!.taskConnector).toBe(true);
    const invoke = (ref=runRef, args:Record<string,unknown>={title:'t',body:'b'}) => executor.channel.call('task_connector.invoke',{runRef:ref,toolCallId:'tc',operation:'create_task',args});
    await expect(invoke()).rejects.toThrow('task_connector_unavailable');
    await executor.channel.call('personal.bindRun',{runRef,...IDS});
    expect(await invoke()).toEqual({status:'created'});
    await expect(invoke(runRef,{title:'t',body:'b',user:'other'})).rejects.toThrow('task_connector_invalid_input');
    await expect(invoke('unknown')).rejects.toThrow('task_connector_unavailable');
    server.releaseRun(runRef); await expect(invoke()).rejects.toThrow('task_connector_unavailable');
    expect(calls).toEqual([{operation:'create_task',args:{title:'t',body:'b'},toolCallId:'tc'}]);
  });
});
test('a sent dispatch failure retains its exact cleanup handle until terminal acknowledgement',async()=>{
 const {server,dir}=await startServer();const executor=await connectReady(server,dir,{dispatchParams:linkSchemas.dispatchParams,dispatchError:'run_failed'});
 let error:unknown;try{await server.dispatchRun(dispatchArgs());}catch(e){error=e;}
 expect(error).toMatchObject({code:'executor_run_failed'});
 const module=await import('../src/executor/link-server.ts');const cleanup=(module as any).dispatchCleanupOf?.(error);expect(cleanup).toBeDefined();
 await until(()=>executor.cancels.length===1);expect(executor.cancels).toEqual([cleanup.runRef]);
 let settled=false;const wait=server.awaitRun(cleanup.runRef).then(result=>{settled=true;return result;});await tick(10);expect(settled).toBe(false);
 executor.awaitGate.resolve({status:'cancelled'});expect((await wait).status).toBe('cancelled');server.releaseRun(cleanup.runRef);await expect(server.awaitRun(cleanup.runRef)).rejects.toThrow();
});
test('a sent dispatch cleanup cannot prove closure after its original session disconnects',async()=>{
 const {server,dir}=await startServer();const executor=await connectReady(server,dir,{dispatchParams:linkSchemas.dispatchParams,dispatchError:'run_failed'});
 let failure:unknown;try{await server.dispatchRun(dispatchArgs());}catch(e){failure=e;}const module=await import('../src/executor/link-server.ts');const cleanup=(module as any).dispatchCleanupOf?.(failure);expect(cleanup).toBeDefined();executor.close();await until(()=>!server.isLive());await expect(server.awaitRun(cleanup.runRef)).rejects.toThrow();
});
test('dispatch without live session has explicit not-sent evidence',async()=>{
 const {server}=await startServer();let failure:unknown;try{await server.dispatchRun(dispatchArgs());}catch(error){failure=error;}expect(failure).toMatchObject({code:'executor_unavailable'});const module=await import('../src/executor/link-server.ts');expect(module.dispatchNeverReachedExecutor(failure)).toBe(true);expect(module.dispatchCleanupOf(failure)).toBeNull();
});

describe("voxloom_admin bridge", () => {
  const callAdmin = (executor: Awaited<ReturnType<typeof connectReady>>, runRef: string, name = "list_agents", args: Record<string, unknown> = {}) =>
    invokeAdminThroughLink(executor.channel, runRef, name, args, { signal: new AbortController().signal, deadlineAt: null });

  test("the port is granted only when given, bound runs round-trip outcomes and refusals stay data", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const seen: Array<[string, Record<string, unknown>]> = [];
    const { runRef } = await server.dispatchRun({ ...dispatchArgs(), admin: { async invoke(name, args) {
      seen.push([name, args]);
      return name === "get_agent" ? { ok: false, code: "not_found", message: "gone", details: { ref: "a/b" } } : { ok: true, payload: { agents: [] } };
    } } });
    expect(executor.dispatches[0]!.admin).toBe(true);
    await expect(callAdmin(executor, runRef)).rejects.toThrow("admin_unavailable");
    await executor.channel.call("personal.bindRun", { runRef, ...IDS });
    expect(await callAdmin(executor, runRef)).toEqual({ ok: true, payload: { agents: [] } });
    expect(await callAdmin(executor, runRef, "get_agent", { ref: "a/b" })).toEqual({ ok: false, code: "not_found", message: "gone", details: { ref: "a/b" } });
    expect(seen).toEqual([["list_agents", {}], ["get_agent", { ref: "a/b" }]]);
    await expect(executor.channel.call("admin.invoke", { runRef, name: "list_agents", args: {}, extra: 1 })).rejects.toThrow("link_params_invalid");
    server.releaseRun(runRef);
    await expect(callAdmin(executor, runRef)).rejects.toThrow("admin_unavailable");
    const plain = await server.dispatchRun(dispatchArgs());
    expect(executor.dispatches[1]!.admin).toBeUndefined();
    await executor.channel.call("personal.bindRun", { runRef: plain.runRef, ...IDS });
    await expect(callAdmin(executor, plain.runRef)).rejects.toThrow("admin_unavailable");
    await expect(server.dispatchRun({ ...dispatchArgs(null), admin: { async invoke() { return { ok: true, payload: {} }; } } })).rejects.toMatchObject({ code: "executor_call_failed" });
  });

  test("an oversize payload becomes result_too_large and a throwing port becomes admin_unavailable", async () => {
    const { server, dir } = await startServer();
    const executor = await connectReady(server, dir);
    const big = await server.dispatchRun({ ...dispatchArgs(), admin: { async invoke() { return { ok: true, payload: { text: "x".repeat(70_000) } }; } } });
    await executor.channel.call("personal.bindRun", { runRef: big.runRef, ...IDS });
    expect(await callAdmin(executor, big.runRef)).toMatchObject({ ok: false, code: "result_too_large" });
    const broken = await server.dispatchRun({ ...dispatchArgs(), admin: { async invoke() { throw new Error("secret"); } } });
    await executor.channel.call("personal.bindRun", { runRef: broken.runRef, ...IDS });
    await expect(callAdmin(executor, broken.runRef)).rejects.toThrow("admin_unavailable");
  });
});
