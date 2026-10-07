import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelLedgerError, ChannelTaskLedger, CHANNEL_LEDGER_SCHEMA_VERSION, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";

const roots: string[] = [];
const open: ChannelTaskLedger[] = [];
afterEach(() => {
  for (const l of open.splice(0)) { try { l.close(); } catch { /* closed */ } }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const tmp = (): string => { const r = mkdtempSync(join(tmpdir(), "channel-sessions-")); roots.push(r); return r; };
const ledger = (root: string): ChannelTaskLedger => { const l = ChannelTaskLedger.open(root); open.push(l); return l; };
const OWNER = randomUUID(), USER = randomUUID(), OTHER = randomUUID();
const key = (over: Record<string, string> = {}) => ({ userId: USER, agentOwnerId: OWNER, agentId: "agent-1", connectionScope: "dingtalk:app:corp", conversationId: "cid", ...over });
const code = (fn: () => unknown): string | null => { try { fn(); return null; } catch (e) { return e instanceof ChannelLedgerError ? e.code : "other"; } };

describe("ledger sessions", () => {
  test("openSession is deterministic and idempotent; any key part changes the session", () => {
    const l = ledger(tmp());
    const a = l.openSession(key());
    expect(a.epoch).toBe(1);
    expect(a.taintedAt).toBeNull();
    expect(a.sessionKey).toMatch(/^[a-f0-9]{64}$/);
    expect(l.openSession(key())).toEqual(a);
    const keys = [key({ userId: OTHER }), key({ agentOwnerId: OTHER }), key({ agentId: "agent-2" }), key({ connectionScope: "dingtalk:app:corp2" }), key({ conversationId: "other" })]
      .map((k) => l.openSession(k).sessionKey);
    expect(new Set([a.sessionKey, ...keys]).size).toBe(6);
    expect(ledger(tmp()).openSession(key()).sessionKey).toBe(a.sessionKey);
  });
  test("markSessionTainted: first wins, a stale epoch is a no-op", () => {
    let clock = 10;
    const root = tmp();
    const l = ChannelTaskLedger.open(root, { now: () => clock }); open.push(l);
    const s = l.openSession(key());
    clock = 20;
    const first = l.markSessionTainted(s.scopeKey, 1);
    expect(first.taintedAt).toBe(20);
    clock = 30;
    expect(l.markSessionTainted(s.scopeKey, 1).taintedAt).toBe(20);
    const reset = l.resetSession(s.scopeKey);
    expect(reset.epoch).toBe(2);
    expect(l.markSessionTainted(s.scopeKey, 1).taintedAt).toBeNull();
    expect(l.getSession(s.scopeKey)?.taintedAt).toBeNull();
    expect(l.markSessionTainted(s.scopeKey, 2).taintedAt).toBe(30);
  });
  test("resetSession clears taint and changes the session key", () => {
    const l = ledger(tmp());
    const s = l.openSession(key());
    l.markSessionTainted(s.scopeKey, 1);
    const r = l.resetSession(s.scopeKey);
    expect(r).toMatchObject({ scopeKey: s.scopeKey, epoch: 2, taintedAt: null });
    expect(r.sessionKey).not.toBe(s.sessionKey);
    expect(l.openSession(key())).toEqual(r);
  });
  test("strict validation and unknown sessions", () => {
    const l = ledger(tmp());
    expect(code(() => l.openSession(key({ userId: "nope" })))).toBe("INVALID_INPUT");
    expect(code(() => l.openSession({ ...key(), extra: 1 } as never))).toBe("INVALID_INPUT");
    expect(code(() => l.markSessionTainted("zz", 1))).toBe("INVALID_INPUT");
    expect(code(() => l.markSessionTainted("a".repeat(64), 0))).toBe("INVALID_INPUT");
    expect(code(() => l.resetSession("a".repeat(64)))).toBe("NOT_FOUND");
    expect(l.getSession("a".repeat(64))).toBeNull();
  });
  test("a v1 file migrates to the current schema keeping its rows; a higher version refuses", () => {
    const root = tmp();
    const l = ledger(root);
    l.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c", installationId: "i", conversationId: "cid", conversationKind: "direct",
      messageId: "m", sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s", displayName: "A" }, agentOwnerId: OWNER, agentId: "agent-1", agentRevision: 1, text: "hi" });
    l.close();
    const path = join(root, "control", "channel-tasks.sqlite");
    const raw = new Database(path);
    raw.exec("DROP TABLE stream_record; DROP TABLE sessions; ALTER TABLE intake DROP COLUMN images_json; ALTER TABLE intake DROP COLUMN ingress_isolated; ALTER TABLE intake DROP COLUMN result_robot_id; ALTER TABLE intake DROP COLUMN result_robot_binding_id; ALTER TABLE intake DROP COLUMN result_robot_note; PRAGMA user_version=1");
    raw.close();
    const again = ledger(root);
    expect(again.listIntake({ limit: 10 })).toHaveLength(1);
    expect(again.openSession(key()).epoch).toBe(1);
    again.close();
    const raw2 = new Database(path); raw2.exec(`PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION + 1}`); raw2.close();
    expect(code(() => ChannelTaskLedger.open(root))).toBe("UNAVAILABLE");
  });
});
