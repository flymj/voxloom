// E3: the agent-executor process, spawned for real against an E2 link server with a fake parent port and a fake LLM proxy.
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { McpClient } from "../src/mcp/client.ts";
import { startMcpMountServer } from "../src/mcp/mount-server.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import { startExecutorLinkServer, dispatchCleanupOf, type ExecutorLinkServer } from "../src/executor/link-server.ts";
import { mcpMountServerName } from "../src/executor/mcp-mount.ts";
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
  // Monotonic clock: on a shared, paused or load-starved machine Date.now() can jump by minutes while the test itself ran seconds
  // (observed: fixture start "timed out" after 60s inside a test that bun measured at 8.5s).
  const end = performance.now() + ms;
  while (!check()) { if (performance.now() > end) throw new Error("timeout"); await tick(10); }
}
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

// ---- fake LLM proxy: OpenAI-compatible chat completions, scripted by the number of tool results already in the conversation
type Step = { tool: "personal" | "ask" | "named"; args: Record<string, unknown>; name?: string };
/** `bySession`: scripts keyed by a marker in the latest user message; a step is chosen by the tool results after that message (a continued conversation carries older tool results). */
type SessionScripts = Record<string, Step[]>;
function fakeLlm(script: Step[], accept: () => string, bySession?: SessionScripts, slow?: { hold: boolean }, failPrimary = false) {
  const log = { auth: [] as string[], requests: 0, retainedClassifications: 0, unauthorized: 0, seen: [] as string[][], tools: [] as string[][], bodies: [] as Array<Array<{ role: string; content?: unknown }>> };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/p/fixture/chat/completions" && url.pathname !== "/u/fixture-private/chat/completions") return new Response("no", { status: 404 });
      const auth = request.headers.get("authorization") ?? "";
      log.auth.push(auth);
      if (auth !== `Bearer ${accept()}`) { log.unauthorized += 1; return Response.json({ error: { message: "bad token" } }, { status: 401 }); }
      log.requests += 1;
      const body = await request.json() as { model?: string; messages: Array<{ role: string }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      if (failPrimary && body.model === "model") return Response.json({ error: { message: "fixture primary unavailable" } }, { status: 503 });
      const messages = body.messages as Array<{ role: string; content?: unknown }>;
      // Tool-free confirmation/delivery requests must not overwrite the
      // conversation observation used by session-retention assertions.
      let confirmation: Record<string, unknown> | null = null;
      try { confirmation = JSON.parse(String(messages.findLast(m => m.role === "user")?.content)); } catch {}
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.id === "string" && typeof confirmation?.text === "string") {
        const route = { followup_id: confirmation.id, kind: "todo", todo_text: confirmation.text };
        const event = { id: "followup", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify(route) }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.checked_task_answer === "string") {
        const delta = { role: "assistant", content: confirmation.checked_task_answer };
        if (body.stream === false) return Response.json({ id: "delivery", object: "chat.completion", model: "m", choices: [{ index: 0, message: delta, finish_reason: "stop" }] });
        const event = { id: "delivery", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.followup_id === "string" && typeof confirmation?.message === "string") {
        log.retainedClassifications++;
        const delta = { role: "assistant", content: JSON.stringify({ followup_id: confirmation.followup_id, kind: "todo", todo_text: confirmation.message }) };
        if (body.stream === false) return Response.json({ id: "retained", object: "chat.completion", model: "m", choices: [{ index: 0, message: delta, finish_reason: "stop" }] });
        const event = { id: "retained", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      if ((body.tools?.length ?? 0) === 0 && typeof confirmation?.final_answer === "string" && Array.isArray(confirmation?.goals) && Array.isArray(confirmation?.actions)) {
        const delta = { role: "assistant", content: '{"aligned":true,"gaps":[]}' };
        if (body.stream === false) return Response.json({ id: "confirmation", object: "chat.completion", model: "m", choices: [{ index: 0, message: delta, finish_reason: "stop" }] });
        const event = { id: "confirmation", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: null }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      log.bodies.push(messages);
      log.tools.push((body.tools ?? []).map((t) => String(t.function?.name ?? "")));
      let step = script[body.messages.filter((m) => m.role === "tool").length];
      if (bySession !== undefined) {
        const lastUser = messages.map((m) => m.role).lastIndexOf("user");
        const text = JSON.stringify(messages[lastUser]?.content ?? "");
        const marker = Object.keys(bySession).find((k) => text.includes(k));
        step = marker === undefined ? undefined : bySession[marker]![messages.slice(lastUser).filter((m) => m.role === "tool").length];
      }
      if (slow?.hold) await new Promise<void>((resolve) => { const t = setInterval(() => { if (!slow.hold) { clearInterval(t); resolve(); } }, 20); });
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === undefined || names.length === 0 ? undefined : step.tool === "personal" ? names.find((n) => n.startsWith("personal_tools_execute")) : step.tool === "named" ? names.find((n) => n.replace(/_[0-9a-f]{12}$/u, "") === step!.name) ?? step.name : "ask_user_question";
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

async function fixture(options: { script: Step[]; modelTokens?: string[]; deadUrlFirst?: boolean; accept?: () => string; env?: Record<string, string>; skipSpawn?: boolean; bySession?: SessionScripts; slow?: { hold: boolean }; delayStarted?: boolean; preloadSource?: string; failPrimary?: boolean; deadlineMs?: number } = { script: [] }) {
  const linkDir = tmp("exe-link-"); chmodSync(linkDir, 0o750);
  const root = tmp("exe-root-"); chmodSync(root, 0o700);
  const secretFile = join(tmp("exe-sec-"), "secret"); writeFileSync(secretFile, SECRET, { mode: 0o400 });
  const tokens = options.modelTokens ?? ["proxy-token-AbCdEf123456"];
  let tokenCalls = 0;
  const llm = fakeLlm(options.script, options.accept ?? (() => tokens[tokens.length - 1]!), options.bySession, options.slow, options.failPrimary);
  const fp = fakePort();
  const ended: string[] = [];
  const startLinkServer = () => startExecutorLinkServer({
    linkDir, linkGroupGid: GID, secret: SECRET, parentPort: fp.port, endRun: (ref) => { ended.push(ref); },
    readiness: () => ({ state: "connected", capabilityReady: true, reason: null }),
    // The proxy's current origin travels with the token; `deadUrlFirst` simulates a proxy that moved.
    modelToken: () => { const n = tokenCalls++; return { token: tokens[Math.min(n, tokens.length - 1)]!, url: options.deadUrlFirst && n === 0 ? "http://127.0.0.1:1" : llm.url }; },
    grantPrivateModel: () => "fixture-private",
    revokePrivateModel: () => {},
  });
  let server = await startLinkServer();
  cleanup.push(() => server.stop());
  /** A new parent link server on the same socket path (after `server.stop()`), as a restarted parent would run. */
  const restartServer = async () => { server = await startLinkServer(); cleanup.push(() => server.stop()); return server; };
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
  const releaseStarted = join(root, "release-started");
  const reachedStarted = join(root, "reached-started");
  const runtimeSettled = join(root, "runtime-settled");
  const preload = join(root, "delay-started.ts");
  const withPreload = options.delayStarted === true || options.preloadSource !== undefined;
  if (withPreload) writeFileSync(preload, `${options.preloadSource ?? ""}
${options.delayStarted ? `
import { RuntimeHost } from ${JSON.stringify(join(REPO, "src/runtime/runtime-host.ts"))};
import { existsSync, writeFileSync } from "node:fs";
const original = RuntimeHost.prototype.run;
RuntimeHost.prototype.run = async function(input, options = {}) {
  if (input.message !== "DELAY-STARTED") return original.call(this, input, options);
  try {
    return await original.call(this, input, { ...options, onStarted: async (ids) => {
      writeFileSync(${JSON.stringify(reachedStarted)}, "reached");
      while (!existsSync(${JSON.stringify(releaseStarted)})) await Bun.sleep(10);
      await options.onStarted?.(ids);
    } });
  } finally { writeFileSync(${JSON.stringify(runtimeSettled)}, "settled"); }
};
` : ""}`);
  const spawn = async () => {
    const child = Bun.spawn([process.execPath, ...(withPreload ? ["--preload", preload] : []), join(REPO, "src/main.ts"), ...args], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
    proc = child;
    cleanup.push(() => { child.kill("SIGKILL"); });
    void (async () => { for await (const c of child.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
    await until(() => server.isLive(), 60_000);
  };
  if (!options.skipSpawn) await spawn();
  /** SIGKILL the executor (no clean shutdown) and start a new one on the same root. */
  const restart = async () => {
    proc!.kill("SIGKILL"); await proc!.exited;
    await until(() => !server.isLive(), 20_000);
    await spawn();
  };
  const input = (extra: Record<string, unknown> = {}) => ({
    correlationId: "c" + Math.random().toString(16).slice(2, 14), sessionScopeId: "personal:req-1", workspaceId: "personal-req-1",
    workspaceRoot: "/nonexistent/admin/resource-workspaces/personal/req-1", instructionRevision: 1, telemetry: { source: "analysis" },
    requestedCapabilities: ["read"], instructions: ["Be brief."], modelId: "fixture:model", message: "Look up WI-1",
    limits: { max_wall_seconds: 120 }, intentMode: "fast", ...extra,
  });
  const personal = (binds: Array<{ runtimeRunId: string; executionRunId: string }> = []) => ({
    policyInput: generalPolicyInput(defaultPersonalTaskPolicy()) as unknown as Record<string, unknown>,
    deadlineAt: Date.now() + (options.deadlineMs ?? 120_000),
    bind: async (ids: { runtimeRunId: string; executionRunId: string }) => { binds.push(ids); return ADMISSION; },
  });
  return { get server() { return server; }, restartServer, root, linkDir, secretFile, llm, fp, ended, get proc() { return proc; }, restart, stderr, input, personal, args, env, releaseStarted, reachedStarted, runtimeSettled, tokenCalls: () => tokenCalls };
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
  test("durable follow-up receipts survive lost callbacks and executor plus parent restart", async () => {
    const slow = { hold: true };
    const f = await fixture({ script: [], slow });
    // Deliberately omit a routing callback: delivery failure must not fail the
    // original task, and the host can later recover the exact durable route.
    const started = await f.server.dispatchRun({ input: f.input(), personal: null });
    await until(() => f.llm.log.requests > 0);
    // Even a live target must not acquire a new message through receipt lookup.
    await expect(f.server.recoverFollowup!(started.runtimeRunId, { id: "unaccepted-source", text: "Must not enqueue" })).rejects.toThrow();
    const followup = { id: "durable-followup", text: "Later write a poem" };
    expect(await f.server.steerRun(started.runRef, followup)).toEqual({ status: "accepted", followupId: followup.id });
    slow.hold = false;
    expect((await finalOf(f, started.runRef)).status).toBe("completed");
    await expect(f.server.recoverFollowup!(started.runtimeRunId, { id: "unaccepted-source", text: "Must not enqueue" })).rejects.toThrow();
    f.server.releaseRun(started.runRef);
    const expected = { status: "accepted", followupId: followup.id, route: { followup_id: followup.id, kind: "todo", todo_text: "Later write a poem" } } as const;
    expect(await f.server.recoverFollowup!(started.runtimeRunId, followup)).toEqual(expected);
    await f.restart();
    expect(await f.server.recoverFollowup!(started.runtimeRunId, followup)).toEqual(expected);
    f.server.stop();
    const parent = await f.restartServer();
    await until(() => parent.isLive(), 20_000);
    expect(await parent.recoverFollowup!(started.runtimeRunId, followup)).toEqual(expected);
    const before = f.llm.log.bodies.length;
    expect(await parent.classifyRetainedFollowup!(started.runtimeRunId, { id: "between-cycles", text: "Handle this before the next cycle" }))
      .toEqual({ status: "accepted", followupId: "between-cycles", route: { followup_id: "between-cycles", kind: "todo", todo_text: "Handle this before the next cycle" } });
    expect(f.llm.log.retainedClassifications).toBe(1);
    expect(f.llm.log.bodies.length).toBe(before);
    await expect(parent.recoverFollowup!(started.runtimeRunId, { ...followup, text: "Changed original" })).rejects.toThrow();
    // Missing source is uncertain, not proof that it is safe to enqueue again.
    await expect(parent.recoverFollowup!(started.runtimeRunId, { id: "absent", text: "New task" })).rejects.toThrow();
  }, 120_000);

  test("an in-flight run survives an executor scheduling pause beyond the old heartbeat window", async () => {
    const slow = { hold: true };
    const f = await fixture({ script: [], slow });
    const started = await f.server.dispatchRun({ input: f.input(), personal: null });
    await until(() => f.llm.log.requests > 0);
    process.kill(f.proc!.pid, "SIGSTOP");
    try {
      // Allow for the phase of the old 5 s parent heartbeat plus its 15 s timeout.
      await tick(21_000);
    } finally {
      process.kill(f.proc!.pid, "SIGCONT");
      slow.hold = false;
    }
    expect(f.server.isLive()).toBe(true);
    expect((await finalOf(f, started.runRef)).status).toBe("completed");
    expect(f.stderr.text).not.toContain("executor_link_lost; reconnecting");
  }, 120_000);

  test("step trace: the executor reports its own and the Runtime's steps for the run, all before the result, with no root path or token", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    const steps: TraceWireStep[] = [];
    const started = await f.server.dispatchRun({ input: f.input(), personal: f.personal(), trace: (batch) => { steps.push(...batch); } });
    const final = await finalOf(f, started.runRef);
    expect(final.status).toBe("completed");
    // Everything was delivered before `run.await` answered: nothing may trail the result.
    const kinds = steps.map((step) => step.kind);
    // Parent-side binding traces arrive immediately, ahead of the executor's batched trace.
    expect(kinds.slice(0, 2)).toEqual(["personal.bind.started", "personal.bind.completed"]);
    const accepted = steps.find((step) => step.kind === "executor.run.accepted");
    expect(accepted).toBeDefined();
    expect(kinds.at(-1)).toBe("executor.run.settled");
    for (const kind of ["run.started", "model.requested", "model.tool.request.completed", "tool.completed", "model.text", "run.completed"]) expect(kinds).toContain(kind);
    expect(accepted).toMatchObject({ origin: "executor", detail: { kind: "personal", capabilities: ["read"], model: "fixture:model" } });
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
    const f = await fixture({ script: [{ tool: "ask", args: { prompt: "Which project?", choices: [{ label: "Project X" }, { label: "Project Y" }] } }, { tool: "personal", args: READ }] });
    const input = f.input();
    const started = await f.server.dispatchRun({ input, personal: f.personal() });
    const parked = await finalOf(f, started.runRef);
    expect(parked.waitingStatus).toBe("waiting_user");
    expect(parked.questionInteraction).toEqual({ questionId: expect.stringMatching(/^question:/), choices: ["Project X", "Project Y"] });
    expect(await f.server.runStatus(started.runRef)).toEqual({ status: "waiting_user" });
    const resumed = await f.server.resumeRun(started.runRef, { ...input, correlationId: `${String(input.correlationId)}:reply:1`, message: "Project X", allowQuestionReply: true });
    expect(resumed.runtimeRunId).toBe(started.runtimeRunId);
    const final = await finalOf(f, started.runRef);
    expect(final.status, JSON.stringify(final)).toBe("completed");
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

  test("the execution wall-clock watchdog force-terminates a hung run at its deadline", async () => {
    const slow = { hold: true };
    const f = await fixture({ script: [], slow, deadlineMs: 2_000 });
    const steps: TraceWireStep[] = [];
    const started = await f.server.dispatchRun({ input: f.input(), personal: f.personal(), trace: (batch) => { steps.push(...batch); } });
    try {
      await until(() => steps.some((step) => step.kind === "executor.run.deadline_exceeded"), 30_000);
      const final = await finalOf(f, started.runRef, 30_000);
      expect(["failed", "cancelled", "partial", "timeout"]).toContain(final.status);
      expect(steps.find((step) => step.kind === "executor.run.deadline_exceeded")).toMatchObject({ level: "warn" });
    } finally { slow.hold = false; }
  }, 120_000);

  test("the deadline cancels a hung ACP prompt without taking the executor offline", async () => {
    const bin = tmp("acp-bin-");
    const script = join(bin, "fake-acp.ts");
    const cancelled = join(bin, "cancelled");
    writeFileSync(join(bin, "qodercli"), `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
    writeFileSync(script, `
      import { createInterface } from "node:readline";
      import { writeFileSync } from "node:fs";
      let promptId;
      const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      createInterface({ input: process.stdin }).on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") setTimeout(() => reply(msg.id, { protocolVersion: 1, agentCapabilities: {} }), 200);
        if (msg.method === "session/new") reply(msg.id, { sessionId: "hung-session" });
        if (msg.method === "session/prompt") promptId = msg.id;
        if (msg.method === "session/cancel" && promptId !== undefined) {
          writeFileSync(${JSON.stringify(cancelled)}, "");
          reply(promptId, { stopReason: "cancelled" });
        }
      });
    `);
    const f = await fixture({ script: [], deadlineMs: 2_000, env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      VOXLOOM_EXECUTOR_MODE: "local",
      VOXLOOM_HOST_ENV: "1",
      VOXLOOM_DWS_GATE: "0",
    } });
    const steps: TraceWireStep[] = [];
    const started = await f.server.dispatchRun({ input: f.input({ modelId: "acp:qodercli" }), personal: f.personal(), trace: (batch) => { steps.push(...batch); } });
    expect(started.runtimeRunId).toMatch(/^acp-run-/);
    const final = await finalOf(f, started.runRef, 10_000);
    expect(f.stderr.text).not.toContain("cancelCodingTask");
    expect(f.server.isLive()).toBe(true);
    expect(existsSync(cancelled)).toBe(true);
    expect(steps.some((step) => step.kind === "executor.run.deadline_exceeded")).toBe(true);
    expect(final.status).toBe("failed");
  }, 30_000);

  test("link loss: the executor cancels its runs, keeps running, reconnects to a new link server and serves a fresh run", async () => {
    const f = await fixture({ script: [{ tool: "personal", args: READ }] });
    f.fp.state.hold = true;
    const lostRun = await f.server.dispatchRun({ input: f.input(), personal: f.personal() });
    await until(() => f.fp.log.some((entry) => entry.op === "authorize"));
    f.server.stop();
    // No exit: the executor stays up and says so once.
    expect(await exited(f.proc!, 3_000)).toBeNull();
    expect(f.stderr.text).toContain("executor_link_lost; reconnecting");
    expect(f.stderr.text).toMatch(/agent-executor: link_closed at=\d{4}-\d\d-\d\dT[^ ]+ code=link_[a-z_]+/);
    expect(f.stderr.text.split("executor_link_lost; reconnecting").length - 1).toBe(1);
    await until(() => f.fp.state.aborted >= 1, 10_000);
    f.fp.state.hold = false;
    const server = await f.restartServer();
    await until(() => server.isLive(), 10_000);
    await until(() => f.stderr.text.includes("executor_link_restored"), 5_000);
    expect(await exited(f.proc!, 100)).toBeNull();
    expect(lostRun.runRef).toBeDefined();
    const started = await server.dispatchRun({ input: f.input(), personal: f.personal() });
    expect((await finalOf(f, started.runRef)).status).toBe("completed");
  }, 120_000);

  test("link loss: after the reconnect budget the executor exits 75 so the service manager can restart it", async () => {
    const f = await fixture({ script: [], env: { VOXLOOM_EXECUTOR_RECONNECT_BUDGET_MS: "1500" } });
    // The Runtime must be up first: a link drop during startup is still the startup failure (76), not link loss.
    expect((await finalOf(f, (await f.server.dispatchRun({ input: f.input(), personal: null })).runRef)).status).toBe("completed");
    const stopped = Date.now();
    f.server.stop();
    const code = await exited(f.proc!, 15_000);
    expect(code).toBe(75);
    expect(Date.now() - stopped).toBeGreaterThanOrEqual(1_400);
    expect(f.stderr.text).toContain("executor_link_lost; reconnecting");
    expect(f.stderr.text).toContain("agent-executor: executor_link_lost\n");
  }, 120_000);

  test("link loss: SIGTERM while reconnecting is a clean exit 0", async () => {
    const f = await fixture({ script: [] });
    expect((await finalOf(f, (await f.server.dispatchRun({ input: f.input(), personal: null })).runRef)).status).toBe("completed");
    f.server.stop();
    await until(() => f.stderr.text.includes("reconnecting"), 10_000);
    f.proc!.kill("SIGTERM");
    expect(await exited(f.proc!, 10_000)).toBe(0);
  }, 120_000);
});

describe("agent-executor private sessions", () => {
  const KEY_A = "a".repeat(32), KEY_B = "c".repeat(40);
  const named = (name: string, args: Record<string, unknown>): Step => ({ tool: "named", name, args });
  const WRITE = (path: string, content: string) => named("write_file", { path, content });
  const READFILE = (path: string) => named("read_file", { path });
  const writeCaps = { requestedCapabilities: ["read", "write"] };
  const run = async (f: Awaited<ReturnType<typeof fixture>>, message: string, key: string | null, extra: Record<string, unknown> = {}) => {
    const started = await f.server.dispatchRun({ input: f.input({ message, ...writeCaps, ...extra }), personal: f.personal(), ...(key === null ? {} : { session: { key } }) }).catch((cause: unknown) => {
      throw new Error(`private session dispatch failed exit=${f.proc?.exitCode ?? "running"} stderr=${f.stderr.text.slice(-1600)}`, { cause });
    });
    return { started, final: await finalOf(f, started.runRef) };
  };
  const lastRequestText = (f: Awaited<ReturnType<typeof fixture>>) => JSON.stringify(f.llm.log.bodies[f.llm.log.bodies.length - 1]);
  const workspaces = (f: Awaited<ReturnType<typeof fixture>>) => readdirSync(join(f.root, "workspaces", "personal"));

  test("the same key continues the conversation and the working directory; a different key and no key do not", async () => {
    const f = await fixture({ script: [], bySession: { "MARK-ONE": [WRITE("note.txt", "from-run-one")], "MARK-TWO": [READFILE("note.txt")], "MARK-OTHER": [READFILE("note.txt")], "MARK-PLAIN": [READFILE("note.txt")] } });
    expect((await run(f, "MARK-ONE", KEY_A)).final.status).toBe("completed");
    expect(readFileSync(join(f.root, "workspaces", "personal", `s-${KEY_A}`, "note.txt"), "utf8")).toBe("from-run-one");
    expect(lstatSync(join(f.root, "workspaces", "personal", `s-${KEY_A}`)).mode & 0o777).toBe(0o700);
    expect((await run(f, "MARK-TWO", KEY_A)).final.status).toBe("completed");
    const second = lastRequestText(f);
    expect(second).toContain("MARK-ONE");
    expect(second).toContain("Done.");
    expect(second).toContain("from-run-one"); // read_file saw the earlier file
    // another key: no history, no file
    await run(f, "MARK-OTHER", KEY_B);
    expect(lastRequestText(f)).not.toContain("MARK-ONE");
    expect(lastRequestText(f)).not.toContain("from-run-one");
    // no key: per-run directory, no history
    const plain = await run(f, "MARK-PLAIN", null);
    expect(lastRequestText(f)).not.toContain("MARK-ONE");
    expect(lastRequestText(f)).not.toContain("from-run-one");
    expect(workspaces(f).filter((n) => n.startsWith("s-")).sort()).toEqual([`s-${KEY_A}`, `s-${KEY_B}`]);
    expect(workspaces(f).filter((n) => !n.startsWith("s-"))).toHaveLength(1);
    expect(plain.final.status).toBe("completed");
    expect(lstatSync(join(f.root, "runtime", "executor-sessions.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(f.root, "runtime", "executor-sessions.json"), "utf8")).not.toContain("executor:" + plain.started.runRef);
  }, 240_000);

  test("a chat-only run cannot reach this computer: no file or command tool, no path outside, no earlier session of the same key", async () => {
    const outside = join(tmp("exe-owner-"), "secret.txt");
    writeFileSync(outside, "owner-file-content");
    const f = await fixture({ script: [], bySession: {
      "MARK-OWNER": [READFILE(outside)], "MARK-GUEST": [READFILE(outside), named("bash", { command: `cat ${outside}` }), WRITE(`${outside}.new`, "x")], "MARK-AGAIN": [] } });
    // The control: a read-only run with a workspace reads any absolute path, so read-only alone protects nothing.
    expect((await run(f, "MARK-OWNER", KEY_A, { requestedCapabilities: ["read"] })).final.status).toBe("completed");
    expect(lastRequestText(f)).toContain("owner-file-content");

    const chat = async (message: string) => {
      const started = await f.server.dispatchRun({ chatOnly: true, input: f.input({ message, ...writeCaps, localWorkspace: undefined }), personal: { ...f.personal(), policyInput: generalPolicyInput(defaultPersonalTaskPolicy(), "general", []) as unknown as Record<string, unknown> }, session: { key: KEY_A } });
      const final = await finalOf(f, started.runRef);
      // The Runtime parks a call to a file tool it never offered; the parent ends such a run (`unanswerable_wait_waiting_workspace`).
      if (final.status !== "completed") { await f.server.cancelRun(started.runRef); await f.server.awaitRun(started.runRef); }
      f.server.releaseRun(started.runRef);
      return final;
    };
    const before = f.llm.log.bodies.length;
    await chat("MARK-GUEST");
    const bodies = JSON.stringify(f.llm.log.bodies.slice(before));
    expect(bodies).toContain("MARK-GUEST");
    expect(bodies).not.toContain("owner-file-content");
    expect(bodies).not.toContain("MARK-OWNER"); // the session with the workspace is not continued
    expect(existsSync(`${outside}.new`)).toBe(false);
    const offered = new Set(f.llm.log.tools.slice(before).flat());
    for (const name of offered) expect(name).not.toMatch(/read_file|write_file|edit_file|apply_patch|bash|run_command|grep|glob|git_|monitor|process|run_script|web_/u);
    // A chat-only conversation continues its own history.
    expect((await chat("MARK-AGAIN")).status).toBe("completed");
    expect(lastRequestText(f)).toContain("MARK-GUEST");
    expect(lastRequestText(f)).not.toContain("MARK-OWNER");
  }, 240_000);

  test("a chat-only run calls the MCP tools its caller was granted and reads a skill, with no file or command tool", async () => {
    const outside = join(tmp("exe-owner-"), "secret.txt");
    writeFileSync(outside, "owner-file-content");
    const upstream = startMockMcpServer(); cleanup.push(() => upstream.stop());
    const audit: string[] = [];
    const mount = await startMcpMountServer({
      hostname: "127.0.0.1", audit: line => { audit.push(`${line.tool}:${line.outcome}`); }, confirmation: { request: async () => "rejected" },
      resolveServer: () => ({ serverId: "review", label: "Review", url: upstream.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, trusted: false, timeoutMs: 5000, createdAt: "2026-12-25T00:00:00.000Z" }),
      createClient: () => new McpClient({ url: upstream.url, tokenProvider: { header: async () => `Bearer ${upstream.accessToken}` } }),
    });
    cleanup.push(() => { void mount.close(); });
    const { token } = mount.issueGrant({ runRef: "granted", serverIds: ["review"], restrict: { preapproved: true,
      tools: new Map([["review", new Map([["get_quote", "read" as const], ["submit_order", "write" as const]])]]), only: new Map([["review", new Map([["submit_order", { symbol: ["team/app"] }]])]]) } });
    const mcp = { url: mount.url, token, servers: [{ serverId: "review", label: "Review", readOnly: false, tools: [{ name: "get_quote", tier: "read" as const }, { name: "submit_order", tier: "write" as const }] }] };
    const library = tmp("exe-lib-"), source = join(tmp("exe-skill-"), "review-rules");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "---\nname: review-rules\ndescription: How this team reviews\n---\nREVIEW-RULE-MARKER\n");
    const entry = SkillLibrary.open(library).install({ kind: "path", path: source }, { actor: "t" });
    const skill = { name: "review-rules", digest: entry.digest };
    const order = (symbol: string) => named("granted_tools_call", { tool: "review__submit_order", arguments: { symbol, quantity: 1 } });
    const f = await fixture({ script: [], bySession: {
      "MARK-SKILL": [named("skill_search", { query: "review-rules" }), named("skill_load", { skill_id: "review-rules" })],
      "MARK-REVIEW": [named("granted_tools_list", {}), order("team/app"), order("team/other"), READFILE(outside)] } });
    const chat = async (message: string) => {
      const started = await f.server.dispatchRun({ chatOnly: true, mcp, input: f.input({ message, ...writeCaps, localWorkspace: undefined }),
        personal: { ...f.personal(), policyInput: generalPolicyInput(defaultPersonalTaskPolicy(), "general", []) as unknown as Record<string, unknown> },
        skillPackages: { agent: [skill], extra: [], sources: [{ ...skill, dir: join(SkillLibrary.open(library).scope(["review-rules"]).roots[0]!, "review-rules") }] } });
      const final = await finalOf(f, started.runRef);
      if (final.status !== "completed") { await f.server.cancelRun(started.runRef); await f.server.awaitRun(started.runRef); }
      f.server.releaseRun(started.runRef);
    };
    await chat("MARK-SKILL");
    await chat("MARK-REVIEW");
    const bodies = JSON.stringify(f.llm.log.bodies);
    expect(bodies).toContain("REVIEW-RULE-MARKER");
    expect(bodies).not.toContain("owner-file-content");
    expect(bodies).toContain("symbol 只能是：team/app");
    expect(audit).toEqual(["submit_order:ok", "submit_order:refused_argument"]);
    expect(upstream.rpcCalls("tools/call").map(call => (call.body as { params: { arguments: unknown } }).params.arguments)).toEqual([{ symbol: "team/app", quantity: 1 }]);
    for (const name of new Set(f.llm.log.tools.flat())) expect(name).not.toMatch(/read_file|write_file|edit_file|apply_patch|bash|run_command|grep|glob|git_|monitor|process|run_script|web_/u);
  }, 240_000);

  test("a chat-only run is refused on a local coding CLI model", async () => {
    const f = await fixture({ script: [] });
    await expect(f.server.dispatchRun({ chatOnly: true, input: f.input({ modelId: "acp:codex" }), personal: f.personal() })).rejects.toThrow();
    expect(f.llm.log.requests).toBe(0);
  }, 120_000);

  test("the session survives an executor restart", async () => {
    const f = await fixture({ script: [], bySession: { "MARK-ONE": [WRITE("note.txt", "persisted-text")], "MARK-TWO": [READFILE("note.txt")] } });
    await run(f, "MARK-ONE", KEY_A);
    await f.restart();
    expect((await run(f, "MARK-TWO", KEY_A)).final.status).toBe("completed");
    const second = lastRequestText(f);
    expect(second).toContain("MARK-ONE");
    expect(second).toContain("persisted-text");
  }, 240_000);

  test("adopting a legacy writer workspace preserves its existing conversation through scoped restart", async () => {
    const token = "legacy-conversation-token-9f21c7";
    const f = await fixture({ script: [], bySession: {
      "MIGRATION-TEACH": [WRITE("baseline.txt", "legacy-baseline-without-conversation-token")],
      "MIGRATION-RECALL": [READFILE("baseline.txt")],
      "MIGRATION-RESTART": [READFILE("baseline.txt")],
    } });
    const workspace = { version: 1 as const, accountId: "migration-account", agentOwnerId: "migration-owner", agentId: "migration-agent", contextKey: "9".repeat(64) };
    const sessionRecord = () => {
      const data = JSON.parse(readFileSync(join(f.root, "runtime", "executor-sessions.json"), "utf8")) as {
        sessions: Array<{ sessionScopeId: string; runtimeSessionId: string; repositoryRootDigest: string; generation: number }>;
      };
      const saved = data.sessions.find(row => row.sessionScopeId === `executor:s:${KEY_A}`);
      expect(saved).toBeDefined();
      return { runtimeSessionId: saved!.runtimeSessionId, repositoryRootDigest: saved!.repositoryRootDigest, generation: saved!.generation };
    };
    // Not "token: <value>": the model-egress redactor (agent-core 68e93c39) replaces a value after a `token:` assignment with a placeholder, so the canary would never reach the model.
    expect((await run(f, `MIGRATION-TEACH Remember this conversation marker ${token}`, KEY_A)).final.status).toBe("completed");
    const legacy = sessionRecord();
    const adopted = await f.server.dispatchRun({ input: f.input({ message: "MIGRATION-RECALL Recall the token from our earlier conversation.", ...writeCaps }), personal: f.personal(), session: { key: KEY_A }, workspace });
    expect((await finalOf(f, adopted.runRef)).status).toBe("completed");
    const afterAdoption = sessionRecord(), adoptionMessages = lastRequestText(f);
    await f.restart();
    const restarted = await f.server.dispatchRun({ input: f.input({ message: "MIGRATION-RESTART Recall the original conversation token again.", ...writeCaps }), personal: f.personal(), session: { key: KEY_A }, workspace });
    expect((await finalOf(f, restarted.runRef)).status).toBe("completed");
    const afterRestart = sessionRecord(), restartedMessages = lastRequestText(f);
    expect(readFileSync(join(f.root, "workspaces", "personal", `s-${KEY_A}`, "baseline.txt"), "utf8")).toBe("legacy-baseline-without-conversation-token");
    expect(adoptionMessages).toContain("legacy-baseline-without-conversation-token");
    expect(restartedMessages).toContain("legacy-baseline-without-conversation-token");
    // The secret exists only in the original user message, never in a workspace file or later prompt.
    expect(adoptionMessages).toContain(token);
    expect(restartedMessages).toContain(token);
    expect(afterAdoption).toEqual(legacy);
    expect(afterRestart).toEqual(legacy);
  }, 240_000);

  test("adopting a legacy read-only workspace preserves its relative files and conversation through scoped restart", async () => {
    const token = "legacy-read-conversation-token-7c681d", baseline = "legacy-read-baseline-ea9342";
    const f = await fixture({ script: [], bySession: {
      "READ-MIGRATION-TEACH": [READFILE("baseline.txt")],
      "READ-MIGRATION-RECALL": [READFILE("baseline.txt")],
      "READ-MIGRATION-RESTART": [READFILE("baseline.txt")],
    } });
    const oldRoot = join(f.root, "workspaces", "personal", `s-${KEY_A}`, "runtime-root");
    mkdirSync(oldRoot, { recursive: true });
    writeFileSync(join(oldRoot, "baseline.txt"), baseline);
    const workspace = { version: 1 as const, accountId: "read-migration-account", agentOwnerId: "migration-owner", agentId: "migration-agent", contextKey: "8".repeat(64) };
    const sessionId = () => {
      const data = JSON.parse(readFileSync(join(f.root, "runtime", "executor-sessions.json"), "utf8")) as {
        sessions: Array<{ sessionScopeId: string; runtimeSessionId: string }>;
      };
      return data.sessions.find(row => row.sessionScopeId === `executor:s:${KEY_A}`)!.runtimeSessionId;
    };
    const dispatch = async (message: string, scoped: boolean) => {
      const started = await f.server.dispatchRun({ input: f.input({ message, requestedCapabilities: ["read"] }), personal: f.personal(), session: { key: KEY_A }, ...(scoped ? { workspace } : {}) });
      expect((await finalOf(f, started.runRef)).status).toBe("completed");
      return { sessionId: sessionId(), messages: lastRequestText(f) };
    };
    const legacy = await dispatch(`READ-MIGRATION-TEACH Remember this conversation marker ${token}`, false);
    expect(legacy.messages).toContain(baseline);
    const adopted = await dispatch("READ-MIGRATION-RECALL Recall the earlier token and read the same relative baseline.txt.", true);
    await f.restart();
    const restarted = await dispatch("READ-MIGRATION-RESTART Recall the original token and read the same relative baseline.txt.", true);
    expect(readFileSync(join(oldRoot, "baseline.txt"), "utf8")).toBe(baseline);
    expect({
      adoptedSessionId: adopted.sessionId, restartedSessionId: restarted.sessionId,
      adoptedConversation: adopted.messages.includes(token), restartedConversation: restarted.messages.includes(token),
      adoptedRelativeBaseline: adopted.messages.includes(baseline), restartedRelativeBaseline: restarted.messages.includes(baseline),
    }).toEqual({
      adoptedSessionId: legacy.sessionId, restartedSessionId: legacy.sessionId,
      adoptedConversation: true, restartedConversation: true, adoptedRelativeBaseline: true, restartedRelativeBaseline: true,
    });
  }, 240_000);

  test("a second dispatch on a key whose run is parked on a question is refused and the first run is unaffected", async () => {
    const f = await fixture({ script: [], bySession: { "MARK-ASK": [{ tool: "ask", args: { prompt: "Which project?" } }], "MARK-BUSY": [] } });
    const input = f.input({ message: "MARK-ASK", ...writeCaps });
    const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY_A } });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    const steps: TraceWireStep[] = [];
    await expect(f.server.dispatchRun({ input: f.input({ message: "MARK-BUSY", ...writeCaps }), personal: f.personal(), session: { key: KEY_A }, trace: (s) => steps.push(...s) })).rejects.toThrow("executor_run_failed");
    await until(() => steps.some((s) => s.kind === "executor.session_busy"));
    expect(steps.find((s) => s.kind === "executor.session_busy")).toMatchObject({ level: "error" });
    expect(await f.server.runStatus(first.runRef)).toEqual({ status: "waiting_user" });
    // another key is not blocked; the parked run can still be answered
    expect((await run(f, "MARK-BUSY", KEY_B)).final.status).toBe("completed");
    await f.server.resumeRun(first.runRef, { ...input, correlationId: `${String(input.correlationId)}:reply:1`, message: "Project X", allowQuestionReply: true });
    expect((await finalOf(f, first.runRef)).status).toBe("completed");
    // once the run is final the key is free again
    expect((await run(f, "MARK-BUSY", KEY_A)).final.status).toBe("completed");
  }, 240_000);

  test("a run still executing holds its key", async () => {
    const slow = { hold: true };
    const f = await fixture({ script: [], slow, bySession: { "MARK-SLOW": [] } });
    const first = await f.server.dispatchRun({ input: f.input({ message: "MARK-SLOW", ...writeCaps }), personal: f.personal(), session: { key: KEY_A } }).catch(() => null);
    // dispatch itself may wait for the Runtime start; the run is held inside the LLM call either way
    const second = f.server.dispatchRun({ input: f.input({ message: "MARK-SLOW", ...writeCaps }), personal: f.personal(), session: { key: KEY_A } });
    await expect(second).rejects.toThrow("executor_run_failed");
    slow.hold = false;
    expect(first).not.toBeNull();
    expect((await finalOf(f, first!.runRef)).status).toBe("completed");
  }, 240_000);

  test("run input cannot choose a session or a workspace", async () => {
    const f = await fixture({ script: [], bySession: { "MARK-ONE": [WRITE("note.txt", "victim-data")], "MARK-TWO": [READFILE("note.txt")] } });
    await run(f, "MARK-ONE", KEY_A);
    const forged = await run(f, "MARK-TWO", null, { sessionScopeId: `executor:s:${KEY_A}`, workspaceId: `personal-s-${KEY_A}` });
    expect(forged.final.status).toBe("completed");
    expect(lastRequestText(f)).not.toContain("MARK-ONE");
    expect(lastRequestText(f)).not.toContain("victim-data");
    expect(workspaces(f).filter((n) => !n.startsWith("s-"))).toContain(forged.started.runRef);
  }, 240_000);

  test("the link server rejects a session on a general dispatch and a malformed key, before sending", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    await expect(f.server.dispatchRun({ input: f.input(), personal: null, session: { key: KEY_A } })).rejects.toThrow("executor_call_failed");
    await expect(f.server.dispatchRun({ input: f.input(), personal: f.personal(), session: { key: "../x" } })).rejects.toThrow("executor_call_failed");
    await expect(f.server.dispatchRun({ input: f.input(), personal: f.personal(), session: { key: "A".repeat(32) } })).rejects.toThrow("executor_call_failed");
  }, 60_000);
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

  test("CREDENTIALS_DIRECTORY cannot authorize an ordinary group-readable secret", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    chmodSync(f.secretFile, 0o440);
    const r = await run(f, { CREDENTIALS_DIRECTORY: dirname(f.secretFile) });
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

  test("explicit local mode connects under the current uid without the test-only flag", async () => {
    const f = await fixture({ script: [], env: { VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "0", VOXLOOM_EXECUTOR_MODE: "local" } });
    expect(f.server.isLive()).toBe(true);
  }, 60_000);

  test("missing arguments are refused with a fixed code", async () => {
    const f = await fixture({ script: [], skipSpawn: true });
    f.args.splice(f.args.indexOf("--link"), 2);
    const r = await run(f);
    expect(r.code).toBe(78);
    expect(r.err).toContain("executor_args_invalid");
  }, 60_000);
});

test("real executor negotiates prepared plugins and forwards a captured fourth alias from run_command",async()=>{
 const command:Step={tool:"named",name:"bash",args:{argv:["fourth","read"],purpose:"Verify plugin route",environment:{PATH:""}}};
 const f=await fixture({script:[command,{tool:"ask",args:{prompt:"Continue?"}},command]});
 const input=f.input({requestedCapabilities:["read","write"],pluginResources:{projectionRoot:"/forged"},hostProcessPath:{prependPath:["/forged"]}});
 const {pluginResourcesDigest}=await import("../src/executor/plugin-resources.ts");const declaration={skills:[],scripts:[]};const ref={pluginId:"fourth",version:"1.0.0",digest:"c".repeat(64)};
 const transfer={ref,declaration,files:[],skillIds:[],resourcesDigest:pluginResourcesDigest(declaration,[])};const saved:any[]=[],executed:any[]=[];
 const started=await f.server.dispatchRun({input,personal:f.personal(),plugins:{snapshot:[{ref,skillIds:[],commandBindings:[{id:"captured-fourth",alias:"fourth"}],preparation:null}],packages:[transfer],prepared:fact=>{saved.push(fact);},execute:async(bindingId,argv)=>{executed.push({bindingId,argv});return {status:"completed",stdout:"fourth-through-parent",stderr:"",returncode:0,truncated:false,reason:null};}}});
 expect(saved).toHaveLength(1);expect((await finalOf(f,started.runRef)).waitingStatus).toBe("waiting_user");
 const resumed=await f.server.resumeRun(started.runRef,{...input,correlationId:`${String(input.correlationId)}:reply:1`,message:"Continue",allowQuestionReply:true});expect(resumed.runtimeRunId).toBe(started.runtimeRunId);
 const result=await finalOf(f,started.runRef);expect(result.status).toBe("completed");expect(executed).toEqual([{bindingId:"captured-fourth",argv:["read"]},{bindingId:"captured-fourth",argv:["read"]}]);expect(JSON.stringify(f.llm.log.bodies)).toContain("fourth-through-parent");
},60000);


describe("executor stable scoped workspaces", () => {
  test("trusted scopes retain files across fresh sessions, isolate groups, and ignore raw path hints", async () => {
    const named = (name: string, args: Record<string, unknown>): Step => ({ tool: "named", name, args });
    const f = await fixture({ script: [], bySession: {
      "SCOPE-WRITE": [named("write_file", { path: "baseline.json", content: "retained-baseline" })],
      "SCOPE-READ": [named("read_file", { path: "baseline.json" })],
      "OTHER-GROUP": [named("read_file", { path: "baseline.json" })],
    } });
    const workspace = { version: 1 as const, accountId: "account-a", agentOwnerId: "owner-a", agentId: "agent-a", contextKey: "a".repeat(64) };
    const run = async (message: string, contextKey = workspace.contextKey, writable = true) => {
      const started = await f.server.dispatchRun({ input: f.input({ message, requestedCapabilities: writable ? ["read", "write"] : ["read"], workspaceRoot: "/forged/root", repositoryRoot: "/forged/repository", workspace: { ...workspace, contextKey: "f".repeat(64) } }), personal: f.personal(), workspace: { ...workspace, contextKey } });
      expect((await finalOf(f, started.runRef)).status).toBe("completed");
    };
    await run("SCOPE-WRITE"); await f.restart(); await run("SCOPE-READ", workspace.contextKey, false);
    expect(JSON.stringify(f.llm.log.bodies.at(-1))).toContain("retained-baseline");
    expect(JSON.stringify(f.llm.log.bodies.at(-1))).not.toContain("SCOPE-WRITE");
    await run("OTHER-GROUP", "b".repeat(64));
    expect(JSON.stringify(f.llm.log.bodies.at(-1))).not.toContain("retained-baseline");
    await expect(f.server.dispatchRun({ input: f.input(), personal: null, workspace })).rejects.toThrow("executor_call_failed");
  }, 240_000);
});

test("a live writer fences the stable workspace across different Runtime sessions until completion", async () => {
  const slow = { hold: true }; const f = await fixture({ script: [], slow });
  const workspace = { version: 1 as const, accountId: "account-lock", agentOwnerId: "owner", agentId: "agent", contextKey: "c".repeat(64) };
  const dispatch = (key: string, trace?: (steps: TraceWireStep[]) => void, write = true) => f.server.dispatchRun({ input: f.input({ requestedCapabilities: write ? ["read", "write"] : ["read"] }), personal: f.personal(), workspace, session: { key }, ...(trace ? { trace } : {}) });
  const first = await dispatch("a".repeat(64));
  const steps: TraceWireStep[] = [];
  const busyAt = performance.now();
  await expect(dispatch("b".repeat(64), batch => steps.push(...batch))).rejects.toThrow("executor_run_failed");
  expect(performance.now() - busyAt).toBeLessThan(5_000);
  expect(steps.some(step => step.kind === "executor.workspace_busy")).toBe(true);
  // A reader is also refused while a writer is active: it must not observe a partially updated baseline.
  await expect(dispatch("d".repeat(64), undefined, false)).rejects.toThrow("executor_run_failed");
  slow.hold = false; expect((await finalOf(f, first.runRef)).status).toBe("completed");
  const next = await dispatch("b".repeat(64)); expect((await finalOf(f, next.runRef)).status).toBe("completed");
}, 240_000);

test("background schedules on one workspace wait in order without blocking each other", async () => {
  const slow = { hold: true }; const f = await fixture({ script: [], slow, deadlineMs: 8_000 });
  const workspace = { version: 1 as const, accountId: "account-lock", agentOwnerId: "owner", agentId: "agent", contextKey: "e".repeat(64) };
  const dispatch = (key: string, trace?: (steps: TraceWireStep[]) => void) => f.server.dispatchRun({ input: f.input({ requestedCapabilities: ["read", "write"], telemetry: { source: "routine" } }), personal: f.personal(), workspace, session: { key }, ...(trace ? { trace } : {}) });
  const first = await dispatch("a".repeat(64));
  await until(() => f.llm.log.requests > 0);
  const steps: TraceWireStep[] = [];
  const order: string[] = [];
  const second = dispatch("b".repeat(64), batch => steps.push(...batch)).then(run => { order.push("second"); return run; });
  void second.catch(() => {});
  try {
    await until(() => steps.some(step => step.kind === "executor.workspace_wait"), 5_000);
    const thirdSteps: TraceWireStep[] = [];
    const third = dispatch("c".repeat(64), batch => thirdSteps.push(...batch)).then(run => { order.push("third"); return run; });
    void third.catch(() => {});
    await until(() => thirdSteps.some(step => step.kind === "executor.workspace_wait"), 5_000);
    expect(order).toEqual([]);
    slow.hold = false;
    expect((await finalOf(f, first.runRef)).status).toBe("completed");
    const queued = await Promise.all([second, third]);
    expect(order).toEqual(["second", "third"]);
    for (const run of queued) expect((await finalOf(f, run.runRef)).status).toBe("completed");
    expect([...steps, ...thirdSteps].some(step => step.kind === "executor.workspace_busy")).toBe(false);
  } finally { slow.hold = false; }
}, 240_000);

test("foreground chat can dispatch while an Agent exchange is still running", async () => {
  const { personalWorkspaceScope } = await import("../src/accounts/personal-tools/workspace-scope.ts");
  const slow = { hold: true };
  const f = await fixture({ script: [], slow });
  const scope = { accountId: "owner", agent: { ownerAccountId: "owner", agentId: "agent", revision: 1 }, installation: null };
  const dispatch = (provider: "agent" | "mcp", key: string) => f.server.dispatchRun({
    input: f.input({ requestedCapabilities: ["read", "write"] }), personal: f.personal(), session: { key },
    workspace: personalWorkspaceScope({ ...scope, source: { provider, connectionScope: `${provider}:fixture`, conversationId: provider, messageId: key } }),
  });
  try {
    const background = await dispatch("agent", "a".repeat(64));
    await until(() => f.llm.log.requests > 0);
    const foreground = await dispatch("mcp", "b".repeat(64));
    slow.hold = false;
    expect((await finalOf(f, foreground.runRef)).status).toBe("completed");
    expect((await finalOf(f, background.runRef)).status).toBe("completed");
  } finally { slow.hold = false; }
}, 120_000);

test("the same Agent runs concurrently across direct chat, Flybots groups, threads and A2A callers without workspace_busy", async () => {
  const { personalWorkspaceScope } = await import("../src/accounts/personal-tools/workspace-scope.ts");
  const slow = { hold: true };
  const f = await fixture({ script: [], slow });
  const base = { accountId: "owner", agent: { ownerAccountId: "owner", agentId: "agent", revision: 1 }, installation: null };
  const dispatch = (source: Parameters<typeof personalWorkspaceScope>[0]["source"], key: string) => f.server.dispatchRun({
    input: f.input({ requestedCapabilities: ["read", "write"] }),
    personal: f.personal(),
    session: { key },
    workspace: personalWorkspaceScope({ ...base, source }),
  });
  try {
    const direct = await dispatch({ provider: "mcp", connectionScope: "mcp:owner", conversationId: "api:agent.agent", messageId: "m1" }, "1".repeat(64));
    const groupA = await dispatch({ provider: "mcp", connectionScope: "mcp:owner", conversationId: "api:group.GROUP_A.0123abcd", messageId: "m2", groupChat: { groupId: "GROUP_A", grantSeq: 1 } }, "2".repeat(64));
    const groupB = await dispatch({ provider: "mcp", connectionScope: "mcp:owner", conversationId: "api:group.GROUP_B.0123abcd", messageId: "m3", groupChat: { groupId: "GROUP_B", grantSeq: 1 } }, "3".repeat(64));
    const thread2 = await dispatch({ provider: "mcp", connectionScope: "mcp:owner", conversationId: "api:thread-2", messageId: "m4" }, "4".repeat(64));
    const shared = { provider: "a2a" as const, connectionScope: "a2a:one", conversationId: "ctx", messageId: "m5" };
    const callerA = await dispatch(shared, "5".repeat(64));
    const callerB = await dispatch({ ...shared, connectionScope: "a2a:two" }, "6".repeat(64));
    const otherChat = await dispatch({ ...shared, conversationId: "other" }, "7".repeat(64));
    const runs = [direct, groupA, groupB, thread2, callerA, callerB, otherChat];
    await until(() => f.llm.log.requests >= runs.length);
    slow.hold = false;
    const finals = await Promise.all(runs.map(run => finalOf(f, run.runRef)));
    expect(finals.map(item => item.status)).toEqual(runs.map(() => "completed"));
  } finally { slow.hold = false; }
}, 120_000);

test("a parked question releases its workspace lease and resume reacquires it", async () => {
  const slow = { hold: false };
  const f = await fixture({ script: [], slow, bySession: {
    "LEASE-QUESTION": [{ tool: "ask", args: { prompt: "Continue?", choices: [{ label: "Yes" }] } }],
    "LEASE-ACTIVE": [],
    "LEASE-RESUME": [],
  } });
  const workspace = { version: 1 as const, accountId: "lease-account", agentOwnerId: "owner", agentId: "agent", contextKey: "e".repeat(64) };
  const input = f.input({ message: "LEASE-QUESTION", requestedCapabilities: ["read", "write"] });
  const first = await f.server.dispatchRun({ input, personal: f.personal(), workspace, session: { key: "a".repeat(64) } });
  expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
  slow.hold = true;
  const second = await f.server.dispatchRun({ input: f.input({ message: "LEASE-ACTIVE", requestedCapabilities: ["read", "write"] }), personal: f.personal(), workspace, session: { key: "b".repeat(64) } });
  const reply = { ...input, correlationId: `${String(input.correlationId)}:reply:1`, message: "LEASE-RESUME", allowQuestionReply: true };
  await expect(f.server.resumeRun(first.runRef, reply)).rejects.toThrow("executor_run_failed");
  expect(await f.server.runStatus(first.runRef)).toEqual({ status: "waiting_user" });
  slow.hold = false;
  expect((await finalOf(f, second.runRef)).status).toBe("completed");
  const resumed = await f.server.resumeRun(first.runRef, reply);
  expect(resumed.runtimeRunId).toBe(first.runtimeRunId);
  expect((await finalOf(f, first.runRef)).status).toBe("completed");
}, 240_000);

test("a shared primary provider failure continues through the independently routed private backup", async () => {
  const f = await fixture({ script: [], failPrimary: true });
  const events: unknown[] = [];
  const started = await f.server.dispatchRun({ input: f.input({ backupModelId: "owner:backup" }), personal: f.personal(), events: batch => { events.push(...batch.events); }, backupPrivateModel: { route: { tenantRoot: f.root, modelId: "owner:backup", providerId: "fixture", model: "backup", requestProfile: "standard" }, apiFormat: "openai", entry: {} } });
  const final = await finalOf(f, started.runRef);
  expect(final.status).toBe("completed");
  expect(final.resultText).toContain("Done.");
  expect(events).toContainEqual(expect.objectContaining({ kind: "body.commit", outputId: "model-failover", purpose: "progress" }));
}, 120_000);

test("a private backup is registered under its own scoped model and removed after completion", async () => {
  const slow = { hold: true }, f = await fixture({ script: [], slow });
  const route = { tenantRoot: f.root, modelId: "owner:backup", providerId: "fixture", model: "backup", requestProfile: "standard" as const };
  const started = await f.server.dispatchRun({ input: f.input({ backupModelId: "owner:backup" }), personal: f.personal(), backupPrivateModel: { route, apiFormat: "openai", entry: {} } });
  try {
    await until(() => f.llm.log.requests > 0);
    const config = JSON.parse(readFileSync(join(f.root, "runtime/runtime-models.json"), "utf8"));
    expect(config.catalog[`private:${started.runRef}:backup`]).toMatchObject({ model: "backup", provider: `private:${started.runRef}:backup` });
    expect(config.catalog[`private:${started.runRef}`]).toBeUndefined();
    slow.hold = false;
    expect((await finalOf(f, started.runRef)).status).toBe("completed");
    await until(() => !JSON.parse(readFileSync(join(f.root, "runtime/runtime-models.json"), "utf8")).catalog[`private:${started.runRef}:backup`], 45_000);
  } finally { slow.hold = false; }
}, 120_000);

test("a delayed Runtime start retains its workspace lease after dispatch timeout until actual settlement", async () => {
  const slow = { hold: true };
  const f = await fixture({ script: [], slow, delayStarted: true });
  const workspace = { version: 1 as const, accountId: "timeout-account", agentOwnerId: "owner", agentId: "agent", contextKey: "f".repeat(64) };
  const dispatch = (message: string, trace?: (steps: TraceWireStep[]) => void) => f.server.dispatchRun({
    input: f.input({ message, requestedCapabilities: ["read", "write"] }), personal: f.personal(), workspace,
    ...(message === "DELAY-STARTED" ? { privateModel: { route: { tenantRoot: f.root, modelId: "fixture:model", providerId: "fixture", model: "model", requestProfile: "standard" as const }, apiFormat: "openai" as const, entry: { capabilities: ["text_generation", "streaming", "tool_use"] } } } : {}),
    ...(trace ? { trace } : {}),
  });
  const privateModels = () => Object.keys(JSON.parse(readFileSync(join(f.root, "runtime/runtime-models.json"), "utf8")).catalog).filter(key => key.startsWith("private:"));
  const first = dispatch("DELAY-STARTED");
  // Attach rejection handling immediately: this intentionally exercises the production 30-second timeout.
  const refused = first.then(()=>null,error=>error);
  await until(() => existsSync(f.reachedStarted));
  const failure=await refused;expect(failure).toMatchObject({code:'executor_run_failed'});const cleanupHandle=dispatchCleanupOf(failure);expect(cleanupHandle).not.toBeNull();
  expect(existsSync(f.runtimeSettled)).toBe(false);
  expect(privateModels()).toHaveLength(1);
  const steps: TraceWireStep[] = [];
  await expect(dispatch("CONCURRENT", batch => steps.push(...batch))).rejects.toThrow("executor_run_failed");
  expect(steps.some(step => step.kind === "executor.workspace_busy")).toBe(true);
  slow.hold = false;
  writeFileSync(f.releaseStarted, "release");
  await until(() => existsSync(f.runtimeSettled));
  const closed=await f.server.awaitRun(cleanupHandle!.runRef);expect(['completed','failed','cancelled','partial','timeout']).toContain(closed.status);f.server.releaseRun(cleanupHandle!.runRef);
  // Scoped runtime and private model resources are released after confirmed settlement.
  await until(() => privateModels().length === 0);
  const next = await dispatch("AFTER-SETTLEMENT");
  expect((await finalOf(f, next.runRef)).status).toBe("completed");
}, 180_000); // the dispatch timeout it exercises is 30s in production; a loaded machine needs more than 90s for the rest

test("a run the executor rejects (model not in its catalog) is closed by run.await and leaves the live-run count", async () => {
  const f = await fixture({ script: [] });
  const workspace = { version: 1 as const, accountId: "reject-account", agentOwnerId: "owner", agentId: "agent", contextKey: "e".repeat(64) };
  const steps: TraceWireStep[] = [];
  const failure = await f.server.dispatchRun({ input: f.input({ modelId: "fixture:added-later", requestedCapabilities: ["read", "write"] }), personal: f.personal(), workspace, trace: batch => steps.push(...batch) })
    .then(() => null, error => error);
  expect(failure).toMatchObject({ code: "executor_run_failed" });
  expect(steps.find(step => step.kind === "executor.run.rejected")?.detail).toEqual({ error: "model_not_authorized" });
  const handle = dispatchCleanupOf(failure);
  expect(handle).not.toBeNull();
  // The link still counts the rejected run: it is held for its owner to prove closure and release it.
  expect(f.server.activeRunCount()).toBe(1);
  // Closure is provable: the rejected execution has settled, so run.await answers a terminal status instead of failing.
  const closed = await f.server.awaitRun(handle!.runRef);
  expect(closed.status).toBe("failed");
  f.server.releaseRun(handle!.runRef);
  expect(f.server.activeRunCount()).toBe(0);
}, 90_000);

describe("agent-executor park release and continuation", () => {
  const KEY = "d".repeat(40);
  const ASK = [{ tool: "ask" as const, args: { prompt: "Which project?", choices: [{ label: "Project X" }] } }, { tool: "personal" as const, args: READ }];
  const reply = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ ...input, correlationId: `${String(input.correlationId)}:reply:1`, message: "Project X", allowQuestionReply: true, ...extra });

  test("release drops the parked record without cancelling the Runtime run; a continuation dispatch registers the base id and finishes the same run", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY } });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    // While parked, a second dispatch on the key is refused.
    await expect(f.server.dispatchRun({ input: f.input(), personal: f.personal(), session: { key: KEY } })).rejects.toThrow("executor_run_failed");
    await f.server.releaseParkedRun(first.runRef);
    // The parent forgot the run, and so did the executor (a repeat is a no-op).
    await expect(f.server.runStatus(first.runRef)).rejects.toThrow("executor_run_unknown");
    await f.server.releaseParkedRun(first.runRef);
    // Not cancelled: the same Runtime run takes the reply in a new execution round.
    const steps: TraceWireStep[] = [];
    const second = await f.server.dispatchRun({
      input: reply(input), personal: f.personal(), session: { key: KEY },
      continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1 }, trace: s => steps.push(...s),
    });
    expect(second.runtimeRunId).toBe(first.runtimeRunId);
    const final = await finalOf(f, second.runRef);
    expect(final.status, JSON.stringify(final)).toBe("completed");
    // The personal-tools hook resolved under the base client request id: the personal action reached the parent.
    expect(f.fp.log.filter(entry => entry.op === "execute")).toHaveLength(1);
    expect(f.fp.log.every(entry => entry.args.runtimeRunId === first.runtimeRunId)).toBe(true);
    expect(steps.some(s => s.kind === "personal.hook.ready")).toBe(true);
  }, 240_000);

  test("release is refused for a running run and for a finished run, and keeps the run usable", async () => {
    const slow = { hold: true };
    const f = await fixture({ script: [], slow, bySession: { "MARK-SLOW": [] } });
    const first = await f.server.dispatchRun({ input: f.input({ message: "MARK-SLOW" }), personal: f.personal(), session: { key: KEY } });
    await expect(f.server.releaseParkedRun(first.runRef)).rejects.toThrow("executor_run_not_parked");
    slow.hold = false;
    expect((await finalOf(f, first.runRef)).status).toBe("completed");
    await expect(f.server.releaseParkedRun(first.runRef)).rejects.toThrow("executor_run_not_parked");
  }, 240_000);

  test("a continuation is refused while another record holds its base id, and one with no pending question never starts a new run", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const parked = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY } });
    expect((await finalOf(f, parked.runRef)).waitingStatus).toBe("waiting_user");
    const other = "e".repeat(40);
    await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: other },
      continuation: { baseCorrelationId: String(input.correlationId) } })).rejects.toThrow("executor_run_failed");
    expect(await f.server.runStatus(parked.runRef)).toEqual({ status: "waiting_user" });
    // Unknown base on a session that does not exist: fails before any model request.
    const before = f.llm.log.requests;
    await expect(f.server.dispatchRun({ input: f.input({ allowQuestionReply: true }), personal: f.personal(), session: { key: "f".repeat(40) },
      continuation: { baseCorrelationId: "never-ran" } })).rejects.toThrow("executor_run_failed");
    expect(f.llm.log.requests).toBe(before);
  }, 240_000);
});

describe("agent-executor parked runs after release (C1.2)", () => {
  const KEY = "a".repeat(40);
  const ASK = [{ tool: "ask" as const, args: { prompt: "Which project?", choices: [{ label: "Project X" }] } }, { tool: "personal" as const, args: READ }];
  const reply = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ ...input, correlationId: `${String(input.correlationId)}:reply:1`, message: "Project X", allowQuestionReply: true, ...extra });

  test("a continuation may reuse the reference of the round that parked; a keyless task keeps its session scope only with it", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal() });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    // Reusing a reference that is still live is refused before anything is sent.
    await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), continuation: { baseCorrelationId: String(input.correlationId), runRef: first.runRef } })).rejects.toThrow("executor_call_failed");
    await f.server.releaseParkedRun(first.runRef);
    // The same reference reaches the same scope and the same private model id: the same Runtime run takes the answer.
    const second = await f.server.dispatchRun({ input: reply(input), personal: f.personal(), continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } });
    expect(second.runRef).toBe(first.runRef);
    expect(second.runtimeRunId).toBe(first.runtimeRunId);
    const final = await finalOf(f, second.runRef);
    expect(final.status, JSON.stringify(final)).toBe("completed");
  }, 240_000);

  test("a keyless continuation under a fresh reference finds no pending question: it fails before any model request", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal() });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    await f.server.releaseParkedRun(first.runRef);
    // A fresh reference lands on another keyless session scope (`executor:<runRef>`): the Runtime has no pending question there.
    const before = f.llm.log.requests;
    await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), continuation: { baseCorrelationId: String(input.correlationId) } })).rejects.toThrow("executor_run_failed");
    expect(f.llm.log.requests).toBe(before);
  }, 240_000);

  test("cancelParkedRun cancels a released run by its Runtime run id, only for ids this executor released; its session is held until then", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY } });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    // Not released yet: this executor did not release it, so the by-id door stays shut (a live run is cancelled through its reference).
    await expect(f.server.cancelParkedRun("runtime-run-that-was-never-released")).rejects.toThrow("executor_run_unknown");
    await f.server.releaseParkedRun(first.runRef);
    // A released park keeps its private session busy for every dispatch that is not its own continuation.
    await expect(f.server.dispatchRun({ input: f.input(), personal: f.personal(), session: { key: KEY } })).rejects.toThrow("executor_run_failed");
    await f.server.cancelParkedRun(first.runtimeRunId);
    // The id is forgotten after the cancel, the session is free again, and the cancelled run takes no continuation.
    await expect(f.server.cancelParkedRun(first.runtimeRunId)).rejects.toThrow("executor_run_unknown");
    await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: KEY }, continuation: { baseCorrelationId: String(input.correlationId) } })).rejects.toThrow("executor_run_failed");
    const next = await f.server.dispatchRun({ input: f.input({ message: "unrelated" }), personal: f.personal(), session: { key: KEY } });
    expect(next.runtimeRunId).not.toBe(first.runtimeRunId);
  }, 240_000);

  test("a keyless released park survives an executor restart: the SAME Runtime run takes the answer; its session mapping lives only in the park entry", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal() });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    await f.server.releaseParkedRun(first.runRef);
    const parksFile = join(f.root, "runtime", "executor-parks.json"), sessionsFile = join(f.root, "runtime", "executor-sessions.json");
    const readParks = () => (JSON.parse(readFileSync(parksFile, "utf8")) as { parks: Array<{ session: { sessionScopeId: string } | null; scopeNames: string[] }> }).parks;
    expect(readParks()).toHaveLength(1);
    expect(readParks()[0]!.session?.sessionScopeId).toBe(`executor:${first.runRef}`);
    // No token or credential in the park file.
    expect(readFileSync(parksFile, "utf8")).not.toMatch(/token|bearer|secret/i);
    // The executor dies and a new one starts on the same data directory.
    await f.restart();
    const second = await f.server.dispatchRun({ input: reply(input), personal: f.personal(), continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } });
    expect(second.runtimeRunId).toBe(first.runtimeRunId);
    const final = await finalOf(f, second.runRef);
    expect(final.status, JSON.stringify(final)).toBe("completed");
    // The park ended: neither file keeps a record for the keyless task.
    expect(readParks()).toHaveLength(0);
    if (existsSync(sessionsFile)) expect(readFileSync(sessionsFile, "utf8")).not.toContain("executor:");
  }, 240_000);

  test("a keyless park cancelled by id after an executor restart leaves no session record behind", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal() });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    await f.server.releaseParkedRun(first.runRef);
    await f.restart();
    await f.server.cancelParkedRun(first.runtimeRunId);
    await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), continuation: { baseCorrelationId: String(input.correlationId), runRef: first.runRef } })).rejects.toThrow("executor_run_failed");
    const parks = JSON.parse(readFileSync(join(f.root, "runtime", "executor-parks.json"), "utf8")) as { parks: unknown[] };
    expect(parks.parks).toHaveLength(0);
  }, 240_000);

  test("a keyed released park survives an executor restart: the SAME Runtime run takes the answer", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY } });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    await f.server.releaseParkedRun(first.runRef);
    await f.restart();
    const second = await f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: KEY }, continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } });
    expect(second.runtimeRunId).toBe(first.runtimeRunId);
    const final = await finalOf(f, second.runRef);
    expect(final.status, JSON.stringify(final)).toBe("completed");
  }, 240_000);

  test("a released park survives an executor restart: cancelParkedRun still cancels it by its Runtime run id, once", async () => {
    const f = await fixture({ script: ASK });
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY } });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    await f.server.releaseParkedRun(first.runRef);
    await f.restart();
    // Only ids this executor's own data proves it released are cancellable; an unknown one is still refused.
    await expect(f.server.cancelParkedRun("runtime-run-that-was-never-released")).rejects.toThrow("executor_run_unknown");
    await f.server.cancelParkedRun(first.runtimeRunId);
    await expect(f.server.cancelParkedRun(first.runtimeRunId)).rejects.toThrow("executor_run_unknown");
    // The cancelled run takes no continuation, and the persisted park is gone after another restart too.
    await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: KEY }, continuation: { baseCorrelationId: String(input.correlationId) } })).rejects.toThrow("executor_run_failed");
    await f.restart();
    await expect(f.server.cancelParkedRun(first.runtimeRunId)).rejects.toThrow("executor_run_unknown");
  }, 240_000);

  /** A loopback MCP endpoint that answers discovery (initialize, tools/list), standing in for the parent's scoped proxy. */
  const scopeEndpoint = (tools: string[] = []) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await request.json() as { id?: string | number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "scope-fixture", version: "1" } }
        : body.method === "tools/list" ? { tools: tools.map(name => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } })) } : {};
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    } });
    return { server, url: `${server.url.origin}/mcp` };
  };
  const knowledgeGrant = (url: string) => ({ serverId: `knowloom-scope-${"a".repeat(36)}`, url, token: "b".repeat(43), kbIds: ["kb_a"] });
  const mcpGrant = (url: string) => ({ url, token: "c".repeat(43), servers: [{ serverId: "notes", label: "Notes", readOnly: true }] });
  const scopedCases = [
    { name: "knowledge scope", grants: (url: string) => ({ knowledge: knowledgeGrant(url) }), names: () => [`knowloom-scope-${"a".repeat(36)}`] },
    { name: "MCP mount", grants: (url: string) => ({ mcp: mcpGrant(url) }), names: () => [mcpMountServerName(mcpGrant("http://127.0.0.1:1/mcp"))] },
  ];
  // C1e-2: after a Console restart the parent re-prepares the scopes under the SAME names with a new listener URL and bearer; the Runtime
  // (5f8d16dc) pins a server admitted as run-scoped by id and tool surface only. Executed against the real executor and real Runtime.
  const movedCases = [
    { name: "knowledge scope", grants: (url: string, token: string) => ({ knowledge: { ...knowledgeGrant(url), token: token.repeat(43) } }) },
    { name: "MCP mount", grants: (url: string, token: string) => ({ mcp: { ...mcpGrant(url), token: token.repeat(43), mount: "d".repeat(24) } }) },
  ];
  for (const moved of movedCases) for (const executorRestart of [false, true]) {
    test(`a parked task holding a ${moved.name} continues when the parent re-sends it under the same name on a NEW URL and bearer (executor restarted: ${executorRestart})`, async () => {
      const f = await fixture({ script: ASK });
      const before = scopeEndpoint(), after = scopeEndpoint();
      try {
        const input = f.input();
        const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY }, ...moved.grants(before.url, "b") });
        expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
        await f.server.releaseParkedRun(first.runRef);
        if (executorRestart) await f.restart();
        // The old listener is gone, as after a Console restart.
        before.server.stop(true);
        const second = await f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: KEY }, ...moved.grants(after.url, "f"),
          continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } });
        expect(second.runtimeRunId).toBe(first.runtimeRunId);
        const final = await finalOf(f, second.runRef);
        expect(final.status, JSON.stringify(final)).toBe("completed");
        expect(final.failureCode).toBeUndefined();
      } finally { after.server.stop(true); before.server.stop(true); }
    }, 240_000);
    test(`a changed tool surface under the frozen ${moved.name} name fails the continuation with the scope-revoked code (executor restarted: ${executorRestart}); the Runtime code is in the trace and nothing hangs`, async () => {
      const f = await fixture({ script: ASK });
      const before = scopeEndpoint(), changed = scopeEndpoint(["extra_tool"]);
      try {
        const input = f.input();
        const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY }, ...moved.grants(before.url, "b") });
        expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
        await f.server.releaseParkedRun(first.runRef);
        if (executorRestart) await f.restart();
        before.server.stop(true);
        const steps: Array<{ kind?: string; detail?: unknown }> = [];
        const startedAt = Date.now();
        const second = await f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: KEY }, ...moved.grants(changed.url, "e"),
          trace: batch => steps.push(...(batch as typeof steps)),
          continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } });
        const final = await finalOf(f, second.runRef);
        expect(Date.now() - startedAt).toBeLessThan(60_000);
        expect(final.status).toBe("failed");
        expect(final.failureCode).toBe("park_scope_revoked");
        expect(JSON.stringify(steps)).toContain("Selected MCP scope is invalid or unavailable");
      } finally { changed.server.stop(true); before.server.stop(true); }
    }, 240_000);
  }
  // A run admitted before Runtime 5f8d16dc holds pins without `run_scoped`. Fabricated here by editing the executor's own stored admission
  // record (the real Runtime wrote it with the flag); the continuation is refused before anything reaches the model.
  for (const moved of movedCases.filter(m => m.name === "MCP mount")) for (const executorRestart of [false, true]) {
    test(`a parked task whose frozen ${moved.name} pin predates run-scoped pins is refused before dispatch with park_scope_pinned_before_upgrade (executor restarted: ${executorRestart}); the parked run is then cancelled by id`, async () => {
      const f = await fixture({ script: ASK });
      const before = scopeEndpoint(), after = scopeEndpoint();
      try {
        const input = f.input();
        const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY }, ...moved.grants(before.url, "b") });
        expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
        await f.server.releaseParkedRun(first.runRef);
        const db = new Database(join(f.root, "runtime", "coding", "coding.sqlite3"));
        let stripped = 0;
        try {
          for (const row of db.query("SELECT kind, entity_id, payload FROM journal_projections WHERE kind = 'agent_run'").all() as { kind: string; entity_id: string; payload: string }[]) {
            const state = JSON.parse(row.payload) as { admission?: { mcp_scope_servers?: { id: string; run_scoped?: true }[] } };
            for (const pin of state.admission?.mcp_scope_servers ?? []) if (pin.run_scoped === true && pin.id.startsWith("mcp-mount-")) { delete pin.run_scoped; stripped++; }
            if (stripped > 0) { db.query("UPDATE journal_projections SET payload = ? WHERE kind = ? AND entity_id = ?").run(JSON.stringify(state), row.kind, row.entity_id); break; }
          }
        } finally { db.close(); }
        expect(stripped).toBe(1);
        if (executorRestart) await f.restart();
        before.server.stop(true);
        const requestsBefore = f.llm.log.requests;
        await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), session: { key: KEY }, ...moved.grants(after.url, "f"),
          continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } })).rejects.toThrow("executor_park_scope_pinned_before_upgrade");
        expect(f.llm.log.requests).toBe(requestsBefore);
        await f.server.cancelParkedRun(first.runtimeRunId);
        await expect(f.server.cancelParkedRun(first.runtimeRunId)).rejects.toThrow("executor_run_unknown");
      } finally { after.server.stop(true); before.server.stop(true); }
    }, 240_000);
  }
  for (const scoped of scopedCases) for (const keyed of [true, false]) {
    test(`a parked ${keyed ? "keyed" : "keyless"} task holding a ${scoped.name} continues after an executor restart when the parent re-sends the same grant; park file names the scope without any credential`, async () => {
      const f = await fixture({ script: ASK });
      const endpoint = scopeEndpoint();
      try {
        const input = f.input();
        const session = keyed ? { session: { key: KEY } } : {};
        const first = await f.server.dispatchRun({ input, personal: f.personal(), ...session, ...scoped.grants(endpoint.url) });
        expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
        await f.server.releaseParkedRun(first.runRef);
        const parksText = readFileSync(join(f.root, "runtime", "executor-parks.json"), "utf8");
        for (const name of scoped.names()) expect(parksText).toContain(name);
        expect(parksText).not.toMatch(/b{43}|c{43}|bearer/i);
        await f.restart();
        const second = await f.server.dispatchRun({ input: reply(input), personal: f.personal(), ...session, ...scoped.grants(endpoint.url),
          continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } });
        expect(second.runtimeRunId).toBe(first.runtimeRunId);
        const final = await finalOf(f, second.runRef);
        expect(final.status, JSON.stringify(final)).toBe("completed");
      } finally { endpoint.server.stop(true); }
    }, 240_000);
    test(`a ${keyed ? "keyed" : "keyless"} continuation after an executor restart WITHOUT its ${scoped.name} grant is refused, never run unscoped; the run is then cancelled by id and its scoped entry retired`, async () => {
      const f = await fixture({ script: ASK });
      const endpoint = scopeEndpoint();
      try {
        const input = f.input();
        const session = keyed ? { session: { key: KEY } } : {};
        const first = await f.server.dispatchRun({ input, personal: f.personal(), ...session, ...scoped.grants(endpoint.url) });
        expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
        await f.server.releaseParkedRun(first.runRef);
        await f.restart();
        const requestsBefore = f.llm.log.requests;
        await expect(f.server.dispatchRun({ input: reply(input), personal: f.personal(), ...session,
          continuation: { baseCorrelationId: String(input.correlationId), instructionRevision: 1, runRef: first.runRef } })).rejects.toThrow("executor_park_scope_revoked");
        expect(f.llm.log.requests).toBe(requestsBefore);
        // The refused continuation left the park in place: the parent's cancel by id still ends the run (and retires the scoped entry by name).
        await f.server.cancelParkedRun(first.runtimeRunId);
        await expect(f.server.cancelParkedRun(first.runtimeRunId)).rejects.toThrow("executor_run_unknown");
      } finally { endpoint.server.stop(true); }
    }, 240_000);
  }

  test("releasing a parked run does not forget its loop run control; cancelling it afterwards does", async () => {
    const log = "forget-log";
    const f = await fixture({ script: ASK, preloadSource: `
import { appendFileSync } from "node:fs";
import { inProcess } from ${JSON.stringify(join(REPO, "node_modules/@aerie/agent-core/src/index.ts"))};
const original = inProcess.HostRunControl.prototype.forget;
inProcess.HostRunControl.prototype.forget = function(key) { appendFileSync(process.env.FORGET_LOG, key + "\\n"); return original.call(this, key); };
`, env: { FORGET_LOG: "" } });
    // The env is fixed at spawn; the fixture root is only known now, so restart the executor with the log path in place.
    (f.env as Record<string, string>).FORGET_LOG = join(f.root, log);
    await f.restart();
    const input = f.input();
    const first = await f.server.dispatchRun({ input, personal: f.personal(), session: { key: KEY } });
    expect((await finalOf(f, first.runRef)).waitingStatus).toBe("waiting_user");
    await f.server.releaseParkedRun(first.runRef);
    await tick(300);
    const forgotten = () => existsSync(join(f.root, log)) ? readFileSync(join(f.root, log), "utf8").split("\n").filter(Boolean) : [];
    expect(forgotten()).toEqual([]);
    // Cancelling the parked run is what ends it: only then does its run control go.
    await f.server.cancelParkedRun(first.runtimeRunId);
    await until(() => forgotten().includes(`voxloom:${String(input.correlationId)}`), 10_000);
  }, 240_000);
});
