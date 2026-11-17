// Step 3 (S3.3-S3.5): a tool approval / account wait ends the run's round; the decision (possibly after a Console restart) continues the SAME
// Runtime run and executes exactly that call once, with authority re-checked by the host port at that moment. The fake link plays the
// executor + Runtime contract: pre may answer wait, a resume re-runs pre/post through the parent port before the call executes once, a resume
// id replays, a refused resume leaves the call parked with a refusal code, deny_call ends the call as denied.
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import type { PersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";
import type { PersonalProvider } from "../src/accounts/personal-tools/model.ts";
import { PARK_TTL_MS } from "../src/accounts/personal-tools/park-store.ts";
import { failureText } from "../src/accounts/personal-tools/channel-messages.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import { ExecutorLinkError } from "../src/executor/link-server.ts";
import { mcpMountServerName } from "../src/executor/mcp-mount.ts";
import { stableMountKey, stableScopeServerId } from "../src/knowledge/stable-scope-names.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
async function until(check: () => boolean | Promise<boolean>, what = "fixture did not settle"): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await check()) return; await Bun.sleep(5); }
  throw new Error(what);
}
const identity = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Review WI-1" } };
type Dispatch = Parameters<PersonalExecutorLink["dispatchRun"]>[0];
type Done = Awaited<ReturnType<PersonalExecutorLink["awaitRun"]>>;

async function fixture(options: { park?: boolean; authority?: boolean; connect?: PersonalProvider[]; accountWait?: boolean; disconnectAtPre?: boolean; knowledge?: boolean; mcp?: boolean } = {}) {
  const flags = { enabled: true };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-authority-park-")));
  cleanup.push(() => removeBuiltinFixture(root));
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9", apiKey: "synthetic-only", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const calls = { dispatch: [] as Dispatch[], release: [] as string[], cancelParked: [] as string[], cancel: [] as string[] };
  const rt = { executed: 0, denied: [] as string[], resumeIds: new Set<string>(), reparks: 0, last: new Map<string, Done>(), rounds: new Map<string, Promise<Done>>(), gate: null as Promise<void> | null,
    holdPre: [] as Array<Promise<unknown>> };
  const state = { live: true };
  const awaited = new Set<string>();
  const holder: { service: PersonalToolsService } = { service: null as never };
  const driver: PersonalActionDriver = { async *execute() { rt.executed++; yield { kind: "completed", payload: { ok: true } }; } };
  const callId = "call-1";
  const knowledge = { prepared: 0, closed: 0, serverIds: [] as Array<string | undefined> };
  const mcp = { prepared: 0, closed: 0 };
  const agent = { knowloomKbs: options.knowledge ? ["kb-1"] : [] as string[], mcpServers: options.mcp ? ["srv-1"] : [] as string[] };
  // What the Runtime host enforces on a continuation: every run-scoped name the run froze must come back with the grants.
  const runtime = { frozen: [] as string[] };
  const scopeNames = (p: Dispatch) => [...(p.knowledge == null ? [] : [p.knowledge.serverId]), ...(p.mcp == null ? [] : [mcpMountServerName(p.mcp)])];
  const done = (extra: Partial<Done> = {}): Done => ({ status: "completed", resultText: "done", ...extra }) as Done;

  /** What the Runtime does with one round: pre -> (post, post, execute) | wait (park) | deny. */
  async function drive(p: Dispatch, admissionRef: string): Promise<Done> {
    const port = holder.service.executorCallbacks()!.parentPort;
    const binding = { admissionRef };
    const ids = { runtimeRunId: "rt-1", executionRunId: "tk-1" };
    const ctx = { ...ids, callId, deadlineAt: null, signal: new AbortController().signal };
    const pa = p.continuation?.personalAuthority;
    if (pa?.op === "deny_call" || pa?.op === "cancel_run") { rt.denied.push(pa.code); return done({ resultText: "denied" }); }
    if (pa?.op === "resume") {
      if (rt.resumeIds.has(pa.resumeId)) return rt.last.get(pa.resumeId) ?? done();
      rt.resumeIds.add(pa.resumeId);
      if (rt.gate !== null) await rt.gate;
    }
    // `accountWait`: the Runtime parks on an account without asking pre (see the S3.5 note in the report: pre cannot reach that answer today).
    if (options.accountWait === true && pa === undefined) return { status: "partial", waitingStatus: "waiting_personal_authority", personalAuthority: { callId, revision: 1, waitRef: "account-x", reason: "account" } } as Done;
    if (options.accountWait === true && pa?.op === "resume") return done({ resultText: "continued" });
    if (options.disconnectAtPre === true && pa === undefined) { const revoke = side.beginRevoke(user, "dws"); side.finishRevoke(user, "dws", revoke.generation); }
    const decision = await port.authorize(binding, ctx, WRITE as never, "pre");
    let result: Done;
    if (decision.status === "allow") {
      await port.authorize(binding, ctx, WRITE as never, "post"); await port.authorize(binding, ctx, WRITE as never, "post");
      for await (const _event of port.execute(binding, { ...ctx, attemptId: "a1", leaseGeneration: 1, cancellationRevision: 0 }, WRITE as never)) { /* terminal */ }
      result = done({ resultText: "executed" });
    } else if (decision.status === "wait") {
      result = { status: "partial", waitingStatus: "waiting_personal_authority", personalAuthority: { callId, revision: 1, waitRef: decision.waitRef, reason: decision.reason } } as Done;
    } else if (pa?.op === "resume") {
      rt.reparks++;
      result = { status: "partial", waitingStatus: "waiting_personal_authority", personalAuthority: { callId, revision: 1, waitRef: "x", reason: "approval", denied: "personal_execution_authority_required" } } as Done;
    } else result = done({ resultText: "model saw denial" });
    if (pa?.op === "resume") rt.last.set(pa.resumeId, result);
    return result;
  }

  const link: PersonalExecutorLink = {
    isLive: () => state.live,
    ...(options.park === false ? {} : {
      parkSupport: () => true, parkStableScopes: () => true,
      ...(options.authority === false ? {} : { authoritySupport: () => true }),
      releaseParkedRun: async (ref: string) => { calls.release.push(ref); },
      cancelParkedRun: async (id: string) => { calls.cancelParked.push(id); },
    }),
    dispatchRun: async (p) => {
      calls.dispatch.push(p);
      if (p.continuation !== undefined && runtime.frozen.some(name => !scopeNames(p).includes(name))) throw new ExecutorLinkError("executor_park_scope_revoked");
      if (p.continuation === undefined) runtime.frozen = scopeNames(p);
      const admissionRef = await p.personal!.bind({ runtimeRunId: "rt-1", executionRunId: "tk-1" });
      const runRef = p.continuation?.runRef ?? `ref-${calls.dispatch.length}`;
      // The round runs on its own (like the executor's execution); the held `pre` of the hold path stays pending inside it.
      awaited.delete(runRef);
      rt.rounds.set(runRef, drive(p, admissionRef).catch(() => done({ status: "failed" })));
      return { runRef, runtimeRunId: "rt-1", taskId: "tk-1" };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "tk-1" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async (ref) => { calls.cancel.push(ref); },
    // A cancelled run is closed in the Runtime: observing it again (cleanup) reports the terminal status, as the executor does.
    awaitRun: async (ref) => { const first = !awaited.has(ref); awaited.add(ref); const result = await rt.rounds.get(ref)!; return !first && calls.cancel.includes(ref) ? done({ status: "cancelled" }) : result; },
    releaseRun: () => {},
  };
  const serviceOptions = {
    platformRoot: root, isUserEnabled: () => flags.enabled,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.todo.self.create"] }) as never,
    execution: {
      paths: resolvePaths(root, {}), executor: { link: () => link, boundaryVerified: () => true }, driver,
      loadAgent: () => ({ agentId: "agent-1", revision: 1, enabled: true, kind: "local", workspaceDirectories: [], instructions: "Be brief.", skills: [], modelId: "fixture.model", limits: {}, knowloomKbs: agent.knowloomKbs, mcpServers: agent.mcpServers }) as never,
      ...(options.knowledge ? { knowledge: async (input: { serverId?: string }) => {
        knowledge.prepared++; knowledge.serverIds.push(input.serverId);
        return { grant: { serverId: input.serverId ?? "kb-server", url: `http://127.0.0.1:${9000 + knowledge.prepared}/mcp`, token: `tok-${randomUUID()}`, kbIds: ["kb-1"] }, close: async () => { knowledge.closed++; } };
      } } : {}),
      ...(options.mcp ? { mcp: {
        supportsWebAccess: false, list: () => [], tools: async () => ({ ok: false, reason: "failed" }), close: async () => {},
        prepare: async () => { mcp.prepared++; return { grant: { url: `http://127.0.0.1:${9100 + mcp.prepared}/mcp`, token: `m-${randomUUID()}`, servers: [{ serverId: "srv-1", label: "Server one", readOnly: true }] }, close: async () => { mcp.closed++; } }; },
      } } : {}),
    },
  };
  holder.service = new PersonalToolsService(serviceOptions as never);
  cleanup.push(() => holder.service.close());
  const side = PersonalControlStore.open(root, { isUserEnabled: () => true }); cleanup.push(() => side.close());
  const user = randomUUID();
  const installed = new Set<string>();
  const connect = (provider: PersonalProvider, who: typeof identity = identity) => {
    // Installing again would bump the installation grant (a different, legitimately refused change); a reconnect keeps the install.
    if (!installed.has(provider)) { installBuiltinFixture(side, user, provider); installed.add(provider); }
    const claim = side.claimProvider(user, provider, "auth"); const attempt = randomUUID(); const candidate = side.beginCandidate(claim, attempt);
    side.activateCandidate(claim, attempt, candidate.generation, who, (provider === "a1" ? ["a1", "acode"] as const : ["dws"] as const).map(id => ({ id, ready: true, reason: null })));
    side.releaseClaim(claim);
  };
  for (const provider of options.connect ?? ["dws"]) connect(provider);
  const created = await holder.service.createTask(user, { agent: { ownerAccountId: user, agentId: "agent-1", revision: 1 }, input: "Create a todo", idempotencyKey: randomUUID() });
  const id = created.request.requestId;
  const query = <T,>(sql: string): T[] => { const db = new Database(join(root, "control/personal-tools.sqlite"), { readonly: true }); try { return db.query(sql).all(id) as T[]; } catch (error) { if (String(error).includes("no such table")) return []; throw error; } finally { db.close(); } };
  const restart = async (graceful = true) => {
    if (graceful) await holder.service.shutdown();
    holder.service.close();
    holder.service = new PersonalToolsService(serviceOptions as never);
    cleanup.push(() => holder.service.close());
  };
  return {
    root, user, id, calls, rt, state, side, knowledge, mcp, agent, connect, get service() { return holder.service; }, restart,
    view: () => holder.service.task(user, id),
    status: async () => (await holder.service.task(user, id)).status,
    parkRows: () => query<Record<string, unknown>>("SELECT * FROM personal_task_parks WHERE request_id=?"),
    claims: () => query<{ generation: number; phase: string }>("SELECT generation,phase FROM personal_runtime_claims WHERE request_id=? ORDER BY generation"),
    approvals: async () => (await holder.service.task(user, id)).approvals,
    decide: async (decision: "approve" | "reject") => { const [a] = (await holder.service.task(user, id)).approvals.filter(x => x.state === "pending"); return holder.service.decideApproval(user, id, a!.approvalId, a!.revision, decision); },
  };
}
type F = Awaited<ReturnType<typeof fixture>>;
const parked = async (f: F, status = "waiting_for_approval") => { await until(async () => (await f.status()) === status, `status ${status}`); };

// (a)
test("a write that needs approval parks: waiting_for_approval, slot closed, record kind approval, approval pending and visible, nothing executed", async () => {
  const f = await fixture();
  await parked(f);
  const [row] = f.parkRows();
  expect(row).toMatchObject({ request_id: f.id, kind: "approval", runtime_run_id: "rt-1", run_ref: "ref-1", call_id: "call-1", wait_revision: 1, question: "" });
  expect(String(row!.wait_ref)).toMatch(/^approval-[0-9a-f]{40}$/);
  const view = await f.view();
  expect(view.approvals).toHaveLength(1);
  expect(view.approvals[0]).toMatchObject({ state: "pending", approvalId: row!.approval_id, operationId: row!.operation_id });
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect(f.calls.release).toEqual(["ref-1"]);
  expect(f.rt.executed).toBe(0);
  expect(f.service.hasParkedTask(f.id)).toBe(true);
  // The pending request may wait up to the park window (not the 10 minute hold window).
  expect(view.approvals[0]!.expiresAt - view.approvals[0]!.createdAt).toBe(PARK_TTL_MS);
});

// (b), (g)
test("approve: one continuation with the resume instruction on the same run and run reference; the call executes once; a replayed decision does not execute twice", async () => {
  const f = await fixture();
  await parked(f);
  const [pending] = await f.approvals();
  await f.decide("approve");
  await until(async () => (await f.status()) === "completed");
  expect(f.calls.dispatch).toHaveLength(2);
  const second = f.calls.dispatch[1]!;
  expect(second.continuation).toMatchObject({ runRef: "ref-1", personalAuthority: { op: "resume", callId: "call-1", expectedWaitRevision: 1 } });
  const resumeId = (second.continuation!.personalAuthority as { resumeId: string }).resumeId;
  expect(resumeId).toBe(`res-${createHash("sha256").update(JSON.stringify([f.id, "call-1", 1, 0, "res"])).digest("hex").slice(0, 40)}`);
  expect(f.rt.executed).toBe(1);
  expect(f.parkRows()).toHaveLength(0);
  expect(f.claims().map(c => c.generation)).toEqual([1, 2]);
  expect((await f.approvals())[0]).toMatchObject({ approvalId: pending!.approvalId, state: "consumed" });
  // Replays: the same decision again finds no park (and no pending approval): refused, no new dispatch, no second execution.
  await expect(f.service.decideApproval(f.user, f.id, pending!.approvalId, pending!.revision, "approve")).rejects.toBeDefined();
  expect(f.calls.dispatch).toHaveLength(2);
  expect(f.rt.executed).toBe(1);
});

// (c)
test("reject: deny_call with a stable code, the model sees the denial, the operation never executes", async () => {
  const f = await fixture();
  await parked(f);
  await f.decide("reject");
  await until(async () => (await f.status()) === "completed");
  expect(f.calls.dispatch[1]!.continuation!.personalAuthority).toMatchObject({ op: "deny_call", callId: "call-1", expectedWaitRevision: 1, code: "approval_rejected" });
  expect(f.rt.denied).toEqual(["approval_rejected"]);
  expect(f.rt.executed).toBe(0);
  expect((await f.approvals())[0]!.state).toBe("rejected");
});

// (d)
for (const graceful of [true, false]) test(`restart (${graceful ? "graceful" : "crash"}) between park and approve: still waiting_for_approval from the record, decidable, resumes`, async () => {
  const f = await fixture();
  await parked(f);
  const before = f.calls.dispatch.length;
  await f.restart(graceful);
  expect(await f.status()).toBe("waiting_for_approval");
  expect(f.service.hasParkedTask(f.id)).toBe(true);
  expect(f.calls.dispatch.length).toBe(before);
  expect((await f.approvals())[0]!.state).toBe("pending");
  await f.decide("approve");
  await until(async () => (await f.status()) === "completed");
  expect(f.calls.dispatch).toHaveLength(2);
  expect(f.calls.dispatch[1]!.continuation).toMatchObject({ runRef: "ref-1", personalAuthority: { op: "resume" } });
  expect(f.rt.executed).toBe(1);
});

// (e)
test("request revoked between approval and resume: pre denies on resume, nothing executes", async () => {
  const f = await fixture();
  await parked(f);
  let open!: () => void;
  f.rt.gate = new Promise<void>(resolve => { open = resolve; });
  await f.decide("approve");
  await until(() => f.calls.dispatch.length === 2);
  await f.service.cancelTask(f.user, f.id);
  open();
  await until(async () => (await f.status()) === "cancelled");
  expect(f.rt.executed).toBe(0);
  expect(f.parkRows()).toHaveLength(0);
});

// (f)
test("an approval that waits past the park window is swept: the call is denied (approval_expired), nothing executes, the trace says so", async () => {
  const f = await fixture();
  await parked(f);
  expect(await f.service.sweepParks(Date.now() + 60_000)).toBe(0);
  expect(await f.service.sweepParks(Date.now() + PARK_TTL_MS + 1_000)).toBe(1);
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.denied).toEqual(["approval_expired"]);
  expect(f.rt.executed).toBe(0);
  expect(f.parkRows()).toHaveLength(0);
});

// Risk (a): a pending approval is deleted when its account is disconnected while the call is parked; nothing could decide it any more.
test("the account disconnects while the approval is pending: the next sweep ends the parked call through the deny path (authority_changed), not at the park window", async () => {
  const f = await fixture();
  await parked(f);
  expect(await f.service.sweepParks()).toBe(0); // nothing withdrawn yet
  const revoke = f.side.beginRevoke(f.user, "dws"); f.side.finishRevoke(f.user, "dws", revoke.generation);
  expect(await f.approvals()).toEqual([]); // the pending approval went with the account
  expect(await f.service.sweepParks()).toBe(1);
  await until(async () => (await f.status()) === "completed");
  expect(f.calls.dispatch[1]!.continuation!.personalAuthority).toMatchObject({ op: "deny_call", code: "authority_changed" });
  expect(f.rt.denied).toEqual(["authority_changed"]);
  expect(f.rt.executed).toBe(0);
  expect(f.parkRows()).toHaveLength(0);
  expect((await f.service.trace(f.user, f.id, { after: 0, limit: 500 })).steps).toContainEqual(expect.objectContaining({ kind: "task.authority_expired", detail: expect.objectContaining({ reason: "authority_changed" }) }));
});

// Risk (b): when the continuation cannot start, the task ends with a stable reason that the normal failure delivery turns into the person's text.
test("an expired approval whose run cannot be continued (executor gone) ends the task failed with approval_expired, the code the failure notice carries", async () => {
  const f = await fixture();
  await parked(f);
  f.state.live = false;
  expect(await f.service.sweepParks(Date.now() + PARK_TTL_MS + 1_000)).toBe(1);
  await until(async () => (await f.status()) === "failed");
  await until(() => f.service.runEventLog.terminal(f.id) !== null);
  expect(f.service.runEventLog.readPage(f.id, 0, 1000).events.map(entry => entry.event).at(-1)).toEqual({ kind: "terminal", code: "failed", reasonCode: "approval_expired" });
  expect(failureText("approval_expired", "t1")).toContain("审批");
  expect(failureText("authority_changed", "t1")).toContain("已失效");
  expect(f.rt.executed).toBe(0);
  expect(f.parkRows()).toHaveLength(0);
});

// (e2)
test("a granted approval is valid for 10 minutes from the decision at most, however long the request was pending", async () => {
  const f = await fixture();
  await parked(f);
  const [pending] = await f.approvals();
  const before = Date.now();
  let open!: () => void;
  f.rt.gate = new Promise<void>(resolve => { open = resolve; });
  await f.decide("approve");
  await until(() => f.calls.dispatch.length === 2);
  const [approved] = await f.approvals();
  expect(approved!.state).toBe("approved");
  expect(approved!.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
  expect(approved!.expiresAt).toBeGreaterThanOrEqual(before + 600_000);
  expect(approved!.expiresAt).toBeLessThan(pending!.expiresAt);
  open();
  await until(async () => (await f.status()) === "completed");
});

// (e3) Changed by C1: a disconnect between approval and resume used to deny the resumed call (authority_changed). The call now parks on the
// account instead; the reconnect re-pins the same principal, the approval that belonged to the old generation is gone, so a fresh one is asked.
test("the account disconnects between approval and resume: the resumed call parks on the account, nothing executes; after the reconnect a fresh approval is needed", async () => {
  const f = await fixture();
  await parked(f);
  let open!: () => void;
  f.rt.gate = new Promise<void>(resolve => { open = resolve; });
  await f.decide("approve");
  await until(() => f.calls.dispatch.length === 2);
  const revoke = f.side.beginRevoke(f.user, "dws");
  f.side.finishRevoke(f.user, "dws", revoke.generation);
  open();
  await until(async () => (await f.status()) === "waiting_for_account");
  expect(f.rt.denied).toEqual([]);
  expect(f.rt.executed).toBe(0);
  expect(f.parkRows()[0]).toMatchObject({ kind: "account", provider: "dws" });
  f.connect("dws");
  expect(await f.service.resumeAfterConnect(f.user, f.id)).toBe(true);
  await until(async () => (await f.status()) === "waiting_for_approval");
  expect(f.rt.executed).toBe(0);
  await f.decide("approve");
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.executed).toBe(1);
});

// (h)
test("an account wait parks (kind account), survives a restart, and resumes after the account is connected again", async () => {
  const f = await fixture({ accountWait: true });
  await parked(f, "waiting_for_account");
  expect(f.parkRows()[0]).toMatchObject({ kind: "account", call_id: "call-1", wait_revision: 1, provider: null });
  expect(f.claims()).toEqual([{ generation: 1, phase: "closed" }]);
  expect(f.service.connectionNeeded(f.user, f.id)).toBeNull(); // the pin is still current: only an owner resume can continue it
  const revoke = f.side.beginRevoke(f.user, "dws"); f.side.finishRevoke(f.user, "dws", revoke.generation);
  expect(f.service.connectionNeeded(f.user, f.id)).toBe("dws");
  await f.restart();
  expect(await f.status()).toBe("waiting_for_account");
  expect(f.service.hasParkedTask(f.id)).toBe(true);
  f.connect("dws");
  expect(await f.service.resumeAfterConnect(f.user, f.id)).toBe(true);
  await until(async () => (await f.status()) === "completed");
  expect(f.calls.dispatch).toHaveLength(2);
  expect(f.calls.dispatch[1]!.continuation).toMatchObject({ runRef: "ref-1", personalAuthority: { op: "resume", callId: "call-1" } });
  expect(f.parkRows()).toHaveLength(0);
});

test("an account wait that nobody resolves expires: the call is denied with account_wait_expired", async () => {
  const f = await fixture({ accountWait: true });
  await parked(f, "waiting_for_account");
  expect(await f.service.sweepParks(Date.now() + PARK_TTL_MS + 1_000)).toBe(1);
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.denied).toEqual(["account_wait_expired"]);
});

// C1: the real port parks on a disconnected pinned account (no fake wait), and the owner's reconnect continues the SAME call.
test("a disconnected pinned account parks (pre answers wait), the prompt is owed once, the reconnect re-pins and the call executes once", async () => {
  const f = await fixture({ disconnectAtPre: true });
  await parked(f, "waiting_for_account");
  expect(f.parkRows()[0]).toMatchObject({ kind: "account", call_id: "call-1", provider: "dws" });
  expect(f.service.connectionNeeded(f.user, f.id)).toBe("dws");
  const steps = JSON.stringify(await f.service.trace(f.user, f.id, { after: 0, limit: 500 }));
  expect(steps.match(/task\.waiting_for_account/g)?.length).toBe(1);
  expect(f.rt.executed).toBe(0);
  f.connect("dws", { ...identity, displayName: "Alice (renamed)" });
  expect(await f.service.resumeAfterConnect(f.user, f.id)).toBe(true);
  await until(async () => (await f.status()) === "waiting_for_approval"); // the write still needs the owner's exact approval
  expect(f.rt.executed).toBe(0);
  await f.decide("approve");
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.executed).toBe(1);
  expect(f.calls.dispatch).toHaveLength(3);
  expect(f.calls.dispatch[1]!.continuation).toMatchObject({ runRef: "ref-1", personalAuthority: { op: "resume", callId: "call-1" } });
  expect(f.parkRows()).toHaveLength(0);
  expect(f.service.connectionNeeded(f.user, f.id)).toBeNull();
});

test("the service restarts between the account park and the reconnect: the same call still executes once", async () => {
  const f = await fixture({ disconnectAtPre: true });
  await parked(f, "waiting_for_account");
  await f.restart();
  expect(await f.status()).toBe("waiting_for_account");
  expect(f.service.hasParkedTask(f.id)).toBe(true);
  f.connect("dws");
  expect(await f.service.resumeAfterConnect(f.user, f.id)).toBe(true);
  await until(async () => (await f.status()) === "waiting_for_approval");
  await f.decide("approve");
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.executed).toBe(1);
  expect(f.parkRows()).toHaveLength(0);
});

test("a reconnect as another principal never inherits the task: the call is denied (account_identity_changed) and nothing executes", async () => {
  const f = await fixture({ disconnectAtPre: true });
  await parked(f, "waiting_for_account");
  f.connect("dws", { subjectId: "someone-else", organizationId: "org", displayName: "Mallory" });
  expect(await f.service.resumeAfterConnect(f.user, f.id)).toBe(true);
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.denied).toEqual(["account_identity_changed"]);
  expect(f.rt.executed).toBe(0);
  expect(f.calls.dispatch[1]!.continuation!.personalAuthority).toMatchObject({ op: "deny_call", code: "account_identity_changed" });
  const pin = f.service.task(f.user, f.id); expect((await pin).request.accountPins[0]!.identity).toMatchObject({ subjectId: "person" });
});

test("an account park nobody reconnects expires: the call is denied with account_wait_expired and nothing executes", async () => {
  const f = await fixture({ disconnectAtPre: true });
  await parked(f, "waiting_for_account");
  expect(await f.service.sweepParks(Date.now() + PARK_TTL_MS + 1_000)).toBe(1);
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.denied).toEqual(["account_wait_expired"]);
  expect(f.rt.executed).toBe(0);
});

// (i)
for (const variant of ["old Runtime (no authority support)", "link without park support"] as const) test(`${variant}: the hold path is kept (no park record, no release), approval releases the held call`, async () => {
  const f = await fixture(variant === "link without park support" ? { park: false, authority: true } : { authority: false });
  await parked(f);
  expect(f.parkRows()).toHaveLength(0);
  expect(f.calls.release).toEqual([]);
  expect(f.calls.dispatch).toHaveLength(1);
  await f.decide("approve");
  await until(async () => (await f.status()) === "completed");
  expect(f.rt.executed).toBe(1);
  expect(f.calls.dispatch).toHaveLength(1);
});

// Finding: an approval / account park of a run that holds a knowledge scope and an MCP mount records the stable names, so a Console restart re-prepares them.
const NAMES = (id: string) => [stableScopeServerId(id), `mcp-mount-${stableMountKey(id)}`];
for (const kind of ["approval", "account"] as const) {
  test(`${kind} park holding a knowledge scope and an MCP mount: the record carries the stable names; after a Console restart the decision re-prepares them under the frozen names, executes once, releases each scope once`, async () => {
    const f = await fixture({ knowledge: true, mcp: true, ...(kind === "account" ? { accountWait: true } : {}) });
    await parked(f, kind === "approval" ? "waiting_for_approval" : "waiting_for_account");
    expect(f.parkRows()[0]).toMatchObject({ kind, scope_held: 1 });
    expect(JSON.parse(f.parkRows()[0]!.scope_names_json as string)).toEqual(NAMES(f.id));
    const first = { knowledge: f.calls.dispatch[0]!.knowledge!, mcp: f.calls.dispatch[0]!.mcp! };
    await f.restart();
    expect(await f.status()).toBe(kind === "approval" ? "waiting_for_approval" : "waiting_for_account");
    const closedBefore = { knowledge: f.knowledge.closed, mcp: f.mcp.closed };
    if (kind === "approval") await f.decide("approve");
    else {
      const revoke = f.side.beginRevoke(f.user, "dws"); f.side.finishRevoke(f.user, "dws", revoke.generation);
      f.connect("dws");
      expect(await f.service.resumeAfterConnect(f.user, f.id)).toBe(true);
    }
    await until(async () => (await f.status()) === "completed");
    const second = f.calls.dispatch[1]!;
    expect(second.continuation).toMatchObject({ personalAuthority: { op: "resume" } });
    expect(second.knowledge!.serverId).toBe(first.knowledge.serverId);
    expect(second.knowledge!.token).not.toBe(first.knowledge.token);
    expect(mcpMountServerName(second.mcp!)).toBe(mcpMountServerName(first.mcp));
    if (kind === "approval") expect(f.rt.executed).toBe(1);
    await until(() => f.knowledge.closed === closedBefore.knowledge + 1 && f.mcp.closed === closedBefore.mcp + 1);
    await Bun.sleep(30);
    expect({ knowledge: f.knowledge.closed - closedBefore.knowledge, mcp: f.mcp.closed - closedBefore.mcp }).toEqual({ knowledge: 1, mcp: 1 });
  });
}

test("approval park holding scopes, Console restart, the knowledge base is unbound before the decision: park_scope_revoked, nothing executes, scopes released once", async () => {
  const f = await fixture({ knowledge: true, mcp: true });
  await parked(f);
  await f.restart();
  f.agent.knowloomKbs = [];
  await f.decide("approve").catch(() => undefined);
  await until(async () => (await f.status()) === "failed");
  expect((await f.service.channelTaskOutcome(f.user, f.id)).reason).toBe("park_scope_revoked");
  expect(f.rt.executed).toBe(0);
  await until(() => f.mcp.closed === 1);
  await Bun.sleep(30);
  // Nothing was granted for the unbound knowledge base (never re-prepared); the re-prepared mount is released with the task, once.
  expect({ knowledgePrepared: f.knowledge.prepared, mcpPrepared: f.mcp.prepared, mcpClosed: f.mcp.closed }).toEqual({ knowledgePrepared: 1, mcpPrepared: 2, mcpClosed: 1 });
});
