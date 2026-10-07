import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DeliveryView,
  SettleStreamSendInput,
  StreamClaimView,
  StreamRecordView,
} from "../../src/accounts/personal-tools/channel-ledger.ts";
import { ChannelTaskLedger } from "../../src/accounts/personal-tools/channel-ledger.ts";
import { deliveryPlan } from "../../src/accounts/personal-tools/channel-coordinator.ts";
import { failureText, groupSafeStatus, questionText, resultText } from "../../src/accounts/personal-tools/channel-messages.ts";
import { PersonalControlError } from "../../src/accounts/personal-tools/control-validation.ts";
import { PersonalHttp, type PersonalRunEventsPort } from "../../src/accounts/personal-tools/http.ts";
import type { PersonalHttpService, PersonalTaskView } from "../../src/accounts/personal-tools/http-contract.ts";
import { RunEventLog, RunEventLogWriteError } from "../../src/accounts/personal-tools/run-events/log-store.ts";
import { chooseDeliveryMode } from "../../src/accounts/personal-tools/run-events/mode.ts";
import { STAGE_TEXT, type LoggedEvent, type UserRunEvent } from "../../src/accounts/personal-tools/run-events/model.ts";
import { ParentEventSink } from "../../src/accounts/personal-tools/run-events/parent-sink.ts";
import { RunEventProducer } from "../../src/accounts/personal-tools/run-events/producer.ts";
import { projectOutputEvent, projectRunEnvelope } from "../../src/accounts/personal-tools/run-events/projection.ts";
import { eventAudience, recheckAllows, type VisibilityFacts } from "../../src/accounts/personal-tools/run-events/visibility.ts";
import type { TaskCardVerdict } from "../../src/accounts/personal-tools/run-events/e0-verdict.ts";
import type {
  ChannelCapabilities,
  FinalizedSend,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../../src/channels/contracts.ts";
import type { ChannelDeliveryCode } from "../../src/dispatch/private-task-delivery.ts";
import { PrivateTaskSendRejected } from "../../src/dispatch/private-task-delivery.ts";
import {
  PROGRESS_UNAVAILABLE_TEXT,
  StreamDeliveryPump,
  buildCardPayload,
  type StreamSendPort,
} from "../../src/dispatch/stream-pump.ts";
import { DEFAULT_PUBLIC_PATH_POLICY } from "../../src/presentation/public-path-policy.ts";
import type { RuntimeOutputEvent } from "../../src/domain.ts";

export interface HarnessClock {
  now(): number;
  advance(ms: number): void;
  subscribe(listener: () => void): () => void;
}

export interface AdapterCall {
  op: "start" | "update" | "final" | "finalized" | "text";
  streamId?: string;
  content?: string;
  at: number;
}

export interface TraceStep {
  kind: string;
  title: string;
  detail?: Record<string, unknown>;
  level?: "info" | "warn" | "error";
}

export type TaskStatus =
  | "running"
  | "waiting_for_input"
  | "waiting_for_approval"
  | "waiting_for_account"
  | "completed"
  | "failed"
  | "cancelled";

export interface AdapterFaults {
  isolatesStaleUpdates: boolean;
  hangOnUpdateCall: number | null;
  failUpdateOnCall: { n: number; code: ChannelDeliveryCode } | null;
  failUpdatePlainOnCall: number | null;
  failStartOnCall: number | null;
  failFinalized: Error | null;
  finalizedResultCard: boolean;
  otoTextPort: boolean;
  slow: Set<string>;
}

export class FakeCardAdapter implements StreamSendPort {
  readonly calls: AdapterCall[] = [];
  readonly diagnostics: string[] = [];
  readonly cards = new Map<string, string>();
  readonly #faults: AdapterFaults;
  readonly #now: () => number;
  readonly #slowPending: Array<() => void> = [];
  #created = 0;

  constructor(faults: AdapterFaults, now: () => number, restored: readonly string[] = []) {
    this.#faults = faults;
    this.#now = now;
    for (const id of restored) this.cards.set(id, `card-${id}`);
  }

  get createdCards(): number {
    return this.#created;
  }

  streamIds(): string[] {
    return [...new Set(this.calls.map((c) => c.streamId).filter((x): x is string => x !== undefined))];
  }

  capabilities(connectionId: string): ChannelCapabilities & { isolatesStaleUpdates: boolean } {
    void connectionId;
    return {
      reaction: false,
      streamingMessage: true,
      directSend: true,
      nativeReply: false,
      finalizedResultCard: this.#faults.finalizedResultCard,
      feedbackActions: false,
      templateRevision: null,
      templateDigest: null,
      isolatesStaleUpdates: this.#faults.isolatesStaleUpdates,
    };
  }

  startStream(input: StreamStart): Promise<SendReceipt | void> {
    const index = this.calls.length + 1;
    this.calls.push({ op: "start", streamId: input.streamId, content: input.content, at: this.#now() });
    if (this.#faults.failStartOnCall === index) return Promise.reject(new Error("create receipt lost"));
    const existing = this.cards.get(input.streamId);
    if (existing !== undefined) return Promise.resolve({ providerMessageId: existing, mode: "proactive" });
    this.cards.set(input.streamId, `card-${input.streamId}`);
    this.#created += 1;
    return Promise.resolve({ providerMessageId: `card-${input.streamId}`, mode: "proactive" });
  }

  updateStream(input: StreamUpdate): Promise<SendReceipt | void> {
    const index = this.calls.length + 1;
    this.calls.push({ op: input.final ? "final" : "update", streamId: input.streamId, content: input.content, at: this.#now() });
    if (this.#faults.hangOnUpdateCall === index) return new Promise<void>(() => {});
    if (this.#faults.failUpdateOnCall !== null && this.#faults.failUpdateOnCall.n === index) {
      return Promise.reject(new PrivateTaskSendRejected("stream update rejected", this.#faults.failUpdateOnCall.code));
    }
    if (this.#faults.failUpdatePlainOnCall === index) return Promise.reject(new Error("transient link blip"));
    if (this.#faults.slow.has(input.streamId)) {
      return new Promise<SendReceipt>((resolve) => {
        this.#slowPending.push(() => resolve({ providerMessageId: `msg-${index}`, mode: "proactive" }));
      });
    }
    return Promise.resolve({ providerMessageId: `msg-${index}`, mode: "proactive" });
  }

  sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    this.calls.push({
      op: "finalized",
      content: input.presentation.kind === "text" ? input.presentation.text : "",
      at: this.#now(),
    });
    if (this.#faults.otoTextPort) this.diagnostics.push("dingtalk_oto_not_allowed");
    if (this.#faults.failFinalized !== null) return Promise.reject(this.#faults.failFinalized);
    return Promise.resolve({ providerMessageId: `fin-${this.calls.length}`, mode: "proactive" });
  }

  legacySend(text: string): boolean {
    this.calls.push({ op: "text", content: text, at: this.#now() });
    if (this.#faults.otoTextPort) {
      this.diagnostics.push("dingtalk_oto_not_allowed");
      return false;
    }
    return this.#faults.failFinalized === null;
  }

  releaseSlow(): void {
    for (;;) {
      const next = this.#slowPending.shift();
      if (next === undefined) return;
      next();
    }
  }
}

export interface TaskContext {
  taskId: string;
  streamId: string;
  intakeId: string;
  userId: string;
  facts: VisibilityFacts;
  producer: RunEventProducer;
  sink: ParentEventSink;
  push(events: UserRunEvent[]): void;
  pushOutput(event: RuntimeOutputEvent): void;
  pushEnvelope(envelope: Record<string, unknown>): void;
  drain(): Promise<void>;
  checkpoint(): ReturnType<RunEventProducer["checkpoint"]>;
}

export interface HarnessOptions {
  conversationKind?: "direct" | "group";
  producerSupported?: boolean;
  templateConfigured?: boolean;
  verdict?: TaskCardVerdict | null;
  isolatesStaleUpdates?: boolean;
  throttleMs?: number;
  updateTimeoutMs?: number;
  consoleUrl?: string;
  streamingPorts?: boolean;
}

export interface AcceptanceHarness {
  clock: HarnessClock;
  log: RunEventLog;
  ledger: ChannelTaskLedger;
  traces: TraceStep[];
  faults: AdapterFaults;
  task: TaskContext;
  adapter: FakeCardAdapter;
  addTask(): TaskContext;
  adapterCalls(): AdapterCall[];
  createdCards(): number;
  diagnostics(): string[];
  setFacts(task: TaskContext, patch: Partial<VisibilityFacts>): void;
  setStatus(task: TaskContext, status: TaskStatus, extra?: { question?: string; resultText?: string | null; reason?: string }): Promise<void>;
  queueStatus(task: TaskContext, status: TaskStatus, extra?: { question?: string; resultText?: string | null; reason?: string }): Promise<void>;
  tick(task?: TaskContext): Promise<boolean>;
  settle(): Promise<void>;
  restartServe(): void;
  restartWorker(): void;
  restartConsole(options?: { runAlive?: boolean }): Promise<void>;
  restartProducer(task: TaskContext): void;
  restartProducerUnrecoverable(task: TaskContext): void;
  restartBetweenCommitAndDelivery(task: TaskContext, resultText: string): Promise<void>;
  releaseSlow(): void;
  breakLog(): void;
  fixLog(): void;
  breakLedger(): void;
  fixLedger(): void;
  loseStream(task: TaskContext): Promise<void>;
  revoke(task: TaskContext): void;
  httpEventsStatus(task: TaskContext): Promise<number>;
  replayCard(task: TaskContext): string;
  logRaw(task: TaskContext): string;
  deliveries(task: TaskContext): DeliveryView[];
  pruneLog(): void;
  consoleLog(): RunEventLog;
  close(): void;
}

interface TaskState extends TaskContext {
  sink: ParentEventSink;
  status: TaskStatus;
  question: string;
  resultText: string | null;
  reason: string;
  last: TaskStatus | null;
  questionPending: boolean;
  terminalSent: boolean;
  counts: { question: number; approval: number; account: number };
  lastReadSeq: number;
  seeded: boolean;
  mode: "legacy" | "streaming" | null;
  terminalWritten: boolean;
  resultCommitted: boolean;
  enqueueFacts: Map<string, VisibilityFacts>;
  producerRef: { current: RunEventProducer };
}

const CARD_BODY_LIMIT = 2000;
const LEGACY_OWNER = "serve-legacy";

const streamPayloadDigest = (kind: string, readSeqFrom: number, readSeqTo: number): string =>
  createHash("sha256").update(JSON.stringify({ kind, readSeqFrom, readSeqTo }), "utf8").digest("hex");

export function createHarness(options: HarnessOptions = {}): AcceptanceHarness {
  const root = mkdtempSync(join(tmpdir(), "run-events-acceptance-"));
  const consoleRoot = join(root, "console");
  const serveRoot = join(root, "serve");
  let time = 0;
  let timers: { id: number; cb: () => unknown; period: number; acc: number }[] = [];
  let timerSeq = 1;
  const pendingFires: (() => unknown)[] = [];
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((cb: () => unknown, period?: number) => {
    const id = timerSeq += 1;
    timers.push({ id, cb, period: period ?? 0, acc: 0 });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    const numeric = id as unknown as number;
    timers = timers.filter((t) => t.id !== numeric);
  }) as typeof clearInterval;
  const listeners = new Set<() => void>();
  const nowFn = Object.assign(
    (): number => time,
    {
      subscribe(listener: () => void): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  );
  const clock: HarnessClock = {
    now: () => time,
    subscribe: (listener) => nowFn.subscribe(listener),
    advance(ms: number): void {
      const target = time + ms;
      while (time < target) {
        time = Math.min(time + 500, target);
        for (const listener of [...listeners]) listener();
      }
      for (const timer of [...timers]) {
        timer.acc += ms;
        while (timer.acc >= timer.period) {
          timer.acc -= timer.period;
          pendingFires.push(timer.cb);
        }
      }
    },
  };
  const log = new RunEventLog(consoleRoot, { now: () => time });
  const ledger = ChannelTaskLedger.open(serveRoot, { now: () => time });
  const hostAccountId = randomUUID();
  const traces: TraceStep[] = [];
  const faults: AdapterFaults = {
    isolatesStaleUpdates: options.isolatesStaleUpdates ?? true,
    hangOnUpdateCall: null,
    failUpdateOnCall: null,
    failUpdatePlainOnCall: null,
    failStartOnCall: null,
    failFinalized: null,
    finalizedResultCard: true,
    otoTextPort: false,
    slow: new Set<string>(),
  };
  let adapter = new FakeCardAdapter(faults, () => time);
  const adapters: FakeCardAdapter[] = [adapter];
  let logBroken = false;
  let ledgerBroken = false;
  const conversationKind = options.conversationKind ?? "direct";
  const tasks = new Map<string, TaskState>();
  const byStream = new Map<string, TaskState>();
  const byIntake = new Map<string, TaskState>();
  const verdict: TaskCardVerdict | null = options.verdict === undefined
    ? {
      verifiedAt: 0,
      connectionId: "conn1",
      templateId: "tpl1",
      createIdempotent: true,
      resumeUpdateByStreamId: true,
      terminalRetryOk: true,
      isolatesStaleUpdates: faults.isolatesStaleUpdates,
      maxUpdateChars: 2000,
      minUpdateIntervalMs: 1000,
      notes: "harness",
    }
    : options.verdict;

  const resolveTaskId = (id: string): string => byStream.get(id)?.taskId ?? tasks.get(id)?.taskId ?? byIntake.get(id)?.taskId ?? id;

  const writeLog = {
    appendBatch(taskId: string, userId: string, terminal: boolean, batch: Parameters<RunEventLog["appendBatch"]>[3]): LoggedEvent[] {
      if (logBroken) throw new RunEventLogWriteError(`injected write failure for task ${taskId}`);
      return log.appendBatch(taskId, userId, terminal, batch);
    },
    readPage(taskId: string, after: number, limit: number) {
      return log.readPage(taskId, after, limit);
    },
    finalBody(taskId: string): string | null {
      return log.finalBody(taskId);
    },
  };

  const ledgerGuard = <T>(fn: () => T, fallback: T): T => {
    if (ledgerBroken) {
      traces.push({ kind: "channel.stream_ledger_unavailable", title: "账本不可写，不承诺出站", level: "error" });
      return fallback;
    }
    try {
      return fn();
    } catch (error) {
      traces.push({ kind: "channel.stream_ledger_unavailable", title: "账本写入失败", detail: { error: String(error) }, level: "error" });
      return fallback;
    }
  };

  const ledgerPort = {
    claimStreamSend(owner: string, streamId: string): StreamClaimView | null {
      return ledgerGuard(() => ledger.claimStreamSend(owner, streamId), null);
    },
    settleStreamSend(owner: string, streamId: string, version: number, result: SettleStreamSendInput): void {
      if (result.status === "failed") {
        traces.push({ kind: "channel.stream_send_failed", title: "流式投递失败回执", detail: { stream_id: streamId, version, error_code: result.errorCode ?? "unknown" }, level: "error" });
      }
      ledgerGuard(() => ledger.settleStreamSend(owner, streamId, version, result), undefined);
    },
    markStreamTerminal(streamId: string, version: number): void {
      ledgerGuard(() => ledger.markStreamTerminal(streamId, version), undefined);
    },
    streamRecord(streamId: string): StreamRecordView | null {
      return ledgerGuard(() => ledger.streamRecord(streamId), null);
    },
    setStreamDegraded(streamId: string, degraded: boolean): void {
      ledgerGuard(() => ledger.setStreamDegraded(streamId, degraded), undefined);
    },
    pendingStreamIds(): readonly string[] {
      return [...tasks.values()].map((t) => t.streamId);
    },
  };

  const logPort = {
    readPage(taskId: string, after: number, limit: number) {
      return log.readPage(resolveTaskId(taskId), after, limit);
    },
    finalBody(taskId: string): string | null {
      return log.finalBody(resolveTaskId(taskId));
    },
  };

  const sendProxy: StreamSendPort = {
    capabilities: (connectionId) => adapter.capabilities(connectionId),
    startStream: (input) => adapter.startStream(input),
    updateStream: (input) => adapter.updateStream(input),
    sendFinalized: (input) => adapter.sendFinalized(input),
  };

  let pump = new StreamDeliveryPump({
    ledger: ledgerPort,
    log: logPort,
    send: sendProxy,
    visibility: (streamId) => byStream.get(streamId)?.facts ?? {
      conversationKind,
      tainted: true,
      epoch: 0,
      approvalActive: false,
      recipientAddressable: false,
    },
    now: nowFn,
    throttleMs: options.throttleMs ?? 1000,
    updateTimeoutMs: options.updateTimeoutMs ?? 5000,
    consoleUrl: options.consoleUrl ?? "/console",
    trace: (step) => {
      traces.push(step);
    },
  });
  pump.start();

  function makeProducer(st: TaskState, restore: boolean): RunEventProducer {
    const previous = restore ? st.producerRef.current.checkpoint() : null;
    const producer = new RunEventProducer({
      taskId: st.taskId,
      runRound: 1,
      now: () => time,
      sink: async (batch) => {
        try {
          await st.sink.accept(batch);
        } catch (error) {
          ledgerGuard(() => ledger.setStreamDegraded(st.streamId, true), undefined);
          traces.push({ kind: "channel.stream_log_write_failed", title: "事件日志写失败，正文停止出站", detail: { task_id: st.taskId }, level: "error" });
          throw error;
        }
        producer.ackThrough(batch.source.at(-1)?.sourceSeq ?? 0);
      },
    });
    if (previous !== null) producer.restore(previous);
    st.producerRef.current = producer;
    return producer;
  }

  async function drainProducer(st: TaskState): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      await st.producerRef.current.flush().catch(() => undefined);
      if (st.producerRef.current.pendingBatches().length === 0) return;
    }
  }

  function createTask(): TaskState {
    const userId = randomUUID();
    const taskId = randomUUID();
    const { intakeId } = ledger.submitIntake({
      provider: "dingtalk",
      hostAccountId,
      connectionId: "conn1",
      installationId: randomUUID(),
      conversationId: "conv1",
      conversationKind,
      messageId: randomUUID(),
      sender: { clientId: "cli1", corpId: "corp1", subjectKind: "staff", subjectId: "user1", displayName: "U" },
      agentOwnerId: randomUUID(),
      agentId: "agent1",
      agentRevision: 1,
      text: "go",
    });
    ledger.claimIntake("consoleowner", { limit: 1, staleAfterMs: 60_000 });
    ledger.settleIntake("consoleowner", intakeId, { outcome: "task", userId, requestId: taskId });
    const st: TaskState = {
      taskId,
      streamId: taskId,
      intakeId,
      userId,
      facts: { conversationKind, tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true },
      producer: undefined as never,
      sink: undefined as never,
      push(events) {
        st.producerRef.current.push(events);
      },
      pushOutput(event) {
        st.producerRef.current.push(projectOutputEvent(event));
      },
      pushEnvelope(envelope) {
        st.producerRef.current.push(projectRunEnvelope(envelope));
      },
      async drain() {
        await drainProducer(st);
      },
      checkpoint() {
        return st.producerRef.current.checkpoint();
      },
      status: "running",
      question: "",
      resultText: null,
      reason: "",
      last: null,
      questionPending: false,
      terminalSent: false,
      counts: { question: 0, approval: 0, account: 0 },
      lastReadSeq: 0,
      seeded: false,
      mode: null,
      terminalWritten: false,
      resultCommitted: false,
      enqueueFacts: new Map(),
      producerRef: { current: undefined as never },
    };
    st.sink = new ParentEventSink({
      log: writeLog as unknown as RunEventLog,
      taskId,
      userId,
      isTerminal: () => st.terminalWritten,
    });
    st.producer = makeProducer(st, false);
    st.mode = decideMode(st);
    tasks.set(taskId, st);
    byStream.set(st.streamId, st);
    byIntake.set(intakeId, st);
    return st;
  }

  function decideMode(st: TaskState): "legacy" | "streaming" {
    const persisted = ledgerGuard(() => ledger.streamRecord(st.streamId), null);
    if (persisted !== null) return persisted.mode;
    const chosen = options.streamingPorts === false
      ? "legacy" as const
      : chooseDeliveryMode({
        verdict,
        connectionTemplateConfigured: options.templateConfigured ?? true,
        producerSupported: options.producerSupported ?? true,
      });
    ledgerGuard(() => ledger.ensureStreamRecord({
      streamId: st.streamId,
      intakeId: st.intakeId,
      targetKind: conversationKind === "direct" ? "direct" : "conversation",
      hostAccountId,
      connectionId: "conn1",
      conversationId: "conv1",
      conversationKind,
      ...(conversationKind === "direct" ? { recipient: { subjectKind: "staff" as const, subjectId: "user1" } } : {}),
      mode: chosen,
    }), undefined);
    const stored = ledgerGuard(() => ledger.streamRecord(st.streamId), null);
    return stored !== null ? stored.mode : chosen;
  }

  function seed(st: TaskState): void {
    if (st.seeded) return;
    if (st.mode === "streaming") {
      const record = ledgerGuard(() => ledger.streamRecord(st.streamId), null);
      const publishedTos: number[] = [];
      for (const entry of log.readPage(st.taskId, 0, Number.MAX_SAFE_INTEGER).events) {
        if (entry.event.kind === "question") st.counts.question += 1;
        else if (entry.event.kind === "status" && entry.event.code === "waiting_approval") st.counts.approval += 1;
        else if (entry.event.kind === "status" && entry.event.code === "waiting_account") st.counts.account += 1;
        if (entry.event.kind === "question" || entry.event.kind === "status" || entry.event.kind === "terminal") publishedTos.push(entry.readSeq);
      }
      st.lastReadSeq = Math.max(st.lastReadSeq, record === null ? 0 : publishedTos[Math.min(record.targetVersion, publishedTos.length) - 1] ?? 0);
    } else {
      for (const d of ledgerGuard(() => ledger.listDeliveries({ intakeId: st.intakeId }), [])) {
        const [prefix] = d.dedupeKey.split(":");
        if (d.dedupeKey.endsWith(":private")) continue;
        if (prefix === "question" || prefix === "approval" || prefix === "account") st.counts[prefix as "question" | "approval" | "account"] += 1;
      }
    }
    st.seeded = true;
  }

  async function tickStreaming(st: TaskState): Promise<boolean> {
    const status = st.status;
    let logged: LoggedEvent | null = null;
    let published: "question" | "status" | "terminal" | "body" | null = null;
    const next = (counter: "question" | "approval" | "account"): { n: number; fresh: boolean } => {
      const restart = st.last === null;
      if (restart && st.counts[counter] > 0) return { n: st.counts[counter], fresh: false };
      return { n: st.counts[counter] + 1, fresh: true };
    };
    try {
      if (st.questionPending) {
        logged = await st.sink.writeParentEvent({ kind: "question", text: st.question }, { taskId: st.taskId, runRound: 0, sourceSeq: 0 });
        published = "question";
        st.counts.question += 1;
        st.questionPending = false;
      } else if (status !== st.last) {
        if (status === "waiting_for_approval") {
          const { n, fresh } = next("approval");
          if (fresh) {
            logged = await st.sink.writeParentEvent({ kind: "status", code: "waiting_approval" }, { taskId: st.taskId, runRound: 0, sourceSeq: 0 });
            published = "status";
          }
          st.counts.approval = n;
        } else if (status === "waiting_for_account") {
          const { n, fresh } = next("account");
          if (fresh) {
            logged = await st.sink.writeParentEvent({ kind: "status", code: "waiting_account" }, { taskId: st.taskId, runRound: 0, sourceSeq: 0 });
            published = "status";
          }
          st.counts.account = n;
        } else if (status === "completed") {
          if (st.terminalWritten) {
            st.last = status;
            return false;
          }
          if (st.resultText !== null && !st.resultCommitted) {
            st.producerRef.current.push([{ kind: "body.commit", outputId: "result", text: st.resultText }]);
            st.resultCommitted = true;
          }
          await drainProducer(st);
          logged = await st.sink.writeTerminal("completed", { producerDrained: st.producerRef.current.pendingBatches().length === 0, ...(st.resultText === null ? {} : { resultOutputId: "result" }) });
          st.terminalWritten = true;
          published = "terminal";
        } else if (status === "failed" || status === "cancelled") {
          if (st.terminalWritten) {
            st.last = status;
            return false;
          }
          await drainProducer(st);
          logged = await st.sink.writeTerminal(status, { producerDrained: st.producerRef.current.pendingBatches().length === 0 });
          st.terminalWritten = true;
          published = "terminal";
        }
      } else {
        const tail = log.readPage(st.taskId, st.lastReadSeq, 500);
        if (!tail.expired && tail.events.length > 0) {
          logged = tail.events[tail.events.length - 1]!;
          published = "body";
        }
      }
    } catch (error) {
      traces.push({ kind: "channel.stream_log_write_failed", title: "父进程事件写失败", detail: { task_id: st.taskId, error: String(error) }, level: "error" });
      ledgerGuard(() => ledger.setStreamDegraded(st.streamId, true), undefined);
      st.last = status;
      return false;
    }
    if (logged !== null && published !== null) {
      const readSeqTo = logged.readSeq;
      const readSeqFrom = Math.min(st.lastReadSeq + 1, readSeqTo);
      const version = (ledgerGuard(() => ledger.streamRecord(st.streamId), null)?.targetVersion ?? 0) + 1;
      const queued = ledgerGuard(() => {
        ledger.publishStreamVersion(st.streamId, version, streamPayloadDigest(published, readSeqFrom, readSeqTo));
        if (published === "terminal") ledger.markStreamTerminal(st.streamId, version);
        return true;
      }, false);
      if (queued) {
        traces.push({
          kind: "channel.delivery_queued",
          title: "已排队回复钉钉",
          detail: { kind: published, mode: "streaming", stream_version: version, read_seq_from: readSeqFrom, read_seq_to: readSeqTo },
        });
        st.lastReadSeq = readSeqTo;
      }
    }
    st.last = status;
    return published === "terminal";
  }

  function tickLegacy(st: TaskState): boolean {
    const status = st.status;
    const shortId = st.taskId.slice(0, 8);
    const tainted = st.facts.tainted;
    const safeStatus = (what: "question" | "result"): string => groupSafeStatus(what, shortId, "private");
    let queued: { key: string; kind: "question" | "approval_needed" | "account_needed" | "result" | "failure"; text: string; safeText: string } | null = null;
    let terminal = false;
    if (st.questionPending) {
      const n = st.last === null && st.counts.question > 0 ? st.counts.question : st.counts.question + 1;
      const fresh = !(st.last === null && st.counts.question > 0);
      if (fresh) queued = { key: `question:${n}`, kind: "question", text: questionText(st.question), safeText: safeStatus("question") };
      st.counts.question = n;
      st.questionPending = false;
    } else if ((status === "completed" || status === "failed" || status === "cancelled") && !st.terminalSent) {
      terminal = true;
      st.terminalSent = true;
      if (status === "completed") {
        const text = st.resultText === null ? safeStatus("result") : resultText(st.resultText);
        queued = { key: "result", kind: "result", text, safeText: safeStatus("result") };
      } else {
        const text = failureText(st.reason === "" ? (status === "cancelled" ? "owner_cancelled" : status) : st.reason, shortId);
        queued = { key: "failure", kind: "failure", text, safeText: text };
      }
    }
    if (queued !== null) {
      const plans = deliveryPlan({
        conversationKind,
        kind: queued.kind === "approval_needed" || queued.kind === "account_needed" ? "approval_needed" : queued.kind,
        tainted,
        recipientAddressable: true,
        content: { text: queued.text, safeText: queued.safeText },
      });
      for (const p of [...plans].reverse()) {
        const enqueued = ledgerGuard(() => ledger.enqueueDelivery({
          intakeId: st.intakeId,
          requestId: st.taskId,
          dedupeKey: `${queued.key}${p.dedupeSuffix}`,
          kind: queued.kind,
          audience: p.audience,
          targetKind: p.targetKind,
          text: p.text,
        }), null);
        if (enqueued !== null) st.enqueueFacts.set(enqueued.deliveryId, { ...st.facts });
        traces.push({ kind: "channel.delivery_queued", title: "已排队回复钉钉", detail: { kind: queued.kind, mode: "legacy", target_kind: p.targetKind, audience: p.audience } });
      }
    }
    st.last = status;
    return terminal;
  }

  async function tick(st: TaskState): Promise<boolean> {
    if (st.mode === null) st.mode = decideMode(st);
    seed(st);
    return st.mode === "streaming" ? tickStreaming(st) : tickLegacy(st);
  }

  async function sendLegacy(): Promise<void> {
    if (ledgerBroken) return;
    const claimed = ledgerGuard(() => ledger.claimDeliveries(LEGACY_OWNER, { hostAccountId, limit: 20 }), []);
    for (const d of claimed) {
      const st = byIntake.get(d.intakeId);
      if (st === undefined) {
        ledger.settleDelivery(LEGACY_OWNER, d.deliveryId, { status: "failed", errorCode: "send_rejected" });
        continue;
      }
      const enqueued = st.enqueueFacts.get(d.deliveryId) ?? st.facts;
      if (d.kind === "question" && (!recheckAllows(enqueued, st.facts) || eventAudience({ kind: "question", text: d.text }, st.facts) === null)) {
        ledger.settleDelivery(LEGACY_OWNER, d.deliveryId, { status: "failed", errorCode: "send_rejected" });
        traces.push({ kind: "channel.delivery_suppressed", title: "发送时复查未通过，问题不进群", detail: { delivery_id: d.deliveryId }, level: "warn" });
        continue;
      }
      const record = ledgerGuard(() => ledger.streamRecord(st.streamId), null);
      const caps = adapter.capabilities(record?.connectionId ?? "conn1");
      const ok = caps.finalizedResultCard
        ? await adapter.sendFinalized({
          target: {
            connectionId: record?.connectionId ?? "conn1",
            conversationId: record?.conversationId ?? "conv1",
            inboundTransportEventId: d.intakeId,
            conversationKind: record?.conversationKind ?? conversationKind,
            senderId: record?.recipient?.subjectId ?? hostAccountId,
            replyToMessageId: null,
          },
          idempotencyKey: d.deliveryId,
          replyToMessageId: d.intakeId,
          presentation: { kind: "text", text: d.text, format: "markdown" },
        }).then(() => true, () => false)
        : adapter.legacySend(d.text);
      ledger.settleDelivery(LEGACY_OWNER, d.deliveryId, ok ? { status: "sent" } : { status: "failed", errorCode: "dingtalk_oto_not_allowed" });
    }
  }

  async function settle(): Promise<void> {
    for (let round = 0; round < 24; round += 1) {
      let progressed = false;
      for (const st of [...tasks.values()]) {
        const beforeSeq = st.lastReadSeq;
        const beforePending = st.questionPending;
        const beforeSent = st.terminalSent;
        const beforeLast = st.last;
        const terminal = await tick(st);
        if (terminal || st.lastReadSeq !== beforeSeq || st.questionPending !== beforePending || st.terminalSent !== beforeSent || st.last !== beforeLast) progressed = true;
      }
      for (const listener of [...listeners]) listener();
      const cb = pendingFires.shift();
      if (cb !== undefined) {
        progressed = true;
        await cb();
      }
      for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await sendLegacy();
      if (!progressed) break;
    }
    while (pendingFires.length > 0) {
      const cb = pendingFires.shift()!;
      await cb();
    }
    for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  const primary = createTask();

  function replayCard(st: TaskState): string {
    let page = log.readPage(st.taskId, 0, 500);
    const events: LoggedEvent[] = [...page.events];
    while (page.next !== null) {
      page = log.readPage(st.taskId, page.next, 500);
      events.push(...page.events);
    }
    const record = ledger.streamRecord(st.streamId);
    const terminal = record !== null && record.terminalVersion !== null;
    const committed: string[] = [];
    let candidate: string | null = null;
    let stageText = "";
    for (const entry of events) {
      if (entry.event.kind === "stage") stageText = STAGE_TEXT[entry.event.code];
    }
    if (terminal) {
      const final = log.finalBody(st.taskId);
      if (final !== null && final.trim() !== "") committed.push(final);
    } else {
      for (const entry of events) {
        const event = entry.event;
        if (event.kind === "body.commit") {
          committed.push(event.text);
          candidate = null;
        } else if (event.kind === "body.delta") {
          candidate = `${candidate ?? ""}${event.delta}`;
        } else if (event.kind === "body.reset") {
          candidate = null;
        }
      }
    }
    const logMissing = page.expired || events.length === 0;
    const lastTerminal = events.findLast(entry => entry.event.kind === "terminal")?.event;
    const terminalText = lastTerminal?.kind === "terminal" ? ({
      completed: "本轮运行已结束", failed: "任务失败", cancelled: "任务已取消", stream_lost: "进度记录已中断",
      partial: "任务未完成", not_started: "任务未开始",
    }[lastTerminal.code] ?? "任务已结束") : "任务已结束";
    const payload = buildCardPayload({
      committed,
      candidate,
      degraded: (record?.degraded ?? false) || (logMissing && !terminal),
      stageText: terminal ? "" : stageText,
      statusText: terminal ? terminalText : "",
    });
    const clean = DEFAULT_PUBLIC_PATH_POLICY.sanitize(payload);
    if (clean.length <= CARD_BODY_LIMIT) return clean;
    return `${terminal ? `${terminalText}\n` : ""}${clean.slice(-CARD_BODY_LIMIT)}\n全文：/#tasks/${st.taskId}`;
  }

  const harness: AcceptanceHarness = {
    clock,
    log,
    ledger,
    traces,
    faults,
    task: primary,
    get adapter() {
      return adapter;
    },
    addTask() {
      return createTask();
    },
    adapterCalls() {
      return adapters.flatMap((a) => a.calls);
    },
    createdCards() {
      return adapters.reduce((sum, a) => sum + a.createdCards, 0);
    },
    diagnostics() {
      return adapters.flatMap((a) => a.diagnostics);
    },
    setFacts(task, patch) {
      const st = tasks.get(task.taskId)!;
      st.facts = { ...st.facts, ...patch };
    },
    async setStatus(task, status, extra) {
      const st = tasks.get(task.taskId)!;
      st.status = status;
      if (extra?.question !== undefined) st.question = extra.question;
      if (extra?.resultText !== undefined) st.resultText = extra.resultText;
      if (extra?.reason !== undefined) st.reason = extra.reason;
      if (status === "waiting_for_input") st.questionPending = true;
      await tick(st);
      await settle();
    },
    async queueStatus(task, status, extra) {
      const st = tasks.get(task.taskId)!;
      st.status = status;
      if (extra?.question !== undefined) st.question = extra.question;
      if (extra?.resultText !== undefined) st.resultText = extra.resultText;
      if (extra?.reason !== undefined) st.reason = extra.reason;
      if (status === "waiting_for_input") st.questionPending = true;
      await tick(st);
    },
    async tick(task) {
      const st = task === undefined ? primary : tasks.get(task.taskId)!;
      const terminal = await tick(st);
      await settle();
      return terminal;
    },
    settle,
    restartServe() {
      pump.stop();
      pump = new StreamDeliveryPump({
        ledger: ledgerPort,
        log: logPort,
        send: sendProxy,
        visibility: (streamId) => byStream.get(streamId)?.facts ?? {
          conversationKind,
          tainted: true,
          epoch: 0,
          approvalActive: false,
          recipientAddressable: false,
        },
        now: nowFn,
        throttleMs: options.throttleMs ?? 1000,
        updateTimeoutMs: options.updateTimeoutMs ?? 5000,
        consoleUrl: options.consoleUrl ?? "/console",
        trace: (step) => {
          traces.push(step);
        },
      });
      pump.start();
    },
    restartWorker() {
      const restored: string[] = [];
      for (const st of tasks.values()) {
        const record = ledgerGuard(() => ledger.streamRecord(st.streamId), null);
        if (record !== null && record.createState === "created") restored.push(st.streamId);
      }
      adapter = new FakeCardAdapter(faults, () => time, restored);
      adapters.push(adapter);
    },
    async restartConsole(consoleOptions) {
      for (const st of tasks.values()) {
        st.seeded = false;
        st.last = null;
        st.counts = { question: 0, approval: 0, account: 0 };
        st.lastReadSeq = 0;
        if ((consoleOptions?.runAlive ?? false) === false) {
          const record = ledgerGuard(() => ledger.streamRecord(st.streamId), null);
          const ended = record !== null && record.terminalVersion !== null;
          const loggedTerminal = log.readPage(st.taskId, 0, Number.MAX_SAFE_INTEGER).events.some((e) => e.event.kind === "terminal");
          if (!ended && !loggedTerminal && st.status !== "completed" && st.status !== "failed" && st.status !== "cancelled") {
            st.status = "failed";
            st.reason = "console_restart";
          }
        }
        await tick(st);
      }
      await settle();
    },
    restartProducer(task) {
      const st = tasks.get(task.taskId)!;
      st.producer = makeProducer(st, true);
    },
    restartProducerUnrecoverable(task) {
      const st = tasks.get(task.taskId)!;
      st.producer = makeProducer(st, false);
    },
    async restartBetweenCommitAndDelivery(task, text) {
      const st = tasks.get(task.taskId)!;
      pump.stop();
      st.status = "completed";
      st.resultText = text;
      await tick(st);
      harness.restartServe();
      await settle();
    },
    releaseSlow() {
      adapter.releaseSlow();
    },
    breakLog() {
      logBroken = true;
    },
    fixLog() {
      logBroken = false;
      for (const st of tasks.values()) ledgerGuard(() => ledger.setStreamDegraded(st.streamId, false), undefined);
    },
    breakLedger() {
      ledgerBroken = true;
    },
    fixLedger() {
      ledgerBroken = false;
    },
    async loseStream(task) {
      const st = tasks.get(task.taskId)!;
      await st.producerRef.current.flush().catch(() => undefined);
      const logged = await st.sink.writeTerminal("stream_lost", { producerDrained: false });
      st.terminalWritten = true;
      const version = (ledgerGuard(() => ledger.streamRecord(st.streamId), null)?.targetVersion ?? 0) + 1;
      ledgerGuard(() => ledger.publishStreamVersion(st.streamId, version, streamPayloadDigest("terminal", logged.readSeq, logged.readSeq)), undefined);
      ledgerGuard(() => ledger.markStreamTerminal(st.streamId, version), undefined);
      st.last = st.status;
      await settle();
    },
    revoke(task) {
      const st = tasks.get(task.taskId)!;
      st.facts = { ...st.facts, approvalActive: false };
    },
    async httpEventsStatus(task) {
      const st = tasks.get(task.taskId)!;
      const unused = (): never => {
        throw new Error("unused service method");
      };
      const service: PersonalHttpService = {
        channelPublishState: unused, publishChannelResult: unused,
        accounts: unused,
        authorize: unused,
        check: unused,
        revoke: unused,
        authSession: unused,
        callback: unused,
        cancelAuth: unused,
        createTask: unused,
        tasks: unused,
        taskSummary: unused,
        task: async (_userId, taskId) => {
          const known = tasks.get(taskId);
          if (known === undefined) throw new PersonalControlError("NOT_FOUND");
          const status = known.status === "completed" ? "completed" : known.status === "failed" || known.status === "cancelled" ? known.status : "running";
          return { request: { userId: known.userId, requestId: taskId }, status } as PersonalTaskView;
        },
        resumeTask: unused,
        replyTask: unused,
        decideApproval: unused,
        cancelTask: unused,
        trace: unused,
        channelPublishState: unused,
        publishChannelResult: unused,
      };
      const runEvents: PersonalRunEventsPort = { log, approvalActive: (taskId) => tasks.get(taskId)?.facts.approvalActive ?? true };
      const http = new PersonalHttp({
        origin: "https://console.example",
        auth: {
          user() {
            return { userId: st.userId };
          },
        },
        service,
        runEvents,
      });
      const request = new Request(`https://console.example/api/auth/v1/personal-tasks/${st.taskId}/events?after=0&limit=10`, { method: "GET" });
      const response = await http.handle(request);
      return response?.status ?? 404;
    },
    replayCard(task) {
      return replayCard(tasks.get(task.taskId)!);
    },
    logRaw(task) {
      const st = tasks.get(task.taskId)!;
      const path = join(consoleRoot, "run-events", st.userId, `${st.taskId}.jsonl`);
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    },
    deliveries(task) {
      const st = tasks.get(task.taskId)!;
      return ledger.listDeliveries({ intakeId: st.intakeId });
    },
    pruneLog() {
      log.prune(time + 31 * 86_400_000);
    },
    consoleLog() {
      return new RunEventLog(consoleRoot, { now: () => time });
    },
    close() {
      pump.stop();
      timers = [];
      pendingFires.length = 0;
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      try {
        ledger.close();
      } catch {}
      rmSync(root, { recursive: true, force: true });
    },
  };
  return harness;
}

export { PROGRESS_UNAVAILABLE_TEXT };
