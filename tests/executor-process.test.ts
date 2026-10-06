// E3: the agent-executor process, spawned for real against an E2 link server with a fake parent port and a fake LLM proxy.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import { startExecutorLinkServer, type ExecutorLinkServer } from "../src/executor/link-server.ts";
import { writeProvisionsStateRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { defaultPersonalTaskPolicy, generalPolicyInput } from "../src/accounts/personal-tools/runtime-catalog.ts";
import type { TraceWireStep } from "../src/trace/run-trace.ts";

const SECRET = "executor-process-secret-0123456789abcdef";
const GID = process.getgid!();
const HEX = "b".repeat(64);
const ADMISSION = "parent-admission-ref-0000000000000000";
const REPO = join(import.meta.dir, "..");
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* best effort */ } } });
const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timeout"); await tick(10); }
}
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

// ---- fake LLM proxy: OpenAI-compatible chat completions, scripted by the number of tool results already in the conversation
type Step = { tool: "personal" | "ask"; args: Record<string, unknown> };
function fakeLlm(script: Step[], accept: () => string) {
  const log = { auth: [] as string[], requests: 0, unauthorized: 0, seen: [] as string[][] };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/p/fixture/chat/completions") return new Response("no", { status: 404 });
      const auth = request.headers.get("authorization") ?? "";
      log.auth.push(auth);
      if (auth !== `Bearer ${accept()}`) { log.unauthorized += 1; return Response.json({ error: { message: "bad token" } }, { status: 401 }); }
      log.requests += 1;
      const body = await request.json() as { messages: Array<{ role: string }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const step = script[body.messages.filter((m) => m.role === "tool").length];
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === undefined ? undefined : step.tool === "personal" ? names.find((n) => n.startsWith("personal_tools_execute")) : "ask_user_question";
      log.seen.push(body.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m)));
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const chunks = step !== undefined && name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests}`, type: "function", function: { name, arguments: JSON.stringify(step.args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: "Done." }, null), chunk({}, "stop")];
      if (body.stream === false) {
        const m = chunks[0]!.choices[0]!.delta as Record<string, unknown>;
        return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: m, finish_reason: step ? "tool_calls" : "stop" }] });
      }
      const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanup.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log };
}

function fakePort() {
  const log: Array<{ op: string; admissionRef: string; args: Record<string, unknown> }> = [];
  const state = { hold: false, aborted: 0 };
  const port: PersonalExecutionPort = {
    async bindRun(binding, ctx) { log.push({ op: "bind", admissionRef: binding.admissionRef, args: { runtimeRunId: ctx.runtimeRunId, executionRunId: ctx.executionRunId } }); },
    async authorize(binding, ctx, action, phase) {
      log.push({ op: "authorize", admissionRef: binding.admissionRef, args: { runtimeRunId: ctx.runtimeRunId, executionRunId: ctx.executionRunId, deadlineAt: ctx.deadlineAt, action, phase } });
      if (state.hold) {
        await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => { state.aborted += 1; resolve(); }, { once: true }));
        return { status: "deny", code: "personal_authorization_aborted" };
      }
      return { status: "allow", proofDigest: HEX };
    },
    async *execute(binding, ctx, action) {
      log.push({ op: "execute", admissionRef: binding.admissionRef, args: { runtimeRunId: ctx.runtimeRunId, executionRunId: ctx.executionRunId, action } });
      yield { kind: "completed", payload: { ok: true } };
    },
  };
  return { port, log, state };
}

async function fixture(options: { script: Step[]; modelTokens?: string[]; deadUrlFirst?: boolean; accept?: () => string; env?: Record<string, string>; skipSpawn?: boolean } = { script: [] }) {
  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const root = tmp("exe-root-"); chmodSync(root, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, SECRET, { mode: 0o400 });
  const tokens = options.modelTokens ?? ["proxy-token-AbCdEf123456"];
  let tokenCalls = 0;
  const llm = fakeLlm(options.script, options.accept ?? (() => tokens[tokens.length - 1]!));
  const fp = fakePort();
  const ended: string[] = [];
  const server = await startExecutorLinkServer({
    linkDir, linkGroupGid: GID, secret: SECRET, parentPort: fp.port, endRun: (ref) => { ended.push(ref); },
    readiness: () => ({ state: "connected", capabilityReady: true, reason: null }),
    // The proxy's current origin travels with the token; `deadUrlFirst` simulates a proxy that moved.
    modelToken: () => { const n = tokenCalls++; return { token: tokens[Math.min(n, tokens.length - 1)]!, url: options.deadUrlFirst && n === 0 ? "http://127.0.0.1:1" : llm.url }; },
    heartbeat: { intervalMs: 200, missLimit: 3 },
  });
  cleanup.push(() => server.stop());
  mkdirSync(join(root, "runtime"), { recursive: true });
  writeFileSync(join(root, "runtime", "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture", base_url: "http://127.0.0.1:9/p/fixture", api_format: "openai" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", model: "model", api_format: "openai", label: "Fixture", capabilities: ["text_generation", "tool_use"] } },
  }));
  // Non-secret managed-provider metadata, exactly what an account worker root holds.
  writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", apiFormat: "openai", models: ["model"] }] });
  writeProvisionsStateRoot(root, { digest: "d", appliedAt: "now", errors: [], channels: {}, providers: { fixture: { digest: "d", models: ["model"] } } });
  const args = ["agent-executor", "--data-dir", root, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile];
  const env = { PATH: process.env.PATH ?? "", HOME: root, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1", ...(options.env ?? {}) };
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const stderr = { text: "" };
  if (!options.skipSpawn) {
    proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), ...args], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
    cleanup.push(() => { proc!.kill("SIGKILL"); });
    void (async () => { for await (const c of proc!.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    await until(() => server.isLive(), 60_000);
  }
  const input = (extra: Record<string, unknown> = {}) => ({
    correlationId: "c" + Math.random().toString(16).slice(2, 14), sessionScopeId: "personal:req-1", workspaceId: "personal-req-1",
    workspaceRoot: "/nonexistent/admin/resource-workspaces/personal/req-1", instructionRevision: 1, telemetry: { source: "analysis" },
    requestedCapabilities: ["read"], instructions: ["Be brief."], modelId: "fixture:model", message: "Look up WI-1",
    limits: { max_wall_seconds: 120 }, intentMode: "fast", ...extra,
  });
  const personal = (binds: Array<{ runtimeRunId: string; executionRunId: string }> = []) => ({
    policyInput: generalPolicyInput(defaultPersonalTaskPolicy()) as unknown as Record<string, unknown>,
    deadlineAt: Date.now() + 120_000,
    bind: async (ids: { runtimeRunId: string; executionRunId: string }) => { binds.push(ids); return ADMISSION; },
  });
  return { server, root, linkDir, secretFile, llm, fp, ended, proc, stderr, input, personal, args, env, tokenCalls: () => tokenCalls };
}
/** awaitRun with a diagnostic on timeout (never prints secrets: ops and counts only). */
async function finalOf(f: Awaited<ReturnType<typeof fixture>>, runRef: string, ms = 60_000) {
  const timeout = tick(ms).then(() => { throw new Error(`await timeout ops=${f.fp.log.map((e) => e.op).join(",")} llm=${f.llm.log.requests} stderr=${f.stderr.text.slice(0, 500)}`); });
  return await Promise.race([f.server.awaitRun(runRef), timeout]);
}
const READ = { actionId: "a1.workitem.get", arguments: { id: "WI-1" } };

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full); else if (entry.isFile()) yield full;
  }
}
async function exited(proc: ReturnType<typeof Bun.spawn>, ms: number): Promise<number | null> {
  return await Promise.race([proc.exited, tick(ms).then(() => null)]);
}

describe("agent-executor process", () => {
  test("step trace: the executor reports its own and the Runtime's steps for the run, all before the result, with no root path or token", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    const steps: TraceWireStep[] = [];
    const started = await f.server.dispatchRun({ input: f.input(), personal: f.personal(), trace: (batch) => { steps.push(...batch); } });
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("completed");
    // Everything was delivered before `run.await` answered: nothing may trail the result.
    const kinds = steps.map((step) => step.kind);
    expect(kinds[0]).toBe("executor.run.accepted");
    expect(kinds.at(-1)).toBe("executor.run.settled");
    for (const kind of ["run.started", "model.requested", "model.tool.request.completed", "tool.completed", "model.text", "run.completed"]) expect(kinds).toContain(kind);
    expect(steps[0]).toMatchObject({ origin: "executor", detail: { kind: "personal", capabilities: ["read"], model: "fixture:model" } });
    expect(steps.at(-1)).toMatchObject({ origin: "executor", level: "info", detail: { status: "completed" } });
    const call = steps.find((step) => step.kind === "model.tool.request.completed")!;
    expect(call.origin).toBe("runtime");
    expect((call.detail as { arguments: unknown }).arguments).toEqual(READ);
    expect(steps.find((step) => step.kind === "model.text")!.detail).toEqual({ text: "Done." });
    const sequences = steps.filter((step) => step.runtimeSequence !== undefined).map((step) => step.runtimeSequence!);
    expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);
    const text = JSON.stringify(steps);
    expect(text).not.toContain(f.root);
    expect(text).not.toContain("proxy-token-AbCdEf123456");
    expect(text).not.toContain(ADMISSION);
    await tick(400);
    expect(steps.map((step) => step.kind).at(-1)).toBe("executor.run.settled");
  }, 120_000);

  test("step trace: a run the model provider fails still delivers the Runtime's error before the final status", async () => {
    const f = await fixture({ script: [], accept: () => "a-token-the-relay-never-has" });
    const steps: TraceWireStep[] = [];
    const started = await f.server.dispatchRun({ input: f.input(), personal: null, trace: (batch) => { steps.push(...batch); } });
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("failed");
    const failed = steps.find((step) => step.kind === "run.failed");
    expect(failed).toMatchObject({ origin: "runtime", level: "error" });
    expect(steps.at(-1)).toMatchObject({ kind: "executor.run.settled", level: "error", detail: { status: "failed" } });
    expect(JSON.stringify(steps)).not.toContain("proxy-token-AbCdEf123456");
  }, 120_000);

  test("personal read: bind/authorize/execute reach the parent port with the right ids; no token on disk; workspace is executor-owned", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    const binds: Array<{ runtimeRunId: string; executionRunId: string }> = [];
    const started = await f.server.dispatchRun({ input: f.input(), personal: f.personal(binds) });
    expect(started.runtimeRunId.length).toBeGreaterThan(0);
    const final = await finalOf(f, started.runRef);
    
    expect(final.status).toBe("completed");
    expect(final.resultText).toContain("Done.");
    expect(binds).toHaveLength(1);
    expect(binds[0]!.runtimeRunId).toBe(started.runtimeRunId);
    const ops = f.fp.log.map((entry) => entry.op);
    expect(ops[0]).toBe("bind");
    expect(ops).toContain("authorize");
    expect(ops).toContain("execute");
    for (const entry of f.fp.log) {
      expect(entry.admissionRef).toBe(ADMISSION);
      expect(entry.args.runtimeRunId).toBe(started.runtimeRunId);
      expect(entry.args.executionRunId).toBe(binds[0]!.executionRunId);
    }
    const exec = f.fp.log.find((entry) => entry.op === "execute")!;
    expect(exec.args.action).toEqual(READ);
    expect(typeof f.fp.log.find((entry) => entry.op === "authorize")!.args.deadlineAt).toBe("number");
    // The executor never learns the parent admission ref.
    for (const file of files(f.root)) {
      const bytes = readFileSync(file).toString("latin1");
      expect(bytes.includes("proxy-token-AbCdEf123456")).toBe(false);
      expect(bytes.includes(ADMISSION)).toBe(false);
      expect(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/.test(bytes)).toBe(false);
    }
    // The workspace is under executorRoot and the parent-provided path is ignored.
    const workspace = join(f.root, "workspaces", "personal", started.runRef);
    expect(lstatSync(workspace).isDirectory()).toBe(true);
    expect(lstatSync(workspace).mode & 0o777).toBe(0o700);
    expect(existsSync("/nonexistent")).toBe(false);
    expect(f.llm.log.auth.every((a) => a === "Bearer proxy-token-AbCdEf123456")).toBe(true);
    expect(f.llm.log.requests).toBeGreaterThanOrEqual(2);
  }, 120_000);

  test("a 401 from the LLM proxy refreshes the token over the link and retries", async () => {
    const f = await fixture({ script: [], modelTokens: ["stale-token-0001", "fresh-token-0002"], accept: () => "fresh-token-0002" });
    const started = await f.server.dispatchRun({ input: f.input(), personal: null });
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("completed");
    expect(f.llm.log.unauthorized).toBeGreaterThanOrEqual(1);
    expect(f.tokenCalls()).toBeGreaterThanOrEqual(2);
    for (const file of files(f.root)) {
      const bytes = readFileSync(file).toString("latin1");
      expect(bytes.includes("stale-token-0001") || bytes.includes("fresh-token-0002")).toBe(false);
    }
  }, 120_000);

  test("a proxy that moved is followed: connection failure refreshes token and origin together", async () => {
    const f = await fixture({ script: [], modelTokens: ["tok-moved-0001"], deadUrlFirst: true });
    const started = await f.server.dispatchRun({ input: f.input(), personal: null });
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("completed");
    expect(f.tokenCalls()).toBeGreaterThanOrEqual(2);
    expect(f.llm.log.requests).toBeGreaterThanOrEqual(1);
  }, 120_000);

  test("a non-personal run never reaches the personal port", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    const started = await f.server.dispatchRun({ input: f.input(), personal: null });
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("completed");
    expect(f.fp.log).toEqual([]);
  }, 120_000);

  test("a question parks the run; resume continues the same run id", async () => {
    const f = await fixture({ script: [{ tool: "ask", args: { prompt: "Which project?" } }, { tool: "personal", args: READ }] });
    const input = f.input();
    const started = await f.server.dispatchRun({ input, personal: f.personal() });
    const parked = await finalOf(f, started.runRef);
    expect(parked.waitingStatus).toBe("waiting_user");
    expect(await f.server.runStatus(started.runRef)).toEqual({ status: "waiting_user" });
    const resumed = await f.server.resumeRun(started.runRef, { ...input, correlationId: `${String(input.correlationId)}:reply:1`, message: "Project X", allowQuestionReply: true });
    expect(resumed.runtimeRunId).toBe(started.runtimeRunId);
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("completed");
    expect(f.fp.log.filter((entry) => entry.op === "execute")).toHaveLength(1);
    expect(f.fp.log.every((entry) => entry.args.runtimeRunId === started.runtimeRunId)).toBe(true);
  }, 120_000);

  test("cancel aborts a held authorization and ends the run", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    f.fp.state.hold = true;
    const started = await f.server.dispatchRun({ input: f.input(), personal: f.personal() });
    await until(() => f.fp.log.some((entry) => entry.op === "authorize"));
    await f.server.cancelRun(started.runRef);
    await until(() => f.fp.state.aborted >= 1);
    const final = await finalOf(f, started.runRef);
    expect(final.status).not.toBe("completed");
  }, 120_000);

  test("link loss: the executor cancels its runs and exits non-zero within a bound", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    f.fp.state.hold = true;
    await f.server.dispatchRun({ input: f.input(), personal: f.personal() });
    await until(() => f.fp.log.some((entry) => entry.op === "authorize"));
    const stopped = Date.now();
    f.server.stop();
    const code = await exited(f.proc!, 15_000);
    expect(code).not.toBeNull();
    expect(code).not.toBe(0);
    expect(code).toBe(75);
    expect(Date.now() - stopped).toBeLessThan(15_000);
    expect(f.stderr.text).toContain("executor_link_lost");
  }, 120_000);
});

describe("agent-executor startup refusals", () => {
  const run = async (f: Awaited<ReturnType<typeof fixture>>, env: Record<string, string> = {}) => {
    const proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), ...f.args], { cwd: REPO, env: { ...f.env, ...env }, stdout: "pipe", stderr: "pipe" });
    cleanup.push(() => { proc.kill("SIGKILL"); });
    const code = await exited(proc, 30_000);
    const err = await new Response(proc.stderr as ReadableStream).text();
    return { code, err };
  };
  const isRoot = process.getuid!() === 0;

  test("secret file with group/world access is refused", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    chmodSync(f.secretFile, 0o640);
    const r = await run(f);
    expect(r.code).toBe(78);
    expect(r.err).toContain(isRoot ? "executor_uid_zero" : "executor_secret_invalid");
  }, 60_000);

  test("secret file that is a symlink is refused", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    const link = join(tmp("exe-sl-"), "secret-link");
    require("node:fs").symlinkSync(f.secretFile, link);
    f.args[f.args.indexOf("--secret-file") + 1] = link;
    const r = await run(f);
    expect(r.code).toBe(78);
    expect(r.err).toContain(isRoot ? "executor_uid_zero" : "executor_secret_invalid");
  }, 60_000);

  test("group/world-writable executor root is refused", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    chmodSync(f.root, 0o770);
    const r = await run(f);
    expect(r.code).toBe(78);
    expect(r.err).toContain(isRoot ? "executor_uid_zero" : "executor_root_invalid");
  }, 60_000);

  test("a link directory owned by the executor's own uid is refused unless the test-only flag relaxes it", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    const r = await run(f, { VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "0" });
    expect(r.code).toBe(78);
    expect(r.err).toContain(isRoot ? "executor_uid_zero" : "executor_link_dir_own_uid");
  }, 60_000);

  test("missing arguments are refused with a fixed code", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    f.args.splice(f.args.indexOf("--link"), 2);
    const r = await run(f);
    expect(r.code).toBe(78);
    expect(r.err).toContain("executor_args_invalid");
  }, 60_000);
});
