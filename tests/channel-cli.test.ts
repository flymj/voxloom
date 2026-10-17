import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { renderChannelUsers, renderPersonalIntake, runChannelUsers, runPersonalIntake } from "../src/accounts/personal-tools/channel-cli.ts";
import { resolvePaths } from "../src/config/paths.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
function tmp(): string { const r = mkdtempSync(join(tmpdir(), "channel-cli-")); roots.push(r); return r; }

function seed(root: string): { intakeId: string; ledger: ChannelTaskLedger } {
  const ledger = ChannelTaskLedger.open(root);
  const { intakeId } = ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", installationId: "inst-1",
    conversationId: "cid-secret-conversation", conversationKind: "group", messageId: "m-1",
    sender: { clientId: "client-secret", corpId: "corp-secret", subjectKind: "staff", subjectId: "staff-secret", displayName: "Ada" },
    agentOwnerId: randomUUID(), agentId: "assistant", agentRevision: 1, text: "TOP-SECRET-BODY",
  });
  return { intakeId, ledger };
}

describe("personal intake", () => {
  test("no ledger: reports it and creates nothing", () => {
    const root = join(tmp(), "missing");
    const report = runPersonalIntake({ root });
    expect(report.ledger).toBe("absent");
    expect(existsSync(root)).toBe(false);
    expect(renderPersonalIntake(report)).toContain("没有");
  });
  test("lists rows with state, outcome, reason, kinds and deliveries; never message text or identifiers", () => {
    const root = tmp();
    const { intakeId, ledger } = seed(root);
    const task = randomUUID();
    ledger.claimIntake("o", { limit: 5, staleAfterMs: 1000 });
    ledger.settleIntake("o", intakeId, { outcome: "task", userId: randomUUID(), requestId: task });
    ledger.enqueueDelivery({ intakeId, requestId: task, dedupeKey: "k1", kind: "result", audience: "initiator", text: "SECRET-RESULT-TEXT",
      targetKind: "direct", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", conversationId: "cid-secret-conversation",
      conversationKind: "group", recipient: { subjectKind: "staff", subjectId: "staff-secret" } });
    ledger.close();
    const report = runPersonalIntake({ root, limit: 10 });
    expect(report.ledger).toBe("ok");
    if (report.ledger !== "ok") throw new Error("unreachable");
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0]!;
    expect(row).toMatchObject({ state: "settled", outcome: "task", conversationKind: "group", agentId: "assistant", taskId: task, senderKind: "staff" });
    expect(row.deliveries[0]).toMatchObject({ kind: "result", targetKind: "direct", state: "queued", attempts: 0, errorCode: null });
    for (const text of [JSON.stringify(report), renderPersonalIntake(report)]) {
      for (const secret of ["TOP-SECRET-BODY", "SECRET-RESULT-TEXT", "staff-secret", "corp-secret", "client-secret", "cid-secret-conversation"]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(renderPersonalIntake(report)).toContain(task);
    expect(renderPersonalIntake(report)).toContain("result");
    expect(row.intakeId).toBe(intakeId);
    expect(row.correlationId).toMatch(/\S+/);
    const rendered = renderPersonalIntake(report);
    expect(rendered).toContain(`intake=${intakeId}`);
    expect(rendered).toContain(`correlation=${row.correlationId}`);
    expect(rendered).toContain(`delivery ${row.deliveries[0]!.deliveryId} result`);
  });
  test("limit applies", () => {
    const root = tmp();
    const { ledger } = seed(root);
    ledger.submitIntake({
      provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", installationId: "inst-1",
      conversationId: "c2", conversationKind: "direct", messageId: "m-2",
      sender: { clientId: "a", corpId: "b", subjectKind: "open", subjectId: "c", displayName: "d" },
      agentOwnerId: randomUUID(), agentId: "assistant", agentRevision: 1, text: "x",
    });
    ledger.close();
    const report = runPersonalIntake({ root, limit: 1 });
    expect(report.ledger === "ok" && report.rows.length).toBe(1);
  });
  test("stream records render as their own rows; intakes without one list none", () => {
    const root = tmp();
    const { intakeId, ledger } = seed(root);
    ledger.ensureStreamRecord({ streamId: "s-1", intakeId, targetKind: "conversation", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
      connectionId: "conn-1", conversationId: "cid-secret-conversation", conversationKind: "group", mode: "streaming" });
    ledger.publishStreamVersion("s-1", 2, "digest-1");
    ledger.setStreamDegraded("s-1", true);
    ledger.close();
    const report = runPersonalIntake({ root });
    if (report.ledger !== "ok") throw new Error("unreachable");
    expect(report.rows[0]!.streams).toEqual([{ mode: "streaming", createState: "none", targetVersion: 2, ackedVersion: 0, terminalVersion: null, degraded: true }]);
    const rendered = renderPersonalIntake(report);
    expect(rendered).toContain("stream streaming  create=none  target=2  acked=0  terminal=-  degraded=true");
    const plain = tmp();
    const seeded = seed(plain);
    seeded.ledger.close();
    const empty = runPersonalIntake({ root: plain });
    if (empty.ledger !== "ok") throw new Error("unreachable");
    expect(empty.rows[0]!.streams).toEqual([]);
    expect(renderPersonalIntake(empty)).not.toContain("stream ");
  });
});

describe("personal channel-users", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  test("list on a missing data dir is empty and creates nothing", () => {
    const paths = resolvePaths(join(tmp(), "nope"), {});
    expect(runChannelUsers({ paths, action: "list" }).users).toEqual([]);
    expect(existsSync(paths.root)).toBe(false);
  });
  test("add is idempotent, remove removes, result lists the gate", () => {
    const paths = resolvePaths(tmp(), {});
    expect(runChannelUsers({ paths, action: "add", user: A }).users).toEqual([A]);
    expect(runChannelUsers({ paths, action: "add", user: A }).users).toEqual([A]);
    expect(runChannelUsers({ paths, action: "add", user: B }).users).toEqual([A, B]);
    expect(runChannelUsers({ paths, action: "remove", user: A }).users).toEqual([B]);
    expect(runChannelUsers({ paths, action: "remove", user: A }).users).toEqual([B]);
    expect(runChannelUsers({ paths, action: "list" }).users).toEqual([B]);
    expect(renderChannelUsers({ users: [B] })).toContain(B);
    expect(renderChannelUsers({ users: [] })).toContain("关闭");
  });
  test("rejects a malformed or missing UUID without writing", () => {
    const paths = resolvePaths(tmp(), {});
    expect(() => runChannelUsers({ paths, action: "add", user: "not-a-uuid" })).toThrow("UUID");
    expect(() => runChannelUsers({ paths, action: "add" })).toThrow("--user");
    expect(runChannelUsers({ paths, action: "list" }).users).toEqual([]);
  });
});
