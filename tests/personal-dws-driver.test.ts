import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { listPersonalActions } from "../src/accounts/personal-tools/actions.ts";
import { DelegatedActionBroker } from "../src/accounts/personal-tools/delegated-actions.ts";
import { newDwsSlot } from "../src/accounts/personal-tools/dws-connections.ts";
import { createPersonalParentPort } from "../src/accounts/personal-tools/parent-port.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { DwsAccountLifecycle } from "../src/accounts/personal-tools/dws-auth.ts";
import { DwsInflightRegistry } from "../src/accounts/personal-tools/dws-inflight.ts";
import { boundDwsResult, createDwsActionDriver } from "../src/accounts/personal-tools/dws-driver.ts";
import type { PersonalActionDriver, PersonalExecutionEvent } from "../src/accounts/personal-tools/action-driver.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const identity = { subjectId: "user1", organizationId: "corp1", displayName: "Lin" };
const SEARCH = { actionId: "dws.doc.search", arguments: { query: "quarterly plan", limit: 5 } } as const;
const FETCH = { actionId: "dws.doc.fetch", arguments: { node: "node_abc1" } } as const;
const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Review plan" } } as const;
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const runtimes: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});

/** FAKE DWS. Mode comes from the `mode` file next to it; every call's argv is appended to argv.log. */
function fakeScript(dir: string): string {
  return `#!/bin/sh
D="${dir}"
printf '%s\\n' "$HOME" >> "$D/homes.log"
printf '%s\\n' "$*" >> "$D/argv.log"
case " $* " in *" --profile "*) ;; *) echo "no profile" >&2; exit 7 ;; esac
MODE=$(cat "$D/mode" 2>/dev/null || echo ok)
case "$MODE" in
  fail) echo "boom" >&2; exit 3 ;;
  garbage) echo "this is not json" ;;
  expired) echo "Error: not logged in, token expired. Run dws auth login" >&2; exit 1 ;;
  refresh) echo $$ > "$D/parent.pid"; trap '' TERM; sleep 1; mkdir -p "$DWS_CONFIG_DIR"; echo tok > "$DWS_CONFIG_DIR/token"; ls -ld "$DWS_CONFIG_DIR" > "$D/after.txt" 2>&1; echo '{"success":true,"result":[]}'; exit 0 ;;
  tricky) echo '{"success":false,"error":"reminder not set","result":{"taskId":"t-401"}}' ;;
  stdout401) echo 'Unauthorized 401: task t-401 unauthorized' ; exit 1 ;;
  authcode) echo '{"success":false,"error_code":"TOKEN_EXPIRED","error":"x"}' ;;
  slow) echo $$ > "$D/parent.pid"; sleep 30 & echo $! > "$D/child.pid"; wait ;;
  big) printf '{"success":true,"result":"'; head -c 200000 /dev/zero | tr '\\0' a; printf '"}' ;;
  token) echo '{"success":true,"result":{"title":"x","access_token":"SECRET1","nested":{"Cookie":"c","ok":1}},"clientSecret":"S2"}' ;;
  logical) echo '{"success":false,"error":"nope"}' ;;
esac
case "$MODE" in ok) ;; *) exit 0 ;; esac
case "$1 $2" in
  "--profile "*) shift 2 ;;
esac
case "$1 $2" in
  "doc +search") echo '{"success":true,"result":[{"title":"Plan","nodeId":"n1"}]}' ;;
  "doc +fetch") echo '{"success":true,"result":{"content":"hello"}}' ;;
  "todo +remind") echo '{"success":true,"result":{"taskId":"t-1"}}' ;;
  *) echo "unexpected" >&2; exit 9 ;;
esac
`;
}
function fixture(options: { configured?: boolean; lifetimeMs?: { read?: number; write?: number } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-dws-driver-"))); roots.push(root);
  const fake = join(root, "fake"); mkdirSync(fake, { mode: 0o755 });
  const binary = join(fake, "dws"); writeFileSync(binary, fakeScript(fake)); chmodSync(binary, 0o755);
  const sha = createHash("sha256").update(fakeScript(fake)).digest("hex");
  const env: Record<string, string> = options.configured === false ? {} : { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha };
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
  bootstrapBuiltinPlugins(store, { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha });
  store.installations().setInstalled(USER, "dws", { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
  // Connected DWS account at generation G with an identity, and its credential directory.
  const claim = store.claimProvider(USER, "dws", "auth");
  const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt);
  store.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
  store.releaseClaim(claim);
  const generation = candidate.generation;
  createPersonalCredentialDirs(root).ensureGenerationDir(USER, "dws", generation);
  const runtime = createDwsProviderRuntime({ platformRoot: root, store, env }); runtimes.push(runtime);
  const inflight = new DwsInflightRegistry();
  const driver = createDwsActionDriver({ store, runtime, inflight, ...(options.lifetimeMs ? { lifetimeMs: options.lifetimeMs } : {}) });
  // Request + bound runtime.
  const request = store.admitRequest(USER, { source: { provider: "web", connectionScope: "web", conversationId: "c", messageId: randomUUID() },
    agent: { ownerAccountId: USER, agentId: "agent", revision: 1 }, input: "do work",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map((a) => a.actionId) }, idempotencyKey: randomUUID() });
  const rc = store.reserveRuntimeStart(USER, request.requestId, store.readRequest(USER, request.requestId).revision);
  const connection = {};
  store.startReservedRuntime(rc, randomUUID);
  store.bindReservedRuntime(rc, connection, { runtimeRunId: "rt-a", executionRunId: "ex-a" });
  const assignment = store.assertRuntimeConnection(rc, connection).assignment;
  const mode = (value: string) => writeFileSync(join(fake, "mode"), value);
  const argvLog = () => (existsSync(join(fake, "argv.log")) ? readFileSync(join(fake, "argv.log"), "utf8").split("\n").filter(Boolean) : []);
  const db = () => new Database(join(root, "control", "personal-tools.sqlite"), { readonly: true });
  const open = () => {
    const d = db();
    try {
      return {
        intents: (d.query("SELECT count(*) AS n FROM personal_process_intents WHERE closed_at IS NULL").get() as { n: number }).n,
        claims: (d.query("SELECT count(*) AS n FROM personal_provider_claims WHERE released_at IS NULL").get() as { n: number }).n,
      };
    } finally { d.close(); }
  };
  let seq = 0;
  const register = (action: { actionId: string; arguments: Record<string, unknown> }) =>
    store.registerOperation(USER, request.requestId, assignment, { callId: `call-${++seq}`, actionId: action.actionId as never, arguments: action.arguments });
  const approve = (operationId: string) => {
    const approval = store.createApproval(USER, request.requestId, operationId, assignment);
    store.approve(USER, request.requestId, approval.approvalId, approval.revision);
    return approval.approvalId;
  };
  const run = async (action: { actionId: string; arguments: Record<string, unknown> }, extra: { signal?: AbortSignal; skipApproval?: boolean; drv?: PersonalActionDriver } = {}) => {
    const operation = register(action);
    if (operation.approvalClass === "caller_exact" && !extra.skipApproval) approve(operation.operationId);
    const authoritative = store.authoritativeOperation(USER, request.requestId, operation.operationId);
    const events: PersonalExecutionEvent[] = [];
    for await (const event of (extra.drv ?? driver).execute({ userId: USER, requestId: request.requestId, operation: authoritative,
      action: action as never, signal: extra.signal ?? new AbortController().signal })) events.push(event);
    return { events, operation };
  };
  return { root, fake, store, runtime, driver, inflight, generation, request, assignment, mode, argvLog, open, run, register, approve };
}
const terminal = (events: PersonalExecutionEvent[]) => events[events.length - 1]!;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean, label: string, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error("timeout: " + label); await Bun.sleep(25); }
}

describe("DWS action driver: reads", () => {
  test("search is completed with a bounded result, --profile from the identity, never --yes", async () => {
    const f = fixture();
    const { events } = await f.run(SEARCH);
    expect(terminal(events)).toEqual({ kind: "completed", payload: { result: { success: true, result: [{ title: "Plan", nodeId: "n1" }] } } });
    const argv = f.argvLog();
    expect(argv).toHaveLength(1);
    expect(argv[0]).toBe("--profile corp1:user1 doc +search --query=quarterly plan --limit 5 -f json");
    expect(argv[0]).not.toContain("--yes");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("fetch works", async () => {
    const f = fixture();
    const { events } = await f.run(FETCH);
    expect(terminal(events)).toEqual({ kind: "completed", payload: { result: { success: true, result: { content: "hello" } } } });
    expect(f.argvLog()[0]).toBe("--profile corp1:user1 doc +fetch --node=node_abc1 -f json");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("an oversized result is bounded to 64 KiB and marked truncated", async () => {
    const f = fixture(); f.mode("big");
    const { events } = await f.run(FETCH);
    const done = terminal(events) as { kind: string; payload: { result: unknown; truncated?: boolean } };
    expect(done.kind).toBe("completed");
    expect(done.payload.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(done.payload.result))).toBeLessThanOrEqual(64 * 1024);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("credential-looking keys are stripped at any depth", async () => {
    const f = fixture(); f.mode("token");
    const { events } = await f.run(SEARCH);
    expect(terminal(events)).toEqual({ kind: "completed", payload: { result: { success: true, result: { title: "x", nested: { ok: 1 } } } } });
    expect(JSON.stringify(events)).not.toMatch(/SECRET|access_token|Cookie|clientSecret/i);
  });
  test("bound: depth is capped at 8 and non-objects are refused", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < 12; i++) deep = { k: deep };
    const bounded = boundDwsResult({ a: deep })!;
    let depth = 0; let cursor: unknown = bounded.result;
    while (cursor && typeof cursor === "object") { cursor = (cursor as Record<string, unknown>)[Object.keys(cursor as object)[0]!]; depth += 1; }
    expect(depth).toBeLessThanOrEqual(9);
    expect(bounded.truncated).toBe(true);
    expect(boundDwsResult("text")).toBeNull();
    expect(boundDwsResult(null)).toBeNull();
  });
  test("garbage output is dws_output_unparsed", async () => {
    const f = fixture(); f.mode("garbage");
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_output_unparsed" } });
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("an expired login is dws_auth_expired", async () => {
    const f = fixture(); f.mode("expired");
    const done = terminal((await f.run(SEARCH)).events);
    expect(done).toEqual({ kind: "failed", payload: { error_code: "dws_auth_expired" } });
    expect(JSON.stringify(done)).not.toContain("token");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("a failing exit is dws_exec_failed without provider text", async () => {
    const f = fixture(); f.mode("fail");
    const done = terminal((await f.run(SEARCH)).events);
    expect(done).toEqual({ kind: "failed", payload: { error_code: "dws_exec_failed" } });
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("a logical failure reported as success:false is dws_exec_failed", async () => {
    const f = fixture(); f.mode("logical");
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_exec_failed" } });
  });
  test("exceeding the lifetime is dws_timeout and the process is reaped", async () => {
    const f = fixture({ lifetimeMs: { read: 700 } }); f.mode("slow");
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_timeout" } });
    const child = Number(readFileSync(join(f.fake, "child.pid"), "utf8"));
    await until(() => !alive(child), "child reaped");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("abort mid-read is cancelled after confirmed closure; nothing is left running", async () => {
    const f = fixture(); f.mode("slow");
    const controller = new AbortController();
    const running = f.run(SEARCH, { signal: controller.signal });
    await until(() => existsSync(join(f.fake, "child.pid")), "child started");
    controller.abort();
    const { events } = await running;
    expect(terminal(events)).toEqual({ kind: "cancelled", payload: {} });
    const parent = Number(readFileSync(join(f.fake, "parent.pid"), "utf8"));
    const child = Number(readFileSync(join(f.fake, "child.pid"), "utf8"));
    await until(() => !alive(parent) && !alive(child), "process group reaped");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
});

describe("DWS action driver: writes", () => {
  test("a write without an approved approval is refused before spawn and before release", async () => {
    const f = fixture();
    const { events, operation } = await f.run(WRITE, { skipApproval: true });
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "dws_approval_required" } }]);
    expect(f.argvLog()).toEqual([]);
    expect(f.store.readOperation(USER, f.request.requestId, operation.operationId).releasedAt).toBeNull();
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("an approved write consumes the approval, adds --yes and completes with the receipt", async () => {
    const f = fixture();
    const { events, operation } = await f.run(WRITE);
    expect(terminal(events)).toEqual({ kind: "completed", payload: { result: { success: true, result: { taskId: "t-1" } } } });
    expect(f.argvLog()).toEqual(["--profile corp1:user1 todo +remind --task=Review plan -f json --yes"]);
    expect(f.store.readOperation(USER, f.request.requestId, operation.operationId).releasedAt).not.toBeNull();
    expect(f.store.approvalForOperation(USER, f.request.requestId, operation.operationId)!.state).toBe("consumed");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("an already released operation is refused: never a second release or a second spawn", async () => {
    const f = fixture();
    const { operation } = await f.run(WRITE);
    const authoritative = f.store.authoritativeOperation(USER, f.request.requestId, operation.operationId);
    const events: PersonalExecutionEvent[] = [];
    for await (const event of f.driver.execute({ userId: USER, requestId: f.request.requestId, operation: authoritative, action: WRITE as never,
      signal: new AbortController().signal })) events.push(event);
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "personal_operation_released" } }]);
    expect(f.argvLog()).toHaveLength(1);
  });
  test("abort mid-write is unknown_outcome (the effect may have happened)", async () => {
    const f = fixture(); f.mode("slow");
    const controller = new AbortController();
    const running = f.run(WRITE, { signal: controller.signal });
    await until(() => existsSync(join(f.fake, "child.pid")), "child started");
    controller.abort();
    const { events } = await running;
    expect(terminal(events).kind).toBe("unknown_outcome");
    const child = Number(readFileSync(join(f.fake, "child.pid"), "utf8"));
    await until(() => !alive(child), "child reaped");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("a failing write exit is unknown_outcome, garbage after exit 0 too, but an expired login is a pre-flight failure", async () => {
    const f = fixture();
    f.mode("fail");
    expect(terminal((await f.run(WRITE)).events)).toEqual({ kind: "unknown_outcome", payload: { error_code: "dws_exec_failed" } });
    f.mode("garbage");
    expect(terminal((await f.run(WRITE)).events)).toEqual({ kind: "unknown_outcome", payload: { error_code: "dws_output_unparsed" } });
    f.mode("expired");
    expect(terminal((await f.run(WRITE)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_auth_expired" } });
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
});

describe("DWS action driver: auth classification", () => {
  test("a write whose JSON merely mentions 401 is unknown_outcome, never failed", async () => {
    const f = fixture(); f.mode("tricky");
    expect(terminal((await f.run(WRITE)).events)).toEqual({ kind: "unknown_outcome", payload: { error_code: "dws_exec_failed" } });
  });
  test("a write with non-zero exit and 401 text only on stdout is unknown_outcome", async () => {
    const f = fixture(); f.mode("stdout401");
    expect(terminal((await f.run(WRITE)).events)).toEqual({ kind: "unknown_outcome", payload: { error_code: "dws_exec_failed" } });
  });
  test("reads ignore stdout text and free text in JSON, but honour a structured auth code", async () => {
    const f = fixture();
    f.mode("tricky");
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_exec_failed" } });
    f.mode("stdout401");
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_exec_failed" } });
    f.mode("authcode");
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_auth_expired" } });
    f.mode("authcode");
    expect(terminal((await f.run(WRITE)).events)).toEqual({ kind: "unknown_outcome", payload: { error_code: "dws_exec_failed" } });
  });
});

describe("DWS revoke versus in-flight operations", () => {
  const gdirOf = (f: ReturnType<typeof fixture>) => join(f.root, "personal-auth", USER, "dws", `generation-${f.generation}`);
  const account = (f: ReturnType<typeof fixture>) => f.store.accounts(USER).find((a) => a.provider === "dws")!;

  test("revoke aborts and awaits the running operation, removes every credential, and a later authorize works", async () => {
    const f = fixture(); f.mode("refresh");
    const life = new DwsAccountLifecycle({ store: f.store, runtime: f.runtime, inflight: f.inflight });
    const running = f.run(SEARCH);
    await until(() => existsSync(join(f.fake, "parent.pid")), "process started");
    const pid = Number(readFileSync(join(f.fake, "parent.pid"), "utf8"));
    const view = await life.revoke(USER);
    expect(view.state).toBe("not_connected");
    expect(alive(pid)).toBe(false); // revoke only returned after confirmed closure
    await running;
    expect(existsSync(gdirOf(f))).toBe(false);
    expect(existsSync(join(f.root, "personal-auth", USER, "dws"))).toBe(false);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
    // The account is usable again.
    f.mode("ok");
    const session = await life.authorize(USER);
    expect(session.provider).toBe("dws");
    await life.drain();
  }, 20000);

  test("a late token write with loose modes is removed, and authorize/check refuse with CONFLICT while revoking", async () => {
    const f = fixture();
    const life = new DwsAccountLifecycle({ store: f.store, runtime: f.runtime, inflight: f.inflight });
    // Simulate the observed damage: a DWS that recreated its config with 0755 and left a token.
    chmodSync(join(gdirOf(f), "config"), 0o755);
    writeFileSync(join(gdirOf(f), "config", "token"), "tok", { mode: 0o644 });
    // A claim that is still held (closure unconfirmed) keeps the credentials and the revoking state.
    const claim = f.store.claimProvider(USER, "dws", "health");
    f.store.beginRevoke(USER, "dws");
    await expect(life.authorize(USER)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(life.check(USER)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(life.revoke(USER)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(existsSync(join(gdirOf(f), "config", "token"))).toBe(true);
    expect(account(f).state).toBe("revoking");
    // Closure is later confirmed: the retry removes the loose tree and finishes.
    f.store.releaseClaim(claim);
    expect((await life.revoke(USER)).state).toBe("not_connected");
    expect(existsSync(gdirOf(f))).toBe(false);
  });
});

describe("DWS action driver: refusals", () => {
  test("a missing generation directory is dws_credentials_missing and burns nothing", async () => {
    const f = fixture();
    createPersonalCredentialDirs(f.root).removeGenerationDir(USER, "dws", f.generation);
    const { events, operation } = await f.run(SEARCH);
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "dws_credentials_missing" } }]);
    expect(f.argvLog()).toEqual([]);
    expect(f.store.readOperation(USER, f.request.requestId, operation.operationId).releasedAt).toBeNull();
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("only the generation pinned by the operation is used", async () => {
    const f = fixture();
    // A different generation's directory exists but the pinned one is gone.
    createPersonalCredentialDirs(f.root).ensureGenerationDir(USER, "dws", f.generation + 5);
    createPersonalCredentialDirs(f.root).removeGenerationDir(USER, "dws", f.generation);
    expect(terminal((await f.run(SEARCH)).events)).toEqual({ kind: "failed", payload: { error_code: "dws_credentials_missing" } });
    expect(f.argvLog()).toEqual([]);
  });
  test("runtime not ready (binary unconfigured) is a safe failure with no spawn", async () => {
    const f = fixture({ configured: false });
    const { events, operation } = await f.run(SEARCH);
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "dws_not_ready" } }]);
    expect(f.argvLog()).toEqual([]);
    expect(f.store.readOperation(USER, f.request.requestId, operation.operationId).releasedAt).toBeNull();
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("a non-DWS action is personal_provider_unavailable", async () => {
    const f = fixture();
    const events: PersonalExecutionEvent[] = [];
    const operation = f.store.authoritativeOperation(USER, f.request.requestId, f.register(SEARCH).operationId);
    for await (const event of f.driver.execute({ userId: USER, requestId: f.request.requestId, operation,
      action: { actionId: "a1.workitem.get", arguments: { id: "WI-1" } } as never, signal: new AbortController().signal })) events.push(event);
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "personal_provider_unavailable" } }]);
    expect(f.argvLog()).toEqual([]);
  });
  test("a busy provider slot is dws_busy and does not touch the operation", async () => {
    const f = fixture();
    const held = f.store.claimProvider(USER, "dws", "health");
    const { events, operation } = await f.run(SEARCH);
    expect(events).toEqual([{ kind: "failed", payload: { error_code: "dws_busy" } }]);
    expect(f.store.readOperation(USER, f.request.requestId, operation.operationId).releasedAt).toBeNull();
    f.store.releaseClaim(held);
  });
});

describe("DWS action driver through the parent port", () => {
  test("pre, post, post, execute for a read ends completed with no open intent", async () => {
    const f = fixture();
    const parent = createPersonalParentPort({ store: f.store, driver: f.driver });
    const { admissionRef } = parent.runs.register({ userId: USER, requestId: f.request.requestId, assignment: f.assignment });
    const binding = { admissionRef };
    const signal = new AbortController().signal;
    const ctx = { runtimeRunId: "rt-a", executionRunId: "ex-a", callId: "e2e-1", deadlineAt: null, signal };
    expect((await parent.port.authorize(binding, ctx, SEARCH as never, "pre")).status).toBe("allow");
    expect((await parent.port.authorize(binding, ctx, SEARCH as never, "post")).status).toBe("allow");
    expect((await parent.port.authorize(binding, ctx, SEARCH as never, "post")).status).toBe("allow");
    const events: PersonalExecutionEvent[] = [];
    for await (const event of parent.port.execute(binding, { ...ctx, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0 } as never, SEARCH as never)) events.push(event);
    expect(terminal(events)).toEqual({ kind: "completed", payload: { result: { success: true, result: [{ title: "Plan", nodeId: "n1" }] } } });
    expect(f.argvLog()).toHaveLength(1);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
  test("an approved write through the port releases exactly once (no double release) and spawns with --yes", async () => {
    const f = fixture();
    const parent = createPersonalParentPort({ store: f.store, driver: f.driver });
    const { admissionRef } = parent.runs.register({ userId: USER, requestId: f.request.requestId, assignment: f.assignment });
    const binding = { admissionRef };
    const signal = new AbortController().signal;
    const ctx = { runtimeRunId: "rt-a", executionRunId: "ex-a", callId: "e2e-2", deadlineAt: null, signal };
    const pre = parent.port.authorize(binding, ctx, WRITE as never, "pre");
    // The decision is held for the owner's approval; approve it from the browser side.
    let approvalId: string | null = null;
    await until(() => { const ops = f.store.listApprovals(USER, f.request.requestId, 10); approvalId = ops[0]?.approvalId ?? null; return approvalId !== null; }, "approval created");
    const view = f.store.listApprovals(USER, f.request.requestId, 10)[0]!;
    f.store.approve(USER, f.request.requestId, view.approvalId, view.revision);
    parent.waiters.wake(f.request.requestId);
    expect((await pre).status).toBe("allow");
    expect((await parent.port.authorize(binding, ctx, WRITE as never, "post")).status).toBe("allow");
    const events: PersonalExecutionEvent[] = [];
    for await (const event of parent.port.execute(binding, { ...ctx, attemptId: "a", leaseGeneration: 1, cancellationRevision: 0 } as never, WRITE as never)) events.push(event);
    expect(terminal(events).kind).toBe("completed");
    expect(f.argvLog()).toEqual(["--profile corp1:user1 todo +remind --task=Review plan -f json --yes"]);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
});

test("delegated DWS wrappers pin reads and exact write approvals to their twin's profile", async () => {
  const f = fixture(), slot = newDwsSlot(), attempt = randomUUID();
  const token = f.store.claimProvider(USER, slot, "auth");
  const {generation} = f.store.beginCandidate(token, attempt);
  const principal = {...identity, organizationId: "corp2"};
  f.store.activateCandidate(token, attempt, generation, principal, [{id:"dws",ready:true,reason:null}]);
  f.store.releaseClaim(token);
  const dirs = createPersonalCredentialDirs(f.root).ensureGenerationDir(USER,slot,generation);
  const parent = createPersonalParentPort({store:f.store,driver:f.driver});
  const broker = new DelegatedActionBroker({store:f.store,port:parent.port,runs:parent.runs});
  const sender = {requestId:randomUUID(),agent:f.request.agent,correlationId:"test",requester:{kind:"twin_member"},
    source:{...f.request.source,provider:"digital_twin" as const,digitalTwin:{identity:{ownerAccountId:USER,subjectId:identity.subjectId,organizationId:"corp2",generation},
      configRevision:1,groupId:"group",groupRevision:1,replyMode:"approval" as const,agentId:"agent",scopeFingerprint:"share"}}};
  const input = {sender,layer:{installationId:"group",hostAccountId:USER,sourceAccountId:USER,plugins:new Set(["dws"])}};
  const scope = await broker.commandScope(input), id = scope.requestId;
  const run = async (action: typeof SEARCH | typeof WRITE, confirmedWrite=false) => {
    const ctx = {runtimeRunId:"sender",executionRunId:"sender-run",callId:randomUUID(),attemptId:"test",leaseGeneration:1,
      cancellationRevision:0,deadlineAt:null,signal:new AbortController().signal};
    const events = [];
    for await (const event of broker.execute({...input,ctx,action:action as never,confirmedWrite})) events.push(event);
    return events.at(-1);
  };
  try {
    const pin=f.store.readRequest(USER,id).accountPins.find(p=>p.provider===slot);
    expect(pin).toMatchObject({generation,identity:principal});
    expect(f.store.snapshots().get(id)!.entries.find(e=>e.ref.pluginId==="dws")!.accountGeneration).toBe(generation);
    expect(await run(SEARCH)).toMatchObject({kind:"completed"});
    expect(await run(WRITE)).toEqual({kind:"failed",payload:{error_code:"personal_approval_rejected"}});
    expect(f.argvLog()).toHaveLength(1);
    expect((await run(WRITE,true))?.kind).toBe("completed");
    expect(f.store.listApprovals(USER,id,10)[0]).toMatchObject({state:"consumed",provider:slot,bindingGeneration:generation});
    expect(f.argvLog()).toEqual(["--profile corp2:user1 doc +search --query=quarterly plan --limit 5 -f json",
      "--profile corp2:user1 todo +remind --task=Review plan -f json --yes"]);
    expect(readFileSync(join(f.fake,"homes.log"),"utf8").trim().split("\n")).toEqual([dirs.home,dirs.home]);

    const {assignment}=f.store.assertRuntimeConnection(scope.runScope.runtimeClaim,scope.runScope.connection);
    const pending=f.store.registerOperation(USER,id,assignment,{...WRITE,callId:randomUUID()});
    const approval=f.store.createApproval(USER,id,pending.operationId,assignment);
    const a=f.store.claimProvider(USER,"dws","operation");
    // Another connected DWS account may not arm this operation, even after approval.
    f.store.approve(USER,id,approval.approvalId,approval.revision);
    try { expect(()=>f.store.armOperation(a,id,pending.operationId,assignment,pending.revision,approval.approvalId)).toThrow(); }
    finally { f.store.releaseClaim(a); }
    // A's revoke clears only A's approvals. Its new login cannot replace B's frozen approval or B's pin.
    const oldA=f.store.beginRevoke(USER,"dws");f.store.finishRevoke(USER,"dws",oldA.generation);
    expect(f.store.approvalForOperation(USER,id,pending.operationId)?.state).toBe("approved");
    const newA=f.store.claimProvider(USER,"dws","auth"), login=randomUUID(), refreshed=f.store.beginCandidate(newA,login);
    f.store.activateCandidate(newA,login,refreshed.generation,identity,[{id:"dws",ready:true,reason:null}]);
    f.store.releaseClaim(newA);
    expect(f.store.assertOperationActive(USER,id,pending.operationId,assignment).provider).toBe(slot);
    const next=f.store.registerOperation(USER,id,assignment,{...WRITE,callId:randomUUID()});
    const held=f.store.createApproval(USER,id,next.operationId,assignment);
    const revoke=f.store.beginRevoke(USER,slot);f.store.finishRevoke(USER,slot,revoke.generation);
    expect(f.store.accounts(USER).find(a=>a.provider==="dws")?.state).toBe("connected");
    expect(()=>f.store.approve(USER,id,held.approvalId,held.revision)).toThrow();
    expect(()=>f.store.assertOperationActive(USER,id,pending.operationId,assignment)).toThrow();
    const after=[];
    for await(const event of f.driver.execute({userId:USER,requestId:id,operation:f.store.authoritativeOperation(USER,id,pending.operationId),
      action:WRITE as never,signal:new AbortController().signal})) after.push(event);
    expect(after).toEqual([{kind:"failed",payload:{error_code:"dws_account_changed"}}]);
    expect((await run(SEARCH))?.kind).toBe("failed");
    expect(f.argvLog()).toHaveLength(2);
  } finally {broker.end(sender.requestId);}
});
