import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { McpEntryStore } from "../src/accounts/personal-tools/mcp-entry-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const owner = "11111111-1111-4111-8111-111111111111", agentId = "22222222-2222-4222-8222-222222222222";
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-entries-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = McpEntryStore.open(root); cleanups.push(() => store.close());
  return { root, store };
}
const input = { agentId, agentRevision: 3, audience: "registered" as const, anonymousExecution: false,
  capabilities: { plugins: [{ pluginId: "gerrit", level: "read" as const }], mcp: [{ serverId: "gitlab", tools: [{ name: "read_file", level: "read" as const }] }] } };

test("publish is revisioned, canonical and persists only the declared capabilities", () => {
  const { store } = fixture();
  const first = store.publish(owner, input);
  expect(first).toMatchObject({ ownerAccountId: owner, agentId, agentRevision: 3, audience: "registered", revision: 1, enabled: true });
  expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  const replay = store.publish(owner, input);
  expect(replay.entryId).toBe(first.entryId);
  expect(replay.revision).toBe(1);
  expect(replay.fingerprint).toBe(first.fingerprint);
  const widened = store.publish(owner, { ...input, capabilities: { ...input.capabilities, plugins: [{ pluginId: "gerrit", level: "write" }] } });
  expect(widened.revision).toBe(2);
  expect(widened.fingerprint).not.toBe(first.fingerprint);
  expect(store.get(owner, agentId)).toEqual(widened);
});

test("knowledge declarations are canonical, persisted and bound into the fingerprint", () => {
  const { store } = fixture();
  const first = store.publish(owner, { ...input, knowledge: ["self:zeta", "self:alpha"] });
  expect(first.knowledge).toEqual(["self:alpha", "self:zeta"]);
  // Declaration order is not a change; the same set keeps the revision and entry.
  const replay = store.publish(owner, { ...input, knowledge: ["self:alpha", "self:zeta"] });
  expect(replay).toMatchObject({ entryId: first.entryId, revision: 1, fingerprint: first.fingerprint });
  const narrowed = store.publish(owner, { ...input, knowledge: ["self:alpha"] });
  expect(narrowed).toMatchObject({ entryId: first.entryId, revision: 2, knowledge: ["self:alpha"] });
  expect(narrowed.fingerprint).not.toBe(first.fingerprint);
  expect(() => store.publish(owner, { ...input, knowledge: ["self:alpha", "self:alpha"] })).toThrow("duplicate knowledge reference");
  expect(store.get(owner, agentId)).toEqual(narrowed);
});

test("guest recovery replaces the session, rotates the code and never revives a revoked guest", () => {
  const { store } = fixture();
  const now = 1_000;
  const guest = store.createGuest(now, 1_000);
  expect(guest.sessionId).toMatch(/^vgs_[0-9a-f]{64}$/u);
  expect(guest.recoveryCode).toMatch(/^vgr_[0-9a-f]{64}$/u);
  expect(store.resolveGuest(guest.sessionId, now)).toBe(guest.guestId);

  const recovered = store.recoverGuest(guest.recoveryCode, now + 10, 5_000)!;
  expect(recovered.guestId).toBe(guest.guestId);
  expect(recovered.sessionId).not.toBe(guest.sessionId);
  expect(recovered.recoveryCode).not.toBe(guest.recoveryCode);
  expect(store.resolveGuest(guest.sessionId, now + 10)).toBeNull();
  expect(store.resolveGuest(recovered.sessionId, now + 10)).toBe(recovered.guestId);
  expect(store.recoverGuest(guest.recoveryCode, now + 10)).toBeNull();
  const second = store.recoverGuest(recovered.recoveryCode, now + 10, 5_000)!;
  expect(second.guestId).toBe(guest.guestId);

  store.revokeGuest(second.sessionId);
  expect(store.resolveGuest(second.sessionId, now + 20)).toBeNull();
  expect(store.recoverGuest(second.recoveryCode, now + 20)).toBeNull();
  expect(store.recoverGuest(recovered.recoveryCode, now + 20)).toBeNull();
  expect(store.recoverGuest(guest.recoveryCode, now + 20)).toBeNull();
  expect(store.recoverGuest(`vgr_${"0".repeat(64)}`, now)).toBeNull();
  const expired = store.createGuest(now, 10);
  expect(store.recoverGuest(expired.recoveryCode, now + 11)).toBeNull();
});

test("task receipts resolve only their own guest task while the guest is live", () => {
  const { store } = fixture();
  const guest = store.createGuest(1_000, 10_000);
  const receipt = store.issueGuestReceipt(guest.guestId, "entry-1", "task-1", 1_000)!;
  expect(receipt).toMatch(/^vtr_[0-9a-f]{64}$/u);
  expect(store.resolveGuestReceipt(receipt, 1_001)).toEqual({ guestId: guest.guestId, taskId: "task-1", entryId: "entry-1" });
  const rotated = store.issueGuestReceipt(guest.guestId, "entry-1", "task-1", 1_001)!;
  expect(rotated).toMatch(/^vtr_[0-9a-f]{64}$/u);
  expect(rotated).not.toBe(receipt);
  expect(store.resolveGuestReceipt(receipt, 1_002)).toBeNull();
  expect(store.resolveGuestReceipt(rotated, 1_002)?.taskId).toBe("task-1");
  expect(store.resolveGuestReceipt("vtr_" + "0".repeat(64), 1_001)).toBeNull();
  store.revokeGuest(guest.sessionId);
  expect(store.resolveGuestReceipt(rotated, 1_002)).toBeNull();
});

test("an old guest table without recovery_digest opens and gains the column", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-mcp-entries-old-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "control", "mcp-entries.sqlite");
  mkdirSync(dirname(file), { recursive: true });
  const old = new Database(file, { create: true });
  old.exec(`CREATE TABLE personal_mcp_guest_sessions (
    session_digest TEXT PRIMARY KEY NOT NULL CHECK (length(session_digest) = 64),
    guest_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
  )`);
  old.close();
  const store = McpEntryStore.open(root);
  cleanups.push(() => store.close());
  const guest = store.createGuest(1_000, 10_000);
  expect(store.recoverGuest(guest.recoveryCode, 2_000)?.guestId).toBe(guest.guestId);
});

test("anonymous budgets are persisted and bound into the fingerprint", () => {
  const { store } = fixture();
  const first = store.publish(owner, { ...input, audience: "public", anonymousExecution: true, anonymousBudget: { perHour: 2, perDay: 10 } });
  expect(first.anonymousBudget).toEqual({ perHour: 2, perDay: 10 });
  const same = store.publish(owner, { ...input, audience: "public", anonymousExecution: true, anonymousBudget: { perHour: 2, perDay: 10 } });
  expect(same).toMatchObject({ entryId: first.entryId, revision: 1, fingerprint: first.fingerprint });
  const tightened = store.publish(owner, { ...input, audience: "public", anonymousExecution: true, anonymousBudget: { perHour: 1, perDay: 5 } });
  expect(tightened).toMatchObject({ entryId: first.entryId, revision: 2, anonymousBudget: { perHour: 1, perDay: 5 } });
  expect(tightened.fingerprint).not.toBe(first.fingerprint);
});

test("one entry per owner Agent, disable is CAS and other owners cannot read it", () => {
  const { store } = fixture();
  const entry = store.publish(owner, input);
  expect(store.get("33333333-3333-4333-8333-333333333333", agentId)).toBeNull();
  expect(() => store.disable(owner, agentId, 99)).toThrow("revision_conflict");
  expect(store.disable(owner, agentId, entry.revision)).toMatchObject({ enabled: false, revision: 2 });
  expect(store.get(owner, agentId)?.enabled).toBe(false);
});

test("malformed or duplicate capabilities never create a durable entry", () => {
  const { store } = fixture();
  for (const value of [
    { ...input, capabilities: { plugins: [{ pluginId: "gerrit", level: "admin" }], mcp: [] } },
    { ...input, capabilities: { plugins: [{ pluginId: "gerrit", level: "read" }, { pluginId: "gerrit", level: "write" }], mcp: [] } },
    { ...input, capabilities: { plugins: [], mcp: [{ serverId: "x", tools: [{ name: "a", level: "read" }, { name: "a", level: "write" }] }] } },
  ]) expect(() => store.publish(owner, value as never)).toThrow();
  expect(store.list()).toEqual([]);
});
