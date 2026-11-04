import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChannelTaskLedger, CHANNEL_LEDGER_SCHEMA_VERSION, PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { decidePrivateTaskIntake, type PrivateTaskIntakeContext } from "../src/dispatch/private-task-intake.ts";
import type { ChannelEvent } from "../src/domain.ts";
import type { RuntimeFileAttachment, RuntimeImageAttachment } from "../src/intake/intake-model.ts";
import { personalInboundFilesDirectory, prunePersonalInboundFiles } from "../src/media/inbound-file-store.ts";

const HOST = PLATFORM_OWNER_ACCOUNT_ID;
const dirs: string[] = [];
const ledgers: ChannelTaskLedger[] = [];
afterEach(() => {
  for (const l of ledgers.splice(0)) { try { l.close(); } catch { /* closed */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "voxloom-files-")); dirs.push(d); return d; };

const file = (over: Partial<RuntimeFileAttachment> = {}): RuntimeFileAttachment => ({
  filename: "guide.pdf", mime: "application/pdf", sizeBytes: 12, sha256: createHash("sha256").update("guide").digest("hex"), path: "/host/files/1-guide.pdf", ...over,
});
const image: RuntimeImageAttachment = { mime: "image/png", filename: "p.png", dataBase64: "AQID" };

function eventOf(over: Partial<ChannelEvent> = {}): ChannelEvent {
  return {
    provider: "dingtalk", connectionId: "c1", transportEventId: "e1", conversationId: "conv", conversationKind: "direct",
    conversationTitle: "", senderId: "staff-1", senderDisplayName: "Ann", senderCorpId: "corp-1", senderSubjectKind: "staff",
    mentioned: false, messageType: "text", text: "把这些做成知识库", occurredAt: 0, receivedAt: 0, ...over,
  } as ChannelEvent;
}
const ctx = (over: Partial<ChannelEvent>, extra: Partial<PrivateTaskIntakeContext> = {}): PrivateTaskIntakeContext =>
  ({ event: eventOf(over), hostAccountId: HOST, installationId: "inst", agentId: "agent", agentRevision: 3, clientId: "client-1", ...extra });
const fileAtt = { kind: "file" as const, downloadCode: "d", filename: "guide.pdf" };
const imageAtt = { kind: "image" as const, downloadCode: "i", filename: "p.png" };

test("DingTalk text plus a stored file is accepted and the submit input carries the files", () => {
  const files = [file()];
  const decision = decidePrivateTaskIntake(ctx({ attachments: [fileAtt] }, { files }));
  expect(decision).toMatchObject({ action: "submit", input: { text: "把这些做成知识库", files } });
});

test("image plus file is accepted; a file without a stored entry or a mismatched count is refused", () => {
  expect(decidePrivateTaskIntake(ctx({ attachments: [imageAtt, fileAtt] }, { images: [image], files: [file()] })))
    .toMatchObject({ action: "submit", input: { images: [image], files: [file()] } });
  expect(decidePrivateTaskIntake(ctx({ attachments: [fileAtt] }))).toMatchObject({ action: "refuse", code: "private_task_text_only" });
  expect(decidePrivateTaskIntake(ctx({ attachments: [fileAtt, fileAtt] }, { files: [file()] }))).toMatchObject({ action: "refuse" });
  expect(decidePrivateTaskIntake(ctx({ attachments: [imageAtt, fileAtt] }, { files: [file(), file()] }))).toMatchObject({ action: "refuse" });
  expect(decidePrivateTaskIntake(ctx({ messageType: "file", text: "", attachments: [fileAtt] }, { files: [file()] })))
    .toMatchObject({ action: "submit", input: { text: "[文件]" } });
});

test("Workbench stays text-only even when files are supplied", () => {
  const decision = decidePrivateTaskIntake({
    event: eventOf({ provider: "workbench", senderId: "local-operator", senderCorpId: undefined, senderSubjectKind: undefined, attachments: [fileAtt] }), hostAccountId: HOST, installationId: "inst", agentId: "agent", agentRevision: 3,
    clientId: null, workbenchAccountId: randomUUID(), files: [file()],
  });
  expect(decision).toMatchObject({ action: "refuse", code: "private_task_text_only" });
});

const OWNER = randomUUID();
function intake(over: Partial<SubmitIntakeInput> = {}): SubmitIntakeInput {
  return {
    provider: "dingtalk", hostAccountId: HOST, connectionId: "conn-1", installationId: "inst-1", conversationId: "cid-1", conversationKind: "direct",
    messageId: "m-1", sender: { clientId: "ding-app", corpId: "corp-1", subjectKind: "staff", subjectId: "staff-1", displayName: "Ada" },
    agentOwnerId: OWNER, agentId: "assistant", agentRevision: 3, text: "files please", ...over,
  };
}
function open(root: string): ChannelTaskLedger {
  const l = ChannelTaskLedger.open(root);
  ledgers.push(l);
  return l;
}

test("ledger round-trips files_json, digests the files, clears them on settle", () => {
  const root = tmp();
  const l = open(root);
  const files = [file(), file({ filename: "b.md", mime: "text/markdown", sha256: createHash("sha256").update("b").digest("hex"), path: "/host/files/2-b.md" })];
  const created = l.submitIntake(intake({ files }));
  expect(created.created).toBe(true);
  // Redelivery with the same content (even another snapshot location) is the same intake; different content conflicts in digest.
  expect(l.submitIntake(intake({ files: files.map(f => ({ ...f, path: "/elsewhere/" + f.filename })) })).created).toBe(false);
  const plain = l.getIntake(created.intakeId)!;
  const withoutFiles = l.submitIntake(intake({ messageId: "m-2" })).intakeId;
  expect(l.getIntake(withoutFiles)!.bodyDigest).not.toBe(plain.bodyDigest);
  const [claimed] = l.claimIntake("o", { limit: 1, staleAfterMs: 1000 });
  expect(claimed!.files).toEqual(files);
  l.settleIntake("o", claimed!.intakeId, { outcome: "reply" });
  const db = new Database(join(root, "control", "channel-tasks.sqlite"), { readonly: true });
  expect(db.query<{ files_json: string | null }, [string]>("SELECT files_json FROM intake WHERE intake_id=?").get(claimed!.intakeId)?.files_json).toBeNull();
  db.close();
  expect(() => l.submitIntake(intake({ messageId: "m-3", files: [{ ...file(), path: 5 as never }] }))).toThrow();
});

test("a ledger at the previous schema version gains files_json", () => {
  const root = tmp();
  const first = open(root);
  const id = first.submitIntake(intake()).intakeId;
  first.close();
  const db = new Database(join(root, "control", "channel-tasks.sqlite"));
  db.exec(`ALTER TABLE intake DROP COLUMN files_json; PRAGMA user_version=${CHANNEL_LEDGER_SCHEMA_VERSION - 1}`);
  db.close();
  const again = open(root);
  expect(again.getIntake(id)).not.toBeNull();
  expect(again.submitIntake(intake({ messageId: "m-9", files: [file()] })).created).toBe(true);
  expect(again.claimIntake("o", { limit: 5, staleAfterMs: 1000 }).some(row => row.files?.length === 1)).toBe(true);
  const check = new Database(join(root, "control", "channel-tasks.sqlite"), { readonly: true });
  expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(CHANNEL_LEDGER_SCHEMA_VERSION);
  check.close();
});

test("personal inbound files live in a private directory and are pruned after seven days", () => {
  const root = tmp();
  const old = personalInboundFilesDirectory(root, "acct-1", "inbox-old");
  const fresh = personalInboundFilesDirectory(root, "acct-1", "inbox-new");
  const lone = personalInboundFilesDirectory(root, "acct-2", "inbox-lone");
  for (const dir of [old, fresh, lone]) writeFileSync(join(dir, "x"), "x");
  const now = Date.now();
  const stale = (now - 8 * 24 * 3600 * 1000) / 1000;
  utimesSync(old, stale, stale); utimesSync(lone, stale, stale);
  expect(prunePersonalInboundFiles(root, now)).toBe(2);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(join(root, "personal-inbound-files", "acct-2"))).toBe(false);
  expect(prunePersonalInboundFiles(join(root, "missing"), now)).toBe(0);
});
