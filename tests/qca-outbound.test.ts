import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { A2aCallAdapter } from "../src/accounts/personal-tools/a2a-client.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { A2A_OUTBOUND_V14_SCHEMA, MESSAGE_PARTS_V15_SCHEMA, PERSONAL_COLLABORATION_SCHEMA, PersonalCollaborationStore } from "../src/accounts/personal-tools/collaboration-store.ts";
import { QcaOutboundAdapter, type QcaOutboundOptions } from "../src/accounts/personal-tools/qca-outbound.ts";

const principal = { accountId: "alice", keyId: "desktop-key" };
const target = { ownerAccountId: "alice", agentId: "qca-1", region: "global", templateId: "tmpl_one", identityId: "idn_alice",
  cardUrl: "https://api.qoder.com/api/v1/forward/templates/tmpl_one/a2a/agent-card.json?identity_id=idn_alice" } as const;

function fixture(db: Database, destination: Omit<typeof target, "agentId"> & { agentId: string } = target) {
  const target = destination;
  db.exec(PERSONAL_COLLABORATION_SCHEMA + A2A_OUTBOUND_V14_SCHEMA + MESSAGE_PARTS_V15_SCHEMA);
  const store = new PersonalCollaborationStore(db);
  let now = 1000;
  let authorize: QcaOutboundOptions["authorize"] = () => "allow";
  const open = (currentDb = db) => new QcaOutboundAdapter({ db: currentDb, store: new PersonalCollaborationStore(currentDb), now: () => now,
    authorize: input => authorize(input) });
  const adapter = open();
  adapter.register(principal, target);
  const { record } = store.createCall({ userId: "alice", parentRequestId: "root", parentToolCallId: "tool", callerOwnerAccountId: "alice",
    callerAgentId: "lead", target, chainId: "root", depth: 1, path: ["alice/lead", "alice/qca-1"], deadlineAt: 900000, now, childKind: "a2a" });
  store.recordRemoteTarget(record.callId, { cardUrl: target.cardUrl, auth: "bearer" }, now);
  return { store, callId: record.callId, adapter, open, advance: (ms: number) => { now += ms; }, policy: (policy: typeof authorize) => { authorize = policy; },
    start: (message: string) => adapter.start({ userId: "alice", callId: record.callId, deadlineAt: 900000, target: { ...target, auth: "bearer" }, message }) };
}

describe("Qoder desktop outbound transport", () => {
  test("workspace review and lease bind the caller, and replay publishes a file only once", async () => {
    using db = new Database(":memory:");
    const f = fixture(db, { ...target, agentId: "qca_workspace_global" });
    f.policy(() => "pending");
    await f.start('{"op":"download"}');
    const review = f.adapter.pendingReview("alice")[0]!;
    expect(review.callerAgentId).toBe("lead");
    f.adapter.approve("alice", review.deliveryId, review.digest);
    const lease = f.adapter.claim(principal)!;
    expect(lease.callerAgentId).toBe("lead");
    const report = { deliveryId: lease.deliveryId, leaseId: lease.leaseId, eventId: "event1", state: "completed" as const, uploadId: "upload1" };
    let count = 0;
    const publish = () => { count++; return "revision1"; };
    f.adapter.report(principal, report, publish);
    f.adapter.report(principal, report, publish);
    expect(count).toBe(1);
    expect(f.store.getById(f.callId)?.state).toBe("completed");
  });

  test("holds a proposed message until precisely that call and text are approved", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    f.policy(() => "pending");
    await f.start("approved test input");
    expect(f.adapter.claim(principal)).toBeNull();
    expect(f.adapter.claim({ ...principal, keyId: "another-key" })).toBeNull();

    f.policy(input => input.call.callId === f.callId && input.target.templateId === target.templateId && input.operation === "start" &&
      input.message === "approved test input" ? "allow" : "deny");
    expect(f.adapter.claim(principal)).toMatchObject({ callId: f.callId, operation: "start", message: "approved test input", sessionId: null });
    expect(f.adapter.claim(principal)).toBeNull();
  });

  test("a refreshed desktop credential re-keys the bridge heartbeat instead of stranding the target offline", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    // The desktop login rotates (token expiry or a startup refresh): same owner, new credential hash.
    const rotated = { ...principal, keyId: "desktop-key-refreshed" };
    f.advance(60_001);
    expect(f.adapter.availableTargets("alice")).toMatchObject([{ agentId: "qca-1", online: false }]);
    f.adapter.register(rotated, { ...target, name: "QCA refreshed" });
    expect(f.adapter.availableTargets("alice")).toMatchObject([{ agentId: "qca-1", name: "QCA refreshed", online: true }]);
    f.policy(() => "allow");
    await f.start("synthetic proposal after rotation");
    expect(f.adapter.claim(principal)).toBeNull();
    expect(f.adapter.claim(rotated)).toMatchObject({ callId: f.callId, operation: "start", message: "synthetic proposal after rotation" });
    // Another account's credential never re-keys or claims the target.
    expect(() => f.adapter.register({ accountId: "mallory", keyId: "desktop-key-refreshed" }, target)).toThrow("invalid_input");
    expect(f.adapter.claim({ accountId: "mallory", keyId: "desktop-key-refreshed" })).toBeNull();
  });

  test("publishes only verified live account targets and accepts only an exact, live source approval", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    expect(f.adapter.availableTargets("another-account")).toEqual([]);
    expect(f.adapter.availableTargets("alice")).toMatchObject([{ agentId: "qca-1", name: "qca-1", online: true }]);
    f.policy(() => "pending");
    await f.start("synthetic proposal");
    expect(f.adapter.pendingReview("another-account")).toEqual([]);
    const review = f.adapter.pendingReview("alice")[0]!;
    expect(review).toMatchObject({ callId: f.callId, operation: "start", message: "synthetic proposal" });
    expect(() => f.adapter.approve("alice", review.deliveryId, "0".repeat(64))).toThrow("conflict");
    expect(() => f.adapter.approve("another-account", review.deliveryId, review.digest)).toThrow("not_found");
    f.adapter.approve("alice", review.deliveryId, review.digest);
    expect(f.adapter.pendingReview("alice")).toEqual([]);
    expect(f.adapter.claim(principal)).toMatchObject({ message: "synthetic proposal" });
    f.advance(60_001);
    expect(f.adapter.availableTargets("alice")).toMatchObject([{ online: false }]);
  });

  test("denying an exact review closes the request without yielding its text", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    f.policy(() => "pending");
    await f.start("synthetic proposal");
    const review = f.adapter.pendingReview("alice")[0]!;
    expect(() => f.adapter.deny("alice", review.deliveryId, "0".repeat(64))).toThrow("conflict");
    f.adapter.deny("alice", review.deliveryId, review.digest);
    expect(f.adapter.pendingReview("alice")).toEqual([]);
    expect(f.adapter.claim(principal)).toBeNull();
    expect(f.store.getById(f.callId)).toMatchObject({ state: "failed", reason: "remote_egress_denied" });
  });

  test("renews an authorized lease and refuses renewal when egress is revoked", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    await f.start("synthetic input");
    const first = f.adapter.claim(principal)!;
    f.advance(30_000);
    expect(f.adapter.renew(principal, first.deliveryId, first.leaseId)).toBeGreaterThan(first.leaseExpiresAt);
    f.advance(20_000);
    expect(f.adapter.claim(principal)).toBeNull();
    f.policy(() => "deny");
    expect(() => f.adapter.renew(principal, first.deliveryId, first.leaseId)).toThrow("not_found");
  });

  test("persists the command across reopen and rejects a stolen or superseded lease", async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-qca-outbound-"));
    try {
      const path = join(root, "control.sqlite");
      const db = new Database(path);
      const f = fixture(db);
      await f.start("synthetic review");
      const first = f.adapter.claim(principal)!;
      db.close();
      using reopened = new Database(path);
      const adapter = f.open(reopened);
      expect(adapter.claim(principal)).toBeNull();
      f.advance(first.leaseExpiresAt - 1000);
      const retry = adapter.claim(principal)!;
      expect(retry.deliveryId).toBe(first.deliveryId);
      expect(retry.leaseId).not.toBe(first.leaseId);
      const report = { deliveryId: retry.deliveryId, leaseId: retry.leaseId, eventId: "evt_finish", sessionId: "sess_one", state: "completed", text: "Synthetic result" } as const;
      expect(() => adapter.report({ ...principal, keyId: "another-key" }, report)).toThrow("not_found");
      expect(() => adapter.report(principal, { ...report, leaseId: first.leaseId })).toThrow("not_found");
      adapter.report(principal, report);
      adapter.report(principal, report);
      expect(() => adapter.report(principal, { ...report, text: "modified" })).toThrow("conflict");
      const store = new PersonalCollaborationStore(reopened);
      expect(store.getById(f.callId)).toMatchObject({ state: "completed", resultText: "Synthetic result" });
      expect(store.listMessages("alice", f.callId, 10).map(message => message.text)).toEqual(["Synthetic result"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("binds replies to the existing Forward session and stops late replies after cancellation", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    await f.start("initial synthetic input");
    const first = f.adapter.claim(principal)!;
    const report = { deliveryId: first.deliveryId, leaseId: first.leaseId, eventId: "evt_question", sessionId: "sess_one", state: "input_required", text: "Which example?" } as const;
    f.adapter.report(principal, report);
    expect(f.store.getById(f.callId)).toMatchObject({ state: "input_required", question: "Which example?" });
    // The existing coordinator transitions to running before invoking the remote reply port.
    f.store.transition(f.callId, "running", { now: 1000 });
    await f.adapter.sendInput(f.callId, "a fictional answer");
    const reply = f.adapter.claim(principal)!;
    expect(reply).toMatchObject({ operation: "reply", sessionId: "sess_one", message: "a fictional answer", lastEventId: "evt_question" });
    expect(() => f.adapter.report(principal, { ...report, deliveryId: reply.deliveryId, leaseId: reply.leaseId, eventId: "evt_wrong", sessionId: "sess_other" })).toThrow("conflict");
    await f.adapter.cancel(f.callId);
    const cancel = f.adapter.claim(principal)!;
    expect(cancel).toMatchObject({ operation: "cancel", sessionId: "sess_one", message: null });
    expect(() => f.adapter.report(principal, { ...report, deliveryId: reply.deliveryId, leaseId: reply.leaseId, eventId: "evt_late", state: "completed", text: "too late" })).toThrow("not_found");
    f.adapter.report(principal, { deliveryId: cancel.deliveryId, leaseId: cancel.leaseId, eventId: "evt_cancel", sessionId: "sess_one", state: "cancelled" });
    expect(f.store.getById(f.callId)?.state).toBe("cancelled");
  });

  test("recovers a created session without treating its first input as delivered", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    await f.start("synthetic input");
    const first = f.adapter.claim(principal)!;
    f.adapter.report(principal, { deliveryId: first.deliveryId, leaseId: first.leaseId, eventId: "open_first", sessionId: "sess_one", state: "session_opened" });
    f.advance(46_000);
    expect(f.adapter.claim(principal)).toMatchObject({ deliveryId: first.deliveryId, sessionId: "sess_one", message: "synthetic input" });
    await f.adapter.cancel(f.callId);
    expect(f.adapter.claim(principal)).toMatchObject({ operation: "cancel", sessionId: "sess_one", message: null });
  });

  test("keeps desktop task handles out of generic A2A restart reconciliation", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    await f.start("synthetic input");
    expect(f.store.listOpenRemote()[0]?.callId).toBe(f.callId);
    const a2a = new A2aCallAdapter({ store: f.store, token: () => null, skipReconcile: callId => f.adapter.owns(callId) });
    try {
      expect(await a2a.reconcile()).toMatchObject({ checked: 0, failed: 0 });
      expect(f.store.getById(f.callId)?.state).toBe("submitted");
    } finally {
      a2a.close();
    }
  });

  test("allows collaboration retention to prune outbound commands and receipts", async () => {
    using db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys=ON");
    const f = fixture(db);
    await f.start("synthetic input");
    const first = f.adapter.claim(principal)!;
    f.adapter.report(principal, { deliveryId: first.deliveryId, leaseId: first.leaseId, eventId: "evt_final", sessionId: "sess_one",
      state: "completed", text: "one answer" });
    expect(f.store.prune(2000, 500)).toBe(1);
    expect(f.adapter.owns(f.callId)).toBe(false);
    expect(() => f.adapter.report(principal, { deliveryId: first.deliveryId, leaseId: first.leaseId,
      eventId: "evt_final", sessionId: "sess_one", state: "completed", text: "one answer" })).toThrow("not_found");
  });

  test("rechecks a changed source decision after a claim and rejects revoked registrations", async () => {
    using db = new Database(":memory:");
    const f = fixture(db);
    await f.start("synthetic input");
    const first = f.adapter.claim(principal)!;
    f.policy(() => "deny");
    expect(() => f.adapter.report(principal, { deliveryId: first.deliveryId, leaseId: first.leaseId, eventId: "evt_result", sessionId: "sess_one", state: "completed", text: "too late" })).toThrow("not_found");
    f.adapter.revoke(principal, "alice", "qca-1");
    expect(f.adapter.claim(principal)).toBeNull();
    expect(f.adapter.matches("alice", "qca-1")).toBe(true);
    expect(f.adapter.online("alice", "qca-1")).toBe(false);
    expect(f.store.getById(f.callId)).toMatchObject({ state: "failed", resultText: null });
  });
});
