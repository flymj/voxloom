// Group chat G4 x G3: an attachment its poster marked private keeps every note that rests on that message out of the Agent's long-term memory
// (the confidentiality gate), both when the Dream proposes and when the owner's decision is applied.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GroupDreamStage, type GroupInfo } from "../src/dream/group-dream.ts";
import { createGroupMemoryDirectory } from "../src/groups/ports.ts";
import { GroupService, type GroupDirectory, type GroupTurnPort } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { noteIntoStore } from "../src/memory/agent-memory.ts";
import { confidentialityGate } from "../src/memory/group-gates.ts";
import type { GroupProvenance } from "../src/memory/group-meta.ts";
import { promoteCandidate } from "../src/memory/group-promotion.ts";
import { makeTempDir } from "./support/temp.ts";
import { PNG_1X1, sha256 } from "./support/group-files.ts";

const dirs: string[] = []; const managers: PersonalMemoryManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const OWNER = "alice-account";
const AGENT = { ownerAccountId: OWNER, agentId: "helper" };
const DAY = 86_400_000;
const NOW = new Date(2026, 10, 30, 12).getTime();

/** A real group (one engine) with two messages by the owner: seq 4 carries a private attachment, seq 5 an ordinary one. */
async function group() {
  const store = new GroupStore(new Database(":memory:"), { blobRoot: makeTempDir("g4-mem-") });
  const directory: GroupDirectory = { agent: (_a, ref) => ref.agentId === "helper" ? { ref, name: "Helper", kind: "local", enabled: true } : null, accountLabel: () => "alice", accountEnabled: () => true };
  const turns: GroupTurnPort = { async start() { return { runId: "r" }; }, async poll(_a, _r, cursor) { return { state: "done", cursor, deltas: [], status: "completed", text: "NO_REPLY" }; }, async cancel() {} };
  const service = new GroupService({ store, directory, turns, pollMs: 5 });
  const created = service.create(OWNER, { name: "Room", agents: [AGENT], routing: { policy: "mention_only" } });
  await service.blobReceive({ kind: "account", accountId: OWNER }, created.groupId, sha256(PNG_1X1), { start: 0, total: PNG_1X1.length, body: new ReadableStream({ start(c) { c.enqueue(PNG_1X1); c.close(); } }) });
  const secret = service.post(OWNER, created.groupId, { eventId: "event-secret-0001", text: "the budget file is attached", attachments: [{ sha256: sha256(PNG_1X1), name: "budget.png", private: true }] });
  const plain = service.post(OWNER, created.groupId, { eventId: "event-plain-00001", text: "we build with bun", attachments: [{ sha256: sha256(PNG_1X1), name: "shot.png" }] });
  return { service, store, groupId: created.groupId, secretSeq: secret.event.seq, plainSeq: plain.event.seq };
}
const prov = (groupId: string, seqs: number[]): GroupProvenance => ({ groupId, seqs, authors: [{ kind: "human", accountId: OWNER }], at: NOW - 1000, days: ["2026-11-20", "2026-11-21"], chains: ["c1", "c2"], runIds: ["r1"] });

test("the group's memory directory answers from the log: a note resting on the private message is private, others are not", async () => {
  const g = await group();
  const info = createGroupMemoryDirectory({ store: () => g.store }).info(g.groupId, AGENT)!;
  expect(g.secretSeq).not.toBe(g.plainSeq);
  expect(info.attachmentPrivate!(prov(g.groupId, [g.secretSeq]))).toBe(true);
  expect(info.attachmentPrivate!(prov(g.groupId, [g.plainSeq, g.secretSeq]))).toBe(true);
  expect(info.attachmentPrivate!(prov(g.groupId, [g.plainSeq]))).toBe(false);
  expect(info.attachmentPrivate!(prov(g.groupId, []))).toBe(false);
  expect(confidentialityGate({ text: "ordinary", provenance: prov(g.groupId, [g.secretSeq]), attachmentPrivate: info.attachmentPrivate! })).toMatchObject({ passed: false, reason: "private_attachment" });
  expect(confidentialityGate({ text: "ordinary", provenance: prov(g.groupId, [g.plainSeq]), attachmentPrivate: info.attachmentPrivate! }).passed).toBe(true);
});

test("the Dream holds a note that rests on a private attachment and proposes the others; the model is never asked about the held one", async () => {
  const g = await group();
  const dir = mkdtempSync(join(tmpdir(), "g4-dream-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => NOW + 10 * DAY }); managers.push(manager);
  const memoryInfo = createGroupMemoryDirectory({ store: () => g.store }).info(g.groupId, AGENT)!;
  const info: GroupInfo = { ...memoryInfo, lastActiveAt: NOW };
  const stage = new GroupDreamStage(manager, { info: () => info, now: () => NOW + 10 * DAY });
  const l1 = manager.openGroup({ accountId: OWNER, agentId: "helper", groupId: g.groupId });
  noteIntoStore(l1, "helper", { text: "预算文件在共享盘的 finance 目录", runId: "r1", idempotencyKey: "k1", forgetEpoch: 0 }, NOW, prov(g.groupId, [g.secretSeq]));
  noteIntoStore(l1, "helper", { text: "构建用 bun 不用 npm", runId: "r2", idempotencyKey: "k2", forgetEpoch: 0 }, NOW, prov(g.groupId, [g.plainSeq]));
  const asked: string[] = [];
  const l2 = manager.open({ accountId: OWNER, agentId: "helper" });
  const report = await stage.run(l2, { accountId: OWNER, agentId: "helper" }, "2026-11-30", async ({ user }) => {
    asked.push(user);
    return JSON.stringify({ verdicts: [...user.matchAll(/^(c\d+): /gmu)].map(m => ({ id: m[1], kind: "project_fact", general: true, about_other_person_private: false })) });
  });
  const section = report!.sections.find(item => item.groupId === g.groupId)!;
  expect(section.candidates.map(item => item.text)).toEqual(["构建用 bun 不用 npm"]);
  expect(section.held).toEqual({ count: 1, byReason: { private_attachment: 1 } });
  expect(asked.join("\n")).not.toContain("预算文件");
});

test("a decision applied later is checked again: promoteCandidate refuses an entry resting on a private attachment", async () => {
  const g = await group();
  const dir = mkdtempSync(join(tmpdir(), "g4-promote-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => NOW }); managers.push(manager);
  const l2 = manager.open({ accountId: OWNER, agentId: "helper" });
  const info = createGroupMemoryDirectory({ store: () => g.store }).info(g.groupId, AGENT)!;
  const candidate = (seqs: number[]) => ({ candidateId: "gc_1", reportId: "r", groupId: g.groupId, l1EntryId: "e", text: "构建用 bun 不用 npm", kind: "project_fact" as const, state: "proposed" as const, partition: null, gates: [], provenance: prov(g.groupId, seqs), l2EntryId: null, auto: false, holdReason: null, createdAt: NOW });
  const base = { accountId: OWNER, agentId: "helper", mode: "probation" as const, groupPolicy: "may_be_learnt" as const, promote: "ask" as const, now: NOW };
  expect(promoteCandidate(l2, candidate([g.secretSeq]) as never, { ...base, attachmentPrivate: info.attachmentPrivate! })).toEqual({ ok: false, reason: "private_attachment" });
  expect(promoteCandidate(l2, candidate([g.plainSeq]) as never, { ...base, attachmentPrivate: info.attachmentPrivate! })).toMatchObject({ ok: true });
});
