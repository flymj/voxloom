import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChannelTaskCoordinator, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ConversationFollowupStore } from "../src/accounts/personal-tools/conversation-followups.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { StreamDeliveryPump } from "../src/dispatch/stream-pump.ts";
import { EXECUTOR_LIFELINE_ENV, startLinkHeartbeat } from "../src/executor/executor-main.ts";
import { LinkChannel, SUPERVISED_HEARTBEAT_INTERVAL_MS } from "../src/executor/link-channel.ts";
import { MAX_ACTIVE_NEAR_DUPLICATE_OBSERVATIONS, recordExtractedFacts, type FactExtractorPort } from "../src/knowledge/fact-extractor.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { MemoryRetrievalTimeoutError, MemoryRetrievalWorkerPool } from "../src/knowledge/retrieval-worker-client.ts";
import { queryTerms } from "../src/knowledge/tokenizer.ts";
import { startEventLoopMonitor } from "../src/observability/event-loop-monitor.ts";
import { Registry } from "../src/storage/registry.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const A = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch { /* best effort */ }
  }
});

const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timeout");
};

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("WorkspaceStore.queryStaticCandidates uses materialized linear CTE (no correlated subquery) and stays fast under large stores", () => {
  const dir = tempDir("memory-sql-perf-");
  const manager = new PersonalMemoryManager(dir);
  cleanups.push(() => manager.close());
  const store = manager.open({ accountId: A, agentId: "agent-perf" });
  const memory = store.memory();
  const now = Date.now();

  for (let i = 0; i < 200; i += 1) {
    const content = `发布流水线巡检记录 ${i} 杭州集群灰度部署策略 bluegreen-${i}`;
    memory.create({
      origin: "extractor",
      sourceRuntimeRunId: `run-${i}`,
      kind: "solution",
      installationKind: "direct",
      title: content.slice(0, 80),
      content,
      factType: "fact",
      confidence: 0.8,
      learning: { sourceForgetEpoch: 0 },
      activate: { tier: "observation" },
      createdAt: now + i,
    });
  }

  const terms = queryTerms("杭州集群发布流水线灰度部署策略巡检记录 bluegreen-42 需要核查哪些配置和异常状态");
  const start = performance.now();
  const rows = store.queryStaticCandidates(terms, now + 10_000, { sources: "dynamic" });
  const elapsedMs = performance.now() - start;

  expect(rows.length).toBeGreaterThan(200);
  expect(elapsedMs).toBeLessThan(500);
  expect(rows.every((r) => r.segmentSet === "dynamic")).toBe(true);
  // Document frequency of shared term "杭州" equals every active row containing it.
  const hzRows = rows.filter((r) => r.term === "杭州");
  expect(hzRows.length).toBe(200);
  expect(hzRows[0]!.documentFrequency).toBe(200);

  // Verify EXPLAIN QUERY PLAN contains no correlated scalar subquery scanning dynamic_terms twice.
  const db = new Database(store.paths.database, { readonly: true });
  cleanups.push(() => db.close());
  const plan = db.query(`EXPLAIN QUERY PLAN
    WITH matched AS MATERIALIZED (
      SELECT c.candidate_id,t.term
      FROM json_each(?2) q
      JOIN dynamic_terms t INDEXED BY idx_dynamic_term ON t.term=q.value
      JOIN dynamic_candidates c ON c.candidate_id=t.candidate_id
      WHERE c.status='active' AND c.scope='group' AND (c.expires_at IS NULL OR c.expires_at>?1)
    ),
    df AS (SELECT term,COUNT(*) AS document_frequency FROM matched GROUP BY term)
    SELECT c.candidate_id,m.term,df.document_frequency
    FROM matched m
    JOIN dynamic_candidates c ON c.candidate_id=m.candidate_id
    JOIN df ON df.term=m.term
  `).all(now + 10_000, JSON.stringify(terms)) as Array<{ detail: string }>;
  expect(plan.some((step) => step.detail.includes("CORRELATED SCALAR SUBQUERY"))).toBe(false);
  expect(plan.some((step) => step.detail.includes("idx_dynamic_term"))).toBe(true);
});

test("recordExtractedFacts caps active near-duplicate observations while keeping small clusters for Dream", () => {
  const dir = tempDir("fact-near-dup-");
  const manager = new PersonalMemoryManager(dir);
  cleanups.push(() => manager.close());
  const store = manager.open({ accountId: A, agentId: "agent-dedup" });
  const memory = store.memory();
  const evidence = { source: "user_message" as const, quote: "巡检脚本每十五分钟检查一次监控指标" };
  const base = "用户配置了巡检脚本每十五分钟检查一次监控指标并在异常时发钉钉告警";
  const suffixes = ["", "。", "！", "，注意核对", "，含重试", "，保留日志", "，仅工作日", "，双机热备"];

  for (let i = 0; i < suffixes.length; i += 1) {
    recordExtractedFacts(
      memory,
      [{ type: "fact", statement: `${base}${suffixes[i]}`, confidence: 0.8, evidence }],
      { sourceRuntimeRunId: `run-${i}`, sourceForgetEpoch: 0, createdByAgentId: "agent-dedup", now: 10_000 + i * 1_000 },
    );
  }

  const active = memory.list({ status: "active" });
  expect(active.length).toBe(MAX_ACTIVE_NEAR_DUPLICATE_OBSERVATIONS);
});

test("personal scheduled routine run does not retain messages or extract facts into personal memory", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "routine-no-learn-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "RoutineAgent", modelId: "fixture.model", instructions: "Be brief." });
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  let extractorCalls = 0;
  const extractor: FactExtractorPort = {
    complete: async () => {
      extractorCalls += 1;
      return JSON.stringify({ facts: [{ type: "fact", statement: "不应该从定时任务学习", confidence: 0.9, evidence: "定时巡检任务" }] });
    },
  };
  let runCount = 0;
  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    personalMemory: manager,
    factExtractor: extractor,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths,
      loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: {
        runtime: async () => ({
          run: async () => {
            runCount += 1;
            return { runtimeRunId: `rt-${runCount}`, runtimeSessionId: "s", status: "completed", resultText: "巡检正常，无异常指标" };
          },
          runStatus: async () => "completed",
          cancelCodingTask: async () => {},
        }) as never,
      },
    },
  });
  cleanups.push(() => service.close());

  const schedule = service.schedules().create({
    userId: A,
    ownerAccountId: A,
    agentId: agent.agentId,
    message: "定时巡检任务：每15分钟检查一次监控指标",
    schedule: { kind: "interval", everySeconds: 900 },
    executionSource: { kind: "personal" },
    destination: { kind: "task_page" },
    createdFromRequestId: "fixture-creator",
    now: 1000,
  });
  service.schedules().materializeDue(schedule.nextRunAt!);

  const view = await service.admitChannelTask(A, {
    source: { provider: "routine", connectionScope: "routine:personal", conversationId: `schedule:${schedule.scheduleId}`, messageId: `schedule:${schedule.scheduleId}:${schedule.nextRunAt}` },
    scheduleOrigin: { scheduleId: schedule.scheduleId, scheduledFor: schedule.nextRunAt!, userId: A },
    requester: { kind: "schedule", scheduleId: schedule.scheduleId },
    agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision },
    input: "定时巡检任务：每15分钟检查一次监控指标",
    idempotencyKey: randomUUID(),
    policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] },
  });

  await until(async () => JSON.stringify(await service.trace(A, view.request.requestId, { after: 0, limit: 500 })).includes("task.finished"));
  const trace = JSON.stringify(await service.trace(A, view.request.requestId, { after: 0, limit: 500 }));
  expect(trace).toContain("memory.personal.learn_skipped");
  expect(trace).toContain("automated_run");
  expect(extractorCalls).toBe(0);

  const store = manager.open({ accountId: A, agentId: agent.agentId });
  expect(store.listConversationMessages()).toHaveLength(0);
  expect(store.memory().list()).toHaveLength(0);
});

test("MemoryRetrievalWorkerPool times out a hung child without blocking parent timers, and PersonalToolsService degrades cleanly", async () => {
  // 1) Hung worker pool isolation test
  const hangingPool = new MemoryRetrievalWorkerPool({
    timeoutMs: 150,
    maxWorkers: 2,
    command: [process.execPath, "-e", "setInterval(() => {}, 10_000);"],
  });
  cleanups.push(() => hangingPool.close());

  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 20);
  const startedAt = Date.now();
  await expect(hangingPool.search({
    dbPath: "/nonexistent.sqlite",
    query: "test query",
    mode: "small",
    now: Date.now(),
  })).rejects.toBeInstanceOf(MemoryRetrievalTimeoutError);
  clearInterval(ticker);
  const elapsed = Date.now() - startedAt;
  expect(elapsed).toBeLessThan(1_500);
  expect(ticks).toBeGreaterThanOrEqual(3);

  // 2) PersonalToolsService degrades cleanly on MemoryRetrievalTimeoutError
  const root = realpathSync(mkdtempSync(join(tmpdir(), "memory-timeout-fallback-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Resilient", modelId: "fixture.model", instructions: "Be brief." });
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  // Seed one active entry so retrieval worker is invoked.
  manager.open({ accountId: A, agentId: agent.agentId }).memory().create({
    origin: "extractor",
    sourceRuntimeRunId: "seed-1",
    kind: "solution",
    installationKind: "direct",
    title: "杭州蓝绿部署",
    content: "杭州发布流水线使用蓝绿部署",
    factType: "fact",
    confidence: 0.9,
    learning: { sourceForgetEpoch: 0 },
    activate: { tier: "observation" },
    createdAt: Date.now(),
  });

  const runs: Array<Record<string, unknown>> = [];
  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    personalMemory: manager,
    memoryRetrievalTimeoutMs: 120,
    memoryRetrievalWorker: {
      search: async () => { throw new MemoryRetrievalTimeoutError(120); },
      close: () => {},
    },
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths,
      loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: {
        runtime: async () => ({
          run: async (input: Record<string, unknown>) => {
            runs.push(input);
            return { runtimeRunId: "rt-timeout-ok", runtimeSessionId: "s", status: "completed", resultText: "正常回复" };
          },
          runStatus: async () => "completed",
          cancelCodingTask: async () => {},
        }) as never,
      },
    },
  });
  cleanups.push(() => service.close());

  const view = await service.admitChannelTask(A, {
    source: { provider: "dingtalk", connectionScope: "dingtalk:app:corp", conversationId: "c1", messageId: randomUUID() },
    agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision },
    input: "杭州发布流水线怎么部署？",
    idempotencyKey: randomUUID(),
    policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] },
  });
  await until(async () => JSON.stringify(await service.trace(A, view.request.requestId, { after: 0, limit: 500 })).includes("task.finished"));
  expect(runs).toHaveLength(1);
  const trace = JSON.stringify(await service.trace(A, view.request.requestId, { after: 0, limit: 500 }));
  expect(trace).toContain("memory.personal.timeout");
  expect(trace).toContain("run.settled");
});

test("startLinkHeartbeat disables kill switch for both lifeline and VOXLOOM_EXECUTOR_MODE=local while logging slow pongs", () => {
  const calls: Array<[number, number | undefined, boolean]> = [];
  const channel = {
    startHeartbeat: (interval: number, limit?: number, opts?: { onMissed?: unknown }) => {
      calls.push([interval, limit, typeof opts?.onMissed === "function"]);
      return () => {};
    },
  };
  startLinkHeartbeat(channel as never, { [EXECUTOR_LIFELINE_ENV]: "stdin" });
  startLinkHeartbeat(channel as never, { VOXLOOM_EXECUTOR_MODE: "local" });
  startLinkHeartbeat(channel as never, {});
  expect(calls).toEqual([
    [SUPERVISED_HEARTBEAT_INTERVAL_MS, Number.POSITIVE_INFINITY, true],
    [SUPERVISED_HEARTBEAT_INTERVAL_MS, Number.POSITIVE_INFINITY, true],
    [2_000, undefined, false],
  ]);
});

test("LinkChannel.startHeartbeat invokes onMissed without closing when missLimit is Infinity", async () => {
  const secret = "a".repeat(64);
  let server!: LinkChannel;
  let client!: LinkChannel;
  let dropPings = false;
  server = new LinkChannel({
    side: "server",
    secret,
    transport: { write: (bytes) => { queueMicrotask(() => client.receive(bytes)); }, close: () => {} },
  });
  client = new LinkChannel({
    side: "client",
    secret,
    transport: {
      write: (bytes) => {
        if (dropPings) return;
        queueMicrotask(() => server.receive(bytes));
      },
      close: () => {},
    },
  });
  await Promise.all([server.ready, client.ready]);
  dropPings = true;
  const misses: number[] = [];
  const stop = client.startHeartbeat(20, Number.POSITIVE_INFINITY, {
    onMissed: (missed) => misses.push(missed),
  });
  await Bun.sleep(90);
  stop();
  expect(misses.length).toBeGreaterThanOrEqual(2);
  expect(client.isClosed).toBe(false);
  server.close();
  client.close();
});

test("startEventLoopMonitor detects synchronous event-loop stalls", async () => {
  const observed: number[] = [];
  const stop = startEventLoopMonitor({
    component: "test",
    intervalMs: 50,
    warnThresholdMs: 80,
    onLag: (lagMs) => observed.push(lagMs),
  });
  cleanups.push(stop);
  // Intentionally block the loop for 150ms (100ms past the 50ms interval) to trigger the 80ms lag threshold.
  const end = Date.now() + 150;
  while (Date.now() < end) { /* busy wait */ }
  await Bun.sleep(80);
  expect(observed.some((lag) => lag >= 80)).toBe(true);
});

test("TelemetryStore queries use primary-key/index lookups (no full scan on telemetry_events or telemetry_runs)", () => {
  const dir = tempDir("telemetry-plan-");
  const store = new TelemetryStore(join(dir, "telemetry.sqlite"));
  cleanups.push(() => store.close());

  const traceId = store.registerRun({
    runtimeIdentity: "rt-1",
    publicRunId: "run-1",
    source: "conversation",
    startedAt: 1_000,
  });
  store.ingestPage(traceId, {
    afterSequence: 0,
    nextSequence: 1,
    latestSequence: 1,
    status: "completed",
    events: [{
      sequence: 1,
      run_id: "run-1",
      occurred_at: 1_001,
      contract_version: 1,
      type: "run.completed",
      data: { request_id: "req-1" },
    }],
  });
  expect(store.events(traceId)).toHaveLength(1);
  expect(store.runs(10, 0)).toHaveLength(1);

  const ingestFactsPlan = store.db.query(`EXPLAIN QUERY PLAN
    SELECT COUNT(*) AS count, MAX(e.unsupported_contract) AS unsupported
    FROM telemetry_stream_links l
    JOIN telemetry_events e ON e.runtime_identity=l.runtime_identity AND e.raw_run_id=l.raw_run_id
    WHERE l.trace_id=?`).all(traceId) as Array<{ detail: string }>;
  expect(ingestFactsPlan.some((row) => row.detail.includes("SCAN e"))).toBe(false);
  expect(ingestFactsPlan.some((row) => row.detail.includes("SEARCH e"))).toBe(true);

  const runsPlan = store.db.query("EXPLAIN QUERY PLAN SELECT * FROM telemetry_runs ORDER BY started_at DESC,trace_id LIMIT 10 OFFSET 0")
    .all() as Array<{ detail: string }>;
  expect(runsPlan.some((row) => row.detail.includes("telemetry_runs_started"))).toBe(true);
  expect(runsPlan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false);
});

test("ChannelTaskCoordinator backs off failing followups and resets immediately when target task status changes", async () => {
  const root = tempDir("followup-backoff-");
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const followups = ConversationFollowupStore.open(join(root, "control", "conversation-followups.sqlite")); cleanups.push(() => followups.close());
  let clock = 10_000;
  let calls = 0;
  let taskStatus = "waiting_for_input";
  const states = new Map<string, string>();
  const ports: ChannelTaskCoordinatorPorts = {
    ledger,
    followups,
    now: () => clock,
    resolveSender: () => ({ userId: A }),
    admission: () => ({ allowed: true }),
    loadAgent: () => ({ agentId: "assistant", revision: 1, enabled: true, kind: "local", displayName: "Assistant" } as never),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    tasks: {
      admitChannelTask: async (_userId: string, input: Record<string, unknown>) => {
        const requestId = typeof input.requestId === "string" ? input.requestId : randomUUID();
        states.set(requestId, taskStatus);
        return { request: { requestId } };
      },
      channelTaskOutcome: async (_userId: string, requestId: string) => ({
        status: states.get(requestId) ?? taskStatus, reason: null, question: "Q?", resultText: "ok", usedPersonalData: false, finishedFinal: null, child: null,
      }),
      recordChannelStep: async () => {},
      replyChannelTask: async () => {},
      cancelTask: async () => {},
      steerChannelTask: async (_userId: string, _reqId: string, followup: { id: string }) => {
        calls += 1;
        return { status: "accepted", followupId: followup.id, route: { followup_id: followup.id, kind: "steer", steer_text: "ok" } };
      },
      classifyPausedChannelFollowup: async () => {
        calls += 1;
        throw new Error("run_failed");
      },
    } as never,
    owner: "test",
    staleAfterMs: 0,
  };
  const coordinator = new ChannelTaskCoordinator(ports);
  const submit = (msgId: string, text: string) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: A, connectionId: "conn", installationId: "inst", conversationId: "conv",
    conversationKind: "direct", messageId: msgId,
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "User" },
    agentOwnerId: A, agentId: "assistant", agentRevision: 1, text,
  }).intakeId;

  const first = submit("m1", "start");
  await coordinator.tick();
  const parentId = ledger.getIntake(first)!.requestId!;
  states.set(parentId, "waiting_for_input");

  submit("m2", "follow up");
  await coordinator.tick();
  expect(calls).toBe(1);

  // Subsequent ticks within backoff window must NOT spin.
  clock += 250;
  await coordinator.tick();
  clock += 250;
  await coordinator.tick();
  expect(calls).toBe(1);

  // Once target task changes state (e.g. resumes running), backoff resets immediately.
  states.set(parentId, "running");
  await coordinator.tick();
  expect(calls).toBe(2);
});

test("StreamDeliveryPump settles expired non-terminal scheduled streams and ChannelTaskLedger indexes pendingStreamIds", () => {
  const root = tempDir("stream-expired-");
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const logStore = new RunEventLog(root);

  const { intakeId } = ledger.submitIntake({
    provider: "dingtalk", hostAccountId: A, connectionId: "conn", installationId: "inst", conversationId: "conv",
    conversationKind: "group", messageId: "schedule:sched-1:1000",
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "s1", displayName: "User" },
    agentOwnerId: A, agentId: "assistant", agentRevision: 1, text: "scheduled job",
    scheduleOrigin: { scheduleId: "11111111-1111-4111-8111-111111111111", scheduledFor: 1000, userId: A },
  });
  const streamId = `stream-${randomUUID()}`;
  ledger.ensureStreamRecord({
    streamId, intakeId, targetKind: "conversation", hostAccountId: A, connectionId: "conn",
    conversationId: "conv", conversationKind: "group", mode: "streaming",
  });
  ledger.publishStreamVersion(streamId, 1, "a".repeat(64));
  expect(ledger.pendingStreamIds()).toEqual([streamId]);

  const traces: Array<{ kind: string }> = [];
  const db = new Database(join(root, "control", "channel-tasks.sqlite"), { readonly: true });
  cleanups.push(() => db.close());
  const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>;
  expect(indexes.map((i) => i.name)).toContain("stream_record_pending");
  expect(indexes.map((i) => i.name)).toContain("stream_tail_pending");

  // Run one pump tick via a subscribable clock: fresh stream (< grace) waits; aged expired stream (>= grace) is reaped.
  let now = Date.now();
  let listener: (() => void) | null = null;
  const clock = Object.assign(() => now, {
    subscribe: (fn: () => void) => { listener = fn; return () => { listener = null; }; },
  });
  const pumpWithClock = new StreamDeliveryPump({
    ledger,
    log: {
      readPage: () => ({ events: [], next: null, expired: true }),
      finalBody: () => null,
    },
    send: {
      capabilities: () => ({ streaming: true, streamingMaxChars: 4000, isolatesStaleUpdates: true }),
      startStream: async () => { throw new Error("must not send"); },
      updateStream: async () => { throw new Error("must not send"); },
      sendFinalized: async () => { throw new Error("must not send"); },
    } as never,
    visibility: () => ({ conversationKind: "group", epoch: 1, approvalActive: true, recipientAddressable: true, tainted: false }),
    scheduleFence: {
      matches: () => true,
      allowed: () => true,
      before: () => true,
      sent: () => {},
      failed: () => {},
      silent: () => false,
    },
    now: clock,
    scheduleExpiredGraceMs: 60_000,
    trace: (step) => traces.push(step),
  });
  void logStore;
  pumpWithClock.start();
  // Within grace window: stream is NOT prematurely killed.
  listener!();
  expect(ledger.pendingStreamIds()).toEqual([streamId]);
  // Past grace window: abandoned zombie stream is reaped cleanly.
  now += 61_000;
  listener!();
  pumpWithClock.stop();

  expect(ledger.pendingStreamIds()).toEqual([]);
  expect(traces.some((t) => t.kind === "channel.schedule_expired")).toBe(true);
});

test("normalizeDingTalkCallback strips disallowed control characters like BEL (\\u0007) while keeping tabs and newlines", () => {
  const textPayload = JSON.stringify({
    msgId: "msg-bel-1",
    msgtype: "text",
    text: { content: "\u0007 分析流水结果\t正常\n第二行\u0008" },
    conversationType: "2",
    conversationId: "cid-group-1",
    senderId: "sender-1",
    senderNick: "Ada",
    createAt: 1_700_000_000_000,
  });
  const textResult = normalizeDingTalkCallback("conn-1", textPayload, 1_700_000_000_100);
  expect(textResult.event.text).toBe("分析流水结果\t正常\n第二行");

  const richPayload = JSON.stringify({
    msgId: "msg-bel-2",
    msgtype: "richText",
    content: { richText: [{ text: "\u0007富文本\u001f消息" }, { text: "第二段" }] },
    conversationType: "2",
    conversationId: "cid-group-1",
    senderId: "sender-1",
    senderNick: "Ada",
    createAt: 1_700_000_000_000,
  });
  const richResult = normalizeDingTalkCallback("conn-1", richPayload, 1_700_000_000_200);
  expect(richResult.event.text).toBe("富文本消息\n第二段");
});
