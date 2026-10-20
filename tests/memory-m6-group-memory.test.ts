import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inProcess, type llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";
import { foregroundMemorySessionGuard } from "../src/dispatch/dispatcher.ts";
import {
  createGroupMemoryProvider,
  GROUP_MEMORY_CAPABILITY,
  GroupMemoryBroker,
  RECALL_ENTRY_CHAR_LIMIT,
  RECALL_TOTAL_CHAR_LIMIT,
  STALE_FORGET_MESSAGE,
} from "../src/knowledge/group-memory-tool.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { ForegroundMemoryInjection, MEMORY_SECTIONS_SLOT, planForegroundMemory } from "../src/knowledge/memory-profile.ts";
import { TRUNCATION_MARKER } from "../src/knowledge/memory-profile.ts";
import { matchTombstone, tombstoneKey } from "../src/knowledge/memory-tombstones.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

afterEach(disposeDispatchFixtures);

/**
 * Plan 2.10.2 M6 `group_memory` against the real embedded Runtime (only the
 * model gateway is scripted) and the production Registry and WorkspaceStore.
 * Calls made "later" by the same run, a continuation or a Plan→Build
 * successor are driven through the registered provider with the context the
 * Runtime issues (subject, session, run, client_request_id, origin).
 */

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function toolCall(name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] {
  const text = JSON.stringify(args);
  return [
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: text } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: text } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}

async function harness() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const root = dirname(fixture.registry.chatDatabase().filename);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: Array<{ label: string; request: llmGateway.ModelRequest }> = [];
  let label = "";
  let script: { name: string; args: Record<string, unknown> } | null = null;
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push({ label, request });
    if (script !== null && !request.messages.some(message => message.role === "tool")) {
      yield* toolCall(script.name, script.args, `call-${label}`);
      return;
    }
    yield { kind: "model.content.delta", payload: { delta: `answer:${label}` } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: fixture.registry, modelGateway: gateway, workspaces: fixture.workspaceManager });
  fixture.beforeDispose(() => host.close());
  const store = fixture.workspaceManager.open(installation);
  const provider = createGroupMemoryProvider(new GroupMemoryBroker({ registry: fixture.registry, workspaces: fixture.workspaceManager }));
  let n = 0;
  const input = (inbox: string, text: string, options: { grant?: boolean; sender?: string; scope?: string } = {}): GenericRunInput => {
    const current = fixture.registry.getInstallation(installation.installationId)!;
    const agent = fixture.registry.getAgent(current.agentId)!;
    const sender = options.sender ?? "alice";
    return {
      ...(options.grant === false ? {} : { hostGrant: { source: "conversation" as const, sourceId: inbox, installationId: installation.installationId,
        senderId: sender, senderDisplayName: sender, requestText: text } }),
      correlationId: inbox, sessionScopeId: options.scope ?? `${installation.installationId}:foreground:${sender}`,
      workspaceId: installation.workspaceId, instructionRevision: agent.revision, agentId: agent.agentId,
      requestedCapabilities: ["read"], instructions: ["协助群成员。", MEMORY_SECTIONS_SLOT], modelId: "fixture:model", message: text,
      intentMode: "fast",
      memory: new ForegroundMemoryInjection(store.memoryInjections(), planForegroundMemory({ entries: [], retrieval: [], senderId: sender, now: Date.now() })),
      forgetEpoch: { expected: store.memory().forgetEpoch(), current: () => store.memory().forgetEpoch() },
      sessionGuard: (session) => foregroundMemorySessionGuard(fixture.registry, store, session, Date.now()),
    };
  };
  /** One human turn; the model makes `call` (if any) once, then answers. */
  const turn = async (name: string, text: string, call: { name: string; args: Record<string, unknown> } | null = null,
    options: { grant?: boolean; sender?: string; scope?: string } = {}) => {
    label = name;
    script = call;
    const inbox = fixture.acceptMention("g1", `m6-${++n}`, text, options.sender ?? "alice");
    try {
      const result = await host.run(input(inbox, text, options));
      return { inbox, result, admission: fixture.registry.getInboxRunAdmission(inbox) };
    } finally { script = null; }
  };
  const toolResults = (name: string) => requests.filter(item => item.label === name).flatMap(item =>
    item.request.messages.filter(message => message.role === "tool").map(message => JSON.parse(String(message.content)) as Record<string, any>));
  const invoke = (operation: string, args: Record<string, unknown>, context: { clientRequestId: string; origin?: string; runId?: string;
    callId?: string; subject?: string; session?: string }) => provider.invoke({
    // The Runtime-issued subject is the run's own Agent (the one first bound here).
    provider_id: provider.provider_id, subject_id: context.subject ?? installation.agentId,
    subject_revision: 1, session_id: context.session ?? "runtime-session", run_id: context.runId ?? "run-late",
    client_request_id: context.clientRequestId, origin_client_request_id: context.origin ?? context.clientRequestId,
    call_id: context.callId ?? `call-${crypto.randomUUID()}`, signal: new AbortController().signal,
  }, operation, args);
  const active = (title: string, content: string, use: "profile" | "retrieval" = "retrieval") => {
    const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
      activate: { tier: "confirmed", actor: operator, use }, createdAt: Date.now() });
    if (created.outcome !== "created") throw new Error(created.outcome);
    return created.entry;
  };
  const rebind = (agentId: string) => {
    const current = fixture.registry.getInstallation(installation.installationId)!;
    return fixture.registry.rebindInstallation(current.installationId, agentId, current.revision);
  };
  return { fixture, installation, store, host, turn, requests, toolResults, invoke, active, rebind, provider };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof inProcess.HostCapabilityError) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("M6 schema: registry v51 host_capability_grants, independent of robot_push_grants", () => {
  const fixture = makeDispatchFixture();
  expect(REGISTRY_SCHEMA_VERSION).toBeGreaterThanOrEqual(57);
  expect(fixture.registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
  const db = new Database(join(dirname(fixture.registry.chatDatabase().filename), "registry.sqlite"), { readonly: true });
  const columns = (db.query("PRAGMA table_info(host_capability_grants)").all() as { name: string }[]).map(c => c.name);
  db.close();
  expect(columns).toEqual(expect.arrayContaining(["client_request_id", "capability", "agent_id", "installation_id", "binding_epoch",
    "source_forget_epoch", "sender_id", "source", "created_at", "revoked_at"]));
});

test("M6 grant: a human run of an Agent without robots gets group_memory; its grant copies the admission's epochs; a run without a grant sees no tool", async () => {
  const h = await harness();
  const entry = h.active("端口", "部署端口 portfalcon 是 9443");
  const { inbox, result, admission } = await h.turn("recall", "端口是多少", { name: "group_memory.recall", args: { query: "portfalcon" } });
  expect(result.status).toBe("completed");
  const serialized = JSON.stringify(h.requests.filter(item => item.label === "recall").map(item => item.request));
  expect(serialized).toContain("group_memory.recall");
  expect(serialized).toContain("群记忆工具（group_memory）");
  expect(serialized).not.toContain("robot_push.send");
  expect(h.fixture.registry.notifyRobots().activeRobotsForAgent(h.installation.agentId)).toEqual([]);
  const grant = h.fixture.registry.getHostCapabilityGrant(admission!.clientRequestId, GROUP_MEMORY_CAPABILITY)!;
  expect(grant).toMatchObject({ agentId: h.installation.agentId, installationId: h.installation.installationId, senderId: "alice",
    source: "conversation", sourceId: inbox, bindingEpoch: admission!.bindingEpoch, sourceForgetEpoch: admission!.sourceForgetEpoch, revokedAt: null });
  expect(h.fixture.registry.notifyRobots().getGrant(admission!.clientRequestId)).toBeNull();
  const [toolResult] = h.toolResults("recall");
  expect(JSON.stringify(toolResult)).toContain(entry.shortCode);
  // No hostGrant (Dream, observer, routine runs): no binding, no tool, no grant row.
  const other = await h.turn("nogrant", "你好", { name: "group_memory.recall", args: {} }, { grant: false, scope: `${h.installation.installationId}:dream:2026-09-28:fe0` });
  expect(JSON.stringify(h.requests.filter(item => item.label === "nogrant").map(item => item.request))).not.toContain("群记忆工具");
  expect(h.toolResults("nogrant").map(item => item.status)).toEqual(["failed"]);
  expect(h.fixture.registry.getHostCapabilityGrant(`voxloom:${other.inbox}`, GROUP_MEMORY_CAPABILITY)).toBeNull();
}, 60_000);

test("M6 recall: group entries only — no member settings or member text — and every read lands in memory_tool_reads with the admission's session", async () => {
  const h = await harness();
  const entry = h.active("端口", "部署端口 portfalcon 是 9443");
  h.store.memory().setMemberSetting("alice", "reply_language", "en", { actorId: "alice", role: "member", via: "group" });
  h.fixture.acceptText("g1", "private", false, "我最近在看病 privatefalcon", "bob");
  const { admission } = await h.turn("recall", "都记得什么", { name: "group_memory.recall", args: {} });
  const output = JSON.stringify(h.toolResults("recall"));
  expect(output).toContain(entry.shortCode);
  expect(output).not.toContain("privatefalcon");
  expect(output).not.toContain("reply_language");
  expect(output).not.toContain("英文");
  const reads = h.store.memoryInjections().toolReads(admission!.runtimeSessionId);
  expect(reads).toEqual([{ candidateId: entry.candidateId, candidateRevision: entry.revision, contentDigest: entry.contentDigest }]);
  // Tool reads are not injections.
  expect(h.store.memoryInjections().useCount(entry.candidateId)).toBe(0);
}, 60_000);

test("M6 recall without a query: at most 10 entries, bodies cut with the marker, total under the response budget", async () => {
  const h = await harness();
  h.active("巨大", "B".repeat(64_000));
  for (let i = 0; i < 14; i++) h.active(`条目${i}`, `${i}`.padEnd(900, "c"));
  const { admission } = await h.turn("recall", "都记得什么", { name: "group_memory.recall", args: {} });
  type Recalled = { entries: Array<{ content: string; truncated?: boolean }>; omitted?: number; truncated?: boolean };
  const result = (h.toolResults("recall")[0] as unknown as { output: Recalled }).output;
  expect(result.entries.length).toBeLessThanOrEqual(10);
  const total = result.entries.reduce((sum, entry) => sum + entry.content.length, 0);
  expect(total).toBeLessThanOrEqual(RECALL_TOTAL_CHAR_LIMIT);
  for (const entry of result.entries) expect(entry.content.length).toBeLessThanOrEqual(RECALL_ENTRY_CHAR_LIMIT + TRUNCATION_MARKER.length);
  const huge = result.entries.find(entry => entry.content.includes("BBBB"))!;
  expect(huge.truncated).toBe(true);
  expect(huge.content.endsWith(TRUNCATION_MARKER)).toBe(true);
  expect(result.omitted).toBeGreaterThan(0);
  expect(result.truncated).toBe(true);
  // Only the entries actually returned are recorded as read.
  expect(h.store.memoryInjections().toolReads(admission!.runtimeSessionId).length).toBe(result.entries.length);
}, 60_000);

test("M6 recall then retire: the session that read the entry is kept (S5a); retirement is not erasure", async () => {
  const h = await harness();
  const entry = h.active("端口", "部署端口 portfalcon 是 9443");
  const first = await h.turn("first", "端口是多少", { name: "group_memory.recall", args: { query: "portfalcon" } });
  const second = await h.turn("second", "再问一次");
  expect(second.result.runtimeSessionId).toBe(first.result.runtimeSessionId);
  h.store.memory().retire(entry.candidateId, operator);
  const third = await h.turn("third", "第三次");
  expect(third.result.runtimeSessionId).toBe(first.result.runtimeSessionId);
}, 60_000);

test("M6 per-call checks: rebind revokes; A→B→A refuses A's old grant (epoch) but A's new run works; disabled installation; forged subject", async () => {
  const h = await harness();
  h.active("端口", "部署端口 portfalcon 是 9443");
  const agentA = h.installation.agentId;
  const { admission } = await h.turn("a1", "端口", null);
  const origin = admission!.clientRequestId;
  expect(await h.invoke("recall", {}, { clientRequestId: origin })).toMatchObject({ entries: [expect.any(Object)] });
  // Forged subject: the Runtime-issued subject must be the grant's Agent.
  expect(await refusal(h.invoke("recall", {}, { clientRequestId: origin, subject: "imposter" }))).toBe("run_not_eligible");
  // No grant for an unknown origin.
  expect(await refusal(h.invoke("recall", {}, { clientRequestId: "voxloom:unknown" }))).toBe("run_not_eligible");
  // A → B: the old continuation (Runtime-issued id, same origin) is refused and the grant is revoked.
  const agentB = h.fixture.registry.createAgent({ displayName: "B", instructions: "B", modelId: "fixture:model" });
  h.rebind(agentB.agentId);
  expect(h.fixture.registry.getHostCapabilityGrant(origin, GROUP_MEMORY_CAPABILITY)!.revokedAt).not.toBeNull();
  expect(await refusal(h.invoke("recall", {}, { clientRequestId: "resend:1", origin }))).toBe("stale_binding");
  // B → A: same Agent again, epoch 3 ≠ the grant's epoch 1 (and it was revoked).
  const back = h.rebind(agentA);
  expect(back.bindingEpoch).toBe(3);
  expect(h.fixture.registry.getHostCapabilityGrant(origin, GROUP_MEMORY_CAPABILITY)!.bindingEpoch).toBe(1);
  expect(await refusal(h.invoke("recall", {}, { clientRequestId: origin }))).toBe("stale_binding");
  // A's new run in the new epoch has its own grant and works.
  const fresh = await h.turn("a3", "现在呢", { name: "group_memory.recall", args: {} });
  const freshGrant = h.fixture.registry.getHostCapabilityGrant(fresh.admission!.clientRequestId, GROUP_MEMORY_CAPABILITY)!;
  expect(freshGrant.bindingEpoch).toBe(3);
  expect(h.toolResults("a3").map(item => item.status)).toEqual(["completed"]);
  // Disabled installation: refused.
  const current = h.fixture.registry.getInstallation(h.installation.installationId)!;
  h.fixture.registry.pauseInstallation(current.installationId, current.revision);
  expect(await refusal(h.invoke("recall", {}, { clientRequestId: fresh.admission!.clientRequestId }))).toBe("installation_inactive");
}, 90_000);

test("M6 Plan→Build successor inherits the original epochs and is refused after a rebind", async () => {
  const h = await harness();
  const entry = h.active("端口", "部署端口 portfalcon 是 9443");
  const { admission } = await h.turn("plan", "先规划", null);
  const origin = admission!.clientRequestId;
  const successor = { clientRequestId: "transition:build-1", origin, runId: "build-run" };
  const proposed = await h.invoke("request_retire", { short_codes: [entry.shortCode] }, { ...successor, callId: "retire-1" });
  expect(proposed).toMatchObject({ status: "pending" });
  // The successor has no grant row of its own: authority is the original one, epochs unchanged.
  expect(h.fixture.registry.getHostCapabilityGrant("transition:build-1", GROUP_MEMORY_CAPABILITY)).toBeNull();
  const other = h.fixture.registry.createAgent({ displayName: "B", instructions: "B", modelId: "fixture:model" });
  h.rebind(other.agentId);
  expect(await refusal(h.invoke("recall", {}, successor))).toBe("stale_binding");
}, 60_000);

test("M6 propose writes only pending agent_tool entries as the grant's sender; request_retire records a proposal; replays are idempotent", async () => {
  const h = await harness();
  const entry = h.active("端口", "部署端口 portfalcon 是 9443");
  const { admission } = await h.turn("propose", "记一下", { name: "group_memory.propose", args: { title: "周报格式", content: "周报用三段式 weeklyfalcon", kind: "convention" } });
  expect(h.toolResults("propose").map(item => item.status)).toEqual(["completed"]);
  const created = h.store.memory().list().find(row => row.content.includes("weeklyfalcon"))!;
  expect(created).toMatchObject({ status: "pending", origin: "agent_tool", proposerActorId: "alice", use: "retrieval", tier: null });
  const raw = new Database(h.store.paths.database, { readonly: true });
  expect(raw.query("SELECT created_by_agent_id FROM dynamic_candidates WHERE candidate_id=?").get(created.candidateId))
    .toEqual({ created_by_agent_id: h.installation.agentId });
  raw.close();
  const origin = admission!.clientRequestId;
  // Replay of the same (run, call): same entry, nothing new.
  const context = { clientRequestId: origin, runId: "run-replay", callId: "same-call" };
  const once = await h.invoke("propose", { title: "值班", content: "值班表放共享盘 dutyfalcon" }, context);
  const twice = await h.invoke("propose", { title: "值班", content: "值班表放共享盘 dutyfalcon" }, context);
  expect(twice.short_code).toBe(once.short_code);
  expect(h.store.memory().list().filter(row => row.content.includes("dutyfalcon"))).toHaveLength(1);
  const retire = { clientRequestId: origin, runId: "run-retire", callId: "retire-call" };
  const first = await h.invoke("request_retire", { short_codes: [entry.shortCode] }, retire);
  const second = await h.invoke("request_retire", { short_codes: [entry.shortCode] }, retire);
  expect(second.proposal_code).toBe(first.proposal_code);
  const [action] = h.store.memoryActions().list();
  expect(action).toMatchObject({ action: "retire", source: "agent_tool", proposerActorId: "alice", status: "pending",
    targets: [{ candidate_id: entry.candidateId, revision: entry.revision }] });
  // Proposing grants nothing: the entry is untouched until an authorized person confirms.
  expect(h.store.memory().get(entry.candidateId)!.status).toBe("active");
  // The model cannot name a sender: extra arguments are rejected by the schema.
  const forged = await h.turn("forged", "记一下", { name: "group_memory.propose", args: { title: "x", content: "y", sender_id: "carol" } });
  expect(forged.result.status).toBe("completed");
  expect(h.toolResults("forged").map(item => item.status)).toEqual(["failed"]);
  expect(h.store.memory().list().some(row => row.proposerActorId === "carol")).toBe(false);
}, 60_000);

test("M6 B1-b: a forget after admission makes propose fail on the epoch check, not on tombstones; continuation and Plan→Build too; recall and request_retire keep working", async () => {
  const h = await harness();
  const e = h.active("部署流水线暗号 markerM", "部署流水线暗号 markerM：先跑冒烟再发布，周四窗口");
  const kept = h.active("端口", "部署端口 portfalcon 是 9443");
  const rewrite = { title: "上线前的检查", content: "每次上线之前都要做一次快速验证，然后在周四那个时间段进行" };
  // Shared fixture: P does not match E's tombstone (different title, below the near-match threshold).
  expect(matchTombstone(tombstoneKey(rewrite.title, rewrite.content), tombstoneKey(e.title, e.content))).toBeNull();
  // R is admitted at epoch n and reads E.
  const r = await h.turn("R", "暗号是什么", { name: "group_memory.recall", args: { query: "markerM" } });
  const n = r.admission!.sourceForgetEpoch!;
  expect(JSON.stringify(h.toolResults("R"))).toContain("markerM");
  // Forget E → n+1, no rebind.
  h.store.memory().forget(e.candidateId, operator);
  expect(h.store.memory().forgetEpoch()).toBe(n + 1);
  const origin = r.admission!.clientRequestId;
  const grant = h.fixture.registry.getHostCapabilityGrant(origin, GROUP_MEMORY_CAPABILITY)!;
  expect(grant.sourceForgetEpoch).toBe(n);
  expect(grant.bindingEpoch).toBe(h.fixture.registry.getInstallation(h.installation.installationId)!.bindingEpoch);
  const countBefore = h.store.memory().list().length;
  const sentBefore = h.fixture.channel.sent.length;
  const attempts = [
    { clientRequestId: origin, runId: "R-late", callId: "p1" },                       // R itself, later
    { clientRequestId: "resend:R", origin, runId: "R-resend", callId: "p2" },          // continuation
    { clientRequestId: "transition:R-build", origin, runId: "R-build", callId: "p3" }, // Plan→Build successor
  ];
  for (const context of attempts) {
    let message = "";
    try { await h.invoke("propose", rewrite, context); } catch (error) {
      expect(error).toBeInstanceOf(inProcess.HostCapabilityError);
      expect((error as inProcess.HostCapabilityError).code).toBe("stale_forget_epoch");
      message = (error as Error).message;
    }
    expect(message).toBe(STALE_FORGET_MESSAGE);
  }
  // No candidate in any state, no prompt; the refusal is audited without text.
  expect(h.store.memory().list()).toHaveLength(countBefore);
  expect(h.fixture.channel.sent.length).toBe(sentBefore);
  const audits = h.store.memory().audits().filter(row => row.action === "create" && row.reason === "stale_forget_epoch");
  expect(audits).toHaveLength(3);
  expect(JSON.stringify(audits)).not.toContain("快速验证");
  // The forget did not revoke the grant: recall and request_retire still work.
  expect(h.fixture.registry.getHostCapabilityGrant(origin, GROUP_MEMORY_CAPABILITY)!.revokedAt).toBeNull();
  const recalled = await h.invoke("recall", {}, { clientRequestId: origin, callId: "r-after" });
  expect(JSON.stringify(recalled)).toContain(kept.shortCode);
  expect(JSON.stringify(recalled)).not.toContain("markerM");
  expect(await h.invoke("request_retire", { short_codes: [kept.shortCode] }, { clientRequestId: origin, callId: "rr-after" }))
    .toMatchObject({ status: "pending" });
  // Positive control: a run admitted at the current epoch n+1 proposes the same P and gets a
  // pending entry, although E's tombstone exists — so the refusals above came from the epoch check.
  await h.turn("after", "记一下", { name: "group_memory.propose", args: rewrite });
  expect(h.toolResults("after").map(item => item.status)).toEqual(["completed"]);
  expect(h.store.memory().list().filter(row => row.title === rewrite.title && row.status === "pending")).toHaveLength(1);
}, 90_000);

test("M6 coding task: the grant takes source_forget_epoch from the task record, not the current epoch", async () => {
  const h = await harness();
  const inbox = h.fixture.acceptMention("g1", "coding-src", "写个脚本", "alice");
  const taskId = `coding-task:${inbox}`;
  const agent = h.fixture.registry.getAgent(h.installation.agentId)!;
  const record: CodingTaskRecord = {
    taskId, installationId: h.installation.installationId, sourceInboxId: inbox,
    connectionId: "c1", conversationId: "g1", conversationKind: "group",
    actorId: "alice", actorDisplayName: "alice", request: "写个脚本", requestDigest: "fixture-digest",
    agentId: agent.agentId, agentRevision: agent.revision,
    agentSnapshot: { displayName: agent.displayName, instructions: agent.instructions, modelId: agent.modelId, thinkingEffort: null,
      limits: agent.limits, discloseCodePaths: false },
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
  h.store.createCodingTask(record, undefined, { sourceForgetEpoch: h.store.memory().forgetEpoch(),
    bindingEpoch: h.fixture.registry.getInstallation(h.installation.installationId)!.bindingEpoch });
  const e = h.active("临时", "临时条目 tempfalcon");
  h.store.memory().forget(e.candidateId, operator);
  const epochNow = h.store.memory().forgetEpoch();
  await h.host.run({
    hostGrant: { source: "coding_task", sourceId: taskId, installationId: h.installation.installationId, senderId: "alice",
      senderDisplayName: "alice", requestText: "写个脚本" },
    correlationId: `${taskId}:attempt`, sessionScopeId: taskId, workspaceId: h.installation.workspaceId,
    instructionRevision: agent.revision, agentId: agent.agentId, requestedCapabilities: ["read"], instructions: ["协助群成员。"],
    modelId: "fixture:model", message: "写个脚本", intentMode: "fast",
  });
  const grant = h.fixture.registry.getHostCapabilityGrant(`voxloom:${taskId}:attempt`, GROUP_MEMORY_CAPABILITY)!;
  expect(grant).toMatchObject({ source: "coding_task", sourceId: taskId, sourceForgetEpoch: epochNow - 1 });
  expect(await refusal(h.invoke("propose", { title: "脚本约定", content: "脚本放 scripts 目录 scriptfalcon" },
    { clientRequestId: grant.clientRequestId }))).toBe("stale_forget_epoch");
}, 60_000);

test("M6 + M5 👎: the reverse lookup also covers entries the answer read through group_memory.recall", async () => {
  const h = await harness();
  const entry = h.active("端口", "部署端口 portfalcon 是 9443");
  const { inbox } = await h.turn("recall", "端口是多少", { name: "group_memory.recall", args: { query: "portfalcon" } });
  expect(h.store.memoryInjections().list(inbox).filter(row => row.state === "submitted")).toEqual([]);
  const { createFeedbackAcceptance } = await import("../src/app.ts");
  await createFeedbackAcceptance(h.fixture.registry, h.fixture.workspaceManager)({
    provider: "dingtalk", connectionId: "c1", providerEventId: "fb-recall",
    responseId: h.fixture.registry.ensureMessageEffect(inbox).outTrackId, actorId: "bob", sentiment: "negative", occurredAt: Date.now(),
  });
  expect(h.store.memoryActions().list()).toEqual([expect.objectContaining({ action: "retire", source: "feedback",
    targets: [{ candidate_id: entry.candidateId, revision: entry.revision }] })]);
}, 60_000);

test("R13 group-memory off: the run gets no group_memory tool, no instruction and no grant row; a tool call fails", async () => {
  await withFeatures([], async () => {
    const h = await harness();
    const { inbox, result, admission } = await h.turn("recall", "端口是多少", { name: "group_memory.recall", args: { query: "portfalcon" } });
    expect(result.status).toBe("completed");
    const serialized = JSON.stringify(h.requests.filter(item => item.label === "recall").map(item => item.request));
    expect(JSON.stringify(h.requests.filter(item => item.label === "recall").map(item => item.request.tool_schemas))).not.toContain("group_memory");
    expect(serialized).not.toContain("群记忆工具（group_memory）");
    expect(h.toolResults("recall").map(item => item.status)).toEqual(["failed"]);
    expect(h.fixture.registry.getHostCapabilityGrant(admission!.clientRequestId, GROUP_MEMORY_CAPABILITY)).toBeNull();
    expect(inbox).toBeTruthy();
  });
}, 60_000);
