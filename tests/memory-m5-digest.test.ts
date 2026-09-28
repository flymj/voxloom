import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { ANNOUNCEMENT_REDACTED_TEXT } from "../src/announcements/schema.ts";
import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import { localMidnight, MemoryDigestService } from "../src/knowledge/memory-digest.ts";
import { drainMemoryOutbox } from "../src/knowledge/memory-outbox.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { Registry } from "../src/storage/registry.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Plan 2.10.2 M5 "每日汇总" (mode A) against production Registry,
 * WorkspaceStore, memory outbox, DreamScheduler and AnnouncementScheduler.
 * Only the channel is a fake. Times are local: the digest for yesterday is
 * planned from today's local midnight, like Dream.
 */

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const today = localMidnight(Date.now());
const at = today + 9 * HOUR;

// Lifecycle writes (forget, confirm) read the wall clock; pin it to the scenario's day.
let clock: ReturnType<typeof spyOn>;
beforeEach(() => { clock = spyOn(Date, "now").mockImplementation(() => at); });
afterEach(() => { clock.mockRestore(); });

function world(options: { failFirstSend?: boolean; groups?: string[] } = {}) {
  const fixture = makeDispatchFixture(options.failFirstSend === true ? { failFirstSend: true } : {});
  const installations = (options.groups ?? ["g1"]).map(group => {
    const installation = fixture.bind(group, `Agent ${group}`, "协助群成员。");
    // The target snapshot needs the conversation's inbound context.
    fixture.acceptText(group, `${group}-hello`, false, "大家好", "alice");
    fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "digest", changedBy: "operator:test" });
    return installation;
  });
  const installation = installations[0]!;
  const store = fixture.workspaceManager.open(installation);
  const digests = () => new MemoryDigestService(fixture.registry, fixture.workspaceManager);
  const scheduler = () => new AnnouncementScheduler({ registry: fixture.registry, workspaces: fixture.workspaceManager,
    channels: fixture.channel, workerId: "digest-worker", leaseMs: 1_000, maxAttempts: 3 });
  const announcements = () => fixture.registry.announcements().list().filter(item => item.origin === "memory_digest");
  const digestSends = () => fixture.channel.sent.filter(item => item.message.text.includes("群记忆每日汇总"));
  return { fixture, installations, installation, store, digests, scheduler, announcements, digestSends };
}

function pending(store: WorkspaceStore, title: string, createdAt: number) {
  const created = store.memory().create({ origin: "observer", sourceRuntimeRunId: `obs:${title}`, kind: "decision", title,
    content: `${title} 的内容`, proposerActorId: "alice", learning: { sourceForgetEpoch: 0 }, createdAt });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry;
}

function outboxRows(store: WorkspaceStore) {
  const db = new Database(store.paths.database, { readonly: true });
  try {
    return db.query("SELECT command_id,kind,status FROM memory_outbox ORDER BY created_at,command_id").all() as Array<{ command_id: string; kind: string; status: string }>;
  } finally { db.close(); }
}

const yesterday = (store: WorkspaceStore) => store.memoryDigests().list()[0]!;

test("M5 digest: two installations on the same day get their own row, command and announcement (composite key)", () => {
  const { installations, fixture, digests, announcements } = world({ groups: ["g1", "g2"] });
  const stores = installations.map(installation => fixture.workspaceManager.open(installation));
  stores.forEach((store, index) => pending(store, `条目${index}`, today - 14 * HOUR));
  digests().tick(at);
  const rows = stores.map(yesterday);
  expect(rows.map(row => row.digestDay)).toEqual([rows[0]!.digestDay, rows[0]!.digestDay]);
  expect(rows.map(row => row.installationId)).toEqual(installations.map(item => item.installationId));
  expect(rows.every(row => row.status === "queued" && row.cutoffAt === today)).toBe(true);
  expect(new Set(rows.map(row => row.commandId)).size).toBe(2);
  expect(rows[0]!.commandId).toBe(`memory-digest:${installations[0]!.installationId}:${rows[0]!.digestDay}:r0`);
  const created = announcements();
  expect(created).toHaveLength(2);
  expect(created.map(item => item.targets[0]!.kind === "conversation" ? item.targets[0]!.installationId : "").sort())
    .toEqual(installations.map(item => item.installationId).sort());
  expect(created.every(item => item.status === "queued")).toBe(true);
});

test("M5 digest: input boundary and day boundary — entries created after cutoff_at wait for the next day's digest", () => {
  const { store, digests, fixture } = world();
  const before = pending(store, "昨天的", today - 14 * HOUR);
  const after = pending(store, "今天的", today + HOUR);
  digests().tick(at);
  const first = yesterday(store);
  expect(first.candidateRefs.map(ref => ref.candidate_id)).toEqual([before.candidateId]);
  const body = fixture.registry.announcements().get(first.announcementId!)!.body;
  expect(body).toContain(before.shortCode);
  expect(body).not.toContain(after.shortCode);
  // Next day: a new (installation, day) row with both still-pending entries.
  digests().tick(at + DAY);
  const rows = store.memoryDigests().list();
  expect(rows).toHaveLength(2);
  expect(rows[1]!.cutoffAt).toBe(localMidnight(at + DAY));
  expect(rows[1]!.candidateRefs.map(ref => ref.candidate_id)).toEqual([before.candidateId, after.candidateId]);
});

test("M5 digest idempotency: repeated ticks, a restart and a manual trigger hit one row, one command_id, one announcement", async () => {
  const { fixture, installation, store, digests, announcements } = world();
  pending(store, "条目", today - 14 * HOUR);
  digests().tick(at);
  digests().tick(at + 1_000);
  // Restart: reopen the workspace and registry, then tick through DreamScheduler.
  fixture.workspaceManager.close();
  const reopened = Registry.open(join(fixture.registry.chatDatabase().filename, "..", "registry.sqlite"));
  try {
    const service = new DreamService({ registry: reopened, workspaces: fixture.workspaceManager,
      runtime: { run: async () => { throw new Error("no Dream in this test"); } } });
    await new DreamScheduler({ registry: reopened, workspaces: fixture.workspaceManager, service }).tick(at + 2_000);
    new MemoryDigestService(reopened, fixture.workspaceManager).planFor(reopened.getInstallation(installation.installationId)!, at + 3_000);
  } finally { reopened.close(); }
  const reopenedStore = fixture.workspaceManager.open(installation);
  expect(reopenedStore.memoryDigests().list()).toHaveLength(1);
  expect(outboxRows(reopenedStore).filter(row => row.kind === "memory_digest").map(row => row.command_id)).toEqual([yesterday(reopenedStore).commandId!]);
  expect(announcements()).toHaveLength(1);
});

test("M5 digest crash replay (a): outbox written, registry not reached — the replay creates exactly one announcement", () => {
  const { fixture, store, digests, announcements } = world();
  pending(store, "条目", today - 14 * HOUR);
  const create = spyOn(fixture.registry, "createMemoryDigestAnnouncement").mockImplementationOnce(() => { throw new Error("crash before registry"); });
  digests().tick(at);
  create.mockRestore();
  expect(yesterday(store).status).toBe("planned");
  expect(outboxRows(store).find(row => row.kind === "memory_digest")!.status).toBe("pending");
  expect(announcements()).toHaveLength(0);
  // The failed attempt backs off; the next drain after the backoff replays it.
  digests().tick(at + 60_000);
  expect(yesterday(store).status).toBe("queued");
  expect(announcements()).toHaveLength(1);
  digests().tick(at + 120_000);
  expect(announcements()).toHaveLength(1);
});

test("M5 digest crash replay (b): registry created the announcement, workspace not settled — replay only settles", () => {
  const { fixture, store, announcements } = world();
  pending(store, "条目", today - 14 * HOUR);
  const row = store.memoryDigests().plan({ digestDay: "crash-day", cutoffAt: today, bindingEpoch: fixture.registry.getInstallation(store.identity().installationId)!.bindingEpoch, now: at });
  const crashed = drainMemoryOutbox(store, fixture.registry, at, { afterRegistryApply: () => { throw new Error("crash before workspace mark"); } });
  expect(crashed.failed).toEqual([row.row.commandId!]);
  expect(store.memoryDigests().get("crash-day")!.status).toBe("planned");
  expect(fixture.registry.getAppliedMemoryCommand(row.row.commandId!)).not.toBeNull();
  expect(announcements()).toHaveLength(1);
  const replay = drainMemoryOutbox(store, fixture.registry, at + 60_000);
  expect(replay.replayed).toEqual([row.row.commandId!]);
  const settled = store.memoryDigests().get("crash-day")!;
  expect(settled.status).toBe("queued");
  expect(settled.announcementId).toBe(announcements()[0]!.announcementId);
  expect(announcements()).toHaveLength(1);
});

test("M5 digest delivery: a failed send is retried by the announcement pipeline, then delivered and retained with refs", async () => {
  const { store, digests, scheduler, digestSends, fixture } = world({ failFirstSend: true });
  const entry = pending(store, "条目", today - 14 * HOUR);
  digests().tick(at);
  const worker = scheduler();
  await worker.tick(at + 1_000);
  expect(digestSends()).toHaveLength(1);
  expect(yesterday(store).status).toBe("queued");
  const announcement = fixture.registry.announcements().get(yesterday(store).announcementId!)!;
  expect(announcement.targets[0]!.status).toBe("retry");
  await worker.tick(at + 10 * 60_000);
  expect(digestSends()).toHaveLength(2);
  expect(yesterday(store).status).toBe("delivered");
  expect(fixture.registry.announcements().get(announcement.announcementId)!.status).toBe("completed");
  // C5: the retained copy names the listed entry.
  const retained = store.listConversationMessages().filter(message => message.messageType === "announcement");
  expect(retained).toHaveLength(1);
  expect(retained[0]!.text).toContain(entry.shortCode);
});

test("M5 digest: no candidates → skipped_empty and no outbox command", () => {
  const { store, digests, announcements } = world();
  digests().tick(at);
  expect(yesterday(store)).toMatchObject({ status: "skipped_empty", commandId: null });
  expect(outboxRows(store)).toEqual([]);
  expect(announcements()).toHaveLength(0);
});

test("M5 digest: switched to off after queueing — cancelled before delivery, never sent, never regenerated", async () => {
  const { fixture, installation, store, digests, scheduler, digestSends } = world();
  pending(store, "条目", today - 14 * HOUR);
  digests().tick(at);
  fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "off", changedBy: "operator:test" });
  await scheduler().tick(at + 1_000);
  expect(digestSends()).toHaveLength(0);
  expect(yesterday(store)).toMatchObject({ status: "cancelled", statusReason: "memory_prompts_changed", revisionSeq: 0 });
  const announcement = fixture.registry.announcements().get(yesterday(store).announcementId!)!;
  expect(announcement.status).toBe("cancelled");
  expect(() => fixture.registry.announcements().retryTarget({ commandId: "retry-1", announcementId: announcement.announcementId,
    targetId: announcement.targets[0]!.targetId, now: at + 2_000 })).toThrow("not retryable");
  // Back to digest the same day: the day's row stays cancelled (no second digest).
  fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "digest", changedBy: "operator:test" });
  digests().tick(at + 3_000);
  expect(store.memoryDigests().list()).toHaveLength(1);
  expect(fixture.registry.announcements().list().filter(item => item.origin === "memory_digest")).toHaveLength(1);
});

test("M5 digest: A→B→A after queueing — the binding epoch differs, so it is cancelled before delivery", async () => {
  const { fixture, installation, store, digests, scheduler, digestSends } = world();
  pending(store, "条目", today - 14 * HOUR);
  digests().tick(at);
  const other = fixture.registry.createAgent({ displayName: "B", instructions: "B", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  let current = fixture.registry.getInstallation(installation.installationId)!;
  current = fixture.registry.rebindInstallation(current.installationId, other.agentId, current.revision);
  current = fixture.registry.rebindInstallation(current.installationId, installation.agentId, current.revision);
  expect(current.agentId).toBe(installation.agentId);
  await scheduler().tick(at + 1_000);
  expect(digestSends()).toHaveLength(0);
  expect(yesterday(store)).toMatchObject({ status: "cancelled", statusReason: "binding_epoch_changed" });
});

test("M5 digest: a listed entry withdrawn (先不要沉淀) after queueing → this revision is cancelled and r1 lists the rest; none left → skipped_empty", async () => {
  const { fixture, store, digests, scheduler, digestSends, announcements } = world();
  const first = pending(store, "第一条", today - 15 * HOUR);
  const second = pending(store, "第二条", today - 14 * HOUR);
  digests().tick(at);
  const r0 = yesterday(store);
  store.memory().reject(first.candidateId, first.revision, operator);
  const worker = scheduler();
  await worker.tick(at + 1_000);
  const r1 = yesterday(store);
  expect(r1).toMatchObject({ revisionSeq: 1, status: "queued", commandId: r0.commandId!.replace(/:r0$/u, ":r1") });
  expect(r1.candidateRefs.map(ref => ref.candidate_id)).toEqual([second.candidateId]);
  expect(fixture.registry.announcements().get(r0.announcementId!)!.status).toBe("cancelled");
  expect(digestSends()).toHaveLength(0);
  await worker.tick(at + 2_000);
  expect(digestSends()).toHaveLength(1);
  expect(digestSends()[0]!.message.text).toContain(second.shortCode);
  expect(digestSends()[0]!.message.text).not.toContain(first.shortCode);
  expect(yesterday(store).status).toBe("delivered");
  expect(announcements()).toHaveLength(2);
  // Revision history (IDs only) keeps both generations.
  expect(store.memoryDigests().revisions(r0.digestDay).map(row => row.revisionSeq)).toEqual([0, 1]);

  // Every listed entry changes → skipped_empty, nothing sent.
  const other = world();
  const only = pending(other.store, "唯一", today - 14 * HOUR);
  other.digests().tick(at);
  // Confirmed in the meantime: no longer pending, so not listable either.
  other.store.memory().confirm(only.candidateId, only.revision, operator);
  await other.scheduler().tick(at + 1_000);
  expect(yesterday(other.store)).toMatchObject({ status: "skipped_empty", revisionSeq: 1 });
  await other.scheduler().tick(at + 2_000);
  expect(other.digestSends()).toHaveLength(0);
});

test("M5 digest + C6: forgetting a listed entry after queueing redacts its announcement (events and projection) and r1 omits it", async () => {
  const { fixture, store, digests, scheduler, digestSends } = world();
  const secret = pending(store, "机密标题 forgetfalcon", today - 15 * HOUR);
  const kept = pending(store, "保留标题 keptfalcon", today - 14 * HOUR);
  digests().tick(at);
  const r0 = yesterday(store);
  const announcements = fixture.registry.announcements();
  expect(announcements.get(r0.announcementId!)!.body).toContain("forgetfalcon");
  store.memory().forget(secret.candidateId, operator);
  const drained = drainMemoryOutbox(store, fixture.registry, at + 500);
  expect(drained.applied.some(id => id.startsWith(`announcement-redact:${secret.candidateId}:`))).toBe(true);
  const redacted = announcements.get(r0.announcementId!)!;
  expect(redacted.body).toBe(ANNOUNCEMENT_REDACTED_TEXT);
  expect(announcements.listEvents(r0.announcementId!).map(event => event.type)).toContain("redacted");
  const redactedEvent = announcements.listEvents(r0.announcementId!).find(event => event.type === "redacted")!;
  expect(Object.keys(redactedEvent.payload)).toEqual(["forgetId"]);
  // Pre-delivery check 4: the forgotten entry is no longer pending → r1 with the kept entry only.
  await scheduler().tick(at + 1_000);
  await scheduler().tick(at + 2_000);
  expect(digestSends()).toHaveLength(1);
  expect(digestSends()[0]!.message.text).toContain("keptfalcon");
  expect(digestSends()[0]!.message.text).not.toContain("forgetfalcon");
  // G3 "广播事件重建": a projection rebuild from the rewritten events restores nothing.
  announcements.rebuildProjection();
  const raw = new Database(join(fixture.registry.chatDatabase().filename, "..", "registry.sqlite"), { readonly: true });
  try {
    const dump = JSON.stringify([
      raw.query("SELECT * FROM agent_announcement_events").all(),
      raw.query("SELECT * FROM agent_announcements").all(),
      raw.query("SELECT * FROM agent_announcement_delivery_schedule").all(),
    ]);
    expect(dump).not.toContain("forgetfalcon");
    expect(dump).toContain("keptfalcon"); // G3 boundary: the r1 digest only listed F and stays intact.
  } finally { raw.close(); }
  expect(kept.candidateId).toBeTruthy();
});

test("M5 C6 crash points for announcement_redact: before the registry and before the workspace mark — one redaction", () => {
  const { fixture, store, digests } = world();
  const secret = pending(store, "机密 crashfalcon", today - 14 * HOUR);
  digests().tick(at);
  const announcementId = yesterday(store).announcementId!;
  store.memory().forget(secret.candidateId, operator);
  const redact = spyOn(fixture.registry, "redactDigestAnnouncements").mockImplementationOnce(() => { throw new Error("crash before registry"); });
  drainMemoryOutbox(store, fixture.registry, at + 1);
  redact.mockRestore();
  expect(fixture.registry.announcements().get(announcementId)!.body).toContain("crashfalcon");
  drainMemoryOutbox(store, fixture.registry, at + 60_000, { afterRegistryApply: () => { throw new Error("crash before mark"); } });
  expect(fixture.registry.announcements().get(announcementId)!.body).toBe(ANNOUNCEMENT_REDACTED_TEXT);
  const replay = drainMemoryOutbox(store, fixture.registry, at + 10 * 60_000);
  expect(replay.replayed.some(id => id.startsWith("announcement-redact:"))).toBe(true);
  expect(fixture.registry.announcements().listEvents(announcementId).filter(event => event.type === "redacted")).toHaveLength(1);
});
