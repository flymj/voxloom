// T5: rehearsal mode (演练模式) over the REAL executor child, like personal-executor-routing.test.ts.
// REAL: PersonalToolsService + PersonalControlStore + parent port + executor link server + LLM proxy + `voxloom agent-executor`.
// FAKE: only the upstream model. No personal account is connected anywhere in this file, no driver is injected, and a
// fake DWS binary plus a factory spy prove the DWS side is never touched.
import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { PersonalToolsService, type PersonalBoundaryVerifier, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const SECRET = "executor-rehearsal-secret-0123456789abcdef";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-9f8e7d6c5b4a39281716";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const DATA_NOTICE = "演练数据，非真实结果";
const WRITE_NOTICE = "演练：未执行任何真实操作";
const cleanups: Array<() => void | Promise<void>> = [];
let hostStarts: ReturnType<typeof spyOn> | null = null;
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch (error) { errors.push(error); } }
  hostStarts?.mockRestore(); hostStarts = null;
  if (errors.length) throw new AggregateError(errors, "fixture cleanup failed");
});
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => removeAccountTestRoot(dir)); return dir; };

type Step = { tool: "personal" | "ask"; args: Record<string, unknown> };
const SEARCH: Step = { tool: "personal", args: { actionId: "dws.doc.search", arguments: { query: "roadmap" } } };
const create = (marker: string): Step => ({ tool: "personal", args: { actionId: "dws.todo.self.create", arguments: { title: `Review ${marker}` } } });

function fakeUpstream(scripts: Record<string, Step[]>) {
  const log = { requests: 0, toolResults: [] as string[] };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/chat/completions") return new Response("no", { status: 404 });
      log.requests += 1;
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const text = JSON.stringify(body.messages);
      const marker = Object.keys(scripts).find((m) => text.includes(m));
      const step = marker === undefined ? undefined : scripts[marker]![body.messages.filter((m) => m.role === "tool").length];
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      log.toolResults.push(...body.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content)));
      const name = step === undefined ? undefined : names.find((n) => n.startsWith("personal_tools_execute"));
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const chunks = step !== undefined && name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests}`, type: "function", function: { name, arguments: JSON.stringify(step.args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: "Done." }, null), chunk({}, "stop")];
      if (body.stream === false) {
        const m = chunks[0]!.choices[0]!.delta as Record<string, unknown>;
        return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: m, finish_reason: step ? "tool_calls" : "stop" }] });
      }
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log };
}

async function fixture(options: { scripts?: Record<string, Step[]>; spawn?: boolean; boundary?: PersonalBoundaryVerifier; rehearsal?: boolean; actionIds?: string[] } = {}) {
  hostStarts = spyOn(RuntimeHost, "start");
  const root = tmp("personal-rehearsal-");
  const paths = resolvePaths(root);
  const upstream = fakeUpstream(options.scripts ?? {});
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root);
  cleanups.push(() => proxy.stop());
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });

  // A fake DWS binary that leaves a marker if it is ever executed, plus a factory spy.
  const area = tmp("rehearsal-dws-");
  const dwsBinary = join(area, "dws"); const dwsMarker = join(area, "dws-was-spawned");
  const dwsBody = `#!/bin/sh\ntouch '${dwsMarker}'\n`;
  writeFileSync(dwsBinary, dwsBody, { mode: 0o755 });
  const dwsEnv = { VOXLOOM_DWS_BINARY: dwsBinary, VOXLOOM_DWS_SHA256: createHash("sha256").update(dwsBody).digest("hex") };
  const dwsCreated = { count: 0 };

  let server: ExecutorLinkServer | null = null;
  const calls = { dispatch: [] as Array<Record<string, unknown>> };
  const observed: PersonalExecutorLink = {
    isLive: () => server?.isLive() === true,
    dispatchRun: (input) => { calls.dispatch.push(input.input); return server!.dispatchRun(input); },
    resumeRun: (ref, input) => server!.resumeRun(ref, input),
    runStatus: (ref) => server!.runStatus(ref),
    cancelRun: (ref) => server!.cancelRun(ref),
    awaitRun: (ref) => server!.awaitRun(ref),
    releaseRun: (ref) => server!.releaseRun(ref),
  };
  const wiring = (rehearsal: boolean) => ({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: options.actionIds ?? ["dws.doc.search", "dws.todo.self.create"] }),
    ...(rehearsal ? { rehearsal: true } : {}),
    dws: { create: (store: PersonalControlStore) => { dwsCreated.count += 1; return createDwsProviderRuntime({ platformRoot: root, store, env: dwsEnv }); } },
    execution: { paths, executor: { link: () => (server === null ? null : observed), boundaryVerified: options.boundary ?? (() => true) }, loadAgent: (_p: unknown, ref: { agentId: string }) => registry.getAgent(ref.agentId) },
  });
  const service = new PersonalToolsService(wiring(options.rehearsal !== false) as never);
  let current = service;


  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("exe-root-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: GID, secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root });
  expect(server).not.toBeNull();
  cleanups.push(() => server?.stop());

  const stderr = { text: "" };
  const spawnExecutor = async () => {
    const proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
      { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => { proc.kill("SIGKILL"); });
    void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    const end = Date.now() + 60_000;
    while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }
  };
  if (options.spawn !== false) await spawnExecutor();

  const input = (marker: string, idempotencyKey: string = randomUUID()) => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: `Task ${marker}`, idempotencyKey });
  const until = async (id: string, pick: (view: PersonalTaskView) => boolean, ms = 90_000): Promise<PersonalTaskView> => {
    const end = Date.now() + ms;
    for (;;) {
      const view = await current.task(A, id);
      if (pick(view)) return view;
      if (Date.now() > end) throw new Error(`timeout: ${view.status} stderr=${stderr.text.slice(0, 300)}`);
      await Bun.sleep(25);
    }
  };
  /** Close the service and reopen the same store, optionally in the other mode (the executor link is not re-attached). */
  const settleRuns = async () => {
    for (const task of await current.tasks(A, 100)) {
      if (!terminal(task)) await current.cancelTask(A, task.request.requestId);
    }
    const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true });
    try {
      const end = Date.now() + 10_000;
      while ((db.query("SELECT count(*) AS count FROM personal_runtime_slots WHERE phase <> 'closed'").get() as { count: number }).count !== 0) {
        if (Date.now() > end) throw new Error("rehearsal fixture runtime closure not observed");
        await Bun.sleep(10);
      }
    } finally { db.close(); }
    await current.drain();
  };
  cleanups.push(async () => { await settleRuns(); current.close(); });
  const reopen = async (rehearsal: boolean) => {
    await settleRuns();
    await server!.stop();
    server = null;
    current.close();
    current = new PersonalToolsService(wiring(rehearsal) as never);
    return current;
  };
  return { root, paths, executorRoot, upstream, service, calls, input, until, reopen, dwsMarker, dwsCreated, area, spawnExecutor, agent };
}

const waitingApproval = (v: PersonalTaskView) => v.status === "waiting_for_approval" && v.approvals.length === 1;
const terminal = (v: PersonalTaskView) => ["completed", "failed", "cancelled"].includes(v.status);
const noDwsTouched = (f: Awaited<ReturnType<typeof fixture>>) => {
  expect(f.dwsCreated.count).toBe(0); // the DWS provider runtime was never even constructed
  expect(existsSync(f.dwsMarker)).toBe(false); // and its binary never ran
  expect(existsSync(join(f.root, "personal-auth"))).toBe(false);
  expect(existsSync(join(f.root, "personal-auth-invocations"))).toBe(false);
};
const noInProcessRuntime = () => expect(hostStarts!).toHaveBeenCalledTimes(0);

describe("rehearsal over the real executor child", () => {
  test("a read completes without any account; the result is labelled; the model sees it on its next request; DWS is untouched", async () => {
    const f = await fixture({ scripts: { "RH-1": [SEARCH] } });
    const created = await f.service.createTask(A, f.input("RH-1"));
    expect(created.rehearsal).toBe(true);
    expect(created.request.accountPins.every((p) => p.generation === null)).toBe(true);
    const id = created.request.requestId;
    const done = await f.until(id, terminal);
    expect(done.status).toBe("completed");
    expect(done.rehearsal).toBe(true);
    expect(done.operations).toHaveLength(1);
    const op = done.operations![0]!;
    expect(op).toMatchObject({ actionId: "dws.doc.search", outcome: "completed", rehearsal: true });
    expect(op.result).toMatchObject({ rehearsal: true, notice: DATA_NOTICE, items: [{ title: "示例文档（演练）" }] });
    expect(f.upstream.log.toolResults.join("\n")).toContain(DATA_NOTICE); // D5: the model saw the labelled data
    noDwsTouched(f); noInProcessRuntime();
  }, 180_000);

  test("an Agent API (mcp provider) task is admitted in rehearsal and completes labelled", async () => {
    const f = await fixture({ scripts: { "RH-MCP": [SEARCH] } });
    const created = await f.service.createTask(A, f.input("RH-MCP"), "mcp");
    expect(created.rehearsal).toBe(true);
    const done = await f.until(created.request.requestId, terminal);
    expect(done.status).toBe("completed");
    expect(done.rehearsal).toBe(true);
    noDwsTouched(f); noInProcessRuntime();
  }, 180_000);

  test("a write waits for approval, approving executes nothing real and completes once; the approval is not reusable", async () => {
    const f = await fixture({ scripts: { "RH-2": [create("RH-2")] } });
    const id = (await f.service.createTask(A, f.input("RH-2"))).request.requestId;
    const waiting = await f.until(id, waitingApproval);
    expect(waiting.rehearsal).toBe(true);
    expect(waiting.operations ?? []).toHaveLength(0);
    const approval = waiting.approvals[0]!;
    expect(approval.bindingGeneration).toBeNull();
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    const done = await f.until(id, terminal);
    expect(done.status).toBe("completed");
    expect(done.operations).toHaveLength(1);
    expect(done.operations![0]).toMatchObject({ actionId: "dws.todo.self.create", outcome: "completed", rehearsal: true, result: { rehearsal: true, executed: false, notice: WRITE_NOTICE } });
    expect(done.approvals.map((a) => a.state)).not.toContain("pending");
    expect(f.upstream.log.toolResults.join("\n")).toContain(WRITE_NOTICE);
    // Not reusable: the run is over, and the consumed approval cannot be decided again.
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject")).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await f.service.task(A, id)).operations).toHaveLength(1);
    noDwsTouched(f); noInProcessRuntime();
  }, 180_000);

  test("reject: nothing is executed and no operation is recorded", async () => {
    const f = await fixture({ scripts: { "RH-3": [create("RH-3")] } });
    const id = (await f.service.createTask(A, f.input("RH-3"))).request.requestId;
    const waiting = await f.until(id, waitingApproval);
    const approval = waiting.approvals[0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "reject");
    const done = await f.until(id, terminal);
    expect(done.approvals.map((a) => a.state)).toEqual(["rejected"]);
    expect(done.operations ?? []).toEqual([]);
    expect(f.upstream.log.toolResults.join("\n")).not.toContain(WRITE_NOTICE);
    noDwsTouched(f); noInProcessRuntime();
  }, 180_000);

  test("cancel while waiting for approval: cancelled, nothing executed", async () => {
    const f = await fixture({ scripts: { "RH-4": [create("RH-4")] } });
    const id = (await f.service.createTask(A, f.input("RH-4"))).request.requestId;
    await f.until(id, waitingApproval);
    await f.service.cancelTask(A, id);
    const done = await f.until(id, (v) => v.status === "cancelled");
    expect(done.approvals).toEqual([]);
    expect(done.operations ?? []).toEqual([]);
    noDwsTouched(f); noInProcessRuntime();
  }, 180_000);

  test("approving requires the owner's revision CAS: a stale revision conflicts and the write still waits", async () => {
    const f = await fixture({ scripts: { "RH-5": [create("RH-5")] } });
    const id = (await f.service.createTask(A, f.input("RH-5"))).request.requestId;
    const waiting = await f.until(id, waitingApproval);
    const approval = waiting.approvals[0]!;
    await expect(f.service.decideApproval(A, id, approval.approvalId, approval.revision + 1, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await f.service.task(A, id)).status).toBe("waiting_for_approval");
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    expect((await f.until(id, terminal)).operations).toHaveLength(1);
    noDwsTouched(f);
  }, 180_000);

  test("boundary NOT verified: the rehearsal task still runs, read-only capabilities only", async () => {
    const f = await fixture({ scripts: { "RH-6": [SEARCH] }, boundary: () => false });
    const created = await f.service.createTask(A, f.input("RH-6"));
    expect((await f.until(created.request.requestId, terminal)).status).toBe("completed");
    expect(f.calls.dispatch).toHaveLength(1);
    expect(f.calls.dispatch[0]!.requestedCapabilities).toEqual(["read"]);
    noDwsTouched(f);
  }, 180_000);

  test("boundary verified: read+write capabilities, as in a real task", async () => {
    const f = await fixture({ scripts: { "RH-7": [SEARCH] }, boundary: () => true });
    const created = await f.service.createTask(A, f.input("RH-7"));
    await f.until(created.request.requestId, terminal);
    expect(f.calls.dispatch[0]!.requestedCapabilities).toEqual(["read", "write"]);
  }, 180_000);

  test("a throwing boundary verifier counts as unverified: still runs, read-only", async () => {
    const f = await fixture({ scripts: { "RH-8": [SEARCH] }, boundary: () => { throw new Error("report unreadable"); } });
    const created = await f.service.createTask(A, f.input("RH-8"));
    expect((await f.until(created.request.requestId, terminal)).status).toBe("completed");
    expect(f.calls.dispatch[0]!.requestedCapabilities).toEqual(["read"]);
  }, 180_000);

  test("no live executor session: unavailable, nothing dispatched", async () => {
    const f = await fixture({ scripts: { "RH-9": [SEARCH] }, spawn: false });
    const created = await f.service.createTask(A, f.input("RH-9"));
    expect(created.status).toBe("unavailable");
    expect(created.rehearsal).toBe(true);
    await Bun.sleep(200);
    expect(f.calls.dispatch).toHaveLength(0);
    noDwsTouched(f);
  }, 180_000);

  test("the accounts view tells the client that rehearsal is on, and DWS connect is not offered", async () => {
    const f = await fixture();
    const accounts = await f.service.accounts(A);
    expect(accounts.every((a) => a.rehearsal === true)).toBe(true);
    await expect(f.service.authorize(A, "dws")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    noDwsTouched(f);
  }, 180_000);

  test("durable marker: after a restart with the flag OFF the task is still a rehearsal task and every cross-mode action conflicts", async () => {
    const f = await fixture({ scripts: { "RH-10": [create("RH-10")] } });
    const key = randomUUID();
    const body = f.input("RH-10", key);
    const id = (await f.service.createTask(A, body)).request.requestId;
    const waiting = await f.until(id, waitingApproval);
    const approval = waiting.approvals[0]!;
    const real = await f.reopen(false);
    const view = await real.task(A, id);
    expect(view.rehearsal).toBe(true);
    expect((await real.tasks(A, 10)).find((t) => t.request.requestId === id)!.rehearsal).toBe(true);
    await expect(real.decideApproval(A, id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(real.resumeTask(A, id, view.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(real.replyTask(A, id, view.request.revision, "hello")).rejects.toMatchObject({ code: "CONFLICT" });
    // Replaying the same idempotency key in real mode never adopts the rehearsal task, nor starts anything.
    await expect(real.createTask(A, body)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.calls.dispatch).toHaveLength(1);
  }, 180_000);

  test("the other direction: a real task is a non-rehearsal task and a rehearsal service refuses to act on it", async () => {
    const f = await fixture({ scripts: { "RH-11": [SEARCH] }, rehearsal: false });
    const key = randomUUID();
    const body = f.input("RH-11", key);
    const created = await f.service.createTask(A, body); // real mode: no account, so it waits for one
    expect(created.rehearsal).toBeUndefined(); // absent (not false): real-mode views are unchanged
    expect(created.request.source.connectionScope.startsWith("rehearsal:")).toBe(false);
    const id = created.request.requestId;
    const rehearsing = await f.reopen(true);
    const view = await rehearsing.task(A, id);
    expect(view.rehearsal).toBeUndefined();
    await expect(rehearsing.resumeTask(A, id, view.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(rehearsing.createTask(A, body)).rejects.toMatchObject({ code: "CONFLICT" });
  }, 180_000);

  test("the stored rehearsal task holds no account pin generation and the store has no operation bound to an account", async () => {
    const f = await fixture({ scripts: { "RH-12": [SEARCH] } });
    const id = (await f.service.createTask(A, f.input("RH-12"))).request.requestId;
    await f.until(id, terminal);
    const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT count(*) AS n FROM personal_request_accounts WHERE request_id=? AND generation IS NOT NULL").get(id)).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM personal_operations WHERE request_id=? AND binding_generation IS NOT NULL").get(id)).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM personal_operations WHERE request_id=? AND released_at IS NOT NULL").get(id)).toEqual({ n: 1 });
    } finally { db.close(); }
  }, 180_000);
  test("resuming a running rehearsal task conflicts even when a real DWS account is connected: no pin is ever written", async () => {
    const f = await fixture({ scripts: { "RH-13": [create("RH-13")] } });
    const id = (await f.service.createTask(A, f.input("RH-13"))).request.requestId;
    const waiting = await f.until(id, waitingApproval); // running, parked on approval: tracked and not final
    // A real connected account appears in the same database (second connection, as other suites do).
    const side = PersonalControlStore.open(f.root, { isUserEnabled: () => true }); cleanups.push(() => side.close());
    installAccountTestPlugin(side, A, "dws");
    const claim = side.claimProvider(A, "dws", "auth", Date.now());
    const attempt = randomUUID();
    const { generation } = side.beginCandidate(claim, attempt, Date.now());
    side.activateCandidate(claim, attempt, generation, { subjectId: "person", displayName: "Alice", organizationId: "org" }, [{ id: "dws", ready: true, reason: null }], Date.now());
    side.releaseClaim(claim);
    await expect(f.service.resumeTask(A, id, waiting.request.revision)).rejects.toMatchObject({ code: "CONFLICT" });
    const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT count(*) AS n FROM personal_request_accounts WHERE request_id=? AND generation IS NOT NULL").get(id)).toEqual({ n: 0 });
      expect(db.query("SELECT count(*) AS n FROM personal_operations WHERE request_id=? AND binding_generation IS NOT NULL").get(id)).toEqual({ n: 0 });
    } finally { db.close(); }
    expect((await f.service.task(A, id)).request.revision).toBe(waiting.request.revision);
  }, 180_000);
});

test("A1 rehearsal keeps catalog and policy consistent through the real executor",async()=>{
 const f=await fixture({actionIds:["a1.ci.run.get"],scripts:{"RH-A1":[{tool:"personal",args:{actionId:"a1.ci.run.get",arguments:{runId:"80660707",repository:"PPU-InferenceEngine/holmes"}}}]}});
 const task=await f.service.createTask(A,f.input("RH-A1"));
 const done=await f.until(task.request.requestId,terminal);
 expect(done.status).toBe("completed");
 expect(done.operations).toMatchObject([{actionId:"a1.ci.run.get",outcome:"completed",rehearsal:true}]);
 noDwsTouched(f);noInProcessRuntime();
},180_000);
