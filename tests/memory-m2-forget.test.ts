import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { MemoryLifecycleService, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { drainMemoryOutbox } from "../src/knowledge/memory-outbox.ts";
import { FORGOTTEN_PLACEHOLDER } from "../src/storage/registry.ts";
import type { GenericRunInput, RuntimeRunResult } from "../src/runtime/runtime-host.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

type Fixture = ReturnType<typeof makeDispatchFixture>;

function world() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  const root = dirname(fixture.registry.chatDatabase().filename);
  return { fixture, installation, store, root };
}

function operatorEntry(store: WorkspaceStore, title: string, content: string, runId = crypto.randomUUID()) {
  const result = store.memory().create({ origin: "operator", sourceRuntimeRunId: `operator:${runId}`, title, content,
    learning: null, activate: { tier: "confirmed", actor: operator }, createdAt: Date.now() });
  if (result.outcome !== "created") throw new Error(JSON.stringify(result));
  return result.entry;
}

/** Every file of the workspace and registry databases, including WAL/journal/shm siblings. */
function databaseFiles(root: string, store: WorkspaceStore): string[] {
  const workspaceDir = dirname(store.paths.database);
  return [
    ...readdirSync(workspaceDir).filter((name) => name.startsWith("workspace.sqlite")).map((name) => join(workspaceDir, name)),
    ...readdirSync(root).filter((name) => name.startsWith("registry.sqlite")).map((name) => join(root, name)),
  ];
}

function bytesContain(files: readonly string[], marker: string): string[] {
  const needle = Buffer.from(marker, "utf8");
  return files.filter((file) => readFileSync(file).includes(needle));
}

/** Table-by-table locations of a marker in the workspace database. */
function markerLocations(store: WorkspaceStore, marker: string): string[] {
  const db = new Database(store.paths.database, { readonly: true });
  try {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((row) => row.name);
    const found: string[] = [];
    for (const table of tables) {
      const rows = db.query(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
      for (const row of rows) {
        if (!JSON.stringify(row).toLowerCase().includes(marker)) continue;
        if (table === "conversation_messages") found.push(`conversation_messages:${row["direction"]}:${row["message_type"]}`);
        else if (table === "dynamic_candidates" || table === "dynamic_terms") found.push(`${table}:${row["candidate_id"]}`);
        else found.push(table);
      }
    }
    return [...new Set(found)].sort();
  } finally {
    db.close();
  }
}

/** Seed Dream copies of E: an uncommitted output, a committed summary and the journal. */
function seedDreamCopies(store: WorkspaceStore, marker: string, unrelatedSummary = "无关摘要 quietheron") {
  const db = new Database(store.paths.database);
  const insert = db.query(`INSERT INTO dream_chunks(chunk_key,installation_id,seq,start_recorded_at,start_message_id,end_recorded_at,
    end_message_id,message_count,status,attempt,output_json,summary,planned_at,committed_dream_day,committed_at)
    VALUES(?,?,?,1,'a',2,'b',1,?,1,?,?,1,?,?)`);
  insert.run("chunk-committed", store.identity().installationId, 1, "committed", JSON.stringify({ entries: [] }),
    `今天讨论了 ${marker}`, "2026-09-01", 5);
  insert.run("chunk-other", store.identity().installationId, 2, "committed", JSON.stringify({ entries: [] }),
    unrelatedSummary, "2026-09-01", 6);
  insert.run("chunk-failed", store.identity().installationId, 3, "failed",
    JSON.stringify({ summary: "换个说法复述", entries: [{ title: "改写", content: `另一种说法 ${marker}` }] }), "", null, null);
  db.query("INSERT OR IGNORE INTO dream_days VALUES('2026-09-01',1)").run();
  db.query("INSERT OR IGNORE INTO dream_chunk_days(day,chunk_key) VALUES('2026-09-01','chunk-committed'),('2026-09-01','chunk-other')").run();
  db.close();
  store.rebuildDreamJournal("2026-09-01");
  expect(store.getDreamJournal("2026-09-01")!.summary).toContain(marker);
}

async function viewGroupMemory(fixture: Fixture, id: string, sender = "user") {
  fixture.acceptMention("g1", id, "查看群记忆", sender);
  await new Dispatcher(fixture.dependencies).tick(Date.now());
}

function admin(fixture: Fixture, _root: string) {
  // Memory lifecycle operations never touch credentials.
  return new AdminService({ registry: fixture.registry, workspaces: fixture.workspaceManager, credentials: undefined as never });
}

test("G3 T1: with no independent copy, forget leaves no byte of the marker in workspace or registry files", async () => {
  const { fixture, installation, store, root } = world();
  const marker = "copperfalcont1q";
  const entry = operatorEntry(store, `发布口令 ${marker}`, `发布口令是 ${marker}，只在发布群使用。`);
  await viewGroupMemory(fixture, "view-1");
  seedDreamCopies(store, marker);
  expect(bytesContain(databaseFiles(root, store), marker).length).toBeGreaterThan(0);

  const result = admin(fixture, root).forgetMemoryEntry({ installationId: installation.installationId, candidateId: entry.candidateId });
  expect(result.outbox.applied).toHaveLength(1);
  expect(result.report.scanStatus).toBe("scanned");
  expect(result.report.sourceStatus).toBe("no_sources");
  expect(bytesContain(databaseFiles(root, store), marker)).toEqual([]);
  expect(store.memory().get(entry.candidateId)).toMatchObject({ status: "forgotten", title: "", content: "" });
  // The forgotten row keeps its digest for audit, and nothing else of E.
  expect(store.memory().get(entry.candidateId)!.contentDigest).toBe(entry.contentDigest);
  // Uncommitted Dream output is deleted wholesale; every summary is cleared (V1 rule).
  const chunks = store.listDreamChunks();
  expect(chunks.find((chunk) => chunk.chunk_key === "chunk-failed")).toMatchObject({ status: "discarded_by_forget", output_json: null });
  expect(chunks.every((chunk) => chunk.summary === "")).toBe(true);
  expect(store.getDreamJournal("2026-09-01")!.summary).toBe("");
  store.rebuildDreamJournal("2026-09-01");
  expect(store.getDreamJournal("2026-09-01")!.summary).toBe("");
  expect(store.memory().forgetEpoch()).toBe(1);
});

test("G3 T1': a human message with the marker keeps it, and nothing else does", async () => {
  const { fixture, installation, store, root } = world();
  const marker = "copperfalcont1p";
  store.retainInboundMessage({ inboxId: "source-inbox", messageType: "text", actorId: "alice", actorDisplayName: "Alice",
    text: `记住发布口令 ${marker}`, occurredAt: Date.now(), recordedAt: Date.now(), actorKind: "human" });
  const source = store.listConversationMessages()[0]!;
  const created = store.memory().create({ origin: "explicit_distill", sourceRuntimeRunId: "distill-1", title: `口令 ${marker}`,
    content: `发布口令是 ${marker}`, sourceMessageIds: [source.messageId], learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error("created");
  store.memory().confirm(created.entry.candidateId, created.entry.revision, { actorId: "bob", role: "member", via: "group" }, Date.now());
  await viewGroupMemory(fixture, "view-2");
  const result = admin(fixture, root).forgetMemoryEntry({ installationId: installation.installationId, candidateId: created.entry.candidateId });
  expect(result.report.sourceStatus).toBe("excluded");
  expect(markerLocations(store, marker)).toEqual(["conversation_messages:inbound:text"]);
});

test("G3 T2: an independent entry F keeps the marker; E's copies are gone; F is reported and stays active", async () => {
  const { fixture, installation, store, root } = world();
  const marker = "copperfalcont2x";
  // E's title is the marker itself, so the C11 scan (E's normalized title/body
  // as substrings of at least 4 characters) finds F through it.
  const e = operatorEntry(store, marker, `发布口令是 ${marker}`);
  await viewGroupMemory(fixture, "view-e");
  const f = operatorEntry(store, "发布说明", `发布说明里提到 ${marker}，属于另一条记忆。`);
  // A prompt that quotes only F.
  store.retainAssistantMessage({ runtimeRunId: "control:only-f", actorId: "agent", actorDisplayName: "Agent",
    text: `F 的提示：${f.content}`, recordedAt: Date.now(), messageType: "control", sourceForgetEpoch: 0, memoryRefs: [f.candidateId] });
  const result = admin(fixture, root).forgetMemoryEntry({ installationId: installation.installationId, candidateId: e.candidateId });
  expect(result.report.related).toEqual([{ candidate_id: f.candidateId, revision: f.revision }]);
  expect(store.memory().get(f.candidateId)!.status).toBe("active");
  expect(markerLocations(store, marker)).toEqual([
    "conversation_messages:assistant:control",
    `dynamic_candidates:${f.candidateId}`,
    `dynamic_terms:${f.candidateId}`,
  ].sort());
  // The prompt left behind is the F-only one; the prompt that listed E was deleted with E.
  const remaining = store.listConversationMessages().filter((message) => message.messageType === "control");
  expect(remaining.map((message) => message.runtimeRunId)).toEqual(["control:only-f"]);
});

test("G3 T3 (a): --cascade forgets E and every reported entry in one operation; bytes are clean", async () => {
  const { fixture, installation, store, root } = world();
  const marker = "copperfalcont3a";
  // E's title is the marker itself, so the C11 scan (E's normalized title/body
  // as substrings of at least 4 characters) finds F through it.
  const e = operatorEntry(store, marker, `发布口令是 ${marker}`);
  const f = operatorEntry(store, "发布说明", `发布说明里提到 ${marker}。`);
  await viewGroupMemory(fixture, "view-3a");
  const result = admin(fixture, root).forgetMemoryEntry({ installationId: installation.installationId, candidateId: e.candidateId, cascade: true });
  expect(result.forgotten.sort()).toEqual([e.candidateId, f.candidateId].sort());
  expect(bytesContain(databaseFiles(root, store), marker)).toEqual([]);
});

test("G3 T3 (b): --cascade-from uses only the stored report and never E's erased text; bytes are clean", async () => {
  const { fixture, installation, store, root } = world();
  const marker = "copperfalcont3b";
  // E's title is the marker itself, so the C11 scan (E's normalized title/body
  // as substrings of at least 4 characters) finds F through it.
  const e = operatorEntry(store, marker, `发布口令是 ${marker}`);
  const f = operatorEntry(store, "发布说明", `发布说明里提到 ${marker}。`);
  await viewGroupMemory(fixture, "view-3b");
  const service = admin(fixture, root);
  const first = service.forgetMemoryEntry({ installationId: installation.installationId, candidateId: e.candidateId });
  expect(store.memory().get(e.candidateId)).toMatchObject({ title: "", content: "" });
  const reportsBefore = store.memory().forgetReports().length;
  const scan = spyOn(MemoryLifecycleService.prototype, "forget");
  const cascade = service.cascadeForget({ installationId: installation.installationId, forgetId: first.forgetId });
  expect(scan).not.toHaveBeenCalled();
  scan.mockRestore();
  // No new scan happened: the cascade read the persisted report only.
  expect(store.memory().forgetReports()).toHaveLength(reportsBefore);
  expect(cascade.forgotten).toEqual([f.candidateId]);
  expect(bytesContain(databaseFiles(root, store), marker)).toEqual([]);
  const reports = service.memoryForgetReports({ installationId: installation.installationId, forgetId: first.forgetId });
  expect(reports[0]!.related).toEqual([expect.objectContaining({ candidateId: f.candidateId, status: "forgotten", title: "" })]);
});

test("G3 T3': F changed after the report is skipped as changed and kept", () => {
  const { fixture, installation, store, root } = world();
  const marker = "copperfalcont3c";
  // E's title is the marker itself, so the C11 scan (E's normalized title/body
  // as substrings of at least 4 characters) finds F through it.
  const e = operatorEntry(store, marker, `发布口令是 ${marker}`);
  const f = operatorEntry(store, "发布说明", `发布说明里提到 ${marker}。`);
  const service = admin(fixture, root);
  const first = service.forgetMemoryEntry({ installationId: installation.installationId, candidateId: e.candidateId });
  store.memory().editActive(f.candidateId, f.revision, "发布说明", `发布说明（修订）仍提到 ${marker}。`, operator);
  const cascade = service.cascadeForget({ installationId: installation.installationId, forgetId: first.forgetId });
  expect(cascade).toMatchObject({ forgotten: [], skippedChanged: [f.candidateId] });
  expect(store.memory().get(f.candidateId)!.status).toBe("active");
  expect(markerLocations(store, marker)).toEqual([`dynamic_candidates:${f.candidateId}`, `dynamic_terms:${f.candidateId}`].sort());
});

test("C5: pre-M2 prompts without references are deleted by substring, or all of them when the text is too short", () => {
  const { store } = world();
  const long = operatorEntry(store, "长标题 amberowl", "长正文 amberowl 内容");
  const legacy = (id: string, text: string, type = "knowledge_candidate") => store.retainAssistantMessage({
    runtimeRunId: `legacy:${id}`, actorId: "agent", actorDisplayName: "Agent", text, recordedAt: Date.now(), messageType: type, sourceForgetEpoch: 0,
  });
  legacy("a", "待确认：长标题 amberowl");
  legacy("b", "与此无关的旧提示");
  store.memory().forget(long.candidateId, operator);
  expect(store.listConversationMessages().map((message) => message.runtimeRunId)).toEqual(["legacy:b"]);

  const short = operatorEntry(store, "口令", "是X");
  legacy("c", "另一条无关提示", "control");
  store.memory().forget(short.candidateId, operator);
  // Both title and body are shorter than 4 characters: every unreferenced prompt goes.
  expect(store.listConversationMessages().filter((message) => message.messageType !== "text")).toEqual([]);
});

test("C3/in-flight Dream: output returned after a forget is discarded, never written; the next run commits", async () => {
  const { fixture, installation, store } = world();
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  store.retainInboundMessage({ inboxId: "m1", messageType: "text", actorId: "alice", actorDisplayName: "Alice",
    text: "发布端口是 9443", occurredAt: 1_000, recordedAt: 1_000, actorKind: "human" });
  store.retainInboundMessage({ inboxId: "m2", messageType: "text", actorId: "bob", actorDisplayName: "Bob",
    text: "负责人是小红", occurredAt: 1_001, recordedAt: 1_001, actorKind: "human" });
  const doomed = operatorEntry(store, "无关条目", "无关条目内容 silvermoth");
  const calls: GenericRunInput[] = [];
  let forgetDuringRun = true;
  const service = new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => 2_000,
    runtime: { run: async (input): Promise<RuntimeRunResult> => {
      calls.push(input);
      if (forgetDuringRun) {
        forgetDuringRun = false;
        store.memory().forget(doomed.candidateId, operator);
      }
      return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run-${calls.length}`, status: "completed",
        errorText: "", resultText: JSON.stringify({ summary: "摘要 inflightmarker", entries: [{ title: "端口", content: "发布端口是 9443 inflightmarker" }] }) };
    } } });
  const first = await service.dream(installation, agent, "2026-09-02");
  expect(first.status).not.toBe("completed");
  expect(store.listDreamChunks()[0]).toMatchObject({ status: "discarded_by_forget", output_json: null, start_forget_epoch: 0 });
  expect(markerLocations(store, "inflightmarker")).toEqual([]);
  const second = await service.dream(installation, agent, "2026-09-02");
  expect(second.status).toBe("completed");
  expect(calls[1]!.sessionScopeId).toBe(`${installation.installationId}:dream:2026-09-02:fe1`);
  expect(store.listDreamChunks()[0]).toMatchObject({ status: "committed", start_forget_epoch: 1, attempt: 2 });
});

test("forget --subject deletes the member's settings (C7) and nothing of other members", () => {
  const { fixture, installation, store, root } = world();
  store.memory().setMemberSetting("alice", "reply_language", "en", { actorId: "alice", role: "member", via: "group" });
  store.memory().setMemberSetting("bob", "reply_language", "zh", { actorId: "bob", role: "member", via: "group" });
  const result = admin(fixture, root).forgetMemorySubject({ installationId: installation.installationId, subjectActorId: "alice" });
  expect(result.settingsDeleted).toBe(1);
  expect(store.memory().memberSettings("alice")).toEqual({});
  expect(store.memory().memberSettings("bob")).toEqual({ reply_language: "zh" });
});

test("mode A: a crash between the registry effect and the local mark replays into the applied marker once", async () => {
  const { fixture, installation, store, root } = world();
  const entry = operatorEntry(store, "口令 modeatest", "口令是 modeatest");
  await viewGroupMemory(fixture, "view-a");
  store.memory().forget(entry.candidateId, operator);
  const worker = store.memoryOutbox(fixture.registry, new Map([["prompt_redact", (payload: Record<string, unknown>) =>
    fixture.registry.redactPromptCopies(payload["inboxIds"] as string[])]]));
  expect(() => worker.run(Date.now(), { afterRegistryApply: () => { throw new Error("crash after registry commit"); } }))
    .not.toThrow();
  // The failed local mark leaves the command pending; the registry already applied it once.
  const replay = drainMemoryOutbox(store, fixture.registry, Date.now() + 10_000);
  expect(replay.replayed).toHaveLength(1);
  expect(replay.applied).toHaveLength(0);
  const outbound = new Database(join(root, "registry.sqlite"), { readonly: true })
    .query("SELECT body_json FROM outbound").all() as { body_json: string }[];
  expect(outbound.some((row) => row.body_json.includes(FORGOTTEN_PLACEHOLDER))).toBe(true);
  expect(outbound.some((row) => row.body_json.includes("modeatest"))).toBe(false);
  expect(installation.installationId).toBeTruthy();
});

test("mode A: the same command applied twice concurrently produces one effect", () => {
  const { fixture } = world();
  let effects = 0;
  const first = fixture.registry.applyMemoryCommand("cmd-1", () => { effects += 1; return { ok: true }; }, 1);
  const second = fixture.registry.applyMemoryCommand("cmd-1", () => { effects += 1; return { ok: true }; }, 2);
  expect(first.replayed).toBe(false);
  expect(second.replayed).toBe(true);
  expect(effects).toBe(1);
});

test("DynamicKnowledgeService cannot write outside the lifecycle: operator-only writes may skip the learning gate", () => {
  const { store } = world();
  expect(() => store.memory().create({ origin: "observer", sourceRuntimeRunId: "x", title: "t", content: "c",
    learning: null, createdAt: 1 })).toThrow("learning gate");
  expect(new DynamicKnowledgeService(store).proposeAutomatic({ sourceRuntimeRunId: "y", question: "q", answer: "a",
    sourceForgetEpoch: null, createdAt: Date.now() })).toBeNull();
  expect(store.memory().audits().at(-1)).toMatchObject({ action: "create", outcome: "rejected", reason: "unknown_forget_epoch" });
});

test("registry copy of a prompt appended to a streamed answer is redacted after forget (mode A prompt_redact)", async () => {
  const { fixture, installation, store, root } = world();
  fixture.runtime.runResultText = "按步骤处理即可";
  const inbox = fixture.acceptMention("g1", "event-5turn", "问题已经解决了，根因是 appendmarkerq 配置写错");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const candidate = store.listDynamicCandidates().find((entry) => entry.origin === "qa_accumulator")!;
  expect(candidate.title).toContain("appendmarkerq");
  const card = () => new Database(join(root, "registry.sqlite"), { readonly: true })
    .query("SELECT content FROM message_effects WHERE inbox_id=?").get(inbox) as { content: string };
  expect(card().content).toContain(`确认沉淀 ${candidate.shortCode}`);
  // The prompt is referenced by ID only; no extra chat message was retained for it.
  expect(store.listConversationMessages().filter((message) => message.messageType === "knowledge_candidate")).toEqual([]);
  const result = admin(fixture, root).forgetMemoryEntry({ installationId: installation.installationId, candidateId: candidate.candidateId });
  expect(result.outbox.applied).toHaveLength(1);
  expect(card().content).toBe(FORGOTTEN_PLACEHOLDER);
});
