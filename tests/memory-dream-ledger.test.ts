import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DreamService } from "../src/dream/dream-service.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { citeAllHandles } from "./helpers/dream-handles.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";

function fixture() {
  const f = makeDispatchFixture(); const installation = f.bind("g1", "Dream", "Summarize");
  const agent = f.registry.resolveInstallationAgent(installation)!;
  let store = f.workspaceManager.open(installation);
  const base = Date.now();
  const calls: GenericRunInput[] = [];
  let failCall = 2;
  const runtime = { async run(input: GenericRunInput) {
    calls.push(input);
    if (calls.length === failCall) throw new Error("injected model failure");
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed" as const,
      resultText: citeAllHandles(JSON.stringify({ summary: `summary ${calls.length}`, entries: [{ title: "entry", content: `entry ${calls.length}` }, { title: "second", content: `second ${calls.length}` }] }), input.message), errorText: "" };
  } };
  const service = () => new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => base+10000 });
  const say = (n: number) => store.retainInboundMessage({ inboxId: `message-${n}`, messageType: "text", actorId: "u", actorDisplayName: "u", text: `${n} ` + "a".repeat(1990), occurredAt: base+n, recordedAt: base+n });
  return { ...f, installation, agent, get store() { return store; }, calls, service, say, at: (n: number) => base+n, reopen: () => { f.workspaceManager.close(); store=f.workspaceManager.open(installation); }, noFail: () => { failCall = -1; } };
}

test("MEM-05 ledger stops at failed second segment, keeps boundaries through reopen and appended messages", async () => {
  const f = fixture(); for (let i = 1; i <= 30; i++) f.say(i);
  expect((await f.service().dream(f.installation, f.agent, "2026-09-27")).status).toBe("partial");
  const planned = f.store.listDreamChunks();
  expect(planned.map(c => c.status)).toEqual(["committed", "failed", "planned"]);
  expect(f.store.getDreamState().cursorRecordedAt).toBe(planned[0]!.end_recorded_at);
  f.say(31); f.reopen();
  await f.service().dream(f.installation, f.agent, "2026-09-27");
  const done = f.store.listDreamChunks();
  expect(done).toHaveLength(4);
  expect(done.slice(0,3).map(c => [c.chunk_key,c.start_message_id,c.end_message_id])).toEqual(planned.map(c => [c.chunk_key,c.start_message_id,c.end_message_id]));
  expect(done[1]!.attempt).toBe(2);
  expect(f.calls[1]!.correlationId).not.toBe(f.calls[2]!.correlationId);
  expect(f.calls[1]!.message).toBe(f.calls[2]!.message);
  const before = f.store.getDreamJournal("2026-09-27");
  f.store.rebuildDreamJournal(); f.store.rebuildDreamJournal();
  expect(f.store.getDreamJournal("2026-09-27")).toEqual(before);
  expect(before).toMatchObject({ status: "completed", messageCount: 31, chunkCount: 4, entryCount: 8 });
});

test("prepared output survives Nth candidate failure; candidate/cursor/journal commit atomically and retry does not call model", async () => {
  const f = fixture(); f.noFail(); f.say(1);
  const db = new Database(f.store.paths.database);
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON dynamic_candidates WHEN NEW.content LIKE 'second%' BEGIN SELECT RAISE(ABORT,'injected entry failure'); END`);
  await f.service().dream(f.installation, f.agent, "2026-09-27");
  expect(f.store.listDynamicCandidates()).toHaveLength(0);
  expect(f.store.getDreamState().cursorRecordedAt).toBe(0);
  expect(f.store.listDreamChunks()[0]!.output_json).toContain("second 1");
  db.exec("DROP TRIGGER fail_second"); db.close(); f.reopen();
  await f.service().dream(f.installation, f.agent, "2026-09-27");
  expect(f.calls).toHaveLength(1);
  expect(f.store.listDynamicCandidates()).toHaveLength(2);
  expect(f.store.listDreamChunks()[0]!.output_json).not.toContain("second 1");
  expect(f.store.getDreamState().cursorRecordedAt).toBe(f.at(1));
});

test("expired failed segment is skipped and cursor advances without another model request", async () => {
  const f = fixture(); for (let i=1;i<=30;i++) f.say(i);
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  const second = f.store.listDreamChunks()[1]!;
  const db = new Database(f.store.paths.database);
  db.query("DELETE FROM conversation_messages WHERE message_id=?").run(second.start_message_id); db.close();
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  expect(f.store.listDreamChunks()[1]!.status).toBe("expired");
  expect(f.calls).toHaveLength(3);
  expect(f.store.getDreamState().cursorRecordedAt).toBe(f.at(30));
  expect(f.store.getDreamJournal("2026-09-27")!.errorText).toContain("expired");
});

test("same timestamp across directions uses message ID order even at a segment boundary", async () => {
  const f = fixture(); f.noFail();
  for (let n=1;n<=24;n++) f.say(n);
  const db = new Database(f.store.paths.database);
  db.exec("UPDATE conversation_messages SET recorded_at=1000,expires_at=9999999999999");
  const ids = db.query("SELECT message_id FROM conversation_messages ORDER BY message_id").all() as { message_id: string }[];
  // Assistant rows carry a known source epoch (L2(c) excludes unknown ones).
  for (let n=0;n<ids.length;n++) db.query("UPDATE conversation_messages SET direction=?,source_forget_epoch=? WHERE message_id=?").run(n%2 === 0 ? "assistant" : "inbound",n%2 === 0 ? 0 : null,ids[n]!.message_id);
  db.close();
  expect(f.store.listConversationMessagesSince({recordedAt:0,messageId:""}).map(m=>m.messageId)).toEqual(ids.map(m=>m.message_id));
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  expect(f.store.listDreamChunks().length).toBeGreaterThan(1);
  expect(f.store.getDreamState()).toMatchObject({cursorRecordedAt:1000,cursorMessageId:ids.at(-1)!.message_id});
  expect(f.store.getDreamJournal("2026-09-27")!.messageCount).toBe(24);
});

test("cursor write failure rolls back candidates, committed state and journal counts; prepared output survives", async () => {
  const f = fixture(); f.noFail(); f.say(1);
  const db = new Database(f.store.paths.database);
  db.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON dream_state WHEN NEW.cursor_recorded_at>0 BEGIN SELECT RAISE(ABORT,'cursor crash'); END`);
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  expect(f.store.listDynamicCandidates()).toHaveLength(0);
  expect(f.store.getDreamState().cursorRecordedAt).toBe(0);
  expect(f.store.getDreamJournal("2026-09-27")).toMatchObject({entryCount:0,chunkCount:0,status:"failed"});
  expect(f.store.listDreamChunks()[0]).toMatchObject({status:"failed",committed_at:null});
  db.exec("DROP TRIGGER fail_cursor"); db.close(); f.reopen();
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  expect(f.calls).toHaveLength(1);
  expect(f.store.getDreamJournal("2026-09-27")).toMatchObject({entryCount:2,chunkCount:1,status:"completed"});
});

test("v19 migration preserves historical journal as legacy and rebuild never overwrites it", async () => {
  const f = fixture(); f.noFail(); f.say(1);
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  const original = f.store.getDreamJournal("2026-09-27")!;
  const path = f.store.paths.database; f.workspaceManager.close();
  const db = new Database(path);
  db.exec(`CREATE TABLE old_journal AS SELECT dream_id,dream_day,status,range_start_at,range_end_at,message_count,chunk_count,summary,entry_count,runtime_run_ids_json,error_text,created_at FROM dream_journal;
    DROP TABLE dream_journal; ALTER TABLE old_journal RENAME TO dream_journal; DROP TABLE dream_chunk_days; DROP TABLE dream_days; DROP TABLE dream_chunks;
    UPDATE workspace_meta SET schema_version=19`); db.close();
  f.reopen();
  expect(f.store.identity().schemaVersion).toBe(30); // current workspace version (Codex fix D1)
  f.store.rebuildDreamJournal();
  expect(f.store.getDreamJournal("2026-09-27")).toEqual({...original,legacy:true});
  const migrated = new Database(path);
  expect(migrated.query("SELECT legacy FROM dream_journal").get()).toEqual({legacy:1}); migrated.close();
});

test("new commits on a legacy journal's day remain visible without overwriting historical totals", async () => {
  const f=fixture(); f.noFail(); f.say(1);
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  const db=new Database(f.store.paths.database);
  // Represents a preserved pre-ledger journal sharing the upgrade day.
  db.exec("UPDATE dream_journal SET legacy=1,entry_count=99,dream_id='legacy-id'"); db.close();
  f.say(2);
  await f.service().dream(f.installation,f.agent,"2026-09-27");
  expect(f.store.getDreamJournal("2026-09-27")!.entryCount).toBe(4);
  const after=new Database(f.store.paths.database);
  expect(after.query("SELECT entry_count FROM dream_journal WHERE legacy=1").get()).toEqual({entry_count:99}); after.close();
});
