import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChannelLedgerError, ChannelTaskLedger, CHANNEL_LEDGER_SCHEMA_VERSION, PLATFORM_OWNER_ACCOUNT_ID,
  type ChannelLedgerErrorCode, type SubmitIntakeInput,
} from "../src/accounts/personal-tools/channel-ledger.ts";

const roots: string[] = [];
const open: ChannelTaskLedger[] = [];
afterEach(() => {
  for (const l of open.splice(0)) { try { l.close(); } catch { /* already closed */ } }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function tmp(): string { const r = mkdtempSync(join(tmpdir(), "channel-ledger-")); roots.push(r); return r; }
let clock = 1_000_000;
function ledger(root: string): ChannelTaskLedger {
  const l = ChannelTaskLedger.open(root, { now: () => clock });
  open.push(l);
  return l;
}
const dbPath = (root: string): string => join(root, "control", "channel-tasks.sqlite");
const OWNER = randomUUID();
const { displayName: _name, ...SENDER_KEY } = { clientId: "ding-app", corpId: "corp-1", subjectKind: "staff" as const, subjectId: "staff-1", displayName: "Ada" };
function intake(over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput {
  return {
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", installationId: "inst-1",
    conversationId: "cid-1", conversationKind: "direct", messageId: "m-1",
    sender: { clientId: "ding-app", corpId: "corp-1", subjectKind: "staff", subjectId: "staff-1", displayName: "Ada" },
    agentOwnerId: OWNER, agentId: "assistant", agentRevision: 3, text: "hello secret body", ...over,
  };
}
function code(fn: () => unknown): ChannelLedgerErrorCode | undefined {
  try { fn(); } catch (e) { if (e instanceof ChannelLedgerError) return e.code; throw e; }
  return undefined;
}
function raw(root: string): Database { return new Database(dbPath(root), { readonly: true }); }
const mode = (p: string): number => statSync(p).mode & 0o777;

describe("storage", () => {
  test("directory 0700, files 0600, pragmas", () => {
    const root = tmp();
    const l = ledger(root);
    l.submitIntake(intake());
    expect(mode(join(root, "control"))).toBe(0o700);
    expect(mode(dbPath(root))).toBe(0o600);
    for (const s of ["-wal", "-shm"]) if (existsSync(dbPath(root) + s)) expect(mode(dbPath(root) + s)).toBe(0o600);
    const db = raw(root);
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
    expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    db.close();
  });
  test("symlinked control/ and symlinked database are refused", () => {
    const root = tmp(); const other = tmp();
    symlinkSync(other, join(root, "control"));
    expect(code(() => ChannelTaskLedger.open(root))).toBe("UNSAFE_STORAGE");
    const root2 = tmp(); mkdirSync(join(root2, "control"), { mode: 0o700 });
    symlinkSync(join(other, "x.sqlite"), dbPath(root2));
    expect(code(() => ChannelTaskLedger.open(root2))).toBe("UNSAFE_STORAGE");
  });
  test("unknown higher user_version is refused", () => {
    const root = tmp();
    ledger(root).close();
    const db = new Database(dbPath(root)); db.exec(`PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION + 1}`); db.close();
    expect(code(() => ChannelTaskLedger.open(root))).toBe("UNAVAILABLE");
  });
  test("ingress_isolated: default 0, stamped, first write wins on redelivery, v3 database migrates", () => {
    const root = tmp();
    const l = ledger(root);
    const plain = l.submitIntake(intake({ messageId: "a" })).intakeId;
    const stamped = l.submitIntake(intake({ messageId: "b", ingressIsolated: true })).intakeId;
    expect(l.getIntake(plain)?.ingressIsolated).toBe(false);
    expect(l.getIntake(stamped)?.ingressIsolated).toBe(true);
    expect(l.submitIntake(intake({ messageId: "b", ingressIsolated: false })).created).toBe(false);
    expect(l.submitIntake(intake({ messageId: "a", ingressIsolated: true })).created).toBe(false);
    expect(l.getIntake(stamped)?.ingressIsolated).toBe(true);
    expect(l.getIntake(plain)?.ingressIsolated).toBe(false);
    expect(code(() => l.submitIntake(intake({ messageId: "c", ingressIsolated: "yes" as never })))).toBe("INVALID_INPUT");
    l.close();
    const db = new Database(dbPath(root));
    db.exec("DROP TABLE stream_record; ALTER TABLE intake DROP COLUMN images_json; ALTER TABLE intake DROP COLUMN ingress_isolated; PRAGMA user_version=3");
    db.close();
    const again = ledger(root);
    expect(again.getIntake(plain)?.ingressIsolated).toBe(false);
    expect(again.submitIntake(intake({ messageId: "d", ingressIsolated: true })).created).toBe(true);
    expect(raw(root).query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
    again.close();
  });
  test("reopening keeps data", () => {
    const root = tmp();
    const a = ledger(root); const { intakeId } = a.submitIntake(intake()); a.close();
    expect(ledger(root).getIntake(intakeId)?.state).toBe("queued");
  });
});

describe("submitIntake", () => {
  test("findIntakeByRequest returns the task intake that admitted the request", () => {
    const l = ledger(tmp());
    const requestId = randomUUID();
    const a = l.submitIntake(intake()).intakeId;
    const claimed = l.claimIntake("o", { limit: 1, staleAfterMs: 1000 });
    expect(claimed).toHaveLength(1);
    expect(l.findIntakeByRequest(requestId)).toBeNull();
    l.settleIntake("o", a, { outcome: "task", userId: randomUUID(), requestId });
    expect(l.findIntakeByRequest(requestId)).toMatchObject({ intakeId: a, requestId, outcome: "task" });
    expect(l.findIntakeByRequest(randomUUID())).toBeNull();
  });
  test("idempotent, digest and identity conflicts, separate Agents", () => {
    const l = ledger(tmp());
    const first = l.submitIntake(intake());
    expect(first.created).toBe(true);
    const again = l.submitIntake(intake());
    expect(again).toEqual({ intakeId: first.intakeId, created: false });
    expect(code(() => l.submitIntake(intake({ text: "different" })))).toBe("CONFLICT");
    expect(code(() => l.submitIntake(intake({ sender: { ...intake().sender, subjectId: "staff-2" } })))).toBe("CONFLICT");
    expect(code(() => l.submitIntake(intake({ agentRevision: 4 })))).toBe("CONFLICT");
    const other = l.submitIntake(intake({ agentId: "other-agent" }));
    expect(other.created).toBe(true);
    expect(other.intakeId).not.toBe(first.intakeId);
    const view = l.getIntake(first.intakeId)!;
    expect(view.connectionScope).toBe("dingtalk:ding-app:corp-1");
    expect(JSON.parse(view.sourceKey)).toEqual(["dingtalk", "dingtalk:ding-app:corp-1", "cid-1", "m-1", OWNER, "assistant"]);
    expect(view.state).toBe("queued");
  });
  test("empty corp id is accepted", () => {
    const l = ledger(tmp());
    const r = l.submitIntake(intake({ sender: { ...intake().sender, corpId: "" } }));
    expect(l.getIntake(r.intakeId)?.connectionScope).toBe("dingtalk:ding-app:");
  });
  test("strict validation without echoing input", () => {
    const l = ledger(tmp());
    const secret = "SECRET-VALUE-XYZ";
    const bad: Array<Partial<SubmitIntakeInput>> = [
      { agentOwnerId: `${secret}-not-a-uuid` }, { hostAccountId: "ABCDEF00-0000-4000-8000-000000000000" },
      { conversationId: `${secret}\u0007` }, { messageId: "" }, { messageId: "x".repeat(513) },
      { text: "   " }, { text: "" }, { text: "a".repeat(64 * 1024 + 1) }, { text: `${secret}\ud800` },
      { conversationKind: `${secret}` as never }, { provider: "slack" as never }, { agentRevision: -1 }, { agentRevision: 1.5 },
      { sender: { ...intake().sender, subjectKind: "x" as never } }, { sender: { ...intake().sender, clientId: `a\nb${secret}` } },
      { ...({ extra: secret } as object) },
    ];
    for (const b of bad) {
      try { l.submitIntake(intake(b)); throw new Error("accepted"); } catch (e) {
        expect(e).toBeInstanceOf(ChannelLedgerError);
        expect((e as ChannelLedgerError).code).toBe("INVALID_INPUT");
        expect((e as Error).message).not.toContain("SECRET");
        expect((e as Error).message).not.toContain("hello");
      }
    }
    expect(l.listIntake({ limit: 10 })).toHaveLength(0);
    expect(code(() => l.submitIntake(intake({ text: "a".repeat(64 * 1024) })))).toBeUndefined();
  });
});

describe("claim and settle", () => {
  test("body on claim, NULL after settle, owner checks, no reclaim of settled", () => {
    const root = tmp();
    const l = ledger(root);
    const { intakeId } = l.submitIntake(intake());
    const [claimed] = l.claimIntake("serve-a", { limit: 5, staleAfterMs: 60_000 });
    expect(claimed!.text).toBe("hello secret body");
    expect(claimed!.state).toBe("claimed");
    const db = raw(root);
    const body = (): string | null => db.query<{ body: string | null }, [string]>("SELECT body FROM intake WHERE intake_id=?").get(intakeId)!.body;
    expect(body()).toBe("hello secret body");
    expect(code(() => l.settleIntake("someone-else", intakeId, { outcome: "reply" }))).toBe("CONFLICT");
    const userId = randomUUID(); const requestId = randomUUID();
    l.settleIntake("serve-a", intakeId, { outcome: "task", userId, requestId, reason: "ok_started", expiresAt: clock + 10 });
    expect(body()).toBeNull();
    const view = l.getIntake(intakeId)!;
    expect(view).toMatchObject({ state: "settled", outcome: "task", userId, requestId, reason: "ok_started" });
    expect(view.bodyDigest).toHaveLength(64);
    // identical settle is a no-op; different is CONFLICT
    l.settleIntake("serve-a", intakeId, { outcome: "task", userId, requestId, reason: "ok_started", expiresAt: clock + 10 });
    expect(code(() => l.settleIntake("serve-a", intakeId, { outcome: "rejected" }))).toBe("CONFLICT");
    expect(l.claimIntake("serve-b", { limit: 5, staleAfterMs: 0 })).toHaveLength(0);
    expect(code(() => l.settleIntake("serve-a", randomUUID(), { outcome: "reply" }))).toBe("NOT_FOUND");
    expect(code(() => l.settleIntake("serve-a", intakeId, { outcome: "bogus" as never }))).toBe("INVALID_INPUT");
    expect(code(() => l.settleIntake("serve-a", intakeId, { outcome: "task", userId: "nope" }))).toBe("INVALID_INPUT");
    db.close();
  });
  test("user id is not accepted at submit", () => {
    const l = ledger(tmp());
    expect(code(() => l.submitIntake({ ...intake(), userId: randomUUID() } as never))).toBe("INVALID_INPUT");
  });
  test("claim order, limit and stale re-claim", () => {
    const l = ledger(tmp());
    clock += 1; l.submitIntake(intake({ messageId: "a" }));
    clock += 1; l.submitIntake(intake({ messageId: "b" }));
    clock += 1; l.submitIntake(intake({ messageId: "c" }));
    const first = l.claimIntake("w1", { limit: 2, staleAfterMs: 1000 });
    expect(first.map((r) => r.messageId)).toEqual(["a", "b"]);
    expect(l.claimIntake("w2", { limit: 5, staleAfterMs: 1000 }).map((r) => r.messageId)).toEqual(["c"]);
    expect(l.claimIntake("w2", { limit: 5, staleAfterMs: 1000 })).toHaveLength(0);
    clock += 1001;
    const re = l.claimIntake("w3", { limit: 5, staleAfterMs: 1000 });
    expect(re.map((r) => r.messageId).sort()).toEqual(["a", "b", "c"]);
    expect(re.every((r) => r.claimOwner === "w3" && r.text === "hello secret body")).toBe(true);
    // the crashed owner can no longer settle
    expect(code(() => l.settleIntake("w1", re[0]!.intakeId, { outcome: "reply" }))).toBe("CONFLICT");
  });
  test("two instances on one file (as two processes)", () => {
    const root = tmp();
    const a = ledger(root); const b = ledger(root);
    for (let n = 0; n < 6; n++) a.submitIntake(intake({ messageId: `m${n}` }));
    const dup = b.submitIntake(intake({ messageId: "m0" }));
    expect(dup.created).toBe(false);
    const seen: string[] = [];
    for (let n = 0; n < 4; n++) {
      for (const [name, inst] of [["a", a], ["b", b]] as const) seen.push(...inst.claimIntake(name, { limit: 1, staleAfterMs: 60_000 }).map((r) => r.messageId));
    }
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    expect(b.listIntake({ limit: 10, state: "claimed" })).toHaveLength(6);
  });
});

describe("outbox", () => {
  const settled = (l: ChannelTaskLedger, over: Partial<SubmitIntakeInput> = {}): string => {
    const { intakeId } = l.submitIntake(intake(over));
    return intakeId;
  };
  test("idempotent enqueue, seq, defaults from the intake", () => {
    const l = ledger(tmp());
    const id = settled(l);
    const a = l.enqueueDelivery({ intakeId: id, dedupeKey: "ack", kind: "ack", audience: "initiator", text: "got it" });
    expect(a.created).toBe(true);
    expect(l.enqueueDelivery({ intakeId: id, dedupeKey: "ack", kind: "ack", audience: "initiator", text: "got it" })).toEqual({ deliveryId: a.deliveryId, created: false });
    expect(code(() => l.enqueueDelivery({ intakeId: id, dedupeKey: "ack", kind: "ack", audience: "initiator", text: "other" }))).toBe("CONFLICT");
    l.enqueueDelivery({ intakeId: id, dedupeKey: "result", kind: "result", audience: "initiator", text: "done", targetKind: "direct" });
    const [d1, d2] = l.listDeliveries({ intakeId: id });
    expect([d1!.seq, d2!.seq]).toEqual([1, 2]);
    expect(d1).toMatchObject({ targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", conversationId: "cid-1", conversationKind: "direct", recipient: null, state: "queued", attempts: 0 });
    expect(d2!.recipient).toEqual({ subjectKind: "staff", subjectId: "staff-1" });
    expect(code(() => l.enqueueDelivery({ intakeId: randomUUID(), dedupeKey: "x", kind: "ack", audience: "public", text: "t" }))).toBe("NOT_FOUND");
  });
  test("target requirements", () => {
    const l = ledger(tmp());
    const id = settled(l);
    const base = { intakeId: id, kind: "notice" as const, audience: "public" as const, text: "t" };
    expect(code(() => l.enqueueDelivery({ ...base, dedupeKey: "r1", targetKind: "robot" }))).toBe("INVALID_INPUT");
    expect(code(() => l.enqueueDelivery({ ...base, dedupeKey: "r2", targetKind: "conversation", robotId: "bot" }))).toBe("INVALID_INPUT");
    expect(code(() => l.enqueueDelivery({ ...base, dedupeKey: "r3", targetKind: "conversation", recipient: { subjectKind: "staff", subjectId: "s" } }))).toBe("INVALID_INPUT");
    expect(code(() => l.enqueueDelivery({ ...base, dedupeKey: "r4", targetKind: "direct", recipient: { subjectKind: "bad" as never, subjectId: "s" } }))).toBe("INVALID_INPUT");
    l.enqueueDelivery({ ...base, dedupeKey: "ok1", targetKind: "robot", robotId: "bot-1" });
    l.enqueueDelivery({ ...base, dedupeKey: "ok2", targetKind: "direct", recipient: { subjectKind: "open", subjectId: "o-9" } });
    const rows = l.listDeliveries({ intakeId: id });
    expect(rows[0]).toMatchObject({ targetKind: "robot", robotId: "bot-1", recipient: null });
    expect(rows[1]!.recipient).toEqual({ subjectKind: "open", subjectId: "o-9" });
    expect(code(() => l.enqueueDelivery({ ...base, text: "x".repeat(400_001), dedupeKey: "big" }))).toBe("INVALID_INPUT");
    expect(code(() => l.enqueueDelivery({ ...base, text: " ", dedupeKey: "blank" }))).toBe("INVALID_INPUT");
  });
  test("ordering, retry scheduling, body clearing, owner checks", () => {
    const root = tmp();
    const l = ledger(root);
    const id = settled(l);
    const mk = (key: string, text: string): string => l.enqueueDelivery({ intakeId: id, dedupeKey: key, kind: "status", audience: "initiator", text }).deliveryId;
    const d1 = mk("a", "one"); const d2 = mk("b", "two"); const d3 = mk("c", "three");
    const db = raw(root);
    const body = (d: string): string | null => db.query<{ body: string | null }, [string]>("SELECT body FROM outbox WHERE delivery_id=?").get(d)!.body;
    const claim = (now?: number) => l.claimDeliveries("pump", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10, ...(now === undefined ? {} : { now }) });
    const first = claim();
    expect(first.map((r) => r.deliveryId)).toEqual([d1]);
    expect(first[0]).toMatchObject({ text: "one", attempts: 1, state: "sending" });
    expect(claim()).toHaveLength(0);
    expect(code(() => l.settleDelivery("intruder", d1, { status: "sent" }))).toBe("CONFLICT");
    // retry keeps the body and blocks later seqs until due
    l.settleDelivery("pump", d1, { status: "retry", errorCode: "send_timeout", nextAttemptAt: clock + 5000 });
    expect(body(d1)).toBe("one");
    expect(l.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "queued", errorCode: "send_timeout", nextAttemptAt: clock + 5000 });
    expect(claim()).toHaveLength(0);
    expect(claim(clock + 4999)).toHaveLength(0);
    const again = claim(clock + 5000);
    expect(again.map((r) => [r.deliveryId, r.attempts])).toEqual([[d1, 2]]);
    l.settleDelivery("pump", d1, { status: "sent" });
    expect(body(d1)).toBeNull();
    expect(l.listDeliveries({ intakeId: id })[0]!.sentAt).toBe(clock);
    l.settleDelivery("pump", d1, { status: "sent" }); // no-op
    expect(code(() => l.settleDelivery("pump", d1, { status: "failed", errorCode: "x" }))).toBe("CONFLICT");
    // seq 2 failing terminally also releases seq 3 and clears its body
    expect(claim().map((r) => r.deliveryId)).toEqual([d2]);
    l.settleDelivery("pump", d2, { status: "failed", errorCode: "recipient_gone" });
    expect(body(d2)).toBeNull();
    expect(claim().map((r) => r.deliveryId)).toEqual([d3]);
    expect(code(() => l.settleDelivery("pump", d3, { status: "retry", errorCode: "x" } as never))).toBe("INVALID_INPUT");
    expect(code(() => l.settleDelivery("pump", d3, { status: "failed", errorCode: "Bad Code" }))).toBe("INVALID_INPUT");
    db.close();
  });
  test("host account filter and limit", () => {
    const l = ledger(tmp());
    const other = randomUUID();
    const a = settled(l, { messageId: "a" });
    const b = settled(l, { messageId: "b", hostAccountId: other });
    l.enqueueDelivery({ intakeId: a, dedupeKey: "k", kind: "ack", audience: "initiator", text: "for owner" });
    l.enqueueDelivery({ intakeId: b, dedupeKey: "k", kind: "ack", audience: "initiator", text: "for other" });
    expect(l.claimDeliveries("p", { hostAccountId: other, limit: 5 }).map((r) => r.text)).toEqual(["for other"]);
    expect(l.claimDeliveries("p", { hostAccountId: other, limit: 5 })).toHaveLength(0);
    expect(l.claimDeliveries("p", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 5 }).map((r) => r.text)).toEqual(["for owner"]);
  });
  test("two intakes proceed independently; limit applies", () => {
    const l = ledger(tmp());
    const ids = ["a", "b", "c"].map((m) => settled(l, { messageId: m }));
    for (const id of ids) for (const k of ["x", "y"]) l.enqueueDelivery({ intakeId: id, dedupeKey: k, kind: "ack", audience: "initiator", text: k });
    const got = l.claimDeliveries("p", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 2 });
    expect(got).toHaveLength(2);
    expect(got.every((r) => r.seq === 1)).toBe(true);
  });
  test("releaseStale returns crashed sends to the queue", () => {
    const l = ledger(tmp());
    const id = settled(l);
    l.enqueueDelivery({ intakeId: id, dedupeKey: "k", kind: "ack", audience: "initiator", text: "t" });
    l.claimDeliveries("p1", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 });
    expect(l.releaseStale(undefined, { staleAfterMs: 1000 })).toBe(0);
    clock += 1000;
    expect(l.releaseStale("p2", { staleAfterMs: 1000 })).toBe(0);
    expect(l.releaseStale("p1", { staleAfterMs: 1000 })).toBe(1);
    expect(l.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "queued", claimOwner: null, attempts: 1 });
    const again = l.claimDeliveries("p3", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 });
    expect(again[0]).toMatchObject({ attempts: 2, text: "t" });
    expect(code(() => l.settleDelivery("p1", again[0]!.deliveryId, { status: "sent" }))).toBe("CONFLICT");
  });
  test("a late settle by a superseded claim of the same owner is refused; the current claim settles", () => {
    const l = ledger(tmp());
    const id = settled(l);
    l.enqueueDelivery({ intakeId: id, dedupeKey: "k", kind: "ack", audience: "initiator", text: "t" });
    const first = l.claimDeliveries("p1", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    clock += 1000;
    expect(l.releaseStale(undefined, { staleAfterMs: 1000 })).toBe(1);
    const second = l.claimDeliveries("p1", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    expect([first.attempts, second.attempts]).toEqual([1, 2]);
    expect(code(() => l.settleDelivery("p1", first.deliveryId, { status: "sent" }, first.attempts))).toBe("CONFLICT");
    expect(l.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "sending", attempts: 2 });
    l.settleDelivery("p1", second.deliveryId, { status: "sent" }, second.attempts);
    expect(l.listDeliveries({ intakeId: id })[0]).toMatchObject({ state: "sent" });
  });
  test("releaseStale marks the row as resent after an unknown outcome; a plain retry does not", () => {
    const l = ledger(tmp());
    const id = settled(l);
    l.enqueueDelivery({ intakeId: id, dedupeKey: "k", kind: "ack", audience: "initiator", text: "t" });
    const first = l.claimDeliveries("p1", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    expect(first.resentAfterUnknown).toBe(0);
    l.settleDelivery("p1", first.deliveryId, { status: "retry", errorCode: "send_failed", nextAttemptAt: 0 }, first.attempts);
    const second = l.claimDeliveries("p1", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    expect(second.resentAfterUnknown).toBe(0);
    clock += 1000;
    l.releaseStale(undefined, { staleAfterMs: 1000 });
    const third = l.claimDeliveries("p2", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 })[0]!;
    expect(third).toMatchObject({ attempts: 3, resentAfterUnknown: 1 });
    expect(l.listDeliveries({ intakeId: id })[0]).toMatchObject({ resentAfterUnknown: 1 });
  });
  test("a schema 21 database gains the resend counter, keeping its rows", () => {
    const root = tmp(); const l = ledger(root);
    const id = settled(l);
    const { deliveryId } = l.enqueueDelivery({ intakeId: id, dedupeKey: "k", kind: "ack", audience: "initiator", text: "t" });
    l.close();
    const db = new Database(dbPath(root));
    db.exec("ALTER TABLE outbox DROP COLUMN resent_after_unknown; PRAGMA user_version=21;");
    db.close();
    const upgraded = ledger(root);
    expect(upgraded.listDeliveries({ intakeId: id })).toMatchObject([{ deliveryId, state: "queued", resentAfterUnknown: 0 }]);
    upgraded.close();
    const check = raw(root);
    expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
    check.close();
  });
});

describe("views and prune", () => {
  test("views never expose a body", () => {
    const l = ledger(tmp());
    const { intakeId } = l.submitIntake(intake());
    l.enqueueDelivery({ intakeId, dedupeKey: "k", kind: "ack", audience: "initiator", text: "private outbound" });
    const dump = JSON.stringify([l.getIntake(intakeId), l.listIntake({ limit: 5 }), l.listDeliveries({ intakeId })]);
    expect(dump).not.toContain("hello secret body");
    expect(dump).not.toContain("private outbound");
    expect(JSON.stringify(l.findOpenIntakeBySender({ ...SENDER_KEY, conversationId: "cid-1", agentOwnerId: OWNER, agentId: "assistant" }))).not.toContain("secret");
    expect(l.getIntake(randomUUID())).toBeNull();
  });
  test("findOpenIntakeBySender matches only the exact identity, newest first, max 20", () => {
    const l = ledger(tmp());
    const settle = (over: Partial<SubmitIntakeInput>): string => {
      clock += 1;
      const { intakeId } = l.submitIntake(intake(over));
      l.claimIntake("w", { limit: 100, staleAfterMs: 1e9 });
      l.settleIntake("w", intakeId, { outcome: "task" });
      return intakeId;
    };
    const key = { ...SENDER_KEY, conversationId: "cid-1", agentOwnerId: OWNER, agentId: "assistant" };
    const mine1 = settle({ messageId: "1" });
    const mine2 = settle({ messageId: "2" });
    settle({ messageId: "3", sender: { ...intake().sender, corpId: "corp-2" } });
    settle({ messageId: "4", sender: { ...intake().sender, subjectKind: "open" } });
    settle({ messageId: "5", conversationId: "cid-2" });
    settle({ messageId: "6", agentId: "other" });
    settle({ messageId: "7", agentOwnerId: randomUUID() });
    l.submitIntake(intake({ messageId: "8" })); // unsettled
    expect(l.findOpenIntakeBySender(key).map((r) => r.intakeId)).toEqual([mine2, mine1]);
    expect(l.findOpenIntakeBySender({ ...key, corpId: "" })).toHaveLength(0);
    for (let n = 10; n < 40; n++) settle({ messageId: `m${n}` });
    expect(l.findOpenIntakeBySender(key)).toHaveLength(20);
  });
  test("prune removes old settled rows and keeps rows with non-terminal deliveries", () => {
    const root = tmp();
    const l = ledger(root);
    const mk = (m: string): string => {
      const { intakeId } = l.submitIntake(intake({ messageId: m }));
      return intakeId;
    };
    const done = mk("done"); const pending = mk("pending"); const live = mk("live");
    l.claimIntake("w", { limit: 2, staleAfterMs: 1e9 }); // done, pending
    l.settleIntake("w", done, { outcome: "reply" });
    l.settleIntake("w", pending, { outcome: "reply" });
    l.enqueueDelivery({ intakeId: done, dedupeKey: "k", kind: "ack", audience: "initiator", text: "t" });
    l.enqueueDelivery({ intakeId: pending, dedupeKey: "k", kind: "ack", audience: "initiator", text: "t" });
    const [d] = l.claimDeliveries("p", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 }); // whichever sorts first
    l.settleDelivery("p", d!.deliveryId, { status: "sent" });
    clock += 10_000;
    expect(l.prune({ olderThanMs: 20_000 })).toEqual({ intake: 0, deliveries: 0 });
    const result = l.prune({ olderThanMs: 5_000 });
    expect(result).toEqual({ intake: 1, deliveries: 1 }); // the one whose delivery is terminal; the other still queued
    expect(l.getIntake(live)?.state).toBe("queued");
    const remaining = l.listIntake({ limit: 10 }).map((r) => r.intakeId).sort();
    expect(remaining).toHaveLength(2);
    expect(remaining).toContain(live);
    // once its delivery is terminal the other can go too
    const left = remaining.find((x) => x !== live)!;
    const [d2] = l.claimDeliveries("p", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 });
    expect(d2!.intakeId).toBe(left);
    l.settleDelivery("p", d2!.deliveryId, { status: "failed", errorCode: "gone" });
    expect(l.prune({ olderThanMs: 5_000 })).toEqual({ intake: 1, deliveries: 1 });
  });
});

test("openReadOnly creates nothing, exposes the views without bodies, and cannot write", () => {
  const root = mkdtempSync(join(tmpdir(), "channel-ledger-ro-"));
  try {
    expect(ChannelTaskLedger.openReadOnly(root)).toBeNull();
    expect(existsSync(join(root, "control"))).toBe(false);
    const ledger = ChannelTaskLedger.open(root);
    const { intakeId } = ledger.submitIntake({
      provider: "dingtalk", hostAccountId: "00000000-0000-4000-8000-000000000000", connectionId: "conn-1", installationId: "inst-1",
      conversationId: "conv-1", conversationKind: "direct", messageId: "msg-ro", agentOwnerId: "00000000-0000-4000-8000-000000000000",
      agentId: "agent-1", agentRevision: 1, text: "private words",
      sender: { clientId: "client-1", corpId: "corp-1", subjectKind: "staff", subjectId: "staff-1", displayName: "Alice" },
    });
    const reader = ChannelTaskLedger.openReadOnly(root)!;
    try {
      const rows = reader.listIntake({ limit: 10 });
      expect(rows.map((row) => row.intakeId)).toEqual([intakeId]);
      expect(JSON.stringify(rows)).not.toContain("private words");
      expect(() => reader.claimIntake("reader", { limit: 1, staleAfterMs: 1000 })).toThrow();
      expect(ledger.getIntake(intakeId)?.state).toBe("queued");
    } finally { reader.close(); ledger.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ordering is per destination stream: a retrying robot push does not hold back the conversation message queued after it", () => {
  const root = mkdtempSync(join(tmpdir(), "channel-ledger-stream-"));
  const ledger = ChannelTaskLedger.open(root);
  try {
    const { intakeId } = ledger.submitIntake(intake({ messageId: "msg-stream" }));
    const host = intake().hostAccountId;
    const robot = ledger.enqueueDelivery({ intakeId, dedupeKey: "result:robot", kind: "result", audience: "public", targetKind: "robot", robotId: "bot-1", text: "R" });
    ledger.enqueueDelivery({ intakeId, dedupeKey: "ack", kind: "ack", audience: "conversation", text: "A" });
    ledger.enqueueDelivery({ intakeId, dedupeKey: "result", kind: "result", audience: "conversation", text: "B" });
    const first = ledger.claimDeliveries("pump", { hostAccountId: host, limit: 10 });
    // The robot push and the first conversation message go out together; the second conversation message waits for the first only.
    expect(first.map((d) => d.dedupeKey).sort()).toEqual(["ack", "result:robot"]);
    ledger.settleDelivery("pump", robot.deliveryId, { status: "retry", errorCode: "send_failed", nextAttemptAt: Date.now() + 60_000 });
    ledger.settleDelivery("pump", first.find((d) => d.dedupeKey === "ack")!.deliveryId, { status: "sent" });
    expect(ledger.claimDeliveries("pump", { hostAccountId: host, limit: 10 }).map((d) => d.dedupeKey)).toEqual(["result"]);
  } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

test("image intake survives reopen, participates in deduplication, stays out of views, and is cleared on settle", () => {
  const root = tmp(); let l = ledger(root);
  const image = { mime: "image/png", filename: "photo.png", dataBase64: "AQID" };
  const input = { ...intake(), images: [image] };
  const admitted = l.submitIntake(input);
  l.close(); l = ledger(root);
  expect(JSON.stringify(l.getIntake(admitted.intakeId))).not.toContain("AQID");
  expect(l.claimIntake("owner", { limit: 1, staleAfterMs: 0 })[0]?.images).toEqual([image]);
  expect(() => l.submitIntake({ ...input, images: [{ ...image, dataBase64: "BAUG" }] })).toThrow();
  l.settleIntake("owner", admitted.intakeId, { outcome: "rejected", reason: "fixture" });
  const db = new Database(join(root, "control/channel-tasks.sqlite"));
  expect(db.query("select images_json from intake where intake_id=?").get(admitted.intakeId)).toEqual({ images_json: null }); db.close();
});


test("v5 ledger upgrade preserves queued text and original text idempotency", () => {
  const root = tmp(); const l = ledger(root); const input = intake();
  const original = l.submitIntake(input); l.close();
  const raw = new Database(join(root, "control", "channel-tasks.sqlite"));
  raw.exec("ALTER TABLE intake DROP COLUMN images_json; PRAGMA user_version=5"); raw.close();
  const upgraded = ledger(root);
  expect(upgraded.submitIntake(input)).toEqual({ intakeId: original.intakeId, created: false });
  expect(upgraded.claimIntake("upgrade", { limit: 1, staleAfterMs: 1000 })[0]).toMatchObject({ text: input.text });
});

describe("parked intake (pending_binding)", () => {
  const TTL = 900_000;
  const rawRow = (root: string, id: string) => { const db = raw(root); try { return db.query<{ body: string | null; state: string; outcome: string | null; reason: string | null; expires_at: number | null; claim_owner: string | null }, [string]>("SELECT body,state,outcome,reason,expires_at,claim_owner FROM intake WHERE intake_id=?").get(id)!; } finally { db.close(); } };
  function parked(l: ChannelTaskLedger, over: Partial<SubmitIntakeInput> = {}, owner = "w1"): string {
    const { intakeId } = l.submitIntake(intake(over));
    const [c] = l.claimIntake(owner, { limit: 1, staleAfterMs: 60_000 });
    expect(c!.intakeId).toBe(intakeId);
    l.parkIntake(owner, intakeId, { expiresAt: clock + TTL });
    return intakeId;
  }

  test("park keeps the body, is claim-owner checked and never shows in views", () => {
    const root = tmp(); const l = ledger(root);
    const { intakeId } = l.submitIntake(intake({ messageId: "p1" }));
    expect(code(() => l.parkIntake("w1", intakeId, { expiresAt: clock + TTL }))).toBe("CONFLICT"); // still queued
    l.claimIntake("w1", { limit: 1, staleAfterMs: 60_000 });
    expect(code(() => l.parkIntake("other", intakeId, { expiresAt: clock + TTL }))).toBe("CONFLICT");
    expect(code(() => l.parkIntake("w1", intakeId, { expiresAt: -1 }))).toBe("INVALID_INPUT");
    expect(code(() => l.parkIntake("w1", randomUUID(), { expiresAt: clock + TTL }))).toBe("NOT_FOUND");
    l.parkIntake("w1", intakeId, { expiresAt: clock + TTL });
    expect(rawRow(root, intakeId)).toMatchObject({ body: "hello secret body", state: "settled", outcome: "pending_binding", expires_at: clock + TTL });
    const view = l.getIntake(intakeId)!;
    expect(view).toMatchObject({ state: "settled", outcome: "pending_binding", expiresAt: clock + TTL });
    expect(JSON.stringify(view)).not.toContain("secret");
    expect(JSON.stringify(l.listIntake({ limit: 10 }))).not.toContain("secret");
  });

  test("settleIntake refuses pending_binding", () => {
    const l = ledger(tmp());
    l.submitIntake(intake({ messageId: "s1" }));
    const [c] = l.claimIntake("w1", { limit: 1, staleAfterMs: 60_000 });
    expect(code(() => l.settleIntake("w1", c!.intakeId, { outcome: "pending_binding", expiresAt: clock + TTL }))).toBe("INVALID_INPUT");
    expect(l.getIntake(c!.intakeId)).toMatchObject({ state: "claimed" });
  });

  test("claimParked returns unexpired parked rows with text; release keeps the original expiry; a final settle clears the body", () => {
    const root = tmp(); const l = ledger(root);
    const a = parked(l, { messageId: "a" });
    clock += 1000;
    const b = parked(l, { messageId: "b" });
    const got = l.claimParkedIntake("w2", { limit: 1, now: clock });
    expect(got.map((r) => [r.intakeId, r.text, r.state, r.claimOwner])).toEqual([[a, "hello secret body", "claimed", "w2"]]);
    expect(rawRow(root, a)).toMatchObject({ state: "claimed", body: "hello secret body" });
    expect(l.claimParkedIntake("w3", { limit: 5, now: clock }).map((r) => r.intakeId)).toEqual([b]);
    expect(code(() => l.releaseParkedIntake("w3", a))).toBe("CONFLICT");
    l.releaseParkedIntake("w2", a);
    expect(rawRow(root, a)).toMatchObject({ state: "settled", outcome: "pending_binding", expires_at: clock - 1000 + TTL, body: "hello secret body" });
    const again = l.claimParkedIntake("w2", { limit: 5, now: clock });
    expect(again.map((r) => r.intakeId)).toEqual([a]);
    l.settleIntake("w2", a, { outcome: "rejected", reason: "sender_not_allowed" });
    expect(rawRow(root, a)).toMatchObject({ state: "settled", outcome: "rejected", body: null });
    expect(l.claimParkedIntake("w2", { limit: 5, now: clock })).toEqual([]);
  });

  test("two instances never claim the same parked row", () => {
    const root = tmp(); const l1 = ledger(root); const l2 = ledger(root);
    for (let i = 0; i < 4; i += 1) parked(l1, { messageId: `m${i}` });
    const first = l1.claimParkedIntake("a", { limit: 3, now: clock });
    const second = l2.claimParkedIntake("b", { limit: 3, now: clock });
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(1);
    expect(new Set([...first, ...second].map((r) => r.intakeId)).size).toBe(4);
  });

  test("expired rows are not claimable; expire rejects them with binding_expired and clears the body", () => {
    const root = tmp(); const l = ledger(root);
    const a = parked(l, { messageId: "a" });
    clock += TTL - 1;
    expect(l.expireParkedIntake({ now: clock, limit: 10 })).toEqual([]);
    clock += 1;
    expect(l.claimParkedIntake("w", { limit: 10, now: clock })).toEqual([]);
    const gone = l.expireParkedIntake({ now: clock, limit: 10 });
    expect(gone.map((v) => v.intakeId)).toEqual([a]);
    expect(JSON.stringify(gone)).not.toContain("secret");
    expect(rawRow(root, a)).toMatchObject({ state: "settled", outcome: "rejected", reason: "binding_expired", body: null });
    expect(l.expireParkedIntake({ now: clock, limit: 10 })).toEqual([]);
  });

  test("keeps only the newest 5 parked rows per exact identity; the older ones expire without a notice", () => {
    const root = tmp(); const l = ledger(root);
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) { clock += 10; ids.push(parked(l, { messageId: `c${i}` })); }
    const other = parked(l, { messageId: "o", sender: { clientId: "ding-app", corpId: "corp-1", subjectKind: "open", subjectId: "staff-1", displayName: "Ada" } });
    for (const id of ids.slice(0, 2)) expect(rawRow(root, id)).toMatchObject({ outcome: "rejected", reason: "binding_expired", body: null });
    for (const id of [...ids.slice(2), other]) expect(rawRow(root, id)).toMatchObject({ outcome: "pending_binding" });
    for (const id of ids) expect(l.listDeliveries({ intakeId: id })).toEqual([]);
  });

  test("expiry and the per-identity cap clear parked private images with the text", () => {
    const root = tmp(); const l = ledger(root);
    const image = { mime: "image/png", filename: "private.png", dataBase64: "AQID" };
    const ids = Array.from({ length: 6 }, (_, index) => {
      clock += 1;
      return parked(l, { messageId: `image-${index}`, images: [image] });
    });
    const db = raw(root);
    const stored = (id: string) => db.query("SELECT body,images_json FROM intake WHERE intake_id=?").get(id);
    expect(stored(ids[0]!)).toEqual({ body: null, images_json: null });
    expect(stored(ids[1]!)).toMatchObject({ images_json: JSON.stringify([image]) });
    clock += TTL;
    l.expireParkedIntake({ now: clock, limit: 10 });
    for (const id of ids) expect(stored(id)).toEqual({ body: null, images_json: null });
    db.close();
  });

  test("prune keeps parked rows until they expire", () => {
    const l = ledger(tmp());
    const a = parked(l, { messageId: "a" });
    clock += 10;
    expect(l.prune({ olderThanMs: 0 })).toEqual({ intake: 0, deliveries: 0 });
    expect(l.getIntake(a)).not.toBeNull();
    clock += TTL;
    l.expireParkedIntake({ now: clock, limit: 10 });
    expect(l.prune({ olderThanMs: 0 }).intake).toBe(1);
  });
});


test("knowledge access is task-durable, owner-bound and refuses a stale session atomically", () => {
  const root = tmp(), l = ledger(root), requestId = randomUUID();
  const input = intake(), { intakeId } = l.submitIntake(input);
  l.claimIntake("console", { limit: 1, staleAfterMs: 1000 });
  l.settleIntake("console", intakeId, { outcome: "task", userId: OWNER, requestId });
  const session = l.openSession({ userId: OWNER, agentOwnerId: OWNER, agentId: input.agentId, connectionScope: "dingtalk:ding-app:corp-1", conversationId: input.conversationId });
  expect(l.requestUsedKnowledge(OWNER, requestId)).toBe(false);
  expect(code(() => l.markRequestPrivateContext(randomUUID(), requestId))).toBe("NOT_FOUND");
  expect(code(() => l.markRequestKnowledgeAccess(randomUUID(), requestId, session.scopeKey, session.epoch))).toBe("CONFLICT");
  const reset = l.resetSession(session.scopeKey);
  expect(code(() => l.markRequestKnowledgeAccess(OWNER, requestId, session.scopeKey, session.epoch))).toBe("CONFLICT");
  expect(l.requestUsedKnowledge(OWNER, requestId)).toBe(false);
  expect(l.getSession(session.scopeKey)?.taintedAt).toBeNull();
  l.markRequestKnowledgeAccess(OWNER, requestId, reset.scopeKey, reset.epoch);
  expect(l.getSession(session.scopeKey)?.taintedAt).not.toBeNull();
  l.resetSession(session.scopeKey); l.close();
  const restarted = ledger(root);
  expect(restarted.requestUsedKnowledge(OWNER, requestId)).toBe(true);
  expect(restarted.requestUsedKnowledge(randomUUID(), requestId)).toBe(false);
  expect(restarted.getSession(session.scopeKey)?.taintedAt).toBeNull();
});

test.each(["schedule", "group-partition"] as const)("knowledge access follows the admitted %s scope without widening ownership or epoch", partition => {
  const root = tmp(), l = ledger(root), requestId = randomUUID();
  const input = intake(), { intakeId } = l.submitIntake(input);
  l.claimIntake("console", { limit: 1, staleAfterMs: 1000 });
  const base = { userId: OWNER, agentOwnerId: OWNER, agentId: input.agentId, connectionScope: "dingtalk:ding-app:corp-1", conversationId: input.conversationId };
  const ordinary = l.openSession(base);
  const isolated = l.openSession({ ...base, ...(partition === "schedule"
    ? { conversationId: `${base.conversationId}:schedule:occurrence` }
    : { connectionScope: `${base.connectionScope}:group-shared-v1:partition` }) });
  l.noteIntakeScope(intakeId, isolated.scopeKey);
  l.settleIntake("console", intakeId, { outcome: "task", userId: OWNER, requestId });
  for (const [user, key, epoch] of [
    [randomUUID(), isolated.scopeKey, isolated.epoch],
    [OWNER, ordinary.scopeKey, ordinary.epoch],
    [OWNER, isolated.scopeKey, isolated.epoch + 1],
  ] as const) expect(code(() => l.markRequestKnowledgeAccess(user, requestId, key, epoch))).toBe("CONFLICT");
  expect(l.requestUsedKnowledge(OWNER, requestId)).toBe(false);
  l.markRequestKnowledgeAccess(OWNER, requestId, isolated.scopeKey, isolated.epoch);
  expect(l.requestUsedKnowledge(OWNER, requestId)).toBe(true);
  expect(l.getSession(isolated.scopeKey)?.taintedAt).not.toBeNull();
  expect(l.getSession(ordinary.scopeKey)?.taintedAt).toBeNull();
  l.resetSession(isolated.scopeKey);
  expect(code(() => l.markRequestKnowledgeAccess(OWNER, requestId, isolated.scopeKey, isolated.epoch))).toBe("CONFLICT");
  expect(l.getSession(isolated.scopeKey)?.taintedAt).toBeNull();
});

describe("independent release-line migrations", () => {
  // GitLab v4/v5/v6 added streams/fallback/images; Origin v4/v5/v6 added
  // ingress isolation/streams/fallback. Equal versions do not mean equal schemas.
  for (const line of ["GitLab", "Origin"] as const) for (const version of [1, 2, 3, 4, 5, 6, 7]) {
    test(`${line} v${version} upgrades preserving queued requests, sessions and stream state`, () => {
      const root = tmp(); const l = ledger(root);
      const hasIngress = version >= 7 || line === "Origin" && version >= 4;
      const hasStreams = version >= (line === "GitLab" ? 4 : 5);
      const hasFallback = version >= (line === "GitLab" ? 5 : 6);
      const hasImages = version >= 7 || line === "GitLab" && version >= 6;
      const image = { mime: "image/png", filename: "private.png", dataBase64: "AQID" };
      const input = intake({ ingressIsolated: hasIngress, ...(hasImages ? { images: [image] } : {}) });
      const { intakeId } = l.submitIntake(input);
      const { deliveryId } = l.enqueueDelivery({ intakeId, dedupeKey: "ack", kind: "ack", audience: "conversation", text: "queued receipt" });
      const sessionKey = { userId: OWNER, agentOwnerId: OWNER, agentId: input.agentId, connectionScope: "dingtalk:app:corp", conversationId: input.conversationId };
      const session = l.openSession(sessionKey);
      l.markSessionTainted(session.scopeKey, session.epoch);
      l.ensureStreamRecord({ streamId: "retained-stream", intakeId, targetKind: "conversation", hostAccountId: input.hostAccountId, connectionId: input.connectionId, conversationId: input.conversationId, conversationKind: input.conversationKind, mode: "streaming" });
      l.publishStreamVersion("retained-stream", 3, "draft");
      l.close();
      const db = new Database(dbPath(root));
      db.exec("ALTER TABLE intake DROP COLUMN knowledge_tainted_at;");
      if (version === 1) db.exec("DROP TABLE sessions;");
      if (version < 3) for (const name of ["result_robot_id", "result_robot_binding_id", "result_robot_note"]) db.exec(`ALTER TABLE intake DROP COLUMN ${name};`);
      if (!hasIngress) db.exec("ALTER TABLE intake DROP COLUMN ingress_isolated;");
      if (!hasImages) db.exec("ALTER TABLE intake DROP COLUMN images_json;");
      if (!hasStreams) db.exec("DROP TABLE stream_record;");
      else if (!hasFallback) db.exec("DROP INDEX IF EXISTS stream_record_pending; ALTER TABLE stream_record DROP COLUMN fallback_state;");
      else db.exec("UPDATE stream_record SET fallback_state='required';");
      db.exec(`PRAGMA user_version=${version}`);
      db.close();

      const upgraded = ledger(root);
      expect(upgraded.getIntake(intakeId)).toMatchObject({ state: "queued", ingressIsolated: hasIngress });
      expect(JSON.stringify(upgraded.listIntake({ limit: 10 }))).not.toContain("AQID");
      expect(upgraded.submitIntake(input)).toEqual({ intakeId, created: false });
      const [claimed] = upgraded.claimIntake("upgrade", { limit: 1, staleAfterMs: 1000 });
      expect(claimed).toMatchObject({ intakeId, text: input.text, ingressIsolated: hasIngress });
      expect(claimed?.images ?? []).toEqual(hasImages ? [image] : []);
      expect(upgraded.listDeliveries({ intakeId })).toMatchObject([{ deliveryId, state: "queued" }]);
      const restored = upgraded.openSession(sessionKey);
      expect(restored.epoch).toBe(session.epoch);
      expect(restored.taintedAt).toBe(version === 1 ? null : clock);
      if (hasStreams) expect(upgraded.streamRecord("retained-stream")).toMatchObject({ targetVersion: 3, fallbackState: hasFallback ? "required" : "none" });
      else expect(upgraded.streamRecord("retained-stream")).toBeNull();
      upgraded.ensureStreamRecord({ streamId: "new-stream", intakeId, targetKind: "conversation", hostAccountId: input.hostAccountId, connectionId: input.connectionId, conversationId: input.conversationId, conversationKind: input.conversationKind, mode: "streaming" });
      expect(upgraded.streamRecord("new-stream")?.fallbackState).toBe("none");
      const raw = new Database(dbPath(root), { readonly: true });
      expect(raw.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
      expect(raw.query<{ images_json: string | null }, [string]>("SELECT images_json FROM intake WHERE intake_id=?").get(intakeId)?.images_json).toBe(hasImages ? JSON.stringify([image]) : null);
      raw.close(); upgraded.close();
      expect(ledger(root).getIntake(intakeId)?.state).toBe("claimed");
    });
  }
});

describe("schema 9: workbench provider and account subjects", () => {
  const workbench = (over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => intake({
    provider: "workbench", hostAccountId: OWNER, connectionId: "wb-conn", installationId: "inst-wb", conversationId: "wb-cid", messageId: "wm-1",
    sender: { clientId: "wb-conn", corpId: OWNER, subjectKind: "account", subjectId: OWNER, displayName: "Ada" }, ...over,
  });
  test("a fresh ledger stores workbench intake with an account sender and a derived connection scope", () => {
    const l = ledger(tmp());
    const { intakeId, created } = l.submitIntake(workbench());
    expect(created).toBe(true);
    expect(l.getIntake(intakeId)).toMatchObject({ provider: "workbench", connectionScope: `workbench:wb-conn:${OWNER}`, sender: { subjectKind: "account", subjectId: OWNER } });
    expect(l.submitIntake(workbench())).toEqual({ intakeId, created: false });
    const { deliveryId } = l.enqueueDelivery({ intakeId, dedupeKey: "r", kind: "result", audience: "initiator", targetKind: "direct", text: "ok" });
    expect(l.listDeliveries({ intakeId })).toMatchObject([{ deliveryId, recipient: { subjectKind: "account", subjectId: OWNER } }]);
    expect(code(() => l.submitIntake(workbench({ messageId: "x", sender: { clientId: "c", corpId: "k", subjectKind: "robot" as never, subjectId: "s", displayName: "" } })))).toBe("INVALID_INPUT");
  });
  test("a schema 8 database is rebuilt forward-only: rows, deliveries, streams and sessions survive, and workbench becomes legal", () => {
    const root = tmp(); const l = ledger(root);
    const old = l.submitIntake(intake()).intakeId;
    const { deliveryId } = l.enqueueDelivery({ intakeId: old, dedupeKey: "ack", kind: "ack", audience: "conversation", text: "queued receipt" });
    l.ensureStreamRecord({ streamId: "s-old", intakeId: old, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", conversationId: "cid-1", conversationKind: "direct", mode: "streaming" });
    l.publishStreamVersion("s-old", 2, "draft");
    const session = l.openSession({ userId: OWNER, agentOwnerId: OWNER, agentId: "assistant", connectionScope: "dingtalk:ding-app:corp-1", conversationId: "cid-1" });
    l.close();
    // Recreate the v8 shape: the same tables and indexes with the narrow CHECK constraints (a stock SQLite cannot edit them in place).
    const db = new Database(dbPath(root));
    const schema = db.query<{ type: string; name: string; sql: string }, []>("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name IN ('intake','outbox','stream_record','intake_state_received','intake_sender','outbox_ready','stream_record_intake')").all();
    const narrowSql = (sql: string) => sql.replaceAll("('dingtalk','workbench')", "('dingtalk')").replaceAll("('staff','open','account')", "('staff','open')");
    expect(schema.some(row => row.sql.includes("'workbench'"))).toBe(true);
    db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;");
    db.transaction(() => {
      for (const row of schema.filter(row => row.type === "index")) db.exec(`DROP INDEX ${row.name}`);
      for (const row of schema.filter(row => row.type === "table")) db.exec(`ALTER TABLE ${row.name} RENAME TO ${row.name}_keep`);
      for (const row of schema.filter(row => row.type === "table")) db.exec(narrowSql(row.sql));
      for (const row of schema.filter(row => row.type === "table")) db.exec(`INSERT INTO ${row.name} SELECT * FROM ${row.name}_keep; DROP TABLE ${row.name}_keep;`);
      for (const row of schema.filter(row => row.type === "index")) db.exec(row.sql);
    })();
    db.exec("PRAGMA user_version=8;");
    db.close();
    const narrow = new Database(dbPath(root));
    narrow.exec("PRAGMA foreign_keys=ON");
    expect(() => narrow.run("UPDATE intake SET provider='workbench' WHERE intake_id=?", [old])).toThrow();
    narrow.close();

    const upgraded = ledger(root);
    expect(upgraded.getIntake(old)).toMatchObject({ provider: "dingtalk", state: "queued" });
    expect(upgraded.listDeliveries({ intakeId: old })).toMatchObject([{ deliveryId, state: "queued" }]);
    expect(upgraded.streamRecord("s-old")).toMatchObject({ targetVersion: 2 });
    expect(upgraded.openSession({ userId: OWNER, agentOwnerId: OWNER, agentId: "assistant", connectionScope: "dingtalk:ding-app:corp-1", conversationId: "cid-1" }).scopeKey).toBe(session.scopeKey);
    const wb = upgraded.submitIntake(workbench());
    expect(wb.created).toBe(true);
    expect(upgraded.enqueueDelivery({ intakeId: wb.intakeId, dedupeKey: "r", kind: "result", audience: "initiator", targetKind: "direct", text: "ok" }).created).toBe(true);
    upgraded.close();
    const check = raw(root);
    expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
    expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(check.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE '%_v8'").all()).toEqual([]);
    expect(check.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('intake_state_received','intake_sender','outbox_ready','stream_record_intake')").get()?.n).toBe(4);
    check.close();
    expect(ledger(root).getIntake(old)?.state).toBe("queued");
  });
});

describe("schema 10: workbench cards and owner decisions", () => {
  const workbench = (over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput => intake({
    provider: "workbench", hostAccountId: OWNER, connectionId: "wb-conn", installationId: "inst-wb", conversationId: "wb-cid", messageId: "wm-1",
    sender: { clientId: "wb-conn", corpId: OWNER, subjectKind: "account", subjectId: OWNER, displayName: "Ada" }, ...over,
  });
  const card = (state: string) => JSON.stringify({ kind: "status", requestId: REQUEST, state, since: 1, step: "" });
  const REQUEST = randomUUID();
  test("schema version includes immutable ingress robot identity, the capability source and the correlation columns", () => {
    expect(CHANNEL_LEDGER_SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
  });
  test("a card travels with its delivery and is cleared with the body once sent", () => {
    const root = tmp(); const l = ledger(root);
    const { intakeId } = l.submitIntake(workbench());
    const cardJson = JSON.stringify({ kind: "approval", approvalId: "a1" });
    const { deliveryId } = l.enqueueDelivery({ intakeId, requestId: REQUEST, dedupeKey: "approval:a1", kind: "approval_needed", audience: "conversation", text: "fallback", cardJson });
    expect(l.enqueueDelivery({ intakeId, requestId: REQUEST, dedupeKey: "approval:a1", kind: "approval_needed", audience: "conversation", text: "fallback", cardJson })).toEqual({ deliveryId, created: false });
    expect(code(() => l.enqueueDelivery({ intakeId, requestId: REQUEST, dedupeKey: "approval:a1", kind: "approval_needed", audience: "conversation", text: "fallback", cardJson: JSON.stringify({ kind: "approval", approvalId: "a1", x: 1 }) }))).toBe("CONFLICT");
    expect(code(() => l.enqueueDelivery({ intakeId, dedupeKey: "bad", kind: "notice", audience: "conversation", text: "t", cardJson: "[1]" }))).toBe("INVALID_INPUT");
    expect(code(() => l.enqueueDelivery({ intakeId, dedupeKey: "bad2", kind: "notice", audience: "conversation", text: "t", cardJson: "not json" }))).toBe("INVALID_INPUT");
    const [claimed] = l.claimDeliveries("pump", { hostAccountId: OWNER, limit: 5 });
    expect(claimed).toMatchObject({ deliveryId, text: "fallback", cardJson });
    l.settleDelivery("pump", deliveryId, { status: "sent" });
    const db = raw(root);
    expect(db.query<{ body: string | null; card_json: string | null }, [string]>("SELECT body, card_json FROM outbox WHERE delivery_id=?").get(deliveryId)).toEqual({ body: null, card_json: null });
    db.close();
  });
  test("the status delivery keeps only the latest state: replaced while queued, re-queued after it was sent, never while being sent", () => {
    const l = ledger(tmp());
    const { intakeId } = l.submitIntake(workbench());
    const put = (state: string) => l.replaceStatusDelivery({ intakeId, requestId: REQUEST, text: state, cardJson: card(state) });
    const first = put("queued");
    expect(first.applied).toBe(true);
    expect(put("running")).toEqual({ deliveryId: first.deliveryId, applied: true });
    expect(l.listDeliveries({ intakeId }).filter(d => d.dedupeKey === `status:${REQUEST}`)).toHaveLength(1);
    const [claimed] = l.claimDeliveries("pump", { hostAccountId: OWNER, limit: 5 });
    expect(claimed).toMatchObject({ kind: "status", text: "running" });
    expect(JSON.parse(claimed!.cardJson!)).toMatchObject({ state: "running" });
    expect(put("waiting_for_input")).toEqual({ deliveryId: first.deliveryId, applied: false });
    l.settleDelivery("pump", first.deliveryId, { status: "sent" });
    expect(put("waiting_for_input").applied).toBe(true);
    const [again] = l.claimDeliveries("pump", { hostAccountId: OWNER, limit: 5 });
    expect(again).toMatchObject({ deliveryId: first.deliveryId, text: "waiting_for_input", attempts: 1 });
    expect(JSON.parse(again!.cardJson!)).toMatchObject({ state: "waiting_for_input" });
  });
  test("decisions: one per approval, idempotent, conflicting repeats refused, claimed once, settled with a fixed code", () => {
    const l = ledger(tmp());
    const input = { requestId: REQUEST, approvalId: "ap1", userId: OWNER, conversationId: "wb-cid", decision: "approve" as const, expectedRevision: 1 };
    const { decisionId, created } = l.submitDecision(input);
    expect(created).toBe(true);
    expect(l.submitDecision(input)).toEqual({ decisionId, created: false });
    expect(code(() => l.submitDecision({ ...input, decision: "reject" }))).toBe("CONFLICT");
    expect(code(() => l.submitDecision({ ...input, approvalId: "ap2", decision: "maybe" as never }))).toBe("INVALID_INPUT");
    expect(code(() => l.submitDecision({ ...input, userId: "not-a-uuid", approvalId: "ap3" }))).toBe("INVALID_INPUT");
    const [row] = l.claimDecisions("console", { limit: 5, staleAfterMs: 60_000 });
    expect(row).toMatchObject({ decisionId, state: "claimed", requestId: REQUEST, approvalId: "ap1", decision: "approve", expectedRevision: 1, conversationId: "wb-cid" });
    expect(l.claimDecisions("other", { limit: 5, staleAfterMs: 60_000 })).toEqual([]);
    expect(code(() => l.settleDecision("other", decisionId, "approved"))).toBe("CONFLICT");
    expect(code(() => l.settleDecision("console", decisionId, "maybe" as never))).toBe("INVALID_INPUT");
    l.settleDecision("console", decisionId, "approved");
    l.settleDecision("console", decisionId, "approved");
    expect(code(() => l.settleDecision("console", decisionId, "rejected"))).toBe("CONFLICT");
    expect(l.listDecisions({ requestId: REQUEST })).toMatchObject([{ decisionId, state: "settled", outcome: "approved" }]);
    // a claim whose owner died is taken over once stale
    const stale = l.submitDecision({ ...input, approvalId: "ap4" }).decisionId;
    l.claimDecisions("dead", { limit: 5, staleAfterMs: 1000 });
    clock += 5000;
    expect(l.claimDecisions("alive", { limit: 5, staleAfterMs: 1000 }).map(d => d.decisionId)).toEqual([stale]);
  });
  for (const version of [9]) test(`a schema ${version} database gains the card column and the decision table, keeping its rows`, () => {
    const root = tmp(); const l = ledger(root);
    const { intakeId } = l.submitIntake(workbench());
    const { deliveryId } = l.enqueueDelivery({ intakeId, dedupeKey: "ack", kind: "ack", audience: "conversation", text: "queued receipt" });
    l.close();
    const db = new Database(dbPath(root));
    db.exec("ALTER TABLE outbox DROP COLUMN card_json; DROP TABLE decision; PRAGMA user_version=9;");
    db.close();
    const upgraded = ledger(root);
    expect(upgraded.getIntake(intakeId)).toMatchObject({ provider: "workbench", state: "queued" });
    expect(upgraded.listDeliveries({ intakeId })).toMatchObject([{ deliveryId, state: "queued" }]);
    const card2 = JSON.stringify({ kind: "approval", approvalId: "a9" });
    expect(upgraded.enqueueDelivery({ intakeId, dedupeKey: "approval:a9", kind: "approval_needed", audience: "conversation", text: "t", cardJson: card2 }).created).toBe(true);
    expect(upgraded.submitDecision({ requestId: REQUEST, approvalId: "a9", userId: OWNER, conversationId: "wb-cid", decision: "reject", expectedRevision: 2 }).created).toBe(true);
    upgraded.close();
    const check = raw(root);
    expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
    expect(check.query("PRAGMA foreign_key_check").all()).toEqual([]);
    check.close();
  });
  test("a settled decision is pruned with old intake; an unsettled one is kept", () => {
    const l = ledger(tmp());
    const settled = l.submitDecision({ requestId: REQUEST, approvalId: "s1", userId: OWNER, conversationId: "wb-cid", decision: "approve", expectedRevision: 1 }).decisionId;
    const open = l.submitDecision({ requestId: REQUEST, approvalId: "s2", userId: OWNER, conversationId: "wb-cid", decision: "approve", expectedRevision: 1 }).decisionId;
    l.claimDecisions("c", { limit: 1, staleAfterMs: 1000 });
    l.settleDecision("c", settled, "expired");
    clock += 10_000;
    l.prune({ olderThanMs: 1000 });
    expect(l.listDecisions({ requestId: REQUEST }).map(d => d.decisionId)).toEqual([open]);
  });
});

test("ingress robot identity is immutable on redelivery and older rows never inherit today's robot", () => {
  const root = tmp(); const l = ledger(root);
  const id = l.submitIntake(intake({ ingressRobotCode: "robot-original" })).intakeId;
  expect(l.getIntake(id)?.ingressRobotCode).toBe("robot-original");
  expect(l.submitIntake(intake({ ingressRobotCode: "robot-replacement" })).created).toBe(false);
  expect(l.getIntake(id)?.ingressRobotCode).toBe("robot-original");
  const legacy = l.submitIntake(intake({ messageId: "old-without-robot" })).intakeId;
  expect(l.getIntake(legacy)?.ingressRobotCode).toBeNull();
  l.close();
  const db = new Database(dbPath(root)); db.exec("ALTER TABLE intake DROP COLUMN ingress_robot_code; PRAGMA user_version=10;"); db.close();
  const migrated = ledger(root);
  expect(migrated.getIntake(id)?.ingressRobotCode).toBeNull();
  expect(migrated.getIntake(legacy)?.ingressRobotCode).toBeNull();
  expect(migrated.listIntake({ limit: 10 })).toHaveLength(2);
});


test("knowledge admission lookup requires the exact claimed channel source and Agent revision", () => {
  const l = ledger(tmp()), id = l.submitIntake(intake()).intakeId;
  const view = l.getIntake(id)!;
  const source = { connectionScope: view.connectionScope, conversationId: view.conversationId, messageId: view.messageId };
  const agent = { ownerAccountId: view.agentOwnerId, agentId: view.agentId, revision: view.agentRevision };
  expect(l.findKnowledgeIntake(source, agent)).toBeNull();
  l.claimIntake("worker", { limit: 1, staleAfterMs: 60000 });
  expect(l.findKnowledgeIntake(source, agent)?.intakeId).toBe(id);
  expect(l.findKnowledgeIntake({ ...source, messageId: "other" }, agent)).toBeNull();
  expect(l.findKnowledgeIntake(source, { ...agent, revision: agent.revision + 1 })).toBeNull();
  l.settleIntake("worker", id, { outcome: "task", userId: randomUUID(), requestId: randomUUID() });
  expect(l.findKnowledgeIntake(source, agent)?.intakeId).toBe(id);
});

describe("schema 12: DingTalk capability-source retirement (R6-3)", () => {
  test("DingTalk rejects capability sources and exposes no legacy authority; Workbench uses the field separately", () => {
    const root = tmp(), l = ledger(root);
    const id = l.submitIntake(intake({ conversationKind: "group" })).intakeId;
    // The DTO carries this field for Workbench shares, but DingTalk must never honor the retired authority.
    expect(l.getIntake(id)?.capabilitySource).toBeNull();
    const db = new Database(dbPath(root));
    db.query("UPDATE intake SET capability_source_json=? WHERE intake_id=?").run(JSON.stringify({ accountId: OWNER, pluginIds: ["a1"], bindingEpoch: 1 }), id);
    db.close();
    expect(l.getIntake(id)?.capabilitySource).toBeNull();
    expect(code(() => l.submitIntake(intake({ messageId: "forged", capabilitySource: { accountId: randomUUID(), pluginIds: ["a1"], bindingEpoch: 1 } } as never)))).toBe("INVALID_INPUT");
  });
  test("a v11 ledger without the column upgrades in place and keeps its rows; the column exists for old databases but stays empty", () => {
    const root = tmp(); const l = ledger(root);
    const id = l.submitIntake(intake()).intakeId;
    l.close();
    const db = new Database(dbPath(root)); db.exec("ALTER TABLE intake DROP COLUMN capability_source_json; PRAGMA user_version=11;"); db.close();
    const upgraded = ledger(root);
    expect(upgraded.getIntake(id)).toMatchObject({ state: "queued" });
    const later = upgraded.submitIntake(intake({ messageId: "after" })).intakeId;
    const raw = new Database(dbPath(root), { readonly: true });
    expect(raw.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
    expect(raw.query<{ capability_source_json: string | null }, [string]>("SELECT capability_source_json FROM intake WHERE intake_id=?").get(later)?.capability_source_json).toBeNull();
    raw.close();
  });
});

describe("correlation (v13)", () => {
  test("inbox_id and correlation_id are stored once per message; correlation defaults to the inbox id; redelivery keeps the first", () => {
    const root = tmp(), l = ledger(root);
    const a = l.submitIntake(intake({ messageId: "c-1", inboxId: "inbox-1" }));
    const view = l.getIntake(a.intakeId)!;
    expect(view).toMatchObject({ inboxId: "inbox-1", correlationId: "inbox-1", scopeKey: null });
    const again = l.submitIntake(intake({ messageId: "c-1", inboxId: "inbox-2", correlationId: "other" }));
    expect(again).toEqual({ intakeId: a.intakeId, created: false });
    expect(l.getIntake(a.intakeId)).toMatchObject({ inboxId: "inbox-1", correlationId: "inbox-1" });
    const explicit = l.submitIntake(intake({ messageId: "c-2", inboxId: "inbox-3", correlationId: "corr-3" }));
    expect(l.getIntake(explicit.intakeId)).toMatchObject({ inboxId: "inbox-3", correlationId: "corr-3" });
    const bare = l.getIntake(l.submitIntake(intake({ messageId: "c-3" })).intakeId)!;
    expect(bare.inboxId).toBeNull();
    expect(bare.correlationId).toMatch(/^[0-9a-f]{32}$/);
    const db = raw(root);
    expect(db.query("SELECT inbox_id, correlation_id FROM intake WHERE intake_id=?").get(a.intakeId)).toEqual({ inbox_id: "inbox-1", correlation_id: "inbox-1" });
    db.close();
  });

  test("every outbox row repeats the intake's correlation id; the scope key is recorded once", () => {
    const root = tmp(), l = ledger(root);
    const { intakeId } = l.submitIntake(intake({ messageId: "c-4", inboxId: "inbox-4" }));
    l.enqueueDelivery({ intakeId, dedupeKey: "ack", kind: "ack", audience: "initiator", text: "hi" });
    l.enqueueDelivery({ intakeId, dedupeKey: "result", kind: "result", audience: "initiator", text: "done" });
    expect(l.listDeliveries({ intakeId }).map(d => d.correlationId)).toEqual(["inbox-4", "inbox-4"]);
    l.noteIntakeScope(intakeId, "a".repeat(64));
    l.noteIntakeScope(intakeId, "b".repeat(64));
    expect(l.getIntake(intakeId)!.scopeKey).toBe("a".repeat(64));
    expect(code(() => l.noteIntakeScope(intakeId, "zz"))).toBe("INVALID_INPUT");
    const db = raw(root);
    expect(db.query("SELECT DISTINCT correlation_id FROM outbox WHERE intake_id=?").all(intakeId)).toEqual([{ correlation_id: "inbox-4" }]);
    db.close();
  });

  test("a v12 file gains the columns and keeps its rows; legacy rows fall back to the intake id", () => {
    const root = tmp(), l = ledger(root);
    const { intakeId } = l.submitIntake(intake({ messageId: "c-5", inboxId: "inbox-5" }));
    l.enqueueDelivery({ intakeId, dedupeKey: "ack", kind: "ack", audience: "initiator", text: "hi" });
    l.close();
    const old = new Database(dbPath(root));
    old.exec("ALTER TABLE intake DROP COLUMN inbox_id; ALTER TABLE intake DROP COLUMN correlation_id; ALTER TABLE intake DROP COLUMN scope_key; ALTER TABLE outbox DROP COLUMN correlation_id; ALTER TABLE intake DROP COLUMN parked_at; ALTER TABLE intake DROP COLUMN park_reason; ALTER TABLE intake DROP COLUMN resume_count; PRAGMA user_version=12");
    old.close();
    const again = ledger(root);
    expect(again.getIntake(intakeId)).toMatchObject({ inboxId: null, correlationId: intakeId, scopeKey: null });
    expect(again.listDeliveries({ intakeId })[0]!.correlationId).toBeNull();
    const db = raw(root);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
    db.close();
  });
});

describe("delivery attempts and trace marks (v14)", () => {
  function claimOne(l: ChannelTaskLedger, deliveryText = "hi") {
    const { intakeId } = l.submitIntake(intake({ messageId: `m-${Math.random()}`, inboxId: "inbox-x" }));
    const { deliveryId } = l.enqueueDelivery({ intakeId, dedupeKey: "result", kind: "result", audience: "initiator", text: deliveryText });
    const [claimed] = l.claimDeliveries("pump", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 5 });
    return { intakeId, deliveryId, claimed: claimed! };
  }

  test("a v13 file gains delivery_attempts and traced_at; settled history is not replayed into traces", () => {
    const root = tmp(), l = ledger(root);
    const { intakeId, deliveryId } = claimOne(l);
    l.settleDelivery("pump", deliveryId, { status: "sent" });
    const queued = l.enqueueDelivery({ intakeId, dedupeKey: "later", kind: "notice", audience: "initiator", text: "x" });
    l.close();
    const old = new Database(dbPath(root));
    old.exec("DROP TABLE delivery_attempts; ALTER TABLE outbox DROP COLUMN traced_at; ALTER TABLE intake DROP COLUMN parked_at; ALTER TABLE intake DROP COLUMN park_reason; ALTER TABLE intake DROP COLUMN resume_count; PRAGMA user_version=13");
    old.close();
    const again = ledger(root);
    expect(again.pendingDeliveryTraces(10)).toEqual([]);
    again.recordDeliveryAttempt(queued.deliveryId, { attempt: 1, httpStatus: 200 });
    expect(again.listDeliveryAttempts({ deliveryId: queued.deliveryId })).toHaveLength(1);
    const db = raw(root);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
    db.close();
  });

  test("attempt rows keep HTTP status and the provider code; free text is dropped", () => {
    const root = tmp(), l = ledger(root);
    const { deliveryId, intakeId } = claimOne(l);
    l.recordDeliveryAttempt(deliveryId, { attempt: 1, httpStatus: 400, dingtalkCode: "chatbotId.notAllow.sendOTO", errorCode: "dingtalk_oto_not_allowed", detail: "permanent:ChannelSendError" });
    l.recordDeliveryAttempt(deliveryId, { attempt: 2, dingtalkCode: "has spaces and secret=abc", detail: "ok" });
    const rows = l.listDeliveryAttempts({ deliveryId });
    expect(rows.map(r => [r.attempt, r.httpStatus, r.dingtalkCode, r.errorCode, r.detail])).toEqual([
      [1, 400, "chatbotId.notAllow.sendOTO", "dingtalk_oto_not_allowed", "permanent:ChannelSendError"],
      [2, null, null, null, "ok"],
    ]);
    expect(l.listDeliveryAttempts({ intakeId })).toHaveLength(2);
    expect(code(() => l.recordDeliveryAttempt(deliveryId, { attempt: 3, httpStatus: 42 }))).toBe("INVALID_INPUT");
  });

  test("terminal deliveries are projected once; a re-queued status card is not a receipt; prune drops attempts", () => {
    const root = tmp(), l = ledger(root);
    const { deliveryId, intakeId } = claimOne(l);
    expect(l.pendingDeliveryTraces(10)).toEqual([]);
    l.settleDelivery("pump", deliveryId, { status: "sent" });
    const pending = l.pendingDeliveryTraces(10);
    expect(pending.map(p => p.delivery.deliveryId)).toEqual([deliveryId]);
    expect(pending[0]).toMatchObject({ provider: "dingtalk", userId: null, taskId: null });
    l.markDeliveryTraced(deliveryId);
    expect(l.pendingDeliveryTraces(10)).toEqual([]);
    expect(l.findIntakesByReference("inbox-x").map(i => i.intakeId)).toEqual([intakeId]);
    expect(l.getDelivery(deliveryId)?.deliveryId).toBe(deliveryId);
    l.recordDeliveryAttempt(deliveryId, { attempt: 1 });
    l.claimIntake("w", { limit: 5, staleAfterMs: 1e9 });
    l.settleIntake("w", intakeId, { outcome: "reply" });
    clock += 10_000;
    expect(l.prune({ olderThanMs: 5_000 })).toEqual({ intake: 1, deliveries: 1 });
    expect(l.listDeliveryAttempts({ deliveryId })).toEqual([]);
  });
});

describe("generic park (v15)", () => {
  const park = (l: ChannelTaskLedger, over: Partial<SubmitIntakeInput> = {}, reason?: "unregistered" | `unconnected:${string}`) => {
    const { intakeId } = l.submitIntake(intake(over));
    l.claimIntake("w1", { limit: 1, staleAfterMs: 60_000 });
    l.parkIntake("w1", intakeId, { expiresAt: clock + 1_800_000, ...(reason === undefined ? {} : { reason }) });
    return intakeId;
  };

  test("a v14 file with a parked row: parked_at backfilled from updated_at, reason unregistered, resumes 0", () => {
    const root = tmp(), l = ledger(root);
    const id = park(l, { messageId: "v15-a" });
    const plain = l.submitIntake(intake({ messageId: "v15-b" })).intakeId;
    l.close();
    const old = new Database(dbPath(root));
    old.exec("ALTER TABLE intake DROP COLUMN parked_at; ALTER TABLE intake DROP COLUMN park_reason; ALTER TABLE intake DROP COLUMN resume_count; PRAGMA user_version=14");
    const updated = (old.query("SELECT updated_at FROM intake WHERE intake_id=?").get(id) as { updated_at: number }).updated_at;
    old.close();
    const again = ledger(root);
    expect(again.getIntake(id)).toMatchObject({ outcome: "pending_binding", parkedAt: updated, parkReason: "unregistered", resumeCount: 0 });
    expect(again.getIntake(plain)).toMatchObject({ parkedAt: null, parkReason: null, resumeCount: 0 });
    const db = raw(root);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: CHANNEL_LEDGER_SCHEMA_VERSION });
    db.close();
  });

  test("a fresh park records parked_at and the reason; a re-park never overwrites parked_at", () => {
    const root = tmp(), l = ledger(root);
    const t0 = clock;
    const id = park(l, { messageId: "v15-c" });
    expect(l.getIntake(id)).toMatchObject({ parkedAt: t0, parkReason: "unregistered", resumeCount: 0 });
    clock += 60_000;
    const [c] = l.claimParkedIntake("w1", { limit: 5, now: clock });
    expect(c).toMatchObject({ intakeId: id, parkedAt: t0, resumeCount: 1 });
    l.parkIntake("w1", id, { expiresAt: clock + 1_800_000, reason: "unconnected:a1" });
    expect(l.getIntake(id)).toMatchObject({ parkedAt: t0, parkReason: "unconnected:a1" });
    clock += 60_000;
  });

  test("claimParkedIntake counts a resume; releasing a row that did not resume gives the count back", () => {
    const root = tmp(), l = ledger(root);
    const id = park(l, { messageId: "v15-d" });
    for (let i = 0; i < 3; i++) {
      const [c] = l.claimParkedIntake("w1", { limit: 5, now: clock });
      expect(c!.resumeCount).toBe(1);
      l.releaseParkedIntake("w1", id);
      expect(l.getIntake(id)!.resumeCount).toBe(0);
    }
    l.claimParkedIntake("w1", { limit: 5, now: clock });
    l.parkIntake("w1", id, { expiresAt: clock + 1_800_000 });
    const [again] = l.claimParkedIntake("w1", { limit: 5, now: clock });
    expect(again!.resumeCount).toBe(2);
  });

  test("the park reason is validated: unregistered or unconnected:<provider> only", () => {
    const root = tmp(), l = ledger(root);
    const ok = park(l, { messageId: "v15-e" }, "unconnected:github-2");
    expect(l.getIntake(ok)!.parkReason).toBe("unconnected:github-2");
    for (const [i, reason] of ["unconnected:", "unconnected:A1", "unconnected:" + "a".repeat(33), "registered", "x\ny", ""].entries()) {
      const { intakeId } = l.submitIntake(intake({ messageId: `v15-bad-${i}` }));
      l.claimIntake("w1", { limit: 1, staleAfterMs: 60_000 });
      expect(code(() => l.parkIntake("w1", intakeId, { expiresAt: clock + 1000, reason: reason as never }))).toBe("INVALID_INPUT");
    }
  });

  test("expiry keeps the park facts on the view", () => {
    const root = tmp(), l = ledger(root);
    const t0 = clock;
    const id = park(l, { messageId: "v15-f" });
    const [gone] = l.expireParkedIntake({ now: clock + 1_800_001, limit: 5 });
    expect(gone).toMatchObject({ intakeId: id, parkedAt: t0, parkReason: "unregistered", resumeCount: 0, reason: "binding_expired" });
  });
});


test("only an acknowledged terminal public stream body becomes a public reply receipt", () => {
  const l = ledger(tmp());
  const id = l.submitIntake(intake({ conversationKind: "group" })).intakeId;
  l.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", conversationId: "cid-1", conversationKind: "group", mode: "streaming" });
  l.publishStreamVersion(id, 1, "a".repeat(64));
  l.claimStreamSend("sender", id);
  expect(code(() => l.settleStreamSend("sender", id, 1, { status: "created", receipt: "p", publicReply: "not terminal" }))).toBe("CONFLICT");
  expect(l.publicReply(id)).toBeNull();
  l.markStreamTerminal(id, 1);
  l.settleStreamSend("sender", id, 1, { status: "created", receipt: "p", publicReply: "ACTUALLY SENT" });
  expect(l.publicReply(id)?.body).toBe("ACTUALLY SENT");
});

test.each(['large', 'fallback'] as const)('public reply receipt handles a successful %s send without failing the acknowledgement', scenario => {
  const l = ledger(tmp());
  const id = l.submitIntake(intake({ conversationKind: 'group' })).intakeId;
  l.ensureStreamRecord({ streamId: id, intakeId: id, targetKind: 'conversation', hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: 'conn-1', conversationId: 'cid-1', conversationKind: 'group', mode: 'streaming' });
  l.publishStreamVersion(id, 1, 'a'.repeat(64)); l.markStreamTerminal(id, 1);
  if (scenario === 'fallback') l.requireStreamFallback(id);
  l.claimStreamSend('sender', id);
  l.settleStreamSend('sender', id, 1, { status: scenario === 'fallback' ? 'finalized' : 'created', receipt: 'sent', publicReply: scenario === 'large' ? 'A'.repeat(400001) : 'FALLBACK PUBLIC BODY' });
  expect(l.streamRecord(id)!.ackedVersion).toBe(1);
  expect(l.publicReply(id)?.body).toContain(scenario === 'large' ? 'A' : 'FALLBACK PUBLIC BODY');
  expect(l.publicReply(id)!.body.length).toBeLessThanOrEqual(4000);
});
