// C1: a call parked on a disconnected account may continue after the owner reconnects, but only as the SAME principal. The request pin and the
// run's plugin-snapshot account binding move together in one store operation; assertRunActionGrant itself is unchanged for every other path.
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { listPersonalActions } from "../src/accounts/personal-tools/actions.ts";
import { createPersonalParentPort } from "../src/accounts/personal-tools/parent-port.ts";
import { unavailablePersonalActionDriver } from "../src/accounts/personal-tools/action-driver.ts";

const A = "11111111-1111-4111-8111-111111111111";
const NOW = 1_700_000_000_000;
const alice = { subjectId: "person", organizationId: "org", displayName: "Alice" };
const READ = { actionId: "a1.workitem.get", arguments: { id: "WI-1" } };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const path of roots.splice(0)) removeBuiltinFixture(path); });

let installed = new Set<string>();
function connect(store: PersonalControlStore, who = alice) {
  if (!installed.has(store.constructor.name + roots.length)) { installBuiltinFixture(store, A, "a1"); installed.add(store.constructor.name + roots.length); }
  const claim = store.claimProvider(A, "a1", "auth", NOW); const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt, NOW);
  const account = store.activateCandidate(claim, attempt, candidate.generation, who, (["a1", "acode"] as const).map(id => ({ id, ready: true, reason: null })), NOW);
  store.releaseClaim(claim);
  return account;
}
function disconnect(store: PersonalControlStore) { const r = store.beginRevoke(A, "a1", NOW); store.finishRevoke(A, "a1", r.generation, NOW); }
function fixture() {
  installed = new Set();
  const path = realpathSync(mkdtempSync(join(tmpdir(), "personal-repin-test-"))); roots.push(path);
  const store = PersonalControlStore.open(path, { isUserEnabled: () => true }); stores.push(store);
  const first = connect(store);
  const request = store.admitRequest(A, { source: { provider: "web", connectionScope: "web", conversationId: "c", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: "agent", revision: 1 }, input: "do work",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map(a => a.actionId) }, idempotencyKey: randomUUID() }, NOW);
  const claim = store.reserveRuntimeStart(A, request.requestId, store.readRequest(A, request.requestId).revision, NOW);
  const connection = {};
  store.startReservedRuntime(claim, randomUUID, NOW); store.bindReservedRuntime(claim, connection, { runtimeRunId: "rt-a", executionRunId: "ex-a" }, NOW);
  const assignment = store.assertRuntimeConnection(claim, connection).assignment;
  const parent = createPersonalParentPort({ store, driver: unavailablePersonalActionDriver, clock: () => NOW } as never);
  const { admissionRef } = parent.runs.register({ userId: A, requestId: request.requestId, assignment, wait: true });
  const ctx = (callId: string) => ({ runtimeRunId: "rt-a", executionRunId: "ex-a", callId, deadlineAt: null, signal: new AbortController().signal });
  const pre = (callId = "c1") => parent.port.authorize({ admissionRef }, ctx(callId), READ as never, "pre");
  const grant = () => store.assertRunActionGrant(A, request.requestId, "a1.workitem.get");
  const pin = () => store.readRequest(A, request.requestId).accountPins.find(p => p.provider === "a1")!;
  return { path, store, first, requestId: request.requestId, pre, grant, pin, revision: () => store.readRequest(A, request.requestId).revision };
}

describe("repinParkedAccount", () => {
  test("same principal, newer generation: pin and snapshot binding move together, the grant holds again, revision CAS", () => {
    const f = fixture();
    f.grant();
    disconnect(f.store);
    const next = connect(f.store, { ...alice, displayName: "Alice B" });
    expect(next.generation).not.toBe(f.first.generation);
    expect(() => f.grant()).toThrow(); // a reconnect alone grants nothing
    const before = f.revision();
    expect(() => f.store.repinParkedAccount(A, f.requestId, before + 1, "a1", NOW)).toThrow(); // stale revision
    const result = f.store.repinParkedAccount(A, f.requestId, before, "a1", NOW);
    expect(result.status).toBe("repinned");
    expect(f.pin().generation).toBe(next.generation);
    expect(f.revision()).toBe(before + 1);
    f.grant();
    expect(f.store.snapshots().get(f.requestId)!.entries.find(e => e.ref.pluginId === "a1")!.accountGeneration).toBe(next.generation);
    expect(f.store.repinParkedAccount(A, f.requestId, f.revision(), "a1", NOW).status).toBe("not_ready"); // already current: no second move
    // a second disconnect/reconnect cycle chains from the effective generation
    disconnect(f.store); const third = connect(f.store);
    expect(f.store.repinParkedAccount(A, f.requestId, f.revision(), "a1", NOW).status).toBe("repinned");
    expect(f.pin().generation).toBe(third.generation); f.grant();
  });
  test("a different external identity changes nothing and the grant keeps failing", () => {
    const f = fixture();
    disconnect(f.store);
    connect(f.store, { subjectId: "someone-else", organizationId: "org", displayName: "Mallory" });
    const before = f.revision(), pin = f.pin();
    expect(f.store.repinParkedAccount(A, f.requestId, before, "a1", NOW)).toEqual({ status: "identity_changed" });
    expect(f.revision()).toBe(before); expect(f.pin()).toEqual(pin);
    expect(() => f.grant()).toThrow();
    // the organization is part of the identity
    disconnect(f.store); connect(f.store, { ...alice, organizationId: "other-org" });
    expect(f.store.repinParkedAccount(A, f.requestId, f.revision(), "a1", NOW)).toEqual({ status: "identity_changed" });
  });
  test("a disconnected account is not ready; a revoked request is refused", () => {
    const f = fixture();
    disconnect(f.store);
    expect(f.store.repinParkedAccount(A, f.requestId, f.revision(), "a1", NOW)).toEqual({ status: "not_ready" });
    connect(f.store);
    f.store.revokeRequest(A, f.requestId, NOW);
    expect(() => f.store.repinParkedAccount(A, f.requestId, f.revision(), "a1", NOW)).toThrow();
  });
  test("other paths are unchanged: revalidateRequestAccount alone does not re-bind the snapshot, so the grant still fails", () => {
    const f = fixture();
    disconnect(f.store); const next = connect(f.store);
    f.store.revalidateRequestAccount(A, f.requestId, f.revision(), "a1", next.generation);
    expect(() => f.grant()).toThrow();
    expect(f.store.snapshots().get(f.requestId)!.entries.find(e => e.ref.pluginId === "a1")!.accountGeneration).toBe(f.first.generation);
  });
  test("a run with no re-pin reads its frozen snapshot exactly as before", () => {
    const f = fixture();
    expect(f.store.snapshots().get(f.requestId)!.entries.find(e => e.ref.pluginId === "a1")!.accountGeneration).toBe(f.first.generation);
    f.grant();
  });
});

describe("parent port: park path", () => {
  test("a connected pinned account: the admission-class read is allowed", async () => {
    const f = fixture();
    expect((await f.pre()).status).toBe("allow");
  });
  test("a disconnected pinned account waits (reason account), it is not denied", async () => {
    const f = fixture();
    disconnect(f.store);
    const decision = await f.pre();
    expect(decision).toMatchObject({ status: "wait", reason: "account" });
  });
  test("reconnected as the same principal but not yet re-pinned: still a wait; after the re-pin the call is allowed", async () => {
    const f = fixture();
    disconnect(f.store); connect(f.store);
    expect(await f.pre()).toMatchObject({ status: "wait", reason: "account" });
    expect(f.store.repinParkedAccount(A, f.requestId, f.revision(), "a1", NOW).status).toBe("repinned");
    expect((await f.pre()).status).toBe("allow");
  });
  test("reconnected as another principal: deny with account_identity_changed, never a wait", async () => {
    const f = fixture();
    disconnect(f.store); connect(f.store, { subjectId: "someone-else", organizationId: "org", displayName: "Mallory" });
    expect(await f.pre()).toEqual({ status: "deny", code: "personal_account_identity_changed" });
  });
  test("a revoked request denies even with a disconnected account", async () => {
    const f = fixture();
    disconnect(f.store); f.store.revokeRequest(A, f.requestId, NOW);
    expect(await f.pre()).toEqual({ status: "deny", code: "personal_request_revoked" });
  });
});
