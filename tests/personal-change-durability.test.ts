// Durable Changes: pending and ended Changes of both origins survive a Console restart (a second service on the same data root), keep every
// safeguard at apply (stale, digest, CAS), are decided without a live run, expire without applying anything, and never persist an
// owner-supplied secret.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyAgentChange } from "../src/admin/agent-change.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { createAdminPort } from "../src/accounts/personal-tools/admin-port.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { executeTenantAgentTool } from "../src/control/agent-writes.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { ChangeStore } from "../src/accounts/personal-tools/change-store.ts";
import { APP_CHANGE_REQUEST, CHANGE_RETENTION_MS, MODEL_CHANGE_RETENTION_MS, SELF_APPROVAL_TTL_MS, SelfApprovals } from "../src/accounts/personal-tools/self-approvals.ts";
import { PARK_TTL_MS } from "../src/accounts/personal-tools/park-store.ts";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import type { SelfRestoreAgent, SelfUpdateAgent } from "../src/accounts/personal-tools/self-config.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { CHANGE_DECIDED_MESSAGES } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { ok, type ControlPrincipal } from "../src/control/catalog.ts";
import type { PlatformPort } from "../src/control/operator-tools.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, writeProvisionsRoot } from "../src/config/provisions.ts";
import { addSharedProviderRoot } from "../src/config/provision-mutations.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const CANARY = "sk-live-CANARY-durable-changes-5b0e19c47d2a83f6";
const cleanups: Array<() => void> = [];
afterEach(() => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId = "call-1") => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });
const caller: ControlPrincipal = { userId: A, displayName: "a", preset: "management", operator: true };
const widen = { expected_revision: 1, patch: { thinkingEffort: "high", displayName: "Renamed" } };
const providerArgs = { providerId: "openai", label: "OpenAI", baseUrl: "https://api.example.test/v1", models: ["gpt-4o"] };

/** One data root; `boot()` builds a Console process on it, `restart()` drops the running one and builds the next (the worker and the registry are "elsewhere" and persist). */
function fixture({ realTenant = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-change-durability-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", thinkingEffort: "low" });
  const state = { def: structuredClone(agent) as typeof agent, writes: 0, restores: 0 };
  const updateAgent: SelfUpdateAgent = async (_owner, _id, body) => {
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    const next = { ...state.def, ...body.patch } as typeof state.def;
    const { items } = classifyAgentChange(state.def, next);
    if (items.some(item => item.tier === "confirm" && !body.acknowledged.includes(item.key))) return { status: 409, body: { code: "confirmation_required", items } };
    state.def = { ...next, revision: state.def.revision + 1 };
    state.writes += 1;
    return { status: 200, body: { revision: state.def.revision, items } };
  };
  const restoreAgent: SelfRestoreAgent = async (_owner, _id, body) => {
    if (body.expectedRevision !== state.def.revision) return { status: 409, body: { code: "revision_conflict", currentRevision: state.def.revision } };
    state.def = { ...state.def, revision: state.def.revision + 1 };
    state.restores += 1;
    return { status: 200, body: { agent: { revision: state.def.revision }, items: [], skipped: [] } };
  };
  const platform = {
    defaultModel: () => readProvisionsRoot(root).defaultModel,
    modelProvider: (id: string) => { const found = readProvisionsRoot(root).providers.find(p => p.providerId === id); return found === undefined ? null : { label: found.label, models: found.models }; },
    addModelProvider: async (input: Parameters<PlatformPort["addModelProvider"]>[0]) => {
      const added = await addSharedProviderRoot(root, input);
      return added.ok ? { ok: true as const, created: added.created, defaultModel: added.defaultModel, defaultModelSet: added.defaultModelSet, restartRequired: false } : added;
    },
  };
  const admin = realTenant ? new AdminService({
    paths, registry, ownerAccountId: A, credentials: CredentialStore.open(paths.credentialsFile),
    workspaces: new WorkspaceManager(paths.workspacesDir),
    runtimeConfig: async () => ({
      config: { catalog: { "fixture.model": { id: "fixture.model", provider: "fixture", model: "model", api_format: "openai", label: "Fixture" } } },
    }) as never,
  }) : null;
  const tenant = {
    invoke: async (principal: ControlPrincipal, tool: string, args: Record<string, unknown>) => admin === null ? ok({})
      : executeTenantAgentTool(tool, args, principal, { admin, accounts: registry.accounts(), ownerAccountId: A, provisionsRoot: root }),
  };
  let current: PersonalToolsService | null = null;
  const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null, await: Promise.withResolvers<{ status: string }>() };
  function boot(): PersonalToolsService {
    held.self = null; held.admin = null; held.await = Promise.withResolvers<{ status: string }>();
    const link: PersonalExecutorLink = {
      isLive: () => true,
      dispatchRun: async (a) => { held.self = a.self ?? null; held.admin = a.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
      resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
      runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => held.await.promise, releaseRun: () => {},
    };
    const service = new PersonalToolsService({
      platformRoot: root, isUserEnabled: () => true, updateAgent, restoreAgent,
      resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
      execution: { paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
    });
    cleanups.push(() => { try { service.close(); } catch { /* already closed */ } });
    service.executorCallbacks();
    service.setAdmin({
      tenant, isOperator: () => true,
      context: principal => ({ principal, service, models: () => [{ id: "m" }], agents: { list: () => [], get: () => ({ revision: state.def.revision }) }, ownedAgents: () => [],
        ...(principal.operator === true ? { platform: platform as unknown as PlatformPort } : {}) }) as never,
    });
    current = service;
    return service;
  }
  const restart = (): PersonalToolsService => { current?.close(); return boot(); };
  const start = async (service: PersonalToolsService, { management = false } = {}) => {
    const task = { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() };
    const view = management
      ? await service.createTask(A, task, "mcp", { agentApi: { management: true }, conversation: randomUUID() })
      : await service.createTask(A, task);
    const id = view.request.requestId;
    await until(() => held.self !== null && held.admin !== null);
    return { id, self: held.self!, admin: held.admin! };
  };
  const http = (service: PersonalToolsService) => new AgentApiHttp({ authenticate: () => ({ userId: A, displayName: "a", preset: "management" }), service, context: () => ({ service, agents: { list: () => [], get: () => null } }) as never });
  const route = (service: PersonalToolsService, method: string, path: string, body?: unknown) => (http(service).handle(new Request(`http://x/api/agent/v1${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })) as Promise<Response>);
  return { root, state, agent, registry, tenant, boot, restart, start, held, route };
}

/** Every regular file under the data root, with the bytes of each (sqlite files and their WAL included). */
function filesUnder(dir: string): Array<{ path: string; bytes: Buffer }> {
  const out: Array<{ path: string; bytes: Buffer }> = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) out.push(...filesUnder(path));
    else if (info.isFile() && info.size < 64 * 1024 * 1024) out.push({ path, bytes: readFileSync(path) });
  }
  return out;
}

/**
 * A model-origin Change now holds the call that proposed it, and a hold cannot outlive its run. Ending the run settles that call
 * as `cancelled` and leaves the Change itself pending in the inbox, which is exactly the record a later process has to decide.
 */
async function endRunWithParkedCall(f: ReturnType<typeof fixture>, parked: Promise<unknown>): Promise<void> {
  f.held.await.resolve({ status: "completed" });
  await parked;
}

describe("restart: model-origin Changes", () => {
  test("retrying a persisted pre-upgrade create reuses its approval and the Agent API applies it once", async () => {
    const f = fixture({ realTenant: true });
    const first = f.boot();
    const run = await f.start(first, { management: true });
    const args = {
      name: "New Agent", model: "fixture.model", idempotencyKey: "create-key",
      limits: { maxConcurrentTasks: 2 },
      workspaceDirectories: [{ kind: "home", path: "", access: "read_only", isDefault: true }],
      serviceProfile: { portrait: "research", specialty: "Research", tagline: "Review", intro: "Investigate", example: "Review docs", strengths: ["Search", "Review"] },
    };
    const proposed = run.admin.invoke("invoke", { tool: "create_agent", args }, ctx());
    await until(() => first.changesOfRun(A, run.id).length === 1);
    const [original] = first.changesOfRun(A, run.id);
    expect(original).toMatchObject({ tool: "voxloom_admin.create_agent", state: "pending" });
    // The run ends before the process does: the call that proposed the Change is settled, the persisted Change stays pending.
    await endRunWithParkedCall(f, proposed);
    first.close();

    // Version 1 stores the frozen patch as JSON. The pre-upgrade AdminPort inserted limits before workspaceDirectories.
    const legacyDb = PersonalControlStore.open(f.root, { isUserEnabled: () => true });
    try {
      const store = legacyDb.changes();
      const [row] = store.load();
      const record = JSON.parse(row!.recordJson);
      const { workspaceDirectories, limits, ...prefix } = record.patch;
      expect(Object.keys(record.patch).slice(-2)).toEqual(["workspaceDirectories", "limits"]);
      store.put({ ...row!, recordJson: JSON.stringify({ ...record, patch: { ...prefix, limits, workspaceDirectories } }) });
    } finally {
      legacyDb.close();
    }

    const retryDb = PersonalControlStore.open(f.root, { isUserEnabled: () => true });
    try {
      const approvals = new SelfApprovals(Date.now, retryDb.changes());
      let approvalId: string | undefined;
      const port = createAdminPort({
        principal: { userId: A, displayName: "Owner", preset: "management", channel: "chat" },
        ownerInteractive: true, currentAgent: { ownerAccountId: A, agentId: f.agent.agentId },
        tenant: f.tenant, usable: async () => true, context: () => null, receipt: () => {},
        confirm: async (agentId, change) => {
          approvalId = approvals.create({ userId: A, requestId: run.id, ownerAccountId: A, agentId, tool: "voxloom_admin.create_agent", change }).approvalId;
          return { status: "applied" };
        },
      });
      const retry = async (input: Record<string, unknown>) => {
        expect(await port.invoke("invoke", { tool: "create_agent", args: input }, ctx())).toMatchObject({ ok: true, payload: { status: "applied" } });
        return approvalId;
      };
      expect(await retry(args)).toBe(original!.changeId);
      expect(approvals.changes(A)).toEqual([original!]);
      expect(await retry({ ...args, limits: { maxConcurrentTasks: 3 } })).not.toBe(original!.changeId);
      expect(await retry({ ...args, serviceProfile: { ...args.serviceProfile, strengths: ["Review", "Search"] } })).not.toBe(original!.changeId);
      expect(approvals.changes(A)).toHaveLength(3);
    } finally {
      retryDb.close();
    }

    const second = f.boot();
    const path = `/changes/${original!.changeId}`;
    const decision = { decision: "approve", digest: original!.digest };
    expect((await f.route(second, "POST", path, decision)).status).toBe(200);
    expect(second.change(A, original!.changeId)).toMatchObject({ state: "applied", digest: original!.digest });
    expect((await f.route(second, "POST", path, decision)).status).toBe(409);
    expect(f.registry.listAgents().filter(agent => agent.displayName === args.name)).toHaveLength(1);
    expect(f.registry.accounts().mcpIdempotencyRecord(A, "create_agent", original!.changeId)).not.toBeNull();
  });

  test("a pending Change survives, is decided without its run, applies with every safeguard and is told to nobody", async () => {
    const f = fixture();
    const first = f.boot();
    const { id, self } = await f.start(first);
    const proposed = self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, id).length === 1);
    const [before] = first.changesOfRun(A, id);
    expect(before).toMatchObject({ state: "pending", origin: "model" });
    expect(before!.expiresAt - before!.createdAt).toBe(PARK_TTL_MS);
    // The run ends on its own: its call is settled as cancelled and the Change stays waiting for the owner.
    await endRunWithParkedCall(f, proposed);
    const second = f.restart();
    // Visible again: by id, in the list, and in the run's changes; same frozen proposal and digest.
    const after = second.change(A, before!.changeId)!;
    expect(after).toEqual(before!);
    expect(second.changes(A, { state: "pending" }).map(c => c.changeId)).toEqual([before!.changeId]);
    expect(second.changesOfRun(A, id).map(c => c.changeId)).toEqual([before!.changeId]);
    expect(f.state.writes).toBe(0);
    const done = await second.decideChange(A, before!.changeId, "approve");
    expect(done).toMatchObject({ state: "applied", undoable: true });
    expect(done.outcome).toContain("运行已结束");
    expect(f.state.writes).toBe(1);
    // The finished run is told nothing: no host note about the approval lands on its trace.
    expect((await second.trace(A, id, { after: 0, limit: 500 })).steps.some(s => s.kind === "task.self_management")).toBe(false);
    // The receipt and its undo survive another restart.
    const third = f.restart();
    expect(third.change(A, before!.changeId)).toMatchObject({ state: "applied", undoable: true });
    const undone = await third.undoChange(A, before!.changeId);
    expect(undone.change).toMatchObject({ undoable: false });
    expect(f.state.restores).toBe(1);
    expect(f.restart().change(A, before!.changeId)).toMatchObject({ state: "applied", undoable: false });
  });

  test("approval after a restart is stale when the Agent moved meanwhile, and writes nothing", async () => {
    const f = fixture();
    const first = f.boot();
    const { id, self } = await f.start(first);
    const proposed = self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, id).length === 1);
    const [c] = first.changesOfRun(A, id);
    await endRunWithParkedCall(f, proposed);
    const second = f.restart();
    f.state.def = { ...f.state.def, revision: f.state.def.revision + 1 };
    expect(await second.decideChange(A, c!.changeId, "approve")).toMatchObject({ state: "stale", undoable: false });
    expect(f.state.writes).toBe(0);
  });

  test("approval after a restart through the Agent API still needs the frozen digest", async () => {
    const f = fixture();
    const first = f.boot();
    const { id, self } = await f.start(first);
    const proposed = self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, id).length === 1);
    const [c] = first.changesOfRun(A, id);
    await endRunWithParkedCall(f, proposed);
    const second = f.restart();
    const bad = await f.route(second, "POST", `/changes/${c!.changeId}`, { decision: "approve", digest: "0".repeat(64) });
    expect([bad.status, (await bad.json() as { code: string }).code]).toEqual([409, "confirmation_mismatch"]);
    expect(f.state.writes).toBe(0);
    const good = await f.route(second, "POST", `/changes/${c!.changeId}`, { decision: "approve", digest: c!.digest });
    expect(good.status).toBe(200);
    expect(f.state.writes).toBe(1);
  });

  test("a run that ended on its own: its pending Change is still decidable, and the task is not waiting forever", async () => {
    const f = fixture();
    const service = f.boot();
    const { id, self } = await f.start(service);
    const proposed = self.invoke("update_config", widen, ctx());
    await until(() => service.changesOfRun(A, id).length === 1);
    expect((await service.task(A, id)).status).toBe("waiting_for_approval"); // while the run lives, it is the run that waits
    f.held.await.resolve({ status: "completed" });
    // The hold cannot outlive the run: the call that proposed the Change is settled as cancelled, and the Change itself stays pending.
    expect(await proposed).toMatchObject({ status: "cancelled", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.cancelled });
    await until(async () => (await service.task(A, id)).status !== "waiting_for_approval");
    const ended = await service.task(A, id);
    expect(ended.status).toBe("completed");
    expect(ended.outcomeKind).not.toBe("needs_decision");
    expect(service.changesOfRun(A, id)).toMatchObject([{ state: "pending" }]);
    expect(await service.decideChange(A, service.changesOfRun(A, id)[0]!.changeId, "approve")).toMatchObject({ state: "applied" });
  });

  test("a run interrupted by the restart reads failed/interrupted, not waiting; its pending Change stays decidable", async () => {
    const f = fixture();
    const first = f.boot();
    const { id, self } = await f.start(first);
    // The call stays parked on its Change: a Console restart loses the in-memory hold together with the run, which is what interrupts it.
    self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, id).length === 1);
    const second = f.restart();
    const view = await second.task(A, id);
    expect(view.status).toBe("failed");
    expect(view.outcomeKind).toBe("uncertain");
    expect(view.selfApprovals).toMatchObject([{ state: "pending" }]);
    expect(await second.decideApproval(A, id, view.selfApprovals![0]!.approvalId, view.selfApprovals![0]!.revision, "approve")).toBeDefined();
    expect(f.state.writes).toBe(1);
  });

  test("a rejected Change ended before the restart stays rejected, and a cancelled run's Change is expired, never revived", async () => {
    const f = fixture();
    const first = f.boot();
    const run = await f.start(first);
    const proposed = run.self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, run.id).length === 1);
    const [c] = first.changesOfRun(A, run.id);
    await first.decideChange(A, c!.changeId, "reject");
    expect(await proposed).toMatchObject({ status: "rejected", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.rejected });
    const second = run.self.invoke("update_config", { expected_revision: 1, patch: { thinkingEffort: "medium", modelId: "fixture.other" } }, ctx("call-2"));
    await until(() => first.changesOfRun(A, run.id).length === 2);
    await first.cancelTask(A, run.id);
    // Cancelling the run expires its pending Change and settles the call parked on it.
    expect(await second).toMatchObject({ status: "cancelled", effective: "future_run", message: CHANGE_DECIDED_MESSAGES.cancelled });
    const restarted = f.restart();
    expect(restarted.changesOfRun(A, run.id).map(x => x.state)).toEqual(["rejected", "expired"]);
    expect(f.state.writes).toBe(0);
  });
});

describe("expiry, retention and caps", () => {
  test("a pending Change past its expiry ends expired at the sweep and is never applied", async () => {
    const f = fixture();
    const first = f.boot();
    const { id, self } = await f.start(first);
    const proposed = self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, id).length === 1);
    const [c] = first.changesOfRun(A, id);
    await endRunWithParkedCall(f, proposed);
    const second = f.restart();
    setSystemTime(new Date(c!.expiresAt - 1000));
    expect(second.sweepChanges()).toBe(0);
    expect(second.change(A, c!.changeId)).toMatchObject({ state: "pending" });
    setSystemTime(new Date(c!.expiresAt + 1));
    expect(second.sweepChanges()).toBe(1);
    expect(second.change(A, c!.changeId)).toMatchObject({ state: "expired" });
    await expect(second.decideChange(A, c!.changeId, "approve")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.state.writes).toBe(0);
    // An overdue Change found at start is expired by the load itself.
    expect(f.restart().change(A, c!.changeId)).toMatchObject({ state: "expired" });
  });

  test("the same lifetimes at the store: pending = park TTL, ended app = 24 h, ended model receipt = park TTL; swept from the database too", () => {
    let now = 1_000_000;
    const db = new Database(":memory:");
    const store = new ChangeStore(db);
    const one = new SelfApprovals(() => now, store);
    const model = one.recordApplied({ userId: A, kind: "control_tool", tool: "t", summary: "s", ownerAccountId: A, agentId: "", origin: "model", requestId: "run-1" });
    const app = one.recordApplied({ userId: A, kind: "control_tool", tool: "t", summary: "s", ownerAccountId: A, agentId: "" });
    expect(store.load()).toHaveLength(2);
    now += CHANGE_RETENTION_MS;
    const two = new SelfApprovals(() => now, store);
    expect(two.change(A, app.changeId)).toBeNull();
    expect(two.change(A, model.changeId)).toMatchObject({ state: "applied" });
    expect(store.load().map(row => row.approvalId)).toEqual([model.changeId]);
    now += MODEL_CHANGE_RETENTION_MS - CHANGE_RETENTION_MS;
    expect(new SelfApprovals(() => now, store).change(A, model.changeId)).toBeNull();
    expect(store.load()).toEqual([]);
    expect(SELF_APPROVAL_TTL_MS).toBe(PARK_TTL_MS);
  });

  test("caps: at the per-owner cap the oldest ENDED Change goes first; a pending one is only dropped when nothing else can be", () => {
    const db = new Database(":memory:");
    const store = new ChangeStore(db);
    const approvals = new SelfApprovals(() => 5_000, store);
    const frozen = { kind: "control_tool" as const, expectedRevision: 0, patch: {}, items: [], control: { tool: "add_mcp_server", args: { n: 0 }, summary: "s", items: [{ key: "k", label: "l", before: "a", after: "b" }] } };
    const pending = approvals.create({ userId: A, requestId: APP_CHANGE_REQUEST, ownerAccountId: A, agentId: "", origin: "app", tool: "add_mcp_server", change: frozen });
    for (let i = 0; i < 120; i += 1) approvals.recordApplied({ userId: A, kind: "control_tool", tool: "t", summary: `s${i}`, ownerAccountId: A, agentId: "" });
    expect(approvals.changes(A)).toHaveLength(100);
    expect(approvals.change(A, pending.approvalId)).toMatchObject({ state: "pending" });
    expect(store.load()).toHaveLength(100);
    expect(new SelfApprovals(() => 5_000, store).changes(A)).toHaveLength(100);
  });

  test("a record that was approved when the process went away is never decidable or re-applied: it loads failed/interrupted_by_restart", () => {
    const db = new Database(":memory:");
    const store = new ChangeStore(db);
    const one = new SelfApprovals(undefined, store);
    const frozen = { kind: "control_tool" as const, expectedRevision: 0, patch: {}, items: [], control: { tool: "add_mcp_server", args: { n: 1 }, summary: "s", items: [{ key: "k", label: "l", before: "a", after: "b" }] } };
    const made = one.create({ userId: A, requestId: APP_CHANGE_REQUEST, ownerAccountId: A, agentId: "", origin: "app", tool: "add_mcp_server", change: frozen });
    expect(one.decide(A, APP_CHANGE_REQUEST, made.approvalId, 1, "approve")).not.toBeNull(); // crash here: never finished
    const two = new SelfApprovals(undefined, store);
    expect(two.change(A, made.approvalId)).toMatchObject({ state: "failed", failure: { code: "interrupted_by_restart" } });
    expect(() => two.decide(A, APP_CHANGE_REQUEST, made.approvalId, 2, "approve")).toThrow();
  });
});

describe("restart: app-origin Changes and secrets", () => {
  test("a pending app Change with a secret field survives, is approved after the restart with the value, and the value is on no file but the provisions store", async () => {
    const f = fixture();
    const first = f.boot();
    const made = await first.submitChange(caller, "add_model_provider", providerArgs);
    if (made.kind !== "pending") throw new Error("pending");
    const id = made.change.changeId;
    const second = f.restart();
    expect(second.change(A, id)).toEqual(made.change);
    expect(second.change(A, id)).toMatchObject({ origin: "app", state: "pending", fields: [{ name: "apiKey", secret: true }] });
    // Approve without the field: refused, still pending. Then with it.
    await expect(second.decideChange(A, id, "approve")).rejects.toBeDefined();
    const done = await second.decideChange(A, id, "approve", { apiKey: CANARY });
    expect(done).toMatchObject({ state: "applied" });
    expect(readFileSync(join(f.root, "provisions.json"), "utf8")).toContain(CANARY);
    f.restart().close(); // flush and close every handle before scanning
    const leaks = filesUnder(f.root).filter(file => file.bytes.includes(Buffer.from(CANARY))).map(file => file.path.slice(f.root.length));
    expect(leaks).toEqual(["/provisions.json"]);
    // The record itself is durable and free of it.
    const reread = f.restart();
    expect(JSON.stringify(reread.changes(A))).not.toContain(CANARY);
    expect(reread.change(A, id)).toMatchObject({ state: "applied" });
  });

  test("an applied app Change keeps its undo data across a restart; undone and stale flags are durable", () => {
    const store = new ChangeStore(new Database(":memory:"));
    const one = new SelfApprovals(undefined, store);
    const revision = one.recordApplied({ userId: A, kind: "agent_config", tool: "update_agent", summary: "修改 Agent 配置", ownerAccountId: A, agentId: "agent-1", undo: { ownerAccountId: A, agentId: "agent-1", before: 3, after: 4 } });
    const tool = one.recordApplied({ userId: A, kind: "control_tool", tool: "set_x", summary: "s", ownerAccountId: A, agentId: "", undo: { tool: "set_x", args: { v: 1 }, guard: { kind: "task_permission", userId: A, allowed: true } } });
    const moved = one.recordApplied({ userId: A, kind: "agent_config", tool: "update_agent", summary: "s", ownerAccountId: A, agentId: "agent-1", undo: { ownerAccountId: A, agentId: "agent-1", before: 5, after: 6 } });
    const gone = one.recordApplied({ userId: A, kind: "agent_config", tool: "update_agent", summary: "s", ownerAccountId: A, agentId: "agent-1", undo: { ownerAccountId: A, agentId: "agent-1", before: 7, after: 8 } });
    one.markUndone(gone.changeId);
    one.markUndoStale(moved.changeId);
    const two = new SelfApprovals(undefined, store);
    expect(two.undoOf(A, revision.changeId)).toEqual({ undo: { ownerAccountId: A, agentId: "agent-1", before: 3, after: 4 }, usable: true });
    expect(two.undoOf(A, tool.changeId)).toEqual({ undo: { tool: "set_x", args: { v: 1 }, guard: { kind: "task_permission", userId: A, allowed: true } }, usable: true });
    expect(two.undoOf(A, moved.changeId)!.usable).toBe(false);
    expect(two.undoOf(A, gone.changeId)!.usable).toBe(false);
    expect(two.change(A, gone.changeId)!.undoneAt).not.toBeNull();
    expect(two.change(A, revision.changeId)).toEqual(one.change(A, revision.changeId)!);
    expect(two.changes(A).map(c => c.changeId)).toEqual(one.changes(A).map(c => c.changeId)); // newest first, same order
  });

  test("a pending app Change and a pending model Change round-trip the whole frozen record, long text included", () => {
    const store = new ChangeStore(new Database(":memory:"));
    const one = new SelfApprovals(undefined, store);
    const long = "指令".repeat(400);
    const model = one.create({ userId: A, requestId: "run-1", ownerAccountId: A, agentId: "agent-1", origin: "model", tool: "update_config",
      change: { kind: "agent_config", expectedRevision: 2, patch: { instructions: long }, items: [{ key: "instructions", field: "instructions", tier: "confirm", before: "a", after: long }] } });
    const app = one.create({ userId: A, requestId: APP_CHANGE_REQUEST, ownerAccountId: A, agentId: "", origin: "app", tool: "add_model_provider",
      change: { kind: "control_tool", expectedRevision: 0, patch: {}, items: [], control: { tool: "add_model_provider", args: { providerId: "p" }, summary: "添加模型", items: [{ key: "provider", label: "供应商", before: "无", after: "p" }],
        fields: [{ name: "apiKey", label: "密钥", secret: true }] } } });
    const two = new SelfApprovals(undefined, store);
    for (const id of [model.approvalId, app.approvalId]) expect(two.change(A, id)).toEqual(one.change(A, id)!);
    expect(two.change(A, model.approvalId)!.items[0]!.text).toBe(long);
    expect(two.change(A, app.approvalId)!.fields).toEqual([{ name: "apiKey", label: "密钥", secret: true }]);
    // Decidable from the new object, with the same CAS revision and frozen patch/control.
    expect(two.decide(A, "run-1", model.approvalId, 1, "approve")).toMatchObject({ agentId: "agent-1", expectedRevision: 2, patch: { instructions: long }, confirmKeys: ["instructions"] });
    expect(() => two.decide(A, APP_CHANGE_REQUEST, app.approvalId, 1, "approve")).toThrow(); // fields_required
    expect(two.decide(A, APP_CHANGE_REQUEST, app.approvalId, 1, "approve", { apiKey: CANARY })).toMatchObject({ control: { tool: "add_model_provider" } });
    expect(JSON.stringify(store.load())).not.toContain(CANARY);
  });
});

describe("reply codes", () => {
  test("the code is kept across the restart, but a task that is no longer live never honours it; the channel is told to use the app", async () => {
    const f = fixture();
    const first = f.boot();
    const { id, self } = await f.start(first);
    // The call stays parked on its Change, so the run is still live (and still waiting) when the code is read and when the process goes away.
    self.invoke("update_config", widen, ctx());
    await until(() => first.changesOfRun(A, id).length === 1);
    const code = (await first.channelTaskOutcome(A, id)).selfConfirmation!.code;
    expect(first.hasPendingSelfCode(A, id, code)).toBe(true);
    const second = f.restart();
    expect(second.hasPendingSelfCode(A, id, code)).toBe(true);
    expect(second.hasPendingSelfCode(A, id, "ZZZZZZ")).toBe(false);
    expect(await second.decideSelfConfirmation(A, id, code, "approve")).toBe("unknown");
    expect(f.state.writes).toBe(0);
    expect(second.changesOfRun(A, id)).toMatchObject([{ state: "pending" }]);
  });
});
