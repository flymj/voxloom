// V4: owner-supplied secret fields through the chat port (model origin, search/invoke) and the app door, at the service level, against the
// real provisions core in a temp data dir. The canary key must appear nowhere observable.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { CHANGE_DECIDED_MESSAGES } from "../src/accounts/personal-tools/self-protocol.ts";
import { ok, type ControlPrincipal } from "../src/control/catalog.ts";
import type { PlatformPort } from "../src/control/operator-tools.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, writeProvisionsRoot } from "../src/config/provisions.ts";
import { addSharedProviderRoot } from "../src/config/provision-mutations.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const CANARY = "sk-live-CANARY-owner-fields-91c4e7d2a8b35f60";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const caller = (operator: boolean): ControlPrincipal => ({ userId: A, displayName: "a", preset: "management", ...(operator ? { operator: true as const } : {}) });
const args = { providerId: "openai", label: "OpenAI", baseUrl: "https://api.example.test/v1", models: ["gpt-4o", "gpt-4o-mini"] };

function fixture(options: { operator?: boolean; echoKey?: boolean } = {}) {
  const operator = options.operator ?? true;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-owner-fields-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const seen = { executed: [] as Array<Record<string, unknown>>, applyCalls: 0 };
  const platform = {
    defaultModel: () => readProvisionsRoot(root).defaultModel,
    modelProvider: (id: string) => { const found = readProvisionsRoot(root).providers.find(p => p.providerId === id); return found === undefined ? null : { label: found.label, models: found.models }; },
    addModelProvider: async (input: Parameters<PlatformPort["addModelProvider"]>[0]) => {
      seen.applyCalls += 1;
      // What an executor that echoes its input in an error would leak.
      if (options.echoKey) throw new Error(`upstream rejected key ${input.apiKey}`);
      const added = await addSharedProviderRoot(root, input);
      return added.ok ? { ok: true as const, created: added.created, defaultModel: added.defaultModel, defaultModelSet: added.defaultModelSet, restartRequired: false } : added;
    },
  };
  const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (a) => { held.self = a.self ?? null; held.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    updateAgent: async () => ({ status: 500, body: { code: "internal_error" } }), restoreAgent: async () => ({ status: 500, body: { code: "internal_error" } }),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  service.setAdmin({
    tenant: { async invoke() { return ok({}); } }, isOperator: () => operator,
    context: principal => ({ principal, service, models: () => [{ id: "m" }], agents: { list: () => [], get: () => null }, ownedAgents: () => [],
      ...(principal.operator === true ? { platform: platform as unknown as PlatformPort } : {}) }) as never,
  });
  const start = async () => {
    const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
    await until(() => held.admin !== null && held.self !== null);
    return { id, admin: held.admin! };
  };
  const stored = () => { const all = readProvisionsRoot(root); return { ...all, providers: all.providers.filter(p => p.providerId !== "fixture") }; };
  return { service, root, start, stored, seen };
}
const everything = async (f: ReturnType<typeof fixture>, id: string, extra: unknown[] = []): Promise<string> => {
  const view = await f.service.task(A, id);
  const page = f.service.taskEventsPage(A, id, 0, 500);
  const trace = await f.service.trace(A, id, { after: 0, limit: 500 });
  return JSON.stringify([view, page, trace, f.service.changes(A), f.service.changesOfRun(A, id), ...extra]);
};

describe("model door: search, invoke and a secret field", () => {
  test("invoke add_model_provider is always pending with fields; the model gets fixed text; nothing is written", async () => {
    const f = fixture();
    const run = await f.start();
    // The call waits for the owner: while it waits the Change is pending with its secret field and nothing has been written.
    const call = run.admin.invoke("invoke", { tool: "add_model_provider", args }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [change] = f.service.changesOfRun(A, run.id);
    expect(change).toMatchObject({ origin: "model", tool: "voxloom_operator.add_model_provider", tier: "confirm", state: "pending", fields: [{ name: "apiKey", secret: true }] });
    expect(f.stored().providers).toEqual([]);
    expect(f.seen.applyCalls).toBe(0);
    // The owner refuses: the parked call resumes with the host's own fixed text, carrying no approval handle.
    await f.service.decideChange(A, change!.changeId, "reject");
    const answer = await call;
    expect(answer).toMatchObject({ ok: true, payload: { status: "rejected", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.rejected } });
    expect(JSON.stringify(answer)).not.toContain(change!.changeId);
    expect(JSON.stringify(answer)).not.toContain(change!.digest);
    expect(f.stored().providers).toEqual([]);
    expect(f.seen.applyCalls).toBe(0);
  });

  test("a model that supplies the key is refused, however it names it, with nothing held", async () => {
    const f = fixture();
    const run = await f.start();
    for (const call of [{ tool: "add_model_provider", args: { ...args, apiKey: CANARY } }, { tool: "add_model_provider", args: { ...args, api_key: "x" } },
      { tool: "add_model_provider", args: { ...args, label: CANARY } }]) {
      const out = await run.admin.invoke("invoke", call, ctx());
      expect(out).toMatchObject({ ok: false, code: "secret_detected" });
      expect(JSON.stringify(out)).not.toContain(CANARY);
    }
    expect(f.service.changesOfRun(A, run.id)).toEqual([]);
    expect(f.seen.applyCalls).toBe(0);
  });

  test("a bad argument, an unknown tool and a non-operator are refused before anything is held", async () => {
    const f = fixture();
    const run = await f.start();
    expect(await run.admin.invoke("invoke", { tool: "add_model_provider", args: { ...args, baseUrl: "ftp://x" } }, ctx())).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await run.admin.invoke("invoke", { tool: "add_model_provider", args: { providerId: "x" } }, ctx())).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await run.admin.invoke("invoke", { tool: "nope", args: {} }, ctx())).toMatchObject({ ok: false, code: "unknown_tool" });
    expect(await run.admin.invoke("invoke", { tool: "invoke", args: {} }, ctx())).toMatchObject({ ok: false, code: "unknown_tool" });
    expect(await run.admin.invoke("invoke", { tool: "submit_task", args: {} }, ctx())).toMatchObject({ ok: false, code: "unknown_tool" });
    expect(f.service.changesOfRun(A, run.id)).toEqual([]);
    const plain = fixture({ operator: false });
    const other = await plain.start();
    const direct = await other.admin.invoke("set_default_model", {}, ctx());
    expect(direct).toMatchObject({ ok: false, code: "operator_required" });
    expect(await other.admin.invoke("invoke", { tool: "set_default_model", args: {} }, ctx())).toEqual(direct);
    expect(await other.admin.invoke("invoke", { tool: "add_model_provider", args }, ctx())).toMatchObject({ ok: false, code: "operator_required" });
    expect((await other.admin.invoke("search", { query: "model provider" }, ctx()) as unknown as { payload: { tools: Array<{ name: string }> } }).payload.tools.map(t => t.name)).not.toContain("add_model_provider");
  });

  test("invoke equals the first-class call: direct, confirm tier and refused", async () => {
    const f = fixture();
    const run = await f.start();
    const direct = await run.admin.invoke("list_models", {}, ctx());
    expect(direct).toMatchObject({ ok: true });
    expect(await run.admin.invoke("invoke", { tool: "list_models" }, ctx())).toEqual(direct);
    // The confirm tier holds both doors until the owner answers; neither is applied in the meantime.
    const confirmDirect = run.admin.invoke("forget_memory", { candidateId: "m1", expectedRevision: 2 }, ctx());
    const confirmInvoked = run.admin.invoke("invoke", { tool: "forget_memory", args: { candidateId: "m2", expectedRevision: 2 } }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 2);
    expect(f.service.changesOfRun(A, run.id)).toMatchObject([{ state: "pending" }, { state: "pending" }]);
    for (const change of f.service.changesOfRun(A, run.id)) await f.service.decideChange(A, change.changeId, "reject");
    const decided = await confirmDirect;
    expect(decided).toMatchObject({ ok: true, payload: { status: "rejected", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.rejected } });
    expect(await confirmInvoked).toEqual(decided);
    // limits became a chat key (426dd922), so refuse a field the chat surface still leaves to its own tool.
    const refusedDirect = await run.admin.invoke("update_agent", { ref: `${A}/x`, expectedRevision: 1, skills: [] }, ctx());
    expect(refusedDirect).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await run.admin.invoke("invoke", { tool: "update_agent", args: { ref: `${A}/x`, expectedRevision: 1, skills: [] } }, ctx())).toEqual(refusedDirect);
  });

  test("search answers through the port with the callable tools", async () => {
    const f = fixture();
    const run = await f.start();
    const out = await run.admin.invoke("search", { query: "model provider" }, ctx()) as { ok: true; payload: { tools: Array<{ name: string; inputSchema: { properties: object } }> } };
    expect(out.payload.tools[0]!.name).toBe("add_model_provider");
    expect(Object.keys(out.payload.tools[0]!.inputSchema.properties)).not.toContain("apiKey");
    expect(await run.admin.invoke("search", { area: "bogus" }, ctx())).toMatchObject({ ok: false, code: "invalid_arguments" });
  });
});

describe("deciding a Change with fields", () => {
  /** Proposes the Change and leaves the model's call parked on it; every test settles that call before it ends. */
  const propose = async (f: ReturnType<typeof fixture>) => {
    const run = await f.start();
    const call = run.admin.invoke("invoke", { tool: "add_model_provider", args }, ctx());
    await until(() => f.service.changesOfRun(A, run.id).length === 1);
    const [change] = f.service.changesOfRun(A, run.id);
    return { run, change: change!, call };
  };

  test("no other door approves it: run approval, chat reply code, and approve without or with wrong fields", async () => {
    const f = fixture();
    const { run, change, call } = await propose(f);
    const approval = (await f.service.task(A, run.id)).selfApprovals![0]!;
    await expect(f.service.decideApproval(A, run.id, approval.approvalId, approval.revision, "approve")).rejects.toMatchObject({ code: "fields_required" });
    await expect(f.service.decideChange(A, change.changeId, "approve")).rejects.toMatchObject({ code: "fields_required" });
    await expect(f.service.decideChange(A, change.changeId, "approve", {})).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.decideChange(A, change.changeId, "approve", { apiKey: CANARY, other: "x" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.decideChange(A, change.changeId, "approve", { apiKey: 5 as never })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.service.decideChange(A, change.changeId, "reject", { apiKey: CANARY })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(f.service.change(A, change.changeId)).toMatchObject({ state: "pending" });
    expect(f.stored().providers).toEqual([]);
    expect(f.seen.applyCalls).toBe(0);
    expect(await f.service.decideSelfConfirmation(A, run.id, "000000", "approve")).toBe("unknown");
    // Only the app door decides it: a plain rejection ends the wait and the model's call resumes with it.
    await f.service.decideChange(A, change.changeId, "reject");
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected" } });
    expect(f.stored().providers).toEqual([]);
    expect(f.seen.applyCalls).toBe(0);
  });

  test("a reply code cannot approve it either: needs_app, and the Change stays pending", async () => {
    const f = fixture();
    const { run, change, call } = await propose(f);
    const outcome = await f.service.channelTaskOutcome(A, run.id);
    expect(outcome.selfConfirmation).toMatchObject({ needsFields: true });
    expect(await f.service.decideSelfConfirmation(A, run.id, outcome.selfConfirmation!.code, "approve")).toBe("needs_app");
    expect(f.service.change(A, change.changeId)).toMatchObject({ state: "pending" });
    expect(f.seen.applyCalls).toBe(0);
    await f.service.decideChange(A, change.changeId, "reject");
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected" } });
    expect(f.seen.applyCalls).toBe(0);
  });

  test("reject needs no fields and writes nothing", async () => {
    const f = fixture();
    const { change, call } = await propose(f);
    expect(await f.service.decideChange(A, change.changeId, "reject")).toMatchObject({ state: "rejected" });
    expect(await call).toMatchObject({ ok: true, payload: { status: "rejected", message: CHANGE_DECIDED_MESSAGES.rejected } });
    expect(f.stored().providers).toEqual([]);
  });

  test("approve with the field applies through the real core; the canary is nowhere observable", async () => {
    const logs: string[] = [];
    const spies = (["log", "error", "warn", "info"] as const).map(name => spyOn(console, name).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); }));
    try {
      const f = fixture();
      const { run, change, call } = await propose(f);
      const done = await f.service.decideChange(A, change.changeId, "approve", { apiKey: CANARY });
      const answer = await call;
      expect(answer).toMatchObject({ ok: true, payload: { status: "applied", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.applied } });
      expect(done).toMatchObject({ state: "applied", fields: [{ name: "apiKey", secret: true }], undoable: false });
      const provider = f.stored().providers.find(p => p.providerId === "openai")!;
      expect(provider).toMatchObject({ apiKey: CANARY, models: ["gpt-4o", "gpt-4o-mini"], sharedModels: ["gpt-4o", "gpt-4o-mini"] });
      expect(f.stored().defaultModel).toEqual({ providerId: "openai", model: "gpt-4o" });
      const seen = await everything(f, run.id, [logs, f.service.change(A, change.changeId), done, answer]);
      expect(seen).not.toContain(CANARY);
      expect(seen).not.toContain("CANARY");
      // Used once: a replay is not possible.
      await expect(f.service.decideChange(A, change.changeId, "approve", { apiKey: CANARY })).rejects.toBeDefined();
      // Where the store keeps it is the only place the value lives on disk.
      expect(readFileSync(join(f.root, "provisions.json"), "utf8")).toContain(CANARY);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  test("an executor error that echoes the key is scrubbed: the Change fails and the value is nowhere", async () => {
    const f = fixture({ echoKey: true });
    const { run, change, call } = await propose(f);
    const done = await f.service.decideChange(A, change.changeId, "approve", { apiKey: CANARY });
    const answer = await call;
    expect(done.state).toBe("failed");
    expect(answer).toMatchObject({ ok: true, payload: { status: "failed", message: CHANGE_DECIDED_MESSAGES.failed } });
    expect(await everything(f, run.id, [done, answer])).not.toContain(CANARY);
  });
});

describe("app door", () => {
  test("submitChange holds it pending with fields; an app that sends the key is refused; a non-operator is refused", async () => {
    const f = fixture();
    const made = await f.service.submitChange(caller(true), "add_model_provider", args);
    expect(made).toMatchObject({ kind: "pending", change: { origin: "app", tier: "confirm", state: "pending", fields: [{ name: "apiKey", secret: true }] } });
    if (made.kind !== "pending") throw new Error("pending");
    expect(await f.service.submitChange(caller(true), "add_model_provider", { ...args, apiKey: CANARY })).toMatchObject({ kind: "refused", code: "secret_detected" });
    expect(JSON.stringify(await f.service.submitChange(caller(true), "add_model_provider", { ...args, apiKey: CANARY }))).not.toContain(CANARY);
    const plain = fixture({ operator: false });
    expect(await plain.service.submitChange(caller(false), "add_model_provider", args)).toMatchObject({ kind: "refused", code: "scope_required" });
    const done = await f.service.decideChange(A, made.change.changeId, "approve", { apiKey: CANARY });
    expect(done.state).toBe("applied");
    expect(JSON.stringify([done, f.service.changes(A)])).not.toContain(CANARY);
    expect(f.stored().providers[0]).toMatchObject({ providerId: "openai", apiKey: CANARY });
  });
});
