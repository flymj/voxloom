import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { Database } from "bun:sqlite";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { renderChannelInspect, renderChannelUsers, renderPersonalIntake, runChannelInspect, runChannelUsers, runPersonalIntake } from "../src/accounts/personal-tools/channel-cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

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

describe("channel users", () => {
  const seedAccounts = async (paths: ReturnType<typeof resolvePaths>) => {
    const registry = Registry.open(paths.registryDb);
    try {
      const a = await registry.accounts().register({ username: "cu-a", password: "Account-password-123" });
      const b = await registry.accounts().register({ username: "cu-b", password: "Account-password-123" });
      return { A: a.user.userId, B: b.user.userId };
    } finally { registry.close(); }
  };
  test("list on a missing data dir is empty and creates nothing", () => {
    const paths = resolvePaths(join(tmp(), "nope"), {});
    expect(runChannelUsers({ paths, action: "list" }).users).toEqual([]);
    expect(existsSync(paths.root)).toBe(false);
  });
  test("disable and enable are idempotent and touch only that account; list shows the source", async () => {
    const paths = resolvePaths(tmp(), {});
    const { A, B } = await seedAccounts(paths);
    expect(runChannelUsers({ paths, action: "disable", user: A }).users).toMatchObject([{ userId: A, taskPermission: "disabled", source: "row" }]);
    expect(runChannelUsers({ paths, action: "disable", user: A }).users).toMatchObject([{ userId: A, taskPermission: "disabled" }]);
    const listed = runChannelUsers({ paths, action: "list" }).users;
    expect(listed.find((u) => u.userId === A)).toMatchObject({ taskPermission: "disabled" });
    expect(listed.find((u) => u.userId === B)).toMatchObject({ taskPermission: "enabled" });
    expect(runChannelUsers({ paths, action: "enable", user: A }).users).toMatchObject([{ userId: A, taskPermission: "enabled" }]);
    const text = renderChannelUsers({ users: listed });
    expect(text).toContain(A);
    expect(text).toContain("已关闭");
    expect(renderChannelUsers({ users: [] })).toContain("还没有");
  });
  test("rejects a malformed, missing or unknown account without writing", async () => {
    const paths = resolvePaths(tmp(), {});
    await seedAccounts(paths);
    expect(() => runChannelUsers({ paths, action: "enable", user: "not-a-uuid" })).toThrow("UUID");
    expect(() => runChannelUsers({ paths, action: "enable" })).toThrow("required");
    expect(() => runChannelUsers({ paths, action: "disable", user: "33333333-3333-4333-8333-333333333333" })).toThrow("not found");
  });
});

describe("channel inspect", () => {
  const TASK = randomUUID(), USER = randomUUID();
  function seeded(root: string) {
    const ledger = ChannelTaskLedger.open(root);
    const { intakeId } = ledger.submitIntake({
      provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", installationId: "inst-1",
      conversationId: "cid-secret-conversation", conversationKind: "group", messageId: "msg-ding-1", inboxId: "inbox-1", correlationId: "corr-1",
      sender: { clientId: "client-secret", corpId: "corp-secret", subjectKind: "staff", subjectId: "staff-secret", displayName: "Ada" },
      agentOwnerId: randomUUID(), agentId: "assistant", agentRevision: 1, text: "TOP-SECRET-BODY",
    });
    ledger.claimIntake("o", { limit: 5, staleAfterMs: 1000 });
    ledger.settleIntake("o", intakeId, { outcome: "task", userId: USER, requestId: TASK, reason: "ok_started" });
    const { deliveryId } = ledger.enqueueDelivery({ intakeId, requestId: TASK, dedupeKey: "result", kind: "result", audience: "initiator", text: "SECRET-RESULT-TEXT" });
    const [claimed] = ledger.claimDeliveries("pump", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 1 });
    ledger.recordDeliveryAttempt(claimed!.deliveryId, { attempt: 1, httpStatus: 400, dingtalkCode: "chatbotId.notAllow.sendOTO", errorCode: "dingtalk_oto_not_allowed", detail: "permanent:ChannelSendError" });
    ledger.settleDelivery("pump", deliveryId, { status: "failed", errorCode: "dingtalk_oto_not_allowed" });
    ledger.close();
    const traces = new PersonalTraceStore(root);
    traces.append(USER, TASK, [{ at: Date.now(), origin: "host", kind: "task.admitted", level: "info", title: "任务已受理" }], { correlationId: "corr-1" });
    traces.appendTo({ ownerKind: "installation", ownerId: "inst-1", fileId: "corr-1" }, [{ at: Date.now(), origin: "host", kind: "channel.delivery_failed", level: "error", title: "回复钉钉失败", detail: { delivery_id: deliveryId } }], { correlationId: "corr-1" });
    const registryDb = join(root, "registry.sqlite");
    const db = new Database(registryDb);
    db.exec("CREATE TABLE inbox(inbox_id TEXT PRIMARY KEY, provider TEXT, connection_id TEXT, transport_event_id TEXT, conversation_id TEXT, event_json TEXT, status TEXT, attempt_count INTEGER, lease_owner TEXT, lease_until INTEGER, available_at INTEGER, last_error TEXT, created_at INTEGER, updated_at INTEGER)");
    db.query("INSERT INTO inbox VALUES ('inbox-1','dingtalk','conn-1','msg-ding-1','cid','{\"text\":\"TOP-SECRET-BODY\"}','done',1,NULL,NULL,0,'',?,?)").run(Date.now() - 5_000, Date.now() - 4_000);
    db.close();
    return { intakeId, deliveryId, registryDb };
  }

  test("resolves a message id, intake id, correlation id, inbox id and delivery id to the same timeline", () => {
    const root = tmp();
    const { intakeId, deliveryId, registryDb } = seeded(root);
    for (const reference of ["msg-ding-1", intakeId, "corr-1", "inbox-1", deliveryId]) {
      const report = runChannelInspect({ root, registryDb, reference });
      expect(report.ledger).toBe("ok");
      expect(report.correlationIds).toEqual(["corr-1"]);
      const sources = report.events.map(e => e.source);
      for (const source of ["inbox", "intake", "task", "trace", "outbox", "attempt"]) expect(sources).toContain(source);
      expect(report.events.map(e => e.at)).toEqual([...report.events.map(e => e.at)].sort((a, b) => a - b));
      const text = renderChannelInspect(report);
      expect(text).toContain("dingtalk_code=chatbotId.notAllow.sendOTO");
      expect(text).toContain("http=400");
      expect(text).toContain(`request_id=${TASK}`);
      expect(text).toContain("task.admitted");
      expect(text).toContain("channel.delivery_failed");
      expect(text).toContain("trace.append_failed");
      for (const secret of ["TOP-SECRET-BODY", "SECRET-RESULT-TEXT", "staff-secret", "corp-secret", "client-secret", "cid-secret-conversation"]) expect(JSON.stringify(report) + text).not.toContain(secret);
    }
  });

  test("--json and the CLI route print the structured report; an unknown id says nothing was found; no ledger creates nothing", async () => {
    const root = tmp();
    const { registryDb } = seeded(root);
    const { runCli } = await import("../src/cli.ts");
    const result = await runCli(["--data-dir", root, "--json", "channel", "inspect", "corr-1"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ reference: "corr-1", correlationIds: ["corr-1"], ledger: "ok" });
    expect(runChannelInspect({ root, registryDb, reference: "nope" }).notes).toContain("nothing found for this id");
    const missing = join(tmp(), "missing");
    expect(runChannelInspect({ root: missing, reference: "x" }).ledger).toBe("absent");
    expect(existsSync(missing)).toBe(false);
  });

  test("a parked intake prints parked_at, reason, expires and resumes; the secret identity stays out", () => {
    const root = tmp();
    let t = Date.parse("2026-10-17T10:00:00Z");
    const ledger = ChannelTaskLedger.open(root, { now: () => t });
    const { intakeId } = ledger.submitIntake({
      provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn-1", installationId: "inst-1",
      conversationId: "cid-secret-conversation", conversationKind: "group", messageId: "msg-park-1", correlationId: "corr-park",
      sender: { clientId: "client-secret", corpId: "corp-secret", subjectKind: "staff", subjectId: "staff-secret", displayName: "Ada" },
      agentOwnerId: randomUUID(), agentId: "assistant", agentRevision: 1, text: "TOP-SECRET-BODY",
    });
    ledger.claimIntake("o", { limit: 1, staleAfterMs: 1000 });
    ledger.parkIntake("o", intakeId, { expiresAt: t + 30 * 60_000, reason: "unconnected:a1" });
    t += 60_000;
    ledger.claimParkedIntake("o", { limit: 5, now: t });
    ledger.releaseParkedIntake("o", intakeId);
    ledger.claimParkedIntake("o", { limit: 5, now: t });
    ledger.parkIntake("o", intakeId, { expiresAt: t + 30 * 60_000 });
    ledger.close();
    const text = renderChannelInspect(runChannelInspect({ root, reference: "corr-park" }));
    expect(text).toContain("parked_at=2026-10-17T10:00:00.000Z");
    expect(text).toContain("reason=unconnected:a1");
    expect(text).toContain("expires=2026-10-17T10:31:00.000Z");
    expect(text).toContain("resumes=1");
    expect(text).not.toContain("parked_until");
    for (const secret of ["TOP-SECRET-BODY", "staff-secret", "corp-secret", "client-secret"]) expect(text).not.toContain(secret);
  });
});
