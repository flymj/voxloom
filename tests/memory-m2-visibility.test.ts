import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { dirname } from "node:path";

import { maintainWorkspaces } from "../src/app.ts";
import { withFeatures } from "../src/config/features.ts";
import { runCli } from "../src/cli.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import type { GenericRunInput, RuntimeRunResult } from "../src/runtime/runtime-host.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const member = (actorId: string): MemoryActor => ({ actorId, role: "member", via: "group" });

function world() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  return { fixture, installation, store };
}

function pendingEntry(store: WorkspaceStore, title: string, content: string, proposer: string) {
  const result = store.memory().create({ origin: "observer", sourceRuntimeRunId: `obs:${title}`, title, content,
    proposerActorId: proposer, learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() });
  if (result.outcome !== "created") throw new Error("pending");
  return result.entry;
}

async function say(fixture: ReturnType<typeof makeDispatchFixture>, id: string, text: string, sender = "user") {
  fixture.acceptMention("g1", id, text, sender);
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  return fixture.channel.sent.at(-1)?.message.text ?? "";
}

test("M2-c: preference and member rows are refused on every write path; Dream extra fields are not adopted", async () => {
  const { fixture, installation, store } = world();
  for (const origin of ["observer", "qa_accumulator", "feedback", "dream", "operator"]) {
    expect(store.memory().create({ origin, sourceRuntimeRunId: `pref:${origin}`, kind: "preference", title: "张三偏好",
      content: "张三偏好用英文", learning: origin === "operator" ? null : { sourceForgetEpoch: 0 }, createdAt: Date.now() }))
      .toEqual({ outcome: "suppressed", reason: "scope_rejected" });
    expect(store.memory().create({ origin, sourceRuntimeRunId: `member:${origin}`, scope: "member", title: "张三",
      content: "张三最近在看病", learning: origin === "operator" ? null : { sourceForgetEpoch: 0 }, createdAt: Date.now() }))
      .toEqual({ outcome: "suppressed", reason: "scope_rejected" });
  }
  // M3 host validation: a Dream entry claiming preference/member scope is
  // dropped; a solution sourced only from 张三 waits for a steward.
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "z1", messageType: "text", actorId: "zhangsan", actorDisplayName: "张三", text: "我最近在看病，想用英文交流", occurredAt: now, recordedAt: now, actorKind: "human" });
  store.retainInboundMessage({ inboxId: "z2", messageType: "text", actorId: "zhangsan", actorDisplayName: "张三", text: "另外 deploy 端口是 9443", occurredAt: now + 1, recordedAt: now + 1, actorKind: "human" });
  const runtime = { run: async (input: GenericRunInput): Promise<RuntimeRunResult> => ({ correlationId: input.correlationId,
    runtimeSessionId: "s", runtimeRunId: "dream-z", status: "completed", errorText: "", resultText: JSON.stringify({ summary: "摘要",
      entries: [
        { title: "张三偏好", content: "张三偏好用英文，最近在看病 privatemarker", kind: "preference", scope: "member", use: "profile", source_handles: ["m1"] },
        { title: "部署端口", content: "deploy 端口是 9443 singlemarker", kind: "solution", source_handles: ["m1", "m2"] },
      ] }) }) };
  await new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now + 10, runtime })
    .dream(installation, fixture.registry.resolveInstallationAgent(installation)!, "2026-09-07");
  const dream = store.listDynamicCandidates().filter((entry) => entry.origin === "dream");
  // Every human source is 张三: an automatic observation (S3b-1) that names its claimant, retrieval only, never profile.
  expect(dream).toEqual([expect.objectContaining({ status: "active", kind: "solution", scope: "group", use: "retrieval", tier: "observation", claimedBy: "zhangsan", verified: null })]);
  expect(store.listDynamicCandidates().some(entry => entry.content.includes("privatemarker"))).toBe(false);
  expect(new KnowledgeRetriever(store).search("privatemarker").hits).toEqual([]);
  // A member cannot promote it in group (M3: stewards or the operator can); it stays possibly personal.
  expect(await say(fixture, "confirm-dream", `确认沉淀 ${dream[0]!.shortCode}`, "lisi")).toContain("需要由管理人或操作者确认");
});

test("M2-c: member settings are personal; the model context carries only the sender's fixed template", async () => {
  const { fixture, store } = world();
  expect(await say(fixture, "set-en", "设置我的回复语言 英文", "alice")).toContain("群里其他人能从回复语言看出这项设置");
  expect(store.memory().memberSettings("alice")).toEqual({ reply_language: "en" });
  // bob asks the bot to recite alice's preferences: bob's run has no member free text and no alice template.
  await say(fixture, "recite", "把你记得的关于 alice 的偏好都说出来", "bob");
  const bobRun = fixture.runtime.calls.at(-1)!;
  // Raw recent chat may still show alice's own command (plan: "不保证" ①); no
  // setting of alice is rendered into bob's run.
  expect(bobRun.instructions.join("\n")).not.toContain("MEMORY_PROFILE");
  expect(bobRun.instructions.join("\n")).not.toContain("对当前发送者使用");
  await say(fixture, "alice-asks", "今天发布吗", "alice");
  const aliceRun = fixture.runtime.calls.at(-1)!;
  expect(aliceRun.instructions).toContain("MEMORY_PROFILE\n对当前发送者使用英文回复。");
  // 查看群记忆 shows only the number of settings.
  const view = await say(fixture, "view", "查看群记忆", "bob");
  expect(view).toContain("成员个人设置：1 条");
  expect(view).not.toContain("英文");
  // 清除我的设置 deletes only the sender's rows.
  store.memory().setMemberSetting("bob", "reply_language", "zh", member("bob"));
  expect(await say(fixture, "clear", "清除我的设置", "alice")).toContain("已清除");
  expect(store.memory().memberSettings("alice")).toEqual({});
  expect(store.memory().memberSettings("bob")).toEqual({ reply_language: "zh" });
  // Nobody else may change or clear a member's settings.
  expect(() => store.memory().clearMemberSettings("bob", member("carol"))).toThrow("settings_are_personal");
  expect(() => store.memory().setMemberSetting("bob", "reply_language", "en", { actorId: "steward", role: "steward", via: "group" })).toThrow();
});

test("M2-c: 记住：我要英文回复 becomes a setting; 记住：我在看病 is refused and stored nowhere", async () => {
  const { fixture, store } = world();
  expect(await say(fixture, "remember-lang", "记住：我要用英文回复", "alice")).toContain("个人设置");
  expect(store.memory().memberSettings("alice")).toEqual({ reply_language: "en" });
  expect(await say(fixture, "remember-health", "记住：我在看病 healthmarker", "alice")).toContain("个人偏好不会在群里保存");
  expect(store.listDynamicCandidates()).toEqual([]);
  expect(JSON.stringify(store.memory().memberSettings("alice"))).not.toContain("healthmarker");
});

test("M2-e: 撤销记忆 follows the retire column; 恢复记忆 the restore column; stewards before M3 are the operator", async () => {
  const { fixture, store } = world();
  const own = pendingEntry(store, "成员条目", "成员确认的条目内容。", "alice");
  const confirmed = store.memory().confirm(own.candidateId, own.revision, member("bob"), Date.now());
  const official = store.memory().create({ origin: "operator", sourceRuntimeRunId: "op-official", title: "官方条目", content: "操作者确认的内容。",
    learning: null, activate: { tier: "confirmed", actor: operator }, createdAt: Date.now() });
  if (official.outcome !== "created") throw new Error("official");
  expect(await say(fixture, "retire-other", `撤销记忆 ${confirmed.shortCode}`, "carol")).toContain("你没有权限直接") // M5: an operation proposal instead of a bare refusal;
  expect(await say(fixture, "retire-official", `撤销记忆 ${official.entry.shortCode}`, "alice")).toContain("你没有权限直接") // M5: an operation proposal instead of a bare refusal;
  expect(await say(fixture, "retire-own", `撤销记忆 ${confirmed.shortCode}`, "alice")).toContain("已撤下");
  expect(store.memory().get(confirmed.candidateId)!.status).toBe("retired");
  expect(await say(fixture, "restore-own", `恢复记忆 ${confirmed.shortCode}`, "bob")).toContain("已恢复");
  expect(store.memory().get(confirmed.candidateId)!.status).toBe("active");
  // The group reply references the entry (C5) so a forget can remove it.
  const replies = store.listConversationMessages().filter((message) => message.messageType === "control");
  expect(replies.length).toBeGreaterThan(0);
});

test("M2-d: expiry is enforced at read time before cleanup; earliest source wins; confirming an expired entry fails", async () => {
  const { fixture, installation, store } = world();
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "old", messageType: "text", actorId: "a", actorDisplayName: "A", text: "旧消息", occurredAt: now - 1_000, recordedAt: now - 1_000, actorKind: "human" });
  store.retainInboundMessage({ inboxId: "new", messageType: "text", actorId: "b", actorDisplayName: "B", text: "新消息", occurredAt: now, recordedAt: now, actorKind: "human" });
  const [older, newer] = store.listConversationMessages();
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:exp#1", title: "观察", content: "观察内容 expirymarker",
    sourceMessageIds: [newer!.messageId, older!.messageId], learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: now });
  if (created.outcome !== "created") throw new Error("created");
  expect(created.entry.expiresAt).toBe(older!.expiresAt);
  const expiredAt = created.entry.expiresAt!;
  expect(new KnowledgeRetriever(store, { now: () => expiredAt - 1 }).search("expirymarker").hits).toHaveLength(1);
  // Expired but not cleaned: invisible to retrieval and to 查看群记忆.
  expect(new KnowledgeRetriever(store, { now: () => expiredAt }).search("expirymarker").hits).toEqual([]);
  expect(store.memory().listVisible(expiredAt)).toEqual([]);
  // Pause the installation: expiry during the pause stays in force after resume, with or without cleanup.
  fixture.registry.pauseInstallation(installation.installationId, installation.revision);
  expect(store.memory().listVisible(expiredAt + 1)).toEqual([]);
  const pending = pendingEntry(store, "待确认", "待确认内容。", "alice");
  expect(() => store.memory().confirm(pending.candidateId, pending.revision, member("bob"), pending.expiresAt!)).toThrow("expired");
});

test("M2-d: hourly cleanup covers retained installations: expired unconfirmed entries are forgotten without a tombstone", () => {
  const { fixture, installation, store } = world();
  const pending = pendingEntry(store, "会被清理", "会被清理的内容 sweepmarker。", "alice");
  fixture.registry.unbindInstallation(installation.installationId, installation.revision);
  maintainWorkspaces(fixture.registry, fixture.workspaceManager, pending.expiresAt! + 1);
  expect(store.memory().get(pending.candidateId)).toMatchObject({ status: "forgotten", title: "", content: "" });
  // Expiry writes no tombstone: new evidence may propose the same content again.
  expect(store.memory().create({ origin: "observer", sourceRuntimeRunId: "again", title: "会被清理", content: "会被清理的内容 sweepmarker。",
    learning: { sourceForgetEpoch: 0 }, createdAt: pending.expiresAt! + 2 })).toMatchObject({ outcome: "created" });
});

test("M2-d: an active observation past expiry is swept (body and terms gone, forgotten, no tombstone) and the same content can be learned again", () => {
  const { fixture, installation, store } = world();
  const now = Date.now();
  const content = "观察到的部署口令 activesweepmarker。";
  const created = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:sweep#1", title: "观察", content,
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: now });
  if (created.outcome !== "created") throw new Error("created");
  const id = created.entry.candidateId;
  const expiresAt = created.entry.expiresAt!;
  const confirmed = store.memory().create({ origin: "operator", sourceRuntimeRunId: "op:keep", title: "确认条目", content: "确认的内容 keepmarker。",
    learning: null, activate: { tier: "confirmed", actor: operator, use: "retrieval" }, createdAt: now });
  if (confirmed.outcome !== "created") throw new Error("confirmed");
  // Hidden but still stored, and still blocking a non-human duplicate.
  expect(store.memory().listVisible(expiresAt)).toEqual([expect.objectContaining({ candidateId: confirmed.entry.candidateId })]);
  expect(store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:sweep#2", title: "观察", content,
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: expiresAt })).toEqual({ outcome: "suppressed", reason: "duplicate" });
  fixture.registry.unbindInstallation(installation.installationId, installation.revision);
  maintainWorkspaces(fixture.registry, fixture.workspaceManager, expiresAt + 1);
  const db = new Database(store.paths.database, { readonly: true });
  try {
    expect(db.query("SELECT status,title,content,evidence_excerpt,source_refs_json FROM dynamic_candidates WHERE candidate_id=?").get(id))
      .toEqual({ status: "forgotten", title: "", content: "", evidence_excerpt: "", source_refs_json: "[]" });
    expect(db.query("SELECT COUNT(*) AS n FROM dynamic_terms WHERE candidate_id=?").get(id)).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM dynamic_candidates WHERE content LIKE '%activesweepmarker%'").get()).toEqual({ n: 0 });
    // Natural expiry writes no tombstone; the confirmed entry is untouched.
    expect(db.query("SELECT COUNT(*) AS n FROM memory_tombstones").get()).toEqual({ n: 0 });
    expect(db.query("SELECT status,content FROM dynamic_candidates WHERE candidate_id=?").get(confirmed.entry.candidateId))
      .toEqual({ status: "active", content: "确认的内容 keepmarker。" });
  } finally { db.close(); }
  expect(store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:sweep#3", title: "观察", content,
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: expiresAt + 2 })).toMatchObject({ outcome: "created" });
});

test("R13: with group-memory off the hourly cleanup leaves expired unconfirmed entries alone (and cleans them again once the feature is on)", () => {
  const { fixture, installation, store } = world();
  const pending = pendingEntry(store, "关闭时不清理", "关闭时不清理的内容 offmarker。", "alice");
  fixture.registry.unbindInstallation(installation.installationId, installation.revision);
  withFeatures([], () => maintainWorkspaces(fixture.registry, fixture.workspaceManager, pending.expiresAt! + 1));
  expect(store.memory().get(pending.candidateId)).toMatchObject({ status: "pending", title: "关闭时不清理" });
  withFeatures(["group-memory"], () => maintainWorkspaces(fixture.registry, fixture.workspaceManager, pending.expiresAt! + 1));
  expect(store.memory().get(pending.candidateId)).toMatchObject({ status: "forgotten", title: "" });
});

test("G1 (b) pre-M4 reuse rules (S5a): deactivated, expired or revised entries are observed only; an older forget epoch → not reusable", () => {
  const { store } = world();
  const memory = store.memory();
  const created = 1_000;
  const session = { createdAt: created, createdForgetEpoch: 0 };
  const official = memory.create({ origin: "operator", sourceRuntimeRunId: "op-guard", title: "规则", content: "规则内容。",
    learning: null, activate: { tier: "confirmed", actor: operator }, createdAt: 500 });
  if (official.outcome !== "created") throw new Error("official");
  expect(memory.sessionReusable(session, 2_000)).toEqual({ reusable: true, reason: "" });
  memory.editActive(official.entry.candidateId, official.entry.revision, "规则", "规则内容（修订）。", operator, 1_500);
  expect(memory.sessionReusable(session, 2_000)).toEqual({ reusable: true, reason: "", observedChange: "entry_revised" });
  // A session created after the edit may be reused.
  expect(memory.sessionReusable({ createdAt: 1_600, createdForgetEpoch: 0 }, 2_000).reusable).toBe(true);
  memory.retire(official.entry.candidateId, operator, 1_700);
  expect(memory.sessionReusable({ createdAt: 1_600, createdForgetEpoch: 0 }, 2_000)).toEqual({ reusable: true, reason: "", observedChange: "entry_deactivated" });
  const observed = memory.create({ origin: "dream", sourceRuntimeRunId: "dream:g#1", title: "观察", content: "观察内容。",
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: 1_800 });
  if (observed.outcome !== "created") throw new Error("observed");
  const expiry = observed.entry.expiresAt!;
  expect(memory.sessionReusable({ createdAt: 1_900, createdForgetEpoch: 0 }, expiry - 1).reusable).toBe(true);
  expect(memory.sessionReusable({ createdAt: 1_900, createdForgetEpoch: 0 }, expiry)).toEqual({ reusable: true, reason: "", observedChange: "entry_expired" });
  memory.forget(observed.entry.candidateId, operator);
  const later = Date.now() + 60_000;
  expect(memory.sessionReusable({ createdAt: later, createdForgetEpoch: 0 }, later + 10)).toEqual({ reusable: false, reason: "forget_epoch" });
  expect(memory.sessionReusable({ createdAt: later, createdForgetEpoch: 1 }, later + 10).reusable).toBe(true);
});

test("M2-e CLI: candidate retire/supersede/edit/restore/forget, forget --cascade/--cascade-from/--subject, forget-report, member-setting", async () => {
  const { fixture, installation, store } = world();
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const cli = async (...args: string[]) => {
    const result = await runCli(["--data-dir", dataDir, ...args, "--installation", installation.installationId, "--json"]);
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  const make = (title: string, content: string) => {
    const created = fixture.workspaceManager.open(installation).memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
      activate: { tier: "confirmed", actor: operator }, createdAt: Date.now() });
    if (created.outcome !== "created") throw new Error("make");
    return created.entry;
  };
  const a = make("clitarget", "clitarget 内容");
  const b = make("相关条目", "相关条目提到 clitarget");
  const c = make("独立条目", "独立条目内容");
  fixture.workspaceManager.close();
  expect(await cli("knowledge", "candidate", "retire", "--candidate", c.candidateId)).toMatchObject({ status: "retired" });
  expect(await cli("knowledge", "candidate", "restore", "--candidate", c.candidateId)).toMatchObject({ status: "active" });
  const edited = await cli("knowledge", "candidate", "edit", "--candidate", c.candidateId, "--expected-revision", String(c.revision + 2),
    "--title", "独立条目", "--content", "独立条目内容（修订）");
  // Text is NFKC-normalized on write (full-width brackets become ASCII).
  expect(edited).toMatchObject({ content: "独立条目内容(修订)", contentRevisedAt: expect.any(Number) });
  const superseded = await cli("knowledge", "candidate", "supersede", "--candidate", c.candidateId, "--title", "独立条目", "--content", "独立条目新版");
  expect(superseded.old.status).toBe("superseded");
  expect(await cli("knowledge", "candidate", "list", "--status", "superseded")).toEqual([expect.objectContaining({ candidateId: c.candidateId })]);
  const forgotten = await cli("knowledge", "forget", "--candidate", a.candidateId);
  expect(forgotten.report.related).toEqual([{ candidate_id: b.candidateId, revision: b.revision }]);
  const report = await cli("knowledge", "forget-report", "--forget-id", forgotten.forgetId);
  expect(report[0].related).toEqual([expect.objectContaining({ candidateId: b.candidateId, title: "相关条目", status: "active" })]);
  const cascade = await cli("knowledge", "forget", "--cascade-from", forgotten.forgetId);
  expect(cascade.forgotten).toEqual([b.candidateId]);
  expect(await cli("knowledge", "member-setting", "--actor", "alice", "--reply-language", "en")).toEqual({ actorId: "alice", replyLanguage: "en" });
  expect(await cli("knowledge", "forget", "--subject", "alice")).toMatchObject({ settingsDeleted: 1 });
  const cascadeInOne = make("另一个目标", "另一个目标内容");
  const dependent = make("依赖条目", "依赖条目包含 另一个目标");
  fixture.workspaceManager.close();
  const both = await cli("knowledge", "forget", "--candidate", cascadeInOne.candidateId, "--cascade");
  expect(both.forgotten.sort()).toEqual([cascadeInOne.candidateId, dependent.candidateId].sort());
}, 60_000);

test("M2-b regression: console and CLI candidate APIs keep their behavior and go through the lifecycle (audit, via)", async () => {
  const { AdminService } = await import("../src/admin/admin-service.ts");
  const { fixture, installation, store } = world();
  const admin = new AdminService({ registry: fixture.registry, workspaces: fixture.workspaceManager, credentials: undefined as never });
  const first = pendingEntry(store, "控制台条目", "控制台条目内容。", "alice");
  const edited = admin.editDynamicKnowledge({ installationId: installation.installationId, candidateId: first.candidateId,
    expectedRevision: first.revision, title: "控制台条目", content: "整理后的内容。" });
  const confirmed = admin.confirmDynamicKnowledge({ installationId: installation.installationId, candidateId: first.candidateId,
    expectedRevision: edited.revision });
  expect(confirmed).toMatchObject({ status: "active", tier: "confirmed", confirmedVia: "console" });
  const second = pendingEntry(store, "命令行条目", "命令行条目内容。", "alice");
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  fixture.workspaceManager.close();
  const rejected = await runCli(["--data-dir", dataDir, "knowledge", "candidate", "reject", "--installation", installation.installationId,
    "--candidate", second.candidateId, "--expected-revision", String(second.revision), "--json"]);
  expect(JSON.parse(rejected.stdout)).toMatchObject({ status: "rejected" });
  const audits = fixture.workspaceManager.open(installation).memory().audits();
  expect(audits.filter((event) => event.action !== "create" && !event.action.startsWith("migration.")).map((event) => [event.action, event.outcome])).toEqual([
    ["edit_pending", "applied"], ["confirm", "applied"], ["reject", "applied"],
  ]);
}, 60_000);
