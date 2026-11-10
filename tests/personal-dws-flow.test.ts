import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
// D6: DWS account connect -> private read -> confirmed write -> task view, end to end.
// REAL: PersonalToolsService + control store + DWS lifecycle/driver + process host, the executor link server, the real
// `voxloom agent-executor` child (with the D5 Runtime) and the real LLM proxy. FAKE: the upstream model (scripted) and
// the DWS binary (a shell script whose SHA-256 is computed here), run unsandboxed.
// Split: the connect negatives (renewed code, identity mismatch) need no model, so they run in a lighter service-only
// describe; everything that involves a task runs against the executor child.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalTaskSchema, type PersonalTaskView } from "../src/accounts/personal-tools/http-contract.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { startPersonalExecutorLink } from "../src/admin/console-server.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import type { ExecutorLinkServer } from "../src/executor/link-server.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const CODE = "ABCD-EFGH";
const SECRET = "dws-flow-secret-0123456789abcdef0123";
const UPSTREAM_KEY = "sk-live-UPSTREAM-KEY-9f8e7d6c5b4a39281716";
const MARKER = "UNIQUE-MARKER-7f3a91c2";
const GID = process.getgid!();
const REPO = join(import.meta.dir, "..");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch (error) { errors.push(error); } }
  if (errors.length) throw new AggregateError(errors, "fixture cleanup failed"); });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => removeAccountTestRoot(dir)); return dir; };

/** FAKE DWS 1.0.62. Modes (login/profile/self) come from files next to it; every call is logged as "<argv>|<config dir>". */
function fakeScript(dir: string): string {
  return `#!/bin/sh
D="${dir}"
echo "$*|$DWS_CONFIG_DIR" >> "$D/calls.log"
mode() { cat "$D/$1" 2>/dev/null || echo ok; }
if [ "$1" = "--profile" ]; then PROFILE="$2"; shift 2; fi
case "$1 $2" in
  "auth login")
    cat <<'PROMPT' >&2
● Step 1: Requesting device authorization code...

  authorization code: ${CODE}
  Authorization code will expire in 300 seconds.

  Authorization link (code included):
https://login.dingtalk.com/oauth2/device/verify.htm?user_code=${CODE}&caller=dws

  Link for entering the code manually:
https://login.dingtalk.com/oauth2/device/verify.htm

● Step 2: Waiting for user authorization...
  (polling every 2 seconds)

PROMPT
    case "$(mode login)" in
      renewed) sleep 0.3
        printf '● Step 1: Requesting device authorization code...\\n\\n  authorization code: WXYZ-9999\\n' >&2
        sleep 20 ;;
      *) sleep 0.4; echo '{"success":true,"authenticated":true,"corp_id":"corp1","user_id":"user1","access_token":"LOGIN-TOKEN-LEAK"}' ;;
    esac ;;
  "profile list") echo '{"success":true,"currentProfile":"corp1:user1","profiles":[{"profile":"corp1:user1","corpId":"corp1","userId":"user1","isCurrent":true}]}' ;;
  "contact user")
    case "$(mode self)" in
      mismatch) echo '{"result":[{"corpId":"corp1","userId":"user2","orgUserName":"别人"}]}' ;;
      *) echo '{"result":[{"corpId":"corp1","userId":"user1","orgUserName":"林舟"}]}' ;;
    esac ;;
  "doc +search") echo '{"success":true,"result":[{"title":"Roadmap ${MARKER}","nodeId":"n1","url":"https://alidocs.dingtalk.com/i/nodes/n1"},{"title":"Second doc","nodeId":"n2"}]}' ;;
  "todo +remind") echo '{"success":true,"result":{"taskId":"receipt-t-1","accessToken":"WRITE-TOKEN-LEAK"}}' ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`;
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, label: string, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout; let value = await read();
  while (!done(value)) {
    if (Date.now() > end) throw new Error("timeout waiting for " + label + ": " + JSON.stringify(value).slice(0, 400));
    await Bun.sleep(25); value = await read();
  }
  return value;
}
const TERMINAL = new Set(["connected", "failed", "expired", "cancelled"]);

function fakeDws(root: string) {
  const fake = join(root, "fake"); mkdirSync(fake, { mode: 0o755 });
  const body = fakeScript(fake);
  const binary = join(fake, "dws"); writeFileSync(binary, body); chmodSync(binary, 0o755);
  const sha = createHash("sha256").update(body).digest("hex");
  return {
    env: { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha },
    binary, fake,
    mode: (name: string, value: string) => writeFileSync(join(fake, name), value),
    calls: () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").split("\n").filter(Boolean) : []),
  };
}

type Step = { tool: "personal"; args: Record<string, unknown> } | { tool: "ask"; args: Record<string, unknown> };
const SEARCH: Step = { tool: "personal", args: { actionId: "dws.doc.search", arguments: { query: "roadmap" } } };
const CREATE: Step = { tool: "personal", args: { actionId: "dws.todo.self.create", arguments: { title: "Review roadmap" } } };
const ASK: Step = { tool: "ask", args: { prompt: "Ready?" } };

/** Fake upstream model. `requests` keeps the full text of every model request, in order. */
function fakeUpstream(scripts: Record<string, Step[]>) {
  const log = { requests: [] as string[] };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const text = JSON.stringify(body.messages);
      const delivery = checkedDeliveryAnswer(body.messages, body.tools);
      log.requests.push(text);
      const key = Object.keys(scripts).find((m) => text.includes(m));
      const step = key === undefined || delivery !== null ? undefined : scripts[key]![body.messages.filter((m) => m.role === "tool").length];
      const names = (body.tools ?? []).map((t) => String(t.function?.name ?? ""));
      const name = step === undefined ? undefined : step.tool === "personal" ? names.find((n) => n.startsWith("personal_tools_execute")) : "ask_user_question";
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      const chunks = step !== undefined && name !== undefined
        ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${log.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(step.args) } }] }, null), chunk({}, "tool_calls")]
        : [chunk({ role: "assistant", content: delivery ?? "Done." }, null), chunk({}, "stop")];
      if (body.stream === false) return Response.json({ id: "c1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: chunks[0]!.choices[0]!.delta, finish_reason: step ? "tool_calls" : "stop" }] });
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, log };
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full); else if (entry.isFile()) yield full;
  }
}

async function fixture(scripts: Record<string, Step[]> = {}) {
  const root = tmp("dws-flow-");
  const paths = resolvePaths(root);
  const dws = fakeDws(root);
  const upstream = fakeUpstream(scripts);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: upstream.url, apiKey: UPSTREAM_KEY, apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const proxy = ensureLlmProxy(root); cleanups.push(() => proxy.stop());
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  let server: ExecutorLinkServer | null = null;
  const link: PersonalExecutorLink = {
    isLive: () => server?.isLive() === true,
    dispatchRun: (input) => server!.dispatchRun(input), resumeRun: (ref, input) => server!.resumeRun(ref, input),
    runStatus: (ref) => server!.runStatus(ref), cancelRun: (ref) => server!.cancelRun(ref),
    awaitRun: (ref) => server!.awaitRun(ref), releaseRun: (ref) => server!.releaseRun(ref),
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search", "dws.doc.fetch", "dws.todo.self.create"] }),
    execution: { paths, executor: { link: () => (server === null ? null : link), boundaryVerified: () => true /* explicit test seam */ }, loadAgent: (_p, ref) => registry.getAgent(ref.agentId) },
    dws: { create: (store) => createDwsProviderRuntime({ platformRoot: root, store, env: dws.env }) },
  });
  cleanups.push(async () => { await service.drain(); service.close(); });
  const linkDir = tmp("dws-link-"); chmodSync(linkDir, 0o750);
  const executorRoot = tmp("dws-exe-"); chmodSync(executorRoot, 0o700);
  const secretFile = join(tmp("dws-sec-"), "secret"); writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  server = await startPersonalExecutorLink({ config: { linkDir, linkGroupGid: GID, secretFile }, callbacks: service.executorCallbacks()!, platformRoot: root });
  cleanups.push(() => server?.stop());
  const stderr = { text: "" };
  const proc = Bun.spawn([process.execPath, join(REPO, "src/main.ts"), "agent-executor", "--data-dir", executorRoot, "--link", join(linkDir, "executor.sock"), "--secret-file", secretFile],
    { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: executorRoot, VOXLOOM_EXECUTOR_ALLOW_SAME_UID_LINK: "1" }, stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => { proc.kill("SIGKILL"); });
  void (async () => { for await (const c of proc.stderr as ReadableStream<Uint8Array>) stderr.text += new TextDecoder().decode(c); })();
  const end = Date.now() + 60_000;
  while (!server!.isLive()) { if (Date.now() > end) throw new Error("executor did not connect: " + stderr.text.slice(0, 300)); await Bun.sleep(25); }

  const connect = async () => {
    const plugin = (await service.plugins().catalog(A)).find(item => item.id === "dws")!;
    if (!plugin.installation.installed) await service.plugins().setInstalled(A, "dws", {
      installed: true, expectedRevision: plugin.installation.revision, idempotencyKey: randomUUID(),
    });
    const started = await service.authorize(A, "dws");
    const waiting = await until(() => service.authSession(A, started.sessionId), (v) => v.status === "awaiting_user" || TERMINAL.has(v.status), "device prompt");
    const done = await until(() => service.authSession(A, started.sessionId), (v) => TERMINAL.has(v.status), "session end");
    return { waiting, done };
  };
  const account = async () => (await service.accounts(A)).find((a) => a.provider === "dws")!;
  const input = (marker: string) => ({ agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: `Task ${marker}`, idempotencyKey: randomUUID() });
  const waitTask = async (id: string, pick: (view: PersonalTaskView) => boolean, ms = 90_000, label = "task state") => {
    try {
      const view = await until(() => service.task(A, id), value => pick(value) || ["completed", "failed", "cancelled"].includes(value.status), label, ms);
      if (!pick(view)) throw new Error("task_terminal_before_expected_state");
      return view;
    }
    catch (error) {
      const [view, trace] = await Promise.all([service.task(A, id), service.trace(A, id, { after: 0, limit: 500 })]);
      // Failure evidence is synthetic lifecycle data only; never print private tool results or model requests.
      throw new Error(`task did not reach ${label}: ${JSON.stringify({
        reason: error instanceof Error && error.message === "task_terminal_before_expected_state" ? "unexpected_terminal"
          : error instanceof Error && error.message.startsWith("timeout waiting for ") ? "timeout" : "task_state_read_failed",
        status: view.status, requestRevision: view.request.revision, approvals: view.approvals.length,
        operations: view.operations?.map(operation => ({ actionId: operation.actionId, outcome: operation.outcome })),
        traceKinds: trace.steps.slice(-20).map(step => step.kind), traceHasMore: trace.hasMore,
        modelRequests: upstream.log.requests.length, dwsCalls: dws.calls().length,
      })}`);
    }
  };
  return { root, paths, executorRoot, dws, upstream, service, connect, account, input, waitTask, stderr };
}
const approvalPending = (v: PersonalTaskView) => v.status === "waiting_for_approval" && v.approvals.length === 1;
const ended = (v: PersonalTaskView) => ["completed", "failed", "cancelled", "waiting_for_account"].includes(v.status);

describe("DWS flow over the executor link (fake DWS binary, real executor child)", () => {
  test("connect, private read reaches the next model request, confirmed write, task view summaries", async () => {
    const f = await fixture({ "MARK-FLOW": [SEARCH, CREATE] });
    // 1. Connect through the account API: device prompt, then connected with the identity.
    const { waiting, done } = await f.connect();
    expect(waiting.step).toMatchObject({ kind: "dws_device", userCode: CODE });
    expect(done.status).toBe("connected");
    expect(await f.account()).toMatchObject({ state: "connected", generation: 1, identity: { subjectId: "user1", displayName: "林舟", organizationId: "corp1" }, runtime: { runMode: "unsandboxed", ready: true } });

    // 2. Create a personal task; the read runs and its result reaches the NEXT model request only.
    const created = await f.service.createTask(A, f.input("MARK-FLOW"));
    const id = created.request.requestId;
    const waitingApproval = await f.waitTask(id, approvalPending, 90_000, "approval after private read");
    expect(f.upstream.log.requests.some((r, i) => i > 0 && r.includes(MARKER))).toBe(true);
    expect(f.upstream.log.requests[0]!.includes(MARKER)).toBe(false);
    const search = waitingApproval.operations!.find((o) => o.actionId === "dws.doc.search")!;
    expect(search).toMatchObject({ outcome: "completed", truncated: false });
    expect(JSON.stringify(search.result)).toContain(MARKER);
    // No write has run yet: no --yes anywhere.
    expect(f.dws.calls().some((c) => c.includes("--yes"))).toBe(false);

    // 3. Approve the write: --yes and --profile are appended by the parent, then the task completes.
    const approval = waitingApproval.approvals[0]!;
    await f.service.decideApproval(A, id, approval.approvalId, approval.revision, "approve");
    const done2 = await f.waitTask(id, (v) => v.status === "completed", 90_000, "completion after confirmed write");
    const write = f.dws.calls().filter((c) => c.includes("todo +remind"));
    expect(write).toHaveLength(1);
    expect(write[0]).toContain("--yes");
    expect(write[0]).toContain("--profile corp1:user1");
    const ops = done2.operations!;
    expect(ops.map((o) => [o.actionId, o.outcome])).toEqual([["dws.doc.search", "completed"], ["dws.todo.self.create", "completed"]]);
    expect(JSON.stringify(ops[1]!.result)).toContain("receipt-t-1");
    expect(JSON.stringify(ops)).not.toMatch(/LEAK/); // credential-like keys are dropped by the driver
    // The detail passes the strict contract; list and summary views carry no operations and no marker.
    expect(personalTaskSchema.safeParse(done2).success).toBe(true);
    expect(personalTaskSchema.safeParse({ ...done2, operations: [{ ...ops[0]!, extra: 1 }] }).success).toBe(false);
    const list = await f.service.tasks(A, 10);
    expect(list.every((v) => v.operations === undefined)).toBe(true);
    expect(JSON.stringify(list)).not.toContain(MARKER);
    expect(JSON.stringify(await f.service.taskSummary(A))).not.toContain(MARKER);

    // Leak checks: events, journals and every file under the executor / admin roots, and the views, hold no marker or token.
    // Every file - including the executor's runtime/artifacts model-request copies - must stay clean: the private
    // result reaches only the in-flight provider request (Runtime durable_messages twin).
    for (const dir of [f.executorRoot, f.root]) {
      for (const file of files(dir)) {
        if (file.startsWith(join(f.root, "personal-auth")) || file.startsWith(join(f.root, "fake"))) continue;
        const bytes = readFileSync(file).toString("latin1");
        expect(bytes.includes(MARKER), file).toBe(false);
        expect(/LOGIN-TOKEN-LEAK|WRITE-TOKEN-LEAK/.test(bytes), file).toBe(false);
      }
    }
    expect(JSON.stringify([await f.service.accounts(A), done, await f.service.tasks(A, 10)])).not.toMatch(/LEAK|token/i);
    expect(f.stderr.text).not.toMatch(/LEAK/);
  }, 240_000);

  test("rejecting the write never runs it with --yes", async () => {
    const f = await fixture({ "MARK-REJ": [CREATE] });
    expect((await f.connect()).done.status).toBe("connected");
    const created = await f.service.createTask(A, f.input("MARK-REJ"));
    const id = created.request.requestId;
    const waiting = await f.waitTask(id, approvalPending);
    await f.service.decideApproval(A, id, waiting.approvals[0]!.approvalId, waiting.approvals[0]!.revision, "reject");
    const done = await f.waitTask(id, (v) => v.status === "completed" || v.status === "failed");
    expect(done.operations).toEqual([]);
    expect(f.dws.calls().some((c) => c.includes("--yes") || c.includes("todo +remind"))).toBe(false);
  }, 240_000);

  test("revoke: a later personal call fails safely and spawns nothing", async () => {
    const f = await fixture({ "MARK-REV": [ASK, SEARCH] });
    expect((await f.connect()).done.status).toBe("connected");
    const created = await f.service.createTask(A, f.input("MARK-REV"));
    const id = created.request.requestId;
    const parked = await f.waitTask(id, (v) => v.status === "waiting_for_input");
    await f.service.revoke(A, "dws");
    expect((await f.account()).state).toBe("not_connected");
    const before = f.dws.calls().length;
    await f.service.replyTask(A, id, parked.request.revision, "go");
    const after = await f.waitTask(id, ended);
    expect(f.dws.calls().length).toBe(before);
    // The captured account is revoked: authorization refuses before the driver.
    expect(after.status).toBe("completed");
    expect(JSON.stringify(await f.service.trace(A, id, { after: 0, limit: 500 }))).toContain("personal_authority_changed");
    expect(after.operations).toEqual([]);
    expect(JSON.stringify(after)).not.toContain(MARKER);
  }, 240_000);

  test("a binary whose hash no longer matches makes DWS not ready and spawns nothing", async () => {
    const f = await fixture({ "MARK-HASH": [ASK, SEARCH] });
    expect((await f.connect()).done.status).toBe("connected");
    const created = await f.service.createTask(A, f.input("MARK-HASH"));
    const id = created.request.requestId;
    const parked = await f.waitTask(id, (v) => v.status === "waiting_for_input");
    const before = f.dws.calls().length;
    appendFileSync(f.dws.binary, "\n# tampered\n");
    await f.service.replyTask(A, id, parked.request.revision, "go");
    const after = await f.waitTask(id, ended);
    expect(f.dws.calls().length).toBe(before);
    // Captured dependency verification refuses the call before an operation can be created.
    expect(after.operations).toEqual([]);
    expect(JSON.stringify(await f.service.trace(A, id, { after: 0, limit: 500 }))).toContain("personal_authority_changed");
    expect((await f.account()).runtime).toMatchObject({ ready: false });
    expect(JSON.stringify(after)).not.toContain(MARKER);
  }, 240_000);
});

describe("DWS connect negatives (service only)", () => {
  function lite(mode: [string, string]) {
    const root = tmp("dws-conn-");
    const dws = fakeDws(root);
    dws.mode(mode[0], mode[1]);
    const service = new PersonalToolsService({
      platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null,
      dws: { create: (store) => createDwsProviderRuntime({ platformRoot: root, store, env: dws.env }) },
    });
    cleanups.push(async () => { await service.drain(); service.close(); });
    return { root, service, dws };
  }
  test.each([
    ["renewed code", ["login", "renewed"], "dws_device_code_renewed"],
    ["identity mismatch", ["self", "mismatch"], "dws_identity_mismatch"],
  ] as const)("%s fails the session and leaves no account", async (_name, mode, code) => {
    const t = lite([mode[0], mode[1]]);
    const plugin = (await t.service.plugins().catalog(A)).find(item => item.id === "dws")!;
    await t.service.plugins().setInstalled(A, "dws", { installed: true,
      expectedRevision: plugin.installation.revision, idempotencyKey: randomUUID() });
    const started = await t.service.authorize(A, "dws");
    const failed = await until(() => t.service.authSession(A, started.sessionId), (v) => TERMINAL.has(v.status), "session end");
    expect(failed).toMatchObject({ status: "failed", errorCode: code, step: null });
    const account = (await t.service.accounts(A)).find((a) => a.provider === "dws")!;
    expect(account).toMatchObject({ state: "not_connected", identity: null });
    expect(JSON.stringify(failed)).not.toMatch(/LEAK|token/i);
    // The session turns failed first; the directory goes only after the login process is confirmed closed.
    await until(async () => existsSync(join(t.root, "personal-auth", A, "dws", "generation-1")), (present) => !present, "credential dir removed");
  }, 30_000);
});
