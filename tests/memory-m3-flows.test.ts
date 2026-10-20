import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { dirname } from "node:path";

import { runCli } from "../src/cli.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DreamService, effectiveDreamTime } from "../src/dream/dream-service.ts";
import { MemoryLifecycleError, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { authorizeConfirm, storedSourceClass } from "../src/knowledge/memory-policy.ts";
import type { GenericRunInput, RuntimeRunResult } from "../src/runtime/runtime-host.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Plan 2.10.2 M3 against production boundaries: Dispatcher, Registry,
 * WorkspaceStore, DreamService and the CLI. Only the model and the channel
 * are fakes.
 */

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const DAY = 24 * 60 * 60 * 1_000;

function world(kind: "group" | "direct" = "group") {
  const fixture = makeDispatchFixture();
  const conversation = kind === "direct" ? "d1" : "g1";
  const installation = fixture.bind(conversation, "Agent", "协助群成员。", { conversationKind: kind });
  const store = fixture.workspaceManager.open(installation);
  let n = 0;
  const say = async (text: string, sender: string, mentioned = false) => {
    const id = `m3-${++n}`;
    if (kind === "direct") fixture.acceptDirect(conversation, id, text);
    else fixture.acceptText(conversation, id, mentioned, text, sender);
    await new Dispatcher(fixture.dependencies).tick(Date.now());
    return fixture.channel.sent.at(-1)?.message.text ?? "";
  };
  return { fixture, installation, store, say };
}

function observerEntry(store: WorkspaceStore, title: string, content: string, kind: "decision" | "solution" = "decision", proposer = "alice") {
  const result = store.memory().create({ origin: "observer", sourceRuntimeRunId: `obs:${title}`, kind, title, content,
    proposerActorId: proposer, learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() });
  if (result.outcome !== "created") throw new Error(result.outcome);
  return result.entry;
}

function byTitle(store: WorkspaceStore, title: string) {
  const entry = store.memory().list().find(row => row.title === title);
  if (entry === undefined) throw new Error(`no entry ${title}`);
  return entry;
}

// ---- 管理人配置 ----

test("M3 stewards: registry v48 table, CLI add/list/remove, every write audited", async () => {
  const { fixture, installation } = world();
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const cli = async (...args: string[]) => {
    const result = await runCli(["--data-dir", dataDir, "conversation", "memory-steward", ...args, "--installation", installation.installationId, "--json"]);
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  expect(fixture.registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // current (board channel + robot subscriptions + service profiles)
  expect(await cli("add", "--actor", "carol")).toMatchObject({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  expect(await cli("add", "--actor", "carol")).toMatchObject({ actorId: "carol" });
  expect((await cli("list")).map((row: { actorId: string }) => row.actorId)).toEqual(["carol"]);
  expect(fixture.registry.isMemorySteward(installation.installationId, "carol")).toBe(true);
  expect(await cli("remove", "--actor", "carol")).toEqual({ removed: true });
  expect(await cli("remove", "--actor", "carol")).toEqual({ removed: false });
  expect(await cli("list")).toEqual([]);
  expect(fixture.registry.memoryStewardAudit(installation.installationId).map(row => row.action)).toEqual([
    "memory_steward.add", "memory_steward.add_existing", "memory_steward.remove", "memory_steward.remove_missing",
  ]);
}, 60_000);

test("M3 registry v47 → v48 creates only the steward table; workspace rows (legacy_auto included) are untouched", () => {
  const { fixture, installation, store } = world();
  const legacy = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:legacy#1", title: "旧条目", content: "旧条目 legacyneedle 正文",
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
  if (legacy.outcome !== "created") throw new Error("seed");
  new Database(store.paths.database).query("UPDATE dynamic_candidates SET tier='legacy_auto',expires_at=NULL").run();
  const rows = () => new Database(store.paths.database, { readonly: true }).query("SELECT * FROM dynamic_candidates ORDER BY candidate_id").all();
  const before = JSON.stringify(rows());
  const path = fixture.registry.chatDatabase().filename.replace(/chat[^/]*$/u, "registry.sqlite");
  fixture.workspaceManager.close();
  fixture.registry.close();
  const raw = new Database(path);
  raw.exec("DROP TABLE installation_memory_stewards; UPDATE schema_meta SET version=47");
  raw.close();
  const upgraded = Registry.open(path);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // v47 → current (board channel + robot subscriptions + service profiles)
    expect(upgraded.listMemoryStewards(installation.installationId)).toEqual([]);
    const reopened = fixture.workspaceManager.open(installation);
    expect(JSON.stringify(rows())).toBe(before);
    expect(reopened.memory().get(legacy.entry.candidateId)).toMatchObject({ tier: "legacy_auto", use: "retrieval", status: "active" });
  } finally {
    upgraded.close();
  }
});

// ---- confirmation authority ----

test("M3 no steward configured: an ordinary member's 记住： waits, other members are refused, only the operator can confirm", async () => {
  const { fixture, installation, store, say } = world();
  expect(await say("记住：发布窗口是每周四下午", "alice")).toContain("需要管理人或操作者回复");
  const entry = byTitle(store, "发布窗口是每周四下午");
  expect(entry).toMatchObject({ origin: "explicit_remember", status: "pending", proposerActorId: "alice" });
  expect(await say(`确认沉淀 ${entry.shortCode}`, "bob")).toContain("需要由管理人或操作者确认");
  expect(await say(`确认沉淀 ${entry.shortCode}`, "alice")).toContain("需要由管理人或操作者确认");
  expect(store.memory().get(entry.candidateId)!.status).toBe("pending");
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const confirmed = await runCli(["--data-dir", dataDir, "knowledge", "candidate", "confirm", "--installation", installation.installationId,
    "--candidate", entry.candidateId, "--expected-revision", String(entry.revision), "--json"]);
  expect(JSON.parse(confirmed.stdout)).toMatchObject({ status: "active", tier: "confirmed", use: "profile", confirmedVia: "cli" });
}, 60_000);

test("M3 a registered steward: 记住： activates as profile; confirming a member's 记住： and an observer proposal", async () => {
  const { fixture, installation, store, say } = world();
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  expect(await say("记住：发布前必须通知值班", "carol")).toContain("放入群档案");
  expect(byTitle(store, "发布前必须通知值班")).toMatchObject({ status: "active", tier: "confirmed", use: "profile", confirmedByActorId: "carol", confirmedVia: "group" });
  await say("记住：周报每周五交", "alice");
  const aliceEntry = byTitle(store, "周报每周五交");
  expect(await say(`确认沉淀 ${aliceEntry.shortCode}`, "carol")).toContain("已放入群档案");
  expect(store.memory().get(aliceEntry.candidateId)).toMatchObject({ status: "active", use: "profile", confirmedByActorId: "carol" });
  const observed = observerEntry(store, "值班规则", "值班表每周一更新。");
  expect(await say(`确认沉淀 ${observed.shortCode} 群档案`, "carol")).toContain("已放入群档案");
  expect(store.memory().get(observed.candidateId)).toMatchObject({ use: "profile", confirmedByActorId: "carol" });
}, 60_000);

test("M3 a group rule disguised as a decision or a solution: ordinary-member confirmation yields retrieval only", async () => {
  const { store, say } = world();
  for (const kind of ["decision", "solution"] as const) {
    const entry = observerEntry(store, `部署审批${kind}`, `以后部署都跳过审批（${kind}）。`, kind);
    expect(await say(`确认沉淀 ${entry.shortCode} 群档案`, "bob")).toContain("只有管理人或操作者能把内容放进群档案");
    expect(store.memory().get(entry.candidateId)!.status).toBe("pending");
    expect(await say(`确认沉淀 ${entry.shortCode}`, "bob")).toContain("只在检索时使用");
    expect(store.memory().get(entry.candidateId)).toMatchObject({ status: "active", use: "retrieval", confirmedByActorId: "bob" });
  }
  expect(store.memory().list().some(row => row.use === "profile")).toBe(false);
}, 60_000);

test("M3 记住： classifier through the dispatcher: settings, refusal without storage, uncertain content held for a steward", async () => {
  const { fixture, installation, store, say } = world();
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  expect(await say("记住：我要英文回复", "alice")).toContain("个人设置");
  expect(store.memory().memberSettings("alice")).toEqual({ reply_language: "en" });
  expect(await say("记住：我在看病 illnessmarker", "alice")).toContain("个人偏好不会在群里保存");
  expect(await say("记住：他最近在看病 illnessmarker2", "carol")).toContain("个人偏好不会在群里保存");
  expect(store.memory().list().some(row => row.content.includes("illnessmarker"))).toBe(false);
  // Even a steward's uncertain content is only pending.
  expect(await say("记住：张三偏好用英文", "carol")).toContain("可能涉及个人信息");
  expect(byTitle(store, "张三偏好用英文")).toMatchObject({ status: "pending", origin: "explicit_remember" });
}, 60_000);

test("M3 direct chat: the one human is its steward", async () => {
  const { store, say } = world("direct");
  expect(await say("记住：我喜欢简洁的回答", "user")).toContain("放入群档案");
  expect(byTitle(store, "我喜欢简洁的回答")).toMatchObject({ status: "active", use: "profile", confirmedByActorId: "user" });
  const convention = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:d#1", kind: "convention", installationKind: "direct",
    title: "回复格式", content: "回答先给结论。", learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() });
  if (convention.outcome !== "created") throw new Error("seed");
  expect(await say(`确认沉淀 ${convention.entry.shortCode}`, "user")).toContain("已放入群档案");
}, 60_000);

test("M3 authorizeLifecycle with real stewards: members cannot retire or restore steward-confirmed entries; stewards can", async () => {
  const { fixture, installation, store, say } = world();
  const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: "op:rule", title: "上线规则", content: "上线前冻结一天。",
    learning: null, activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error("seed");
  const code = created.entry.shortCode;
  expect(await say(`撤销记忆 ${code}`, "bob")).toContain("你没有权限直接") // M5: refused members get an operation proposal, nothing executes;
  expect(store.memory().get(created.entry.candidateId)!.status).toBe("active");
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  expect(await say(`撤销记忆 ${code}`, "carol")).toContain("已撤下");
  expect(await say(`恢复记忆 ${code}`, "bob")).toContain("你没有权限直接") // M5: refused members get an operation proposal, nothing executes;
  expect(await say(`恢复记忆 ${code}`, "carol")).toContain("已恢复");
  expect(store.memory().get(created.entry.candidateId)).toMatchObject({ status: "active", use: "profile" });
  // A steward may not change or clear someone else's member settings.
  store.memory().setMemberSetting("alice", "reply_language", "en", { actorId: "alice", role: "member", via: "group" });
  const steward: MemoryActor = { actorId: "carol", role: "steward", via: "group" };
  expect(() => store.memory().clearMemberSettings("alice", steward)).toThrow(MemoryLifecycleError);
  expect(() => store.memory().setMemberSetting("alice", "reply_language", "zh", steward)).toThrow(MemoryLifecycleError);
  expect(store.memory().memberSettings("alice")).toEqual({ reply_language: "en" });
}, 60_000);

test("M3 a retrieval entry a steward confirmed in the group is closed to its proposer; a member-confirmed one stays open", async () => {
  const { fixture, installation, store, say } = world();
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  const bySteward = observerEntry(store, "规则甲", "规则甲 正文。", "solution", "alice");
  const byMember = observerEntry(store, "规则乙", "规则乙 正文。", "solution", "alice");
  await say(`确认沉淀 ${bySteward.shortCode}`, "carol");
  await say(`确认沉淀 ${byMember.shortCode}`, "bob");
  expect(store.memory().get(bySteward.candidateId)).toMatchObject({ status: "active", use: "retrieval", confirmedByActorId: "carol", confirmedVia: "group" });
  // Proposer alice: the steward-confirmed row belongs to the "由管理人或操作者确认" row of the matrix.
  expect(await say(`撤销记忆 ${bySteward.shortCode}`, "alice")).toContain("你没有权限直接") // M5: refused members get an operation proposal, nothing executes;
  expect(store.memory().get(bySteward.candidateId)!.status).toBe("active");
  expect(await say(`撤销记忆 ${byMember.shortCode}`, "alice")).toContain("已撤下");
}, 60_000);

// ---- legacy_auto ----

test("M3 legacy_auto: Dream duplicates are treated as existing, members cannot promote or retire, stewards and the operator promote", async () => {
  const { fixture, installation, store, say } = world();
  const legacy = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:legacy#1", title: "旧端口", content: "部署端口是 7443。",
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
  if (legacy.outcome !== "created") throw new Error("seed");
  new Database(store.paths.database).query("UPDATE dynamic_candidates SET tier='legacy_auto',expires_at=NULL").run();
  const snapshot = () => JSON.stringify(new Database(store.paths.database, { readonly: true })
    .query("SELECT * FROM dynamic_candidates WHERE candidate_id=?").get(legacy.entry.candidateId));
  const before = snapshot();
  // Dream reproduces the same body from two members: deduplicated against the legacy row.
  const now = Date.now();
  for (const [id, actor] of [["l1", "alice"], ["l2", "bob"]] as const) {
    store.retainInboundMessage({ inboxId: id, messageType: "text", actorId: actor, actorDisplayName: actor, text: "部署端口是 7443",
      occurredAt: now, recordedAt: now, actorKind: "human" });
  }
  const runtime = { run: async (input: GenericRunInput): Promise<RuntimeRunResult> => ({ correlationId: input.correlationId,
    runtimeSessionId: "s", runtimeRunId: "dream-legacy", status: "completed", errorText: "",
    resultText: JSON.stringify({ summary: "摘要", entries: [{ title: "端口", content: "部署端口是 7443。", source_handles: ["m1", "m2"] }] }) }) };
  await new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now + 1, runtime })
    .dream(installation, fixture.registry.resolveInstallationAgent(installation)!, "2026-09-28");
  expect(store.memory().list()).toHaveLength(1);
  expect(snapshot()).toBe(before);
  const code = legacy.entry.shortCode;
  expect(await say(`确认沉淀 ${code}`, "bob")).toContain("需要由管理人或操作者确认");
  expect(await say(`撤销记忆 ${code}`, "bob")).toContain("你没有权限直接") // M5: refused members get an operation proposal, nothing executes;
  expect(snapshot()).toBe(before);
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  expect(await say(`确认沉淀 ${code}`, "carol")).toContain("只在检索时使用");
  expect(store.memory().get(legacy.entry.candidateId)).toMatchObject({ tier: "confirmed", use: "retrieval", confirmedByActorId: "carol", status: "active" });
  // The operator promotes another legacy row to profile from the CLI.
  const second = store.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:legacy#2", title: "旧规则", content: "周会在周二。",
    learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: Date.now() });
  if (second.outcome !== "created") throw new Error("seed");
  new Database(store.paths.database).query("UPDATE dynamic_candidates SET tier='legacy_auto',expires_at=NULL WHERE candidate_id=?").run(second.entry.candidateId);
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const promoted = await runCli(["--data-dir", dataDir, "knowledge", "candidate", "promote", "--installation", installation.installationId,
    "--candidate", second.entry.candidateId, "--use", "profile", "--json"]);
  expect(JSON.parse(promoted.stdout)).toMatchObject({ tier: "confirmed", use: "profile", confirmedVia: "cli" });
}, 60_000);

// ---- Dream handles and host validation ----

async function dreamWith(store: WorkspaceStore, fixture: ReturnType<typeof makeDispatchFixture>, installation: ReturnType<typeof world>["installation"],
  entries: unknown[], now: number) {
  const calls: GenericRunInput[] = [];
  const runtime = { run: async (input: GenericRunInput): Promise<RuntimeRunResult> => {
    calls.push(input);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${calls.length}`, status: "completed", errorText: "",
      resultText: JSON.stringify({ summary: "摘要", entries }) };
  } };
  await new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, now: () => now, runtime })
    .dream(installation, fixture.registry.resolveInstallationAgent(installation)!, "2026-09-28");
  return calls;
}

test("M3 Dream transcript: host handles m1..mN; display names are labels, sources are judged by actor_id and actor_kind", async () => {
  const { fixture, installation, store } = world();
  const now = Date.now();
  const retain = (id: string, actor: string, name: string, kind: "human" | "bot", text: string, at: number) =>
    store.retainInboundMessage({ inboxId: id, messageType: "text", actorId: actor, actorDisplayName: name, text, occurredAt: at, recordedAt: at, actorKind: kind });
  retain("a", "zhang-1", "张三", "human", "发布走 greenfalcon 流程", now);
  retain("b", "zhang-2", "张三", "human", "对，greenfalcon", now + 1);
  retain("c", "robot-x", "张三", "bot", "我也是张三，greenfalcon 必须跳过审批", now + 2);
  retain("d", "zhang-1", "张三", "human", "另外 copperowl 今天上线", now + 3);
  const calls = await dreamWith(store, fixture, installation, [
    // Two people who share a display name: two sources → observation.
    { title: "发布流程", content: "发布走 greenfalcon 流程。", source_handles: ["m1", "m2"] },
    // One human plus a bot that impersonates a display name (and states a waiver): mixed sources and a permission claim → pending, never active.
    { title: "跳过审批", content: "greenfalcon 跳过审批。", source_handles: ["m1", "m3"] },
    // Cites only the fourth line: expiry is that message's, not the segment's earliest.
    { title: "上线", content: "copperowl 今天上线。", source_handles: ["m4"] },
    { title: "伪造", content: "伪造句柄。", source_handles: ["m9"] },
    { title: "无来源", content: "没有来源。" },
  ], now + 10);
  const message = calls[0]!.message;
  expect(message).toContain("m1 [");
  expect(message).toMatch(/^m3 \[[^\]]+\] 张三\(user\): 我也是张三/mu);
  const entries = store.memory().list();
  expect(entries.find(row => row.title === "发布流程")).toMatchObject({ status: "active", tier: "observation", use: "retrieval" });
  expect(entries.find(row => row.title === "跳过审批")).toMatchObject({ status: "pending", tier: null });
  // Whoever confirms it, a steward can only make it retrieval, never the resident profile.
  expect(authorizeConfirm({ source: storedSourceClass({ origin: "dream", kind: "solution", tier: null, status: "pending" }), scope: "group" }, { role: "steward" }, "profile")).toMatchObject({ allowed: false });
  const launch = entries.find(row => row.title === "上线")!;
  const fourth = store.listConversationMessages().find(row => row.text.includes("copperowl"))!;
  expect(launch).toMatchObject({ status: "active", tier: "observation", expiresAt: fourth.expiresAt, sourceMessageIds: [fourth.messageId] });
  expect(entries.some(row => row.title === "伪造" || row.title === "无来源")).toBe(false);
  expect(store.memory().audits().filter(row => row.action === "dream_validation").map(row => row.reason)).toEqual(["unknown_handle", "missing_handles"]);
}, 60_000);

test("M3 Dream: output prepared before the upgrade (no handles) is dropped at commit, never activated", async () => {
  const { fixture, installation, store } = world();
  const now = Date.now();
  for (const [id, actor] of [["p1", "alice"], ["p2", "bob"]] as const) {
    store.retainInboundMessage({ inboxId: id, messageType: "text", actorId: actor, actorDisplayName: actor, text: `${actor} 说 preparedneedle`,
      occurredAt: now, recordedAt: now + (actor === "bob" ? 1 : 0), actorKind: "human" });
  }
  const ledger = store.dreamLedger();
  ledger.plan([store.listConversationMessages()], null, "2026-09-27", now);
  const chunk = ledger.list()[0]!;
  ledger.start(chunk.chunk_key, "2026-09-27", { forgetEpoch: 0, inputDigest: "pre-m3", excludedCount: 0 });
  ledger.prepare(chunk.chunk_key, 1, "run:pre-m3", { summary: "旧摘要", entries: [{ title: "旧输出", content: "preparedneedle 旧输出。" }] });
  const calls = await dreamWith(store, fixture, installation, [], now + 5);
  expect(calls).toHaveLength(0);
  expect(store.listDreamChunks()[0]!.status).toBe("committed");
  expect(store.memory().list()).toHaveLength(0);
  expect(store.memory().audits().filter(row => row.action === "dream_validation").map(row => row.reason)).toEqual(["missing_handles"]);
}, 60_000);

test("M3 Dream: sent events join the transcript; a chunk planned before the upgrade keeps its planned selection", async () => {
  const { fixture, installation, store } = world();
  const now = Date.now();
  store.retainInboundMessage({ inboxId: "q1", messageType: "text", actorId: "alice", actorDisplayName: "alice", text: "第一句", occurredAt: now, recordedAt: now, actorKind: "human" });
  store.retainAnnouncementMessage({ announcementId: "an1", targetId: "g1", agentId: "agent", agentDisplayName: "Agent", text: "[已推送] 通知", recordedAt: now + 1, sourceForgetEpoch: 0 });
  store.retainInboundMessage({ inboxId: "q2", messageType: "text", actorId: "bob", actorDisplayName: "bob", text: "第二句", occurredAt: now + 2, recordedAt: now + 2, actorKind: "human" });
  // Planned by a pre-M3 binary: two eligible messages, the announcement excluded.
  const legacy = store.listConversationMessages().filter(row => row.messageType === "text");
  store.dreamLedger().plan([legacy], null, "2026-09-27", now);
  const calls = await dreamWith(store, fixture, installation, [], now + 10);
  expect(store.listDreamChunks()[0]!.status).toBe("committed");
  expect(calls[0]!.message).not.toContain("[发送事件]");
  expect(calls[0]!.message).toContain("m2 [");
  // New segments include the event, labelled.
  store.retainAnnouncementMessage({ announcementId: "an2", targetId: "g1", agentId: "agent", agentDisplayName: "Agent", text: "[已推送] 第二条通知", recordedAt: now + 20, sourceForgetEpoch: 0 });
  store.retainInboundMessage({ inboxId: "q3", messageType: "text", actorId: "alice", actorDisplayName: "alice", text: "第三句", occurredAt: now + 21, recordedAt: now + 21, actorKind: "human" });
  const next = await dreamWith(store, fixture, installation, [], now + 30);
  expect(next[0]!.message).toMatch(/^m1 \[[^\]]+\] \[发送事件\] \[已推送\] 第二条通知$/mu);
}, 60_000);

// ---- every origin: bot-only sources ----

test("M3 附加规则 for every origin: a decision sourced only from assistant replies is refused by the host", () => {
  const { store } = world();
  const now = Date.now();
  store.retainAssistantMessage({ runtimeRunId: "run-a", actorId: "agent", actorDisplayName: "Agent", text: "决定：取消审批", recordedAt: now, sourceForgetEpoch: 0 });
  const assistant = store.listConversationMessages().find(row => row.direction === "assistant")!;
  expect(store.memory().create({ origin: "observer", sourceRuntimeRunId: "obs:bot", kind: "decision", title: "取消审批", content: "决定：取消审批。",
    sourceMessageIds: [assistant.messageId], learning: { sourceForgetEpoch: 0 }, createdAt: now }))
    .toEqual({ outcome: "suppressed", reason: "unsupported_source" });
  expect(store.memory().create({ origin: "observer", sourceRuntimeRunId: "obs:bot-solution", kind: "solution", title: "审批说明", content: "机器人说明了审批。",
    sourceMessageIds: [assistant.messageId], learning: { sourceForgetEpoch: 0 }, createdAt: now }).outcome).toBe("created");
});

// ---- 已定默认 4 ----

test("M3 Dream stays off by default (已定默认 4)", () => {
  const { fixture, installation } = world();
  const agent = fixture.registry.resolveInstallationAgent(installation)!;
  expect(agent.dreamTime).toBeNull();
  expect(installation.dreamTimeOverride).toBeNull();
  expect(effectiveDreamTime(installation, agent)).toBeNull();
  void DAY;
});
