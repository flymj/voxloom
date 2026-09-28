import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inProcess, type llmGateway } from "@aerie/agent-core";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher, foregroundMemorySessionGuard } from "../src/dispatch/dispatcher.ts";
import { createGroupMemoryProvider, GROUP_MEMORY_CAPABILITY, GroupMemoryBroker } from "../src/knowledge/group-memory-tool.ts";
import { localMidnight, MemoryDigestService } from "../src/knowledge/memory-digest.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { drainMemoryOutbox } from "../src/knowledge/memory-outbox.ts";
import { ForegroundMemoryInjection, MEMORY_SECTIONS_SLOT, planForegroundMemory } from "../src/knowledge/memory-profile.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Regressions for the Codex implementation review of W0–M6
 * (`/workspace/steers/codex-impl-review-W0-M6.md`): B1–B4, the safer
 * defaults for D1/D3, and N1/N3. Each test drives the interleaving the
 * review reproduced and asserts the repaired outcome.
 */

const HOUR = 60 * 60 * 1_000;
const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const today = localMidnight(Date.now());
const at = today + 9 * HOUR;

function digestWorld() {
  pinClock();
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent g1", "协助群成员。");
  fixture.acceptText("g1", "g1-hello", false, "大家好", "alice");
  fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "digest", changedBy: "operator:test" });
  const store = fixture.workspaceManager.open(installation);
  const scheduler = () => new AnnouncementScheduler({ registry: fixture.registry, workspaces: fixture.workspaceManager,
    channels: fixture.channel, workerId: "codex-fix", leaseMs: 1_000, maxAttempts: 3 });
  const digestSends = () => fixture.channel.sent.filter(item => item.message.text.includes("群记忆每日汇总"));
  const pending = (title: string) => {
    const created = store.memory().create({ origin: "observer", sourceRuntimeRunId: `obs:${title}`, kind: "decision", title,
      content: `${title} 的内容`, proposerActorId: "alice", learning: { sourceForgetEpoch: 0 }, createdAt: today - 14 * HOUR });
    if (created.outcome !== "created") throw new Error(created.outcome);
    return created.entry;
  };
  return { fixture, installation, store, scheduler, digestSends, pending, service: new MemoryDigestService(fixture.registry, fixture.workspaceManager) };
}

function workspaceDump(store: WorkspaceStore): string {
  const db = new Database(store.paths.database, { readonly: true });
  try {
    return JSON.stringify(db.query("SELECT * FROM conversation_messages").all());
  } finally { db.close(); }
}

// Digest tests pin the wall clock to the scenario's day (lifecycle writes read it).
let clock: ReturnType<typeof spyOn> | undefined;
function pinClock() { clock = spyOn(Date, "now").mockImplementation(() => at); }
afterEach(() => { clock?.mockRestore(); clock = undefined; });

// ---- B1: forget while the digest send is in flight ----

test("B1: a forget completed while the digest send was in flight leaves no local copy and no relabelled epoch", async () => {
  const w = digestWorld();
  const secret = w.pending("机密 forgotten_marker_xyz");
  w.service.tick(at);
  const announcementId = w.store.memoryDigests().list()[0]!.announcementId!;
  const send = w.fixture.channel.send.bind(w.fixture.channel);
  spyOn(w.fixture.channel, "send").mockImplementation(async (target, message) => {
    // The four checks passed; while the provider call is outstanding the entry is forgotten and C6 runs.
    w.store.memory().forget(secret.candidateId, operator);
    drainMemoryOutbox(w.store, w.fixture.registry, at + 1);
    expect(w.fixture.registry.announcements().get(announcementId)!.body).toBe("[已遗忘的内容已移除]");
    return await send(target, message);
  });
  await w.scheduler().tick(at + 10);
  expect(w.digestSends()).toHaveLength(1); // the external send happened (not recallable: "不保证")
  // No workspace copy of the forgotten title, under any epoch label.
  expect(workspaceDump(w.store)).not.toContain("forgotten_marker_xyz");
  expect(w.store.listConversationMessages().filter(message => message.messageType === "announcement")).toEqual([]);
  // Nothing a later model input could be assembled from.
  expect(JSON.stringify(w.store.memory().learningSnapshot().messages)).not.toContain("forgotten_marker_xyz");
  // The registry keeps its redacted copy and the retention step is closed (no loop).
  expect(w.fixture.registry.announcements().get(announcementId)!.targets[0]).toMatchObject({ status: "delivered", memoryRetained: true });
});

test("B1: send succeeded, retention crashed, forget before the recovery retention → still no local copy", async () => {
  const w = digestWorld();
  const secret = w.pending("机密 recovery_marker_xyz");
  w.service.tick(at);
  const retain = spyOn(w.store, "retainDigestAnnouncementMessage").mockImplementationOnce(() => { throw new Error("crash before retention"); });
  await w.scheduler().tick(at + 10);
  retain.mockRestore();
  expect(w.digestSends()).toHaveLength(1);
  expect(w.store.listConversationMessages().filter(message => message.messageType === "announcement")).toEqual([]);
  w.store.memory().forget(secret.candidateId, operator);
  drainMemoryOutbox(w.store, w.fixture.registry, at + 20);
  await w.scheduler().tick(at + 30); // recovery path: nextUnretainedDelivery
  expect(workspaceDump(w.store)).not.toContain("recovery_marker_xyz");
  expect(w.digestSends()).toHaveLength(1);
});

test("B1 control: without a forget the delivered digest is kept with its refs and no epoch label (never a learning input)", async () => {
  const w = digestWorld();
  const entry = w.pending("正常 keptmarker");
  w.service.tick(at);
  await w.scheduler().tick(at + 10);
  const copies = w.store.listConversationMessages().filter(message => message.messageType === "announcement");
  expect(copies).toHaveLength(1);
  expect(copies[0]!.text).toContain(entry.shortCode);
  const db = new Database(w.store.paths.database, { readonly: true });
  expect(db.query("SELECT source_forget_epoch,memory_refs_json FROM conversation_messages WHERE message_type='announcement'").get())
    .toEqual({ source_forget_epoch: null, memory_refs_json: JSON.stringify([entry.candidateId]) });
  db.close();
  // A later forget deletes it by reference (C5).
  w.store.memory().forget(entry.candidateId, operator);
  expect(workspaceDump(w.store)).not.toContain("keptmarker");
});

// ---- B2: the sender claims between mode A step 3 and step 4 ----

test("B2: registry created the digest, the workspace has not settled it, the sender claims first → one valid announcement, one send", async () => {
  const w = digestWorld();
  w.pending("条目 settle");
  const epoch = w.fixture.registry.getInstallation(w.installation.installationId)!.bindingEpoch;
  const { row } = w.store.memoryDigests().plan({ digestDay: "window-day", cutoffAt: today, bindingEpoch: epoch, now: at });
  const crashed = drainMemoryOutbox(w.store, w.fixture.registry, at, { afterRegistryApply: () => { throw new Error("crash before workspace mark"); } });
  expect(crashed.failed).toEqual([row.commandId!]);
  expect(w.store.memoryDigests().get("window-day")!.status).toBe("planned");
  const [announcement] = w.fixture.registry.announcements().list().filter(item => item.origin === "memory_digest");
  expect(announcement!.status).toBe("queued");
  // The outbox retry is still backing off; the sender claims now.
  await w.scheduler().tick(at + 1);
  expect(w.digestSends()).toHaveLength(1);
  expect(w.fixture.registry.announcements().get(announcement!.announcementId)!.status).toBe("completed");
  expect(w.store.memoryDigests().get("window-day")).toMatchObject({ status: "delivered", announcementId: announcement!.announcementId });
  // The backed-off command was settled once; a later replay changes nothing.
  drainMemoryOutbox(w.store, w.fixture.registry, at + 60_000);
  await w.scheduler().tick(at + 60_001);
  expect(w.digestSends()).toHaveLength(1);
  expect(w.fixture.registry.announcements().list().filter(item => item.origin === "memory_digest")).toHaveLength(1);
  expect(w.store.memoryDigests().get("window-day")).toMatchObject({ status: "delivered", revisionSeq: 0 });
});

test("B2: if the settle still cannot be written the sender retries later and never cancels", async () => {
  const w = digestWorld();
  w.pending("条目 retry");
  const epoch = w.fixture.registry.getInstallation(w.installation.installationId)!.bindingEpoch;
  w.store.memoryDigests().plan({ digestDay: "retry-day", cutoffAt: today, bindingEpoch: epoch, now: at });
  drainMemoryOutbox(w.store, w.fixture.registry, at, { afterRegistryApply: () => { throw new Error("crash"); } });
  const settle = spyOn(w.store, "memoryOutboxSettlers").mockImplementation(() => new Map([["memory_digest", () => { throw new Error("disk full"); }]]));
  await w.scheduler().tick(at + 1);
  settle.mockRestore();
  const [announcement] = w.fixture.registry.announcements().list().filter(item => item.origin === "memory_digest");
  expect(announcement!.status).not.toBe("cancelled");
  expect(announcement!.targets[0]!.status).toBe("retry");
  expect(w.digestSends()).toHaveLength(0);
  await w.scheduler().tick(at + 10 * 60_000);
  expect(w.digestSends()).toHaveLength(1);
  expect(w.store.memoryDigests().get("retry-day")!.status).toBe("delivered");
});

test("B2 safety net: a row left queued on a cancelled announcement (pre-fix data) is regenerated and delivered once", async () => {
  const w = digestWorld();
  w.pending("条目 legacy");
  w.service.tick(at);
  const row = w.store.memoryDigests().list()[0]!;
  // The pre-fix failure mode: the registry cancelled it while the workspace kept it queued.
  w.fixture.registry.announcements().cancelDigest({ commandId: "legacy-cancel", announcementId: row.announcementId!, reason: "not_current_revision", now: at });
  w.service.tick(at + 1);
  const repaired = w.store.memoryDigests().list()[0]!;
  expect(repaired).toMatchObject({ revisionSeq: 1, status: "queued" });
  expect(repaired.announcementId).not.toBe(row.announcementId);
  await w.scheduler().tick(at + 2);
  expect(w.digestSends()).toHaveLength(1);
});

// ---- B3: personal content through `记住：`, end to end ----

test("B3: personal facts with a time word or a mid-sentence name never reach MEMORY_PROFILE; uncertain ones wait as pending", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  let n = 0;
  const say = async (text: string, sender: string) => {
    fixture.acceptText("g1", `b3-${++n}`, false, text, sender);
    await new Dispatcher(fixture.dependencies).tick(Date.now());
    return fixture.channel.sent.at(-1)?.message.text ?? "";
  };
  // Steward, explicit personal fact behind a time word: refused, nothing stored.
  expect(await say("记住：今天张三的生日是五月", "carol")).toContain("个人偏好不会在群里保存");
  expect(await say("记住：请记一下李四下周住院", "carol")).toContain("个人偏好不会在群里保存");
  // Ordinary member, same kind of content.
  expect(await say("记住：今天张三的生日是五月", "bob")).toContain("个人偏好不会在群里保存");
  // A personal attribute whose subject the rule cannot place: pending for a steward, never active.
  const uncertain = await say("记住：下周二是王小明的生日", "carol");
  expect(uncertain).toContain("可能涉及个人信息");
  expect(store.memory().list().map(entry => [entry.content, entry.status, entry.use])).toEqual([["下周二是王小明的生日", "pending", "retrieval"]]);
  // A group rule is still stored for the steward (control).
  expect(await say("记住：发布窗口是周四", "carol")).toContain("放入群档案");
  // The next member's run: the profile carries the group rule only.
  fixture.acceptMention("g1", "b3-next", "你好", "dave");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const profile = fixture.runtime.calls.at(-1)!.instructions.filter(item => item.startsWith("MEMORY_")).join("\n");
  expect(profile).toContain("发布窗口是周四");
  expect(profile).not.toContain("张三");
  expect(profile).not.toContain("李四");
  expect(profile).not.toContain("王小明");
}, 60_000);

// ---- B4: every admission call site freezes a source epoch ----

test("B4: every CodingTaskService admission call site passes sourceForgetEpoch (scripts included; typecheck covers the type)", () => {
  const root = join(import.meta.dir, "..");
  const files = [
    ...readdirSync(join(root, "src"), { recursive: true }).map(file => join(root, "src", String(file))),
    ...readdirSync(join(root, "scripts"), { recursive: true }).map(file => join(root, "scripts", String(file))),
  ].filter(file => file.endsWith(".ts"));
  const calls: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\.(admitDelegated|admit)\(\{([\s\S]*?)\n\s*\}\)/gu)) {
      // CodingTaskService admissions only (CodingCommandService.admit is the event-sourced command, no epoch).
      if (text.slice(Math.max(0, match.index! - 60), match.index!).includes("CodingCommandService")) continue;
      if (!match[2]!.includes("inbox")) continue;
      calls.push(file);
      expect({ file, hasEpoch: match[2]!.includes("sourceForgetEpoch") }).toEqual({ file, hasEpoch: true });
    }
  }
  expect(calls.some(file => file.endsWith("qca-task-run.ts"))).toBe(true);
});

// ---- D1: the confirmer's role is frozen at confirmation ----

test("D1 (safer default): removing a steward does not open their confirmations to members; a later promotion does not close a member's", () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  const stewards = new Set(["s"]);
  const member = (id: string, set = stewards): MemoryActor => ({ actorId: id, role: "member", via: "group", stewards: set });
  const propose = (title: string) => {
    const created = store.memory().create({ origin: "observer", sourceRuntimeRunId: `obs:${title}`, kind: "decision", title,
      content: `${title} 内容`, proposerActorId: "p", learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() });
    if (created.outcome !== "created") throw new Error(created.outcome);
    return created.entry;
  };
  const bySteward = propose("管理人确认");
  store.memory().confirm(bySteward.candidateId, bySteward.revision, { actorId: "s", role: "steward", via: "group", stewards }, Date.now(), "retrieval");
  expect(store.memory().authorizationFor("retire", bySteward.candidateId, member("p")).allowed).toBe(false);
  // S is removed from the steward list: the proposer still may not retire it.
  expect(store.memory().authorizationFor("retire", bySteward.candidateId, member("p", new Set())).allowed).toBe(false);
  const byMember = propose("成员确认");
  store.memory().confirm(byMember.candidateId, byMember.revision, member("m"));
  expect(store.memory().authorizationFor("retire", byMember.candidateId, member("p")).allowed).toBe(true);
  // M later becomes a steward: the entry stays member-confirmed.
  expect(store.memory().authorizationFor("retire", byMember.candidateId, member("p", new Set(["m"]))).allowed).toBe(true);
  // A group confirmation from before the freeze (role unknown) is closed.
  new Database(store.paths.database).query("UPDATE dynamic_candidates SET confirmed_role=NULL WHERE candidate_id=?").run(byMember.candidateId);
  expect(store.memory().authorizationFor("retire", byMember.candidateId, member("p")).allowed).toBe(false);
});

// ---- runtime harness for D3, N3, N1 ----

const hosts: RuntimeHost[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.close(); });

async function runtimeWorld() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const paths = resolvePaths(dirname(fixture.registry.chatDatabase().filename));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const gateway: llmGateway.ModelGateway = { async *astream() {
    yield { kind: "model.content.delta", payload: { delta: "ok" } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: fixture.registry, modelGateway: gateway, workspaces: fixture.workspaceManager });
  hosts.push(host);
  const store = fixture.workspaceManager.open(installation);
  const provider = createGroupMemoryProvider(new GroupMemoryBroker({ registry: fixture.registry, workspaces: fixture.workspaceManager }));
  const invoke = (operation: string, args: Record<string, unknown>, clientRequestId: string, callId: string = crypto.randomUUID()) => provider.invoke({
    provider_id: provider.provider_id, subject_id: installation.agentId, subject_revision: 1, session_id: "s", run_id: "run-x",
    client_request_id: clientRequestId, origin_client_request_id: clientRequestId, call_id: callId, signal: new AbortController().signal,
  }, operation, args);
  return { fixture, installation, host, store, invoke };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) {
    if (error instanceof inProcess.HostCapabilityError) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

function taskRecord(taskId: string, inbox: string, installationId: string, agent: ReturnType<ReturnType<typeof makeDispatchFixture>["registry"]["getAgent"]> & {}): CodingTaskRecord {
  return {
    taskId, installationId, sourceInboxId: inbox, connectionId: "c1", conversationId: "g1", conversationKind: "group",
    actorId: "alice", actorDisplayName: "alice", request: "写个脚本", requestDigest: "fixture-digest",
    agentId: agent.agentId, agentRevision: agent.revision,
    agentSnapshot: { displayName: agent.displayName, instructions: agent.instructions, modelId: agent.modelId, thinkingEffort: null,
      capabilityPacks: ["coding"], codingExecutionMode: "background", limits: agent.limits, discloseCodePaths: false },
    agentSnapshotDigest: "snapshot-digest", codingWorkspaceId: "fixture-coding-workspace", codingWorkspaceRevision: 1,
    codingWorkspaceRootDigest: "root-digest", authoritySnapshot: { capabilities: ["coding"], requiresWrite: false,
      limits: agent.limits, toolCatalogDigest: "tools-digest", knowledgeRevisions: [] },
    executionMode: "background", taskBrief: { schemaVersion: "voxloom.coding-task-brief.v1", intention: "写个脚本",
      steps: ["Inspect"], deliverables: ["Report"], source: "fallback" }, taskBriefDigest: "brief-digest",
    messageProtocolVersion: 2, completionDelivery: "proactive_required", status: "queued", executorKind: "aerie",
    executorIdentity: "fixture-aerie", delegate: null, attemptCount: 0, revision: 1, runtimeSessionId: "",
    parentRuntimeRunId: "", resumeId: "", childRuntimeRunIds: [], integrationState: "pending", resultText: "", errorText: "",
    notificationState: "pending", publicProjection: { schemaVersion: "voxloom.coding-public-projection.v1",
      intention: "写个脚本", status: "queued", summary: "", resumable: false }, publicProjectionDigest: "public-digest",
    admittedAt: Date.now(), startedAt: null, completedAt: null, updatedAt: Date.now(),
  };
}

test("D3 (safer default): a task admitted at epoch 1 and first started after A→B→A gets a grant at epoch 1, which is refused", async () => {
  const w = await runtimeWorld();
  const agent = w.fixture.registry.getAgent(w.installation.agentId)!;
  const inbox = w.fixture.acceptMention("g1", "task-src", "写个脚本", "alice");
  const taskId = `coding-task:${inbox}`;
  w.store.createCodingTask(taskRecord(taskId, inbox, w.installation.installationId, agent), undefined,
    { sourceForgetEpoch: w.store.memory().forgetEpoch(), bindingEpoch: 1 });
  expect(w.store.getCodingTaskBindingEpoch(taskId)).toBe(1);
  const other = w.fixture.registry.createAgent({ displayName: "B", instructions: "B", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  let current = w.fixture.registry.getInstallation(w.installation.installationId)!;
  current = w.fixture.registry.rebindInstallation(current.installationId, other.agentId, current.revision);
  current = w.fixture.registry.rebindInstallation(current.installationId, agent.agentId, current.revision);
  expect(current.bindingEpoch).toBe(3);
  await w.host.run({
    hostGrant: { source: "coding_task", sourceId: taskId, installationId: w.installation.installationId, senderId: "alice",
      senderDisplayName: "alice", requestText: "写个脚本" },
    correlationId: `${taskId}:attempt`, sessionScopeId: taskId, workspaceId: w.installation.workspaceId,
    instructionRevision: agent.revision, agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助。"],
    modelId: "fixture:model", message: "写个脚本", intentMode: "fast",
  });
  const grant = w.fixture.registry.getHostCapabilityGrant(`voxloom:${taskId}:attempt`, GROUP_MEMORY_CAPABILITY)!;
  expect(grant.bindingEpoch).toBe(1);
  expect(await refusal(w.invoke("recall", {}, grant.clientRequestId))).toBe("stale_binding");
  // A task with no frozen epoch and no source admission gets no grant at all.
  const bare = `coding-task:bare`;
  const bareInbox = w.fixture.acceptMention("g1", "task-bare", "再写个脚本", "alice");
  w.store.createCodingTask({ ...taskRecord(bare, bareInbox, w.installation.installationId, agent) }, undefined, { sourceForgetEpoch: w.store.memory().forgetEpoch() });
  await w.host.run({
    hostGrant: { source: "coding_task", sourceId: bare, installationId: w.installation.installationId, senderId: "alice",
      senderDisplayName: "alice", requestText: "再写个脚本" },
    correlationId: `${bare}:attempt`, sessionScopeId: bare, workspaceId: w.installation.workspaceId,
    instructionRevision: agent.revision, agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助。"],
    modelId: "fixture:model", message: "再写个脚本", intentMode: "fast",
  });
  expect(w.fixture.registry.getHostCapabilityGrant(`voxloom:${bare}:attempt`, GROUP_MEMORY_CAPABILITY)).toBeNull();
}, 60_000);

test("N3: a replayed propose (same run, call) passes the epoch gate first and reports the entry's real state", async () => {
  const w = await runtimeWorld();
  const agent = w.fixture.registry.getAgent(w.installation.agentId)!;
  const inbox = w.fixture.acceptMention("g1", "n3", "记一下", "alice");
  const input: GenericRunInput = {
    hostGrant: { source: "conversation", sourceId: inbox, installationId: w.installation.installationId, senderId: "alice",
      senderDisplayName: "alice", requestText: "记一下" },
    correlationId: inbox, sessionScopeId: `${w.installation.installationId}:foreground:alice`, workspaceId: w.installation.workspaceId,
    instructionRevision: agent.revision, agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助。", MEMORY_SECTIONS_SLOT],
    modelId: "fixture:model", message: "记一下", intentMode: "fast",
    memory: new ForegroundMemoryInjection(w.store.memoryInjections(), planForegroundMemory({ entries: [], retrieval: [], senderId: "alice", now: Date.now() })),
    forgetEpoch: { expected: w.store.memory().forgetEpoch(), current: () => w.store.memory().forgetEpoch() },
    sessionGuard: (session) => foregroundMemorySessionGuard(w.fixture.registry, w.store, session, Date.now()),
  };
  await w.host.run(input);
  const origin = w.fixture.registry.getInboxRunAdmission(inbox)!.clientRequestId;
  const first = await w.invoke("propose", { title: "值班", content: "值班表放共享盘 n3marker" }, origin, "same-call");
  const entry = w.store.memory().getByShortCode(String(first.short_code))!;
  w.store.memory().confirm(entry.candidateId, entry.revision, { actorId: "carol", role: "steward", via: "group" });
  expect(await w.invoke("propose", { title: "值班", content: "值班表放共享盘 n3marker" }, origin, "same-call"))
    .toMatchObject({ status: "active", replayed: true });
  w.store.memory().forget(entry.candidateId, operator);
  expect(await refusal(w.invoke("propose", { title: "值班", content: "值班表放共享盘 n3marker" }, origin, "same-call"))).toBe("stale_forget_epoch");
}, 60_000);

test("N1: lookup-hit recovery through the real Dispatcher binds the manifest even when the inbox then ends early (Agent disabled)", async () => {
  const w = await runtimeWorld();
  const entry = w.store.memory().create({ origin: "operator", sourceRuntimeRunId: "op:n1", title: "暗号", content: "部署暗号 n1marker", learning: null,
    activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: Date.now() });
  if (entry.outcome !== "created") throw new Error(entry.outcome);
  const agent = w.fixture.registry.getAgent(w.installation.agentId)!;
  const inbox = w.fixture.acceptMention("g1", "n1", "暗号是什么", "alice");
  let crashed = false;
  w.host.onBeforeBind = () => { if (!crashed) { crashed = true; throw new Error("simulated crash before binding"); } };
  await expect(w.host.run({
    correlationId: inbox, sessionScopeId: `${w.installation.installationId}:foreground:alice`, workspaceId: w.installation.workspaceId,
    instructionRevision: agent.revision, agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助。", MEMORY_SECTIONS_SLOT],
    modelId: "fixture:model", message: "暗号是什么", intentMode: "fast",
    memory: new ForegroundMemoryInjection(w.store.memoryInjections(), planForegroundMemory({
      entries: w.store.memory().listVisible(Date.now(), ["active"]), retrieval: [], senderId: "alice", now: Date.now() })),
    forgetEpoch: { expected: w.store.memory().forgetEpoch(), current: () => w.store.memory().forgetEpoch() },
  })).rejects.toThrow("simulated crash before binding");
  w.host.onBeforeBind = undefined;
  expect(w.store.memoryInjections().list(inbox).map(row => row.state)).toEqual(["frozen"]);
  w.fixture.registry.setAgentEnabled(agent.agentId, false, agent.revision);
  await new Dispatcher({ ...w.fixture.dependencies, runtime: w.host }).tick(Date.now());
  expect(w.fixture.registry.getInbox(inbox)!.status).toBe("completed");
  const admission = w.fixture.registry.getInboxRunAdmission(inbox)!;
  expect(w.store.memoryInjections().list(inbox)).toEqual([expect.objectContaining({ state: "submitted", runtimeRunId: admission.acceptedRunId })]);
  expect(w.store.memoryInjections().useCount(entry.entry.candidateId)).toBe(1);
}, 60_000);

