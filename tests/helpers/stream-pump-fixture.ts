import type { SettleStreamSendInput, StreamClaimView, StreamRecordView } from "../../src/accounts/personal-tools/channel-ledger.ts";
import type { ReadPage } from "../../src/accounts/personal-tools/run-events/log-store.ts";
import type { LoggedEvent, UserRunEvent } from "../../src/accounts/personal-tools/run-events/model.ts";
import type { VisibilityFacts } from "../../src/accounts/personal-tools/run-events/visibility.ts";
import type { ChannelCapabilities, FinalizedSend, SendReceipt, StreamStart, StreamUpdate } from "../../src/channels/contracts.ts";
import { PrivateTaskSendRejected } from "../../src/dispatch/private-task-delivery.ts";

export interface FakeStreamCall { op: "start" | "update" | "final"; streamId?: string; content?: string }
export interface FakeStreamRecord { quarantined: boolean; acked: number; terminal: number | null; degraded: boolean; created: boolean; providerReceipt: string | null }
export type FakeStreamClock = (() => number) & { subscribe(listener: () => void): () => void };

interface StreamState {
  versions: { version: number; terminal: boolean }[];
  acked: number;
  inflight: { owner: string; version: number } | null;
  terminal: number | null;
  degraded: boolean;
  fallbackState: "none" | "required" | "sent" | "failed";
  quarantined: boolean;
  created: boolean;
  receipt: string | null;
}

export interface FakeStreamLedger {
  now: FakeStreamClock;
  facts: VisibilityFacts;
  log: { readPage(taskId: string, after: number, limit: number): ReadPage; finalBody(taskId: string): string | null };
  advance(ms: number): void;
  publish(input: { version: number; body: string }): void;
  publishTerminal(version: number): void;
  expireLog(): void;
  record(streamId: string): FakeStreamRecord;
  claimStreamSend(owner: string, streamId: string): StreamClaimView | null;
  settleStreamSend(owner: string, streamId: string, version: number, result: SettleStreamSendInput): void;
  settleInflight(streamId: string, status: "created" | "updated"): void;
  markStreamTerminal(streamId: string, version: number): void;
  setStreamDegraded(streamId: string, degraded: boolean): void;
  requireStreamFallback(streamId: string): void;
  streamRecord(streamId: string): StreamRecordView | null;
  pendingStreamIds(): readonly string[];
}

export interface FakeStreamPort {
  calls: FakeStreamCall[];
  finalizedCount: number;
  streamIds(): string[];
  capabilities(connectionId: string): ChannelCapabilities & { isolatesStaleUpdates: boolean };
  startStream(input: StreamStart): Promise<SendReceipt | void>;
  updateStream(input: StreamUpdate): Promise<SendReceipt | void>;
  sendFinalized(input: FinalizedSend): Promise<SendReceipt>;
}

const STREAM_ID = "s1";
const TASK_ID = "t1";
let activeLedger: FakeStreamLedger | null = null;

export function fakeStreamLedger(): FakeStreamLedger {
  let time = 0;
  let logExpired = false;
  const listeners = new Set<() => void>();
  const streams = new Map<string, StreamState>();
  const events: UserRunEvent[] = [];
  const state = (streamId: string): StreamState => {
    const existing = streams.get(streamId);
    if (existing !== undefined) return existing;
    const created: StreamState = { versions: [], acked: 0, inflight: null, terminal: null, degraded: false, fallbackState: "none", quarantined: false, created: false, receipt: null };
    streams.set(streamId, created);
    return created;
  };
  const now = Object.assign((): number => time, {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  const ledger: FakeStreamLedger = {
    now,
    facts: { conversationKind: "direct", tainted: false, epoch: 1, approvalActive: true, recipientAddressable: true },
    log: {
      readPage(taskId, after, limit) {
        if (logExpired) return { events: [], next: null, expired: true };
        const all: LoggedEvent[] = events.map((event, index) => ({ readSeq: index + 1, source: { taskId, runRound: 1, sourceSeq: index + 1 }, event, at: 0 }));
        const remaining = all.filter(entry => entry.readSeq > after);
        const page = remaining.slice(0, limit);
        const last = page[page.length - 1];
        const next = remaining.length > page.length && last !== undefined ? last.readSeq : null;
        return { events: page, next, expired: false };
      },
      finalBody(taskId) {
        void taskId;
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index];
          if (event !== undefined && event.kind === "body.commit") return event.text;
        }
        return null;
      },
    },
    advance(ms) {
      const target = time + ms;
      while (time < target) {
        time = Math.min(time + 500, target);
        for (const listener of [...listeners]) listener();
      }
    },
    publish({ version, body }) {
      if (state(STREAM_ID).terminal !== null) throw new Error("post-terminal version");
      state(STREAM_ID).versions.push({ version, terminal: false });
      events.push({ kind: "body.commit", outputId: `o${version}`, text: body });
    },
    publishTerminal(version) {
      state(STREAM_ID).terminal = version;
      state(STREAM_ID).versions.push({ version, terminal: true });
      events.push({ kind: "terminal", code: "completed" });
    },
    expireLog() { logExpired = true; },
    record(streamId) {
      const current = state(streamId);
      return { quarantined: current.quarantined, acked: current.acked, terminal: current.terminal, degraded: current.degraded, created: current.created, providerReceipt: current.receipt };
    },
    claimStreamSend(owner, streamId) {
      const current = streams.get(streamId);
      if (current === undefined || current.inflight !== null) return null;
      const next = current.versions.at(-1);
      if (next === undefined || (next.version <= current.acked && !(current.fallbackState === "required" && current.terminal !== null))) return null;
      current.inflight = { owner, version: next.version };
      return { streamId, version: next.version, mode: "streaming", degraded: current.degraded, terminal: next.terminal };
    },
    settleStreamSend(owner, streamId, version, result) {
      const current = state(streamId);
      if (current.inflight !== null && current.inflight.owner === owner && current.inflight.version === version) current.inflight = null;
      if (result.status === "created" || result.status === "updated" || result.status === "finalized") {
        current.acked = Math.max(current.acked, version);
        if (result.status === "created") current.created = true;
        if (result.receipt !== undefined) current.receipt = result.receipt;
        if (result.status === "finalized") current.fallbackState = "sent";
      } else if (result.status === "failed") {
        current.quarantined = true;
        current.acked = Math.max(current.acked, version);
        if (current.fallbackState === "required" && current.terminal !== null && version >= current.terminal) current.fallbackState = "failed";
      }
    },
    settleInflight(streamId, status) {
      const current = state(streamId);
      if (current.inflight === null) return;
      ledger.settleStreamSend(current.inflight.owner, streamId, current.inflight.version, { status });
    },
    markStreamTerminal(streamId, version) { state(streamId).terminal = version; },
    setStreamDegraded(streamId, degraded) { state(streamId).degraded = degraded; },
    requireStreamFallback(streamId) {
      const current = state(streamId);
      if (current.fallbackState !== "sent" && current.fallbackState !== "failed") current.fallbackState = "required";
      current.quarantined = true;
    },
    streamRecord(streamId) {
      const current = streams.get(streamId);
      if (current === undefined) return null;
      return {
        streamId, intakeId: TASK_ID, targetKind: "direct", hostAccountId: "host", connectionId: "c1", conversationId: "cv1",
        conversationKind: "direct", recipient: null, mode: "streaming", createState: current.created ? "created" : "none",
        providerReceipt: current.receipt, targetVersion: current.versions.at(-1)?.version ?? 0, ackedVersion: current.acked,
        inflightOwner: current.inflight?.owner ?? null, terminalVersion: current.terminal, degraded: current.degraded, fallbackState: current.fallbackState, updatedAt: time,
      };
    },
    pendingStreamIds() { return [...streams.keys()]; },
  };
  activeLedger = ledger;
  return ledger;
}

export function fakeStreamPort(options: { isolatesStaleUpdates: boolean; timeoutOn?: number; failFinalized?: boolean; failUpdateOn?: number }): FakeStreamPort {
  const calls: FakeStreamCall[] = [];
  const port: FakeStreamPort = {
    calls,
    finalizedCount: 0,
    streamIds() {
      return [...new Set(calls.map(call => call.streamId).filter((id): id is string => id !== undefined))];
    },
    capabilities(connectionId) {
      void connectionId;
      return {
        reaction: false, streamingMessage: true, directSend: true, nativeReply: false, finalizedResultCard: true,
        feedbackActions: false, templateRevision: null, templateDigest: null, isolatesStaleUpdates: options.isolatesStaleUpdates,
      };
    },
    startStream(input) {
      calls.push({ op: "start", streamId: input.streamId, content: input.content });
      activeLedger?.settleInflight(input.streamId, "created");
      return Promise.resolve({ providerMessageId: `msg-${calls.length}`, mode: "proactive" });
    },
    updateStream(input) {
      calls.push({ op: input.final ? "final" : "update", streamId: input.streamId, content: input.content });
      if (options.timeoutOn === calls.length) return new Promise<void>(() => {});
      if (options.failUpdateOn === calls.length) return Promise.reject(new PrivateTaskSendRejected("stream update rejected", "robot_content_rejected"));
      activeLedger?.settleInflight(input.streamId, "updated");
      return Promise.resolve({ providerMessageId: `msg-${calls.length}`, mode: "proactive" });
    },
    sendFinalized(input) {
      port.finalizedCount += 1;
      calls.push({ op: "final", content: input.presentation.kind === "text" ? input.presentation.text : "" });
      if (options.failFinalized === true) return Promise.reject(new Error("finalized send unavailable"));
      return Promise.resolve({ providerMessageId: `msg-${calls.length}`, mode: "proactive" });
    },
  };
  return port;
}
