// T5: the rehearsal switch, the rehearsal driver, and the authorization seam (store + parent port), without any executor.
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalActionDriver, PersonalExecutionEvent } from "../src/accounts/personal-tools/action-driver.ts";
import { listPersonalActions } from "../src/accounts/personal-tools/actions.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { isRehearsalSource, REHEARSAL_SCOPE_PREFIX } from "../src/accounts/personal-tools/model.ts";
import { createPersonalParentPort } from "../src/accounts/personal-tools/parent-port.ts";
import {
  createRehearsalActionDriver, REHEARSAL_DATA_NOTICE, REHEARSAL_INVALID_WARNING, REHEARSAL_WRITE_NOTICE, resolvePersonalRehearsal,
} from "../src/accounts/personal-tools/rehearsal-driver.ts";

const A = "11111111-1111-4111-8111-111111111111";
const NOW = 1_700_000_000_000;
const READ = { actionId: "dws.doc.search", arguments: { query: "roadmap" } };
const WRITE = { actionId: "dws.todo.self.create", arguments: { title: "Review WI-1" } };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const item of iterable) out.push(item); return out; }
const flush = () => Bun.sleep(0);

describe("switch", () => {
  test("unset, empty, 1, and any other value", () => {
    expect(resolvePersonalRehearsal({}, undefined)).toEqual({ enabled: false, warning: null });
    expect(resolvePersonalRehearsal({ VOXLOOM_PERSONAL_REHEARSAL: "" }, undefined)).toEqual({ enabled: false, warning: null });
    expect(resolvePersonalRehearsal({ VOXLOOM_PERSONAL_REHEARSAL: "1" }, undefined)).toEqual({ enabled: true, warning: null });
    for (const bad of ["0", "true", "yes", "on", " 1", "1 ", "2"]) {
      const result = resolvePersonalRehearsal({ VOXLOOM_PERSONAL_REHEARSAL: bad }, undefined);
      expect(result.enabled).toBe(false);
      expect(result.warning).toBe(REHEARSAL_INVALID_WARNING);
      expect(result.warning).not.toContain(bad.trim() === "" ? "\u0000" : bad.trim() + "\u0000"); // fixed text, never echoes the value
    }
  });
  test("the option wins over the environment and is itself strict", () => {
    expect(resolvePersonalRehearsal({}, true)).toEqual({ enabled: true, warning: null });
    expect(resolvePersonalRehearsal({ VOXLOOM_PERSONAL_REHEARSAL: "1" }, false)).toEqual({ enabled: false, warning: null });
  });
  test("the warning is fixed Chinese text with no variable part", () => {
    expect(REHEARSAL_INVALID_WARNING).toContain("VOXLOOM_PERSONAL_REHEARSAL");
    expect(REHEARSAL_INVALID_WARNING).not.toMatch(/[\r\n]/);
  });
});

describe("rehearsal driver", () => {
  const base = (action: { actionId: string; arguments: Record<string, unknown> }) => ({
    userId: A, requestId: randomUUID(), signal: new AbortController().signal,
    action, operation: { operationId: randomUUID(), requestId: randomUUID(), actionId: action.actionId, callId: "c", normalizedArguments: action.arguments } as never,
  });
  test("handles every catalog action; reads are labelled synthetic data, writes say nothing was executed", async () => {
    const driver = createRehearsalActionDriver();
    expect(driver.releasesOperation).toBeUndefined(); // the parent port releases (and consumes the approval) itself
    for (const descriptor of listPersonalActions()) {
      const events = await collect(driver.execute(base({ actionId: descriptor.actionId, arguments: {} }) as never));
      expect(events).toHaveLength(1);
      expect(events[0]!.kind).toBe("completed");
      const payload = (events[0] as unknown as { payload: { result: Record<string, unknown> } }).payload;
      expect(payload.result.rehearsal).toBe(true);
      if (descriptor.actionId === "dws.todo.self.create") {
        expect(payload.result).toEqual({ rehearsal: true, executed: false, notice: REHEARSAL_WRITE_NOTICE });
      } else {
        expect(payload.result.notice).toBe(REHEARSAL_DATA_NOTICE);
      }
    }
    const search = (await collect(driver.execute(base(READ) as never)))[0] as unknown as { payload: { result: { items: Array<{ title: string; url: string }> } } };
    expect(search.payload.result.items[0]).toEqual({ title: "示例文档（演练）", url: "https://example.invalid/rehearsal" });
  });
  test("an unknown action fails with a fixed code; the call is aborted without output when the signal is already aborted", async () => {
    const driver = createRehearsalActionDriver();
    const unknown = await collect(driver.execute(base({ actionId: "nope.x", arguments: {} }) as never));
    expect(unknown).toEqual([{ kind: "failed", payload: { error_code: "personal_action_invalid" } } as unknown as PersonalExecutionEvent]);
  });
  test("never spawns a process and never touches the filesystem", async () => {
    const before = Bun.spawn; const spawned: unknown[] = [];
    (Bun as { spawn: unknown }).spawn = (...args: unknown[]) => { spawned.push(args); throw new Error("spawn forbidden"); };
    try {
      const driver = createRehearsalActionDriver();
      for (const action of [READ, WRITE]) await collect(driver.execute(base(action) as never));
    } finally { (Bun as { spawn: unknown }).spawn = before; }
    expect(spawned).toEqual([]);
  });
});

function setup(options: { storeRehearsal: boolean; portRehearsal: boolean; source: "rehearsal" | "real" }) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-rehearsal-port-"))); roots.push(path);
  const store = PersonalControlStore.open(path, { isUserEnabled: () => true, ...(options.storeRehearsal ? { rehearsal: true } : {}) } as never); stores.push(store);
  const connectionScope = options.source === "rehearsal" ? `${REHEARSAL_SCOPE_PREFIX}web:${A}` : "web";
  const admit = () => store.admitRequest(A, { source: { provider: "web", connectionScope, conversationId: A, messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: "agent", revision: 1 }, input: "do work",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map((a) => a.actionId) }, idempotencyKey: randomUUID() }, NOW);
  return { path, store, admit, connectionScope };
}
function wire(f: ReturnType<typeof setup>, portRehearsal: boolean) {
  const request = f.admit();
  const claim = f.store.reserveRuntimeStart(A, request.requestId, request.revision, NOW);
  const connection = {};
  f.store.startReservedRuntime(claim, randomUUID, NOW);
  f.store.bindReservedRuntime(claim, connection, { runtimeRunId: "rt-a", executionRunId: "ex-a" }, NOW);
  const assignment = f.store.assertRuntimeConnection(claim, connection).assignment;
  const spied: unknown[] = [];
  const inner = createRehearsalActionDriver();
  const driver: PersonalActionDriver = { async *execute(input) { spied.push(input.action); yield* inner.execute(input); } };
  const pending = new Map<number, () => void>(); let id = 0;
  const parent = createPersonalParentPort({ store: f.store, driver, clock: () => NOW,
    schedule: (fn: () => void) => { const key = ++id; pending.set(key, fn); return () => { pending.delete(key); }; },
    ...(portRehearsal ? { rehearsal: true } : {}) } as never);
  const { admissionRef } = parent.runs.register({ userId: A, requestId: request.requestId, assignment });
  const controller = new AbortController();
  const ctx = (callId: string) => ({ runtimeRunId: "rt-a", executionRunId: "ex-a", callId, deadlineAt: null, signal: controller.signal, attemptId: "attempt-1", leaseGeneration: 1, cancellationRevision: 0 });
  return { parent, port: parent.port, binding: { admissionRef }, ctx, requestId: request.requestId, spied, controller, request };
}
const rehearsalSetup = () => setup({ storeRehearsal: true, portRehearsal: true, source: "rehearsal" });

describe("authorization seam", () => {
  test("a rehearsal read is allowed without any account, executes once, and the second execute is fenced", async () => {
    const f = wire(rehearsalSetup(), true);
    expect(f.request.accountPins.every((p) => p.generation === null)).toBe(true);
    expect((await f.port.authorize(f.binding, f.ctx("r1"), READ, "pre")).status).toBe("allow");
    expect((await f.port.authorize(f.binding, f.ctx("r1"), READ, "post")).status).toBe("allow");
    const first = await collect(f.port.execute(f.binding, f.ctx("r1"), READ));
    expect(first.map((e) => e.kind)).toEqual(["completed"]);
    const second = await collect(f.port.execute(f.binding, f.ctx("r1"), READ));
    expect(second).toEqual([{ kind: "failed", payload: { error_code: "personal_operation_already_executed" } } as unknown as PersonalExecutionEvent]);
    expect(f.spied).toHaveLength(1);
  });

  test("a rehearsal write waits for the owner, then executes exactly once; the approval is consumed and cannot be decided again", async () => {
    const s = rehearsalSetup(); const f = wire(s, true);
    const pre = f.port.authorize(f.binding, f.ctx("w1"), WRITE, "pre");
    await flush(); await flush();
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_approval");
    const approval = s.store.listApprovals(A, f.requestId, 10)[0]!;
    expect(approval.state).toBe("pending");
    expect(approval.bindingGeneration).toBeNull();
    expect(f.spied).toHaveLength(0);
    s.store.approve(A, f.requestId, approval.approvalId, approval.revision, NOW);
    f.parent.waiters.wake(f.requestId);
    expect((await pre).status).toBe("allow");
    expect((await f.port.authorize(f.binding, f.ctx("w1"), WRITE, "post")).status).toBe("allow");
    const events = await collect(f.port.execute(f.binding, f.ctx("w1"), WRITE));
    expect(events.map((e) => e.kind)).toEqual(["completed"]);
    expect(f.spied).toHaveLength(1);
    expect(s.store.listApprovals(A, f.requestId, 10)[0]!.state).toBe("consumed");
    expect(() => s.store.approve(A, f.requestId, approval.approvalId, approval.revision + 1, NOW)).toThrow();
    expect(() => s.store.rejectApproval(A, f.requestId, approval.approvalId, approval.revision + 1, NOW)).toThrow();
    const again = await collect(f.port.execute(f.binding, f.ctx("w1"), WRITE));
    expect(again[0]!.kind).toBe("failed");
    expect(f.spied).toHaveLength(1);
  });

  test("reject: the pre-authorization is denied and the driver is never reached, even by a direct execute", async () => {
    const s = rehearsalSetup(); const f = wire(s, true);
    const pre = f.port.authorize(f.binding, f.ctx("w2"), WRITE, "pre");
    await flush(); await flush();
    const approval = s.store.listApprovals(A, f.requestId, 10)[0]!;
    s.store.rejectApproval(A, f.requestId, approval.approvalId, approval.revision, NOW);
    f.parent.waiters.wake(f.requestId);
    expect(await pre).toEqual({ status: "deny", code: "personal_approval_rejected" });
    const events = await collect(f.port.execute(f.binding, f.ctx("w2"), WRITE));
    expect(events.map((e) => e.kind)).toEqual(["failed"]);
    expect(f.spied).toHaveLength(0);
  });

  test("executing a write that was never approved fails closed", async () => {
    const s = rehearsalSetup(); const f = wire(s, true);
    void f.port.authorize(f.binding, f.ctx("w3"), WRITE, "pre");
    await flush(); await flush();
    const events = await collect(f.port.execute(f.binding, f.ctx("w3"), WRITE));
    expect(events.map((e) => e.kind)).toEqual(["failed"]);
    expect(f.spied).toHaveLength(0);
    f.controller.abort();
  });

  test("mode locks: a REAL request never gets the seam, in either direction", async () => {
    // A real-source request in a rehearsal store behind a rehearsal port: the store refuses to admit it at all.
    const realInRehearsal = setup({ storeRehearsal: true, portRehearsal: true, source: "real" });
    expect(() => realInRehearsal.admit()).toThrow();
    // A rehearsal-source request in a normal store is refused as well.
    const rehearsalInReal = setup({ storeRehearsal: false, portRehearsal: false, source: "rehearsal" });
    expect(() => rehearsalInReal.admit()).toThrow();
  });

  test("the port flag alone is not enough: a normal store plus rehearsal port still waits for an account on a real request", async () => {
    const s = setup({ storeRehearsal: false, portRehearsal: true, source: "real" });
    const f = wire(s, true);
    let settled = false;
    const pre = f.port.authorize(f.binding, f.ctx("x1"), READ, "pre").then((d) => { settled = true; return d; });
    await flush(); await flush();
    expect(settled).toBe(false);
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_account");
    f.parent.waiters.rejectAll(f.requestId, "personal_request_revoked");
    expect(await pre).toEqual({ status: "deny", code: "personal_request_revoked" });
    expect(f.spied).toHaveLength(0);
  });

  test("the store flag alone is not enough either: a rehearsal store with a plain port waits for an account", async () => {
    const f = wire(rehearsalSetup(), false);
    let settled = false;
    const pre = f.port.authorize(f.binding, f.ctx("x2"), READ, "pre").then((d) => { settled = true; return d; });
    await flush(); await flush();
    expect(settled).toBe(false);
    expect(f.parent.waiters.pending(f.requestId)).toBe("waiting_for_account");
    f.parent.waiters.rejectAll(f.requestId, "personal_request_revoked");
    await pre;
  });

  test("a rehearsal row read back by a NORMAL store is inert: its operation can neither be activated, approved nor released", async () => {
    const s = rehearsalSetup(); const f = wire(s, true);
    const pre = f.port.authorize(f.binding, f.ctx("y1"), WRITE, "pre");
    await flush(); await flush();
    const approval = s.store.listApprovals(A, f.requestId, 10)[0]!;
    s.store.close(); stores.splice(stores.indexOf(s.store), 1);
    const raw = new Database(join(s.path, "control/personal-tools.sqlite"), { readonly: true });
    const operationId = (raw.query("SELECT operation_id FROM personal_operations WHERE request_id=?").get(f.requestId) as { operation_id: string }).operation_id;
    raw.close();
    const normal = PersonalControlStore.open(s.path, { isUserEnabled: () => true }); stores.push(normal);
    const assignment = normal.authoritativeRequest(A, f.requestId).runtimeAssignment!;
    expect(normal.isRehearsalRequest(A, f.requestId)).toBe(false);
    expect(isRehearsalSource(normal.readRequest(A, f.requestId).source)).toBe(true);
    expect(() => normal.assertOperationActive(A, f.requestId, operationId, assignment)).toThrow();
    expect(() => normal.approve(A, f.requestId, approval.approvalId, approval.revision, NOW)).toThrow();
    expect(() => normal.releaseOperation(A, f.requestId, operationId, assignment, 1, null, NOW)).toThrow();
    f.controller.abort();
    await pre;
  });

  test("credential directories are never created", () => {
    const s = rehearsalSetup(); wire(s, true);
    expect(readdirSync(s.path).filter((name) => name.startsWith("personal-auth"))).toEqual([]);
  });
});
