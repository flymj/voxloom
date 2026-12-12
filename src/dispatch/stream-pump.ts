import type { scheduleStreamFence } from "../accounts/personal-tools/schedule-conversation.ts";
import { planResult } from "../accounts/personal-tools/delivery-port.ts";
import type { ReplyWindow } from "./personal-reply-reaction.ts";
import { cardPage, cardStartSeq } from "../accounts/personal-tools/run-events/card-segment.ts";
import { failureText } from "../accounts/personal-tools/channel-messages.ts";
import { stableOperationId, questionQuoteLine, mentionAnchorLine, stripLeadingMentionAddress } from "./stream-delivery.ts";
import type {
  SettleStreamSendInput,
  StreamClaimView,
  StreamRecordView,
} from "../accounts/personal-tools/channel-ledger.ts";
import type { ReadPage } from "../accounts/personal-tools/run-events/log-store.ts";
import { STATUS_TEXT, type StatusCode } from "../accounts/personal-tools/run-events/model.ts";
import {
  eventAudience,
  type VisibilityFacts,
} from "../accounts/personal-tools/run-events/visibility.ts";
import type {
  ChannelCapabilities,
  FinalizedSend,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../channels/contracts.ts";
import { replyPathPolicy } from "../presentation/public-path-policy.ts";
import {
  formatMonologueMarkdown,
  MONOLOGUE_WINDOW_LINES,
  monologueFromRunEvents,
  monologueFromTrace,
  narrate,
  narrationFromRunEvents,
  narrationFromTrace,
  narrationRecap,
  type MonologueView,
  type NarrationView,
} from "../presentation/run-narration.ts";
import type { TraceStep } from "../trace/run-trace.ts";
import { channelDeliveryCode, isRetryableSendError, isUnknownOutcomeSendError } from "./private-task-delivery.ts";
import { CHANNEL_OUTBOX_BODY_MAX_CHARS, type StreamTailClaim, type StreamTailState, type TailKind } from "../accounts/personal-tools/channel-ledger.ts";
import { ANSWER_MESSAGE_CHARS, GROUP_CARD_BODY_MAX_CHARS, GROUP_CARD_KEY_ANSWER_CHARS, resolveLongReplyThreshold, splitAnswerMessages, splitCardBody } from "../channels/delivery-limits.ts";

export const PROGRESS_UNAVAILABLE_TEXT = "进度暂不可用，任务状态与结果仍会送达。";

const OWNER = "stream-delivery-pump";
/** A long-answer chunk or terminal fallback is tried this many times, with the delivery pump's backoff between tries. */
const TAIL_MAX_ATTEMPTS = 5;
const TAIL_BACKOFF_MS = [2_000, 10_000, 30_000, 120_000] as const;
const FALLBACK_MAX_ATTEMPTS = TAIL_MAX_ATTEMPTS;
const FALLBACK_BACKOFF_MS = TAIL_BACKOFF_MS;
const DEFAULT_THROTTLE_MS = 1000;
const DEFAULT_UPDATE_TIMEOUT_MS = 5000;
const DEFAULT_CREATE_TIMEOUT_MS = 15_000;
export const GROUP_PROGRESS_LIMIT = 5;
export const GROUP_PROGRESS_ITEM_CHARS = 120;

/** Markdown tables are not rendered by the task card client; turn each row into a readable bullet. */
export function cardSafeMarkdown(text: string): string {
  const lines = text.split("\n");
  const output: string[] = [];
  let fenced = false;
  const cells = (line: string): string[] => line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map(cell => cell.trim());
  const separator = (line: string): boolean => {
    if (!line.includes("|")) return false;
    const parts = cells(line);
    return parts.length > 0 && parts.every(part => /^:?-{3,}:?$/u.test(part));
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (/^\s*```/u.test(line)) { fenced = !fenced; output.push(line); continue; }
    if (!fenced && line.includes("|") && index + 1 < lines.length && separator(lines[index + 1]!)) {
      const header = cells(line);
      index += 1;
      while (index + 1 < lines.length && lines[index + 1]!.includes("|") && lines[index + 1]!.trim() !== "" && !separator(lines[index + 1]!)) {
        index += 1;
        const values = cells(lines[index]!);
        const parts = values.map((value, column) => header[column] ? `${header[column]}：${value}` : value).filter(Boolean);
        if (parts.length > 0) output.push(`- ${parts.join("；")}`);
      }
      continue;
    }
    output.push(line);
  }
  return output.join("\n");
}
const PREVIEW_THROTTLE_MS = 250;
const PREVIEW_TITLE = "任务回复";
// Slack over the summary port's own deadline so a slow digest is not stale-timed-out mid-resolution.
const SUMMARY_WAIT_MS = 20_000;
/**
 * Grace window before settling a non-terminal scheduled stream whose run log is absent/expired.
 * Avoids racing a freshly admitted run before its first event is appended while still reaping abandoned zombies.
 */
const DEFAULT_SCHEDULE_EXPIRED_GRACE_MS = 3_600_000;

export interface StreamSendPort {
  /** Resolve through the stream owner; connection ids alone may collide across accounts. */
  streamingMaxChars?(streamId: string, connectionId: string): Promise<number | undefined>;
  capabilities(connectionId: string): ChannelCapabilities & { isolatesStaleUpdates: boolean };
  startStream(input: StreamStart): Promise<SendReceipt | void>;
  updateStream(input: StreamUpdate): Promise<SendReceipt | void>;
  sendFinalized(input: FinalizedSend): Promise<SendReceipt>;
  /** A plain markdown conversation message for content the card cannot render. */
  sendPlain?(streamId: string, target: MessageTarget, text: string): Promise<SendReceipt | void>;
}

export interface StreamLedgerPort {
  claimStreamSend(owner: string, streamId: string): StreamClaimView | null;
  settleStreamSend(owner: string, streamId: string, version: number, result: SettleStreamSendInput): void;
  markStreamTerminal(streamId: string, version: number): void;
  streamRecord(streamId: string): StreamRecordView | null;
  /** Intake sender identity, read only to name the group @ mention; absent on ledgers that cannot read intakes. */
  getIntake?(intakeId: string): { provider: string; sender: { subjectId: string; displayName: string } } | null;
  intakeBody?(intakeId: string): string | null;
  loopStreamState?(streamId: string): {loopId:string;status:string;summary:string;nextWakeAt:number|null} | null;
  setStreamDegraded(streamId: string, degraded: boolean): void;
  requireStreamFallback?(streamId: string): void;
  pendingStreamIds?(): readonly string[];
  releaseStreamClaims?(owner: string): void;
  /** Durable chunks of a long answer's tail and of the plain-message fallback. Absent on ledgers that cannot keep them. */
  syncStreamTail?(streamId: string, kind: TailKind, chunks: readonly string[]): void;
  claimStreamTailChunk?(owner: string, streamId: string, kind: TailKind, now: number): StreamTailClaim;
  settleStreamTailChunk?(owner: string, streamId: string, kind: TailKind, idx: number, attempts: number, result: { status: "sent"; receipt?: string } | { status: "retry"; errorCode: string; nextAttemptAt: number; outcomeUnknown?: boolean } | { status: "failed"; errorCode: string; outcomeUnknown?: boolean }): void;
  abandonStreamTail?(streamId: string, kind: TailKind, reason: string): number;
  streamTailState?(streamId: string, kind: TailKind): StreamTailState | null;
}

export interface RunEventLogProjection {
  readPage(taskId: string, after: number, limit: number): ReadPage;
  finalBody(taskId: string): string | null;
}

export interface StreamTraceStep {
  kind: string;
  title: string;
  detail?: Record<string, unknown>;
  level?: "info" | "warn" | "error";
}

export interface StreamDeliveryPumpPorts {
  /** `pace` and `combinedBody` (pacing policy) are optional: a fence without them delivers every result as soon as it is ready. */
  scheduleFence?: Omit<ReturnType<typeof scheduleStreamFence>, "pace" | "combinedBody"> & Partial<Pick<ReturnType<typeof scheduleStreamFence>, "pace" | "combinedBody">>;
  ledger: StreamLedgerPort;
  log: RunEventLogProjection;
  send: StreamSendPort;
  visibility: (streamId: string) => VisibilityFacts;
  now?: () => number;
  throttleMs?: number;
  scheduleExpiredGraceMs?: number;
  updateTimeoutMs?: number;
  createTimeoutMs?: number;
  consoleUrl?: string;
  taskUrl?: (streamId: string) => string;
  /** Signed, directly openable report page for a task's full answer. */
  reportUrl?: (taskId: string) => string | null;
  /** Signed artifact reports referenced by the final answer. */
  artifactLinks?: (streamId: string, body: string) => Array<{ label: string; url: string; report?: boolean }>;
  /** A short plain-language digest of a long final answer; null when it cannot be produced. */
  summarizeAnswer?: (input: { streamId: string; taskId: string; body: string }) => Promise<string | null>;
  taskId?: (streamId: string) => string | null;
  /** Live run trace steps for real tool-level pre-answer narration; absent falls back to run-events. */
  traceSteps?: (streamId: string) => readonly TraceStep[] | null;
  /** Character threshold above which a conversation card collapses to an unslop digest + report link. */
  longReplyThresholdChars?: (conversationKind: "direct" | "group") => number;
  trace?: (step: StreamTraceStep) => void;
  /**
   * True for a stream that is only a live preview of the answer text (a workbench conversation). Such a stream sends the current
   * answer text and nothing else, never a status card, never a truncated copy with a link, and it has no finalized fallback:
   * its durable messages are delivered separately, so nothing is lost when the preview breaks.
   */
  preview?: (record: StreamRecordView) => boolean;
  previewThrottleMs?: number;
  replyStarted?: (record: StreamRecordView, window: ReplyWindow) => Promise<void>;
  /** DingTalk topic-group thread mount id for a group intake; null when absent. Resolved from the inbox event. */
  topicMountId?(intakeId: string): string | null;
  /** The original question text for a group intake, read from the durable inbox event. The intake body is cleared after claim, so this is the only source left at terminal render. */
  inboxQuestion?(intakeId: string): string | null;
}

export function buildCardPayload(input: {
  committed: readonly string[];
  candidate: string | null;
  degraded: boolean;
  stageText: string;
  statusText?: string;
  question?: string | null;
  quote?: string | null;
  mention?: string | null;
  mentionName?: string | null;
  separateParagraphs?: boolean;
}): string {
  const sep = input.separateParagraphs ? "\n\n" : "\n";
  const body: string[] = [];
  if (input.statusText !== undefined && input.statusText !== "") body.push(input.statusText);
  if (input.stageText !== "") body.push(input.stageText);
  if (input.question !== undefined && input.question !== null && input.question.trim() !== "") body.push(input.question);
  if (input.degraded) {
    body.push(PROGRESS_UNAVAILABLE_TEXT);
  } else {
    for (const paragraph of input.committed) {
      if (paragraph.trim() !== "") body.push(paragraph);
    }
    if (input.candidate !== null && input.candidate.trim() !== "") body.push(input.candidate);
  }
  const mention = input.mention === undefined || input.mention === null ? "" : input.mention.trim();
  let bodyText = body.join(sep);
  if (mention !== "") {
    const addressed = stripLeadingMentionAddress(bodyText, input.mentionName ?? undefined);
    const blockStart = /^(?:>|#{1,6}\s)/u.test(addressed);
    bodyText = addressed === "" ? mention : blockStart ? `${mention}\n\n${addressed}` : `${mention} ${addressed}`;
  }
  const quote = input.quote !== undefined && input.quote !== null && input.quote.trim() !== "" ? input.quote : "";
  if (quote === "") return bodyText;
  return bodyText === "" ? quote : `${quote}${sep}${bodyText}`;
}

interface InflightSend {
  version: number;
  startedAt: number;
  timeoutMs: number;
  terminal: boolean;
}

type FallbackOutcome =
  | { status: "sent"; receipt: SendReceipt & { publicReply?: string } }
  | { status: "wait" }
  | { status: "retry"; errorCode: string; outcomeUnknown?: boolean; nextAttemptAt?: number; chunkManaged?: boolean }
  | { status: "failed"; errorCode: string; outcomeUnknown?: boolean };

export class StreamDeliveryPump {
  readonly #scheduleFence: StreamDeliveryPumpPorts["scheduleFence"];
  readonly #ledger: StreamLedgerPort;
  readonly #log: RunEventLogProjection;
  readonly #send: StreamSendPort;
  readonly #visibility: (streamId: string) => VisibilityFacts;
  readonly #now: () => number;
  readonly #throttleMs: number;
  readonly #scheduleExpiredGraceMs: number;
  readonly #updateTimeoutMs: number;
  readonly #createTimeoutMs: number;
  readonly #consoleUrl: string;
  readonly #taskUrl: ((streamId: string) => string) | undefined;
  readonly #reportUrl: ((taskId: string) => string | null) | undefined;
  readonly #artifactLinks: StreamDeliveryPumpPorts["artifactLinks"];
  readonly #summarizeAnswer: StreamDeliveryPumpPorts["summarizeAnswer"];
  readonly #taskId: StreamDeliveryPumpPorts["taskId"];
  readonly #traceSteps: StreamDeliveryPumpPorts["traceSteps"];
  readonly #longReplyThresholdChars: StreamDeliveryPumpPorts["longReplyThresholdChars"];
  readonly #tracePort: ((step: StreamTraceStep) => void) | undefined;
  readonly #preview: ((record: StreamRecordView) => boolean) | undefined;
  readonly #previewThrottleMs: number;
  readonly #replyStarted: StreamDeliveryPumpPorts["replyStarted"];
  readonly #topicMountId: StreamDeliveryPumpPorts["topicMountId"];
  readonly #inboxQuestion: StreamDeliveryPumpPorts["inboxQuestion"];
  readonly #lastPreview = new Map<string, string>();
  readonly #inflight = new Map<string, InflightSend>();
  readonly #lastUpdateAt = new Map<string, number>();
  readonly #facts = new Map<string, VisibilityFacts>();
  readonly #quarantined = new Set<string>();
  readonly #created = new Set<string>();
  readonly #generation = new Map<string, number>();
  readonly #retries = new Map<string, number>();
  readonly #lastAttempt = new Map<string, number>();
  readonly #fallbackSent = new Set<string>();
  readonly #fallbackFailed = new Set<string>();
  readonly #fallbackInflight = new Set<string>();
  readonly #fallbackAttempts = new Map<string, number>();
  readonly #fallbackNextAttemptAt = new Map<string, number>();
  readonly #fallbackReceipts = new Map<string, SendReceipt & { publicReply?: string }>();
  readonly #tailInflight = new Set<string>();
  readonly #tailSettled = new Set<string>();
  readonly #paceUntil = new Map<string, number>();
  readonly #summaryCache = new Map<string, { body: string; summary: string | null }>();
  readonly #summaryFailures = new Map<string, number>();
  readonly #summaryInflight = new Map<string, Promise<string | null>>();
  readonly #bodyHeld = new Set<string>();
  readonly #known = new Set<string>();
  #unsubscribe: (() => void) | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #cursor = 0;

  constructor(ports: StreamDeliveryPumpPorts) {
    this.#scheduleFence = ports.scheduleFence;
    this.#ledger = ports.ledger;
    this.#log = ports.log;
    this.#send = ports.send;
    this.#visibility = ports.visibility;
    this.#now = ports.now ?? (() => Date.now());
    this.#throttleMs = ports.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.#scheduleExpiredGraceMs = Math.max(0, ports.scheduleExpiredGraceMs ?? DEFAULT_SCHEDULE_EXPIRED_GRACE_MS);
    this.#updateTimeoutMs = ports.updateTimeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;
    this.#createTimeoutMs = ports.createTimeoutMs ?? ports.updateTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
    this.#consoleUrl = ports.consoleUrl ?? "/";
    this.#taskUrl = ports.taskUrl;
    this.#reportUrl = ports.reportUrl;
    this.#artifactLinks = ports.artifactLinks;
    this.#summarizeAnswer = ports.summarizeAnswer;
    this.#taskId = ports.taskId;
    this.#traceSteps = ports.traceSteps;
    this.#longReplyThresholdChars = ports.longReplyThresholdChars;
    this.#tracePort = ports.trace;
    this.#preview = ports.preview;
    this.#replyStarted = ports.replyStarted;
    this.#topicMountId = ports.topicMountId;
    this.#inboxQuestion = ports.inboxQuestion;
    this.#previewThrottleMs = ports.previewThrottleMs ?? PREVIEW_THROTTLE_MS;
  }

  start(): void {
    try { this.#ledger.releaseStreamClaims?.(OWNER); } catch { /* a stuck claim is retried on the next tick */ }
    if (this.#unsubscribe !== null || this.#timer !== null) return;
    const clock = this.#now as { subscribe?: (listener: () => void) => () => void };
    if (typeof clock.subscribe === "function") {
      this.#unsubscribe = clock.subscribe(() => this.#tick());
      return;
    }
    this.#timer = setInterval(() => this.#tick(), Math.min(250, this.#throttleMs));
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#unsubscribe !== null) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #rotated(): string[] {
    for (const streamId of this.#ledger.pendingStreamIds?.() ?? []) this.#known.add(streamId);
    const ids = [...this.#known].sort();
    if (ids.length === 0) return ids;
    const offset = this.#cursor % ids.length;
    this.#cursor += 1;
    return ids.slice(offset).concat(ids.slice(0, offset));
  }

  #bodyBlocked(streamId: string, facts: VisibilityFacts): boolean {
    if (!facts.approvalActive) return true;
    const previous = this.#facts.get(streamId);
    if (previous !== undefined && (previous.epoch !== facts.epoch || (previous.tainted && !facts.tainted))) this.#bodyHeld.add(streamId);
    return this.#bodyHeld.has(streamId);
  }

  #tick(): void {
    const now = this.#now();
    for (const streamId of this.#rotated()) {
      try { this.#tickStream(streamId, now); }
      catch (error) {
        this.#trace({ kind: "channel.stream_tick_failed", title: "流式投递这一轮失败", detail: { stream_id: streamId, error: error instanceof Error ? error.name : "error" }, level: "error" });
      }
    }
  }

  #tickStream(streamId: string, now: number): void {
    const record = this.#ledger.streamRecord(streamId);
    if (record === null || record.mode !== "streaming") { this.#known.delete(streamId); return; }
    // A scheduled run is proactive: no card exists until the run ends or needs a person, so a silent end leaves nothing behind.
    if (this.#scheduleFence?.matches(record) && record.createState !== "created" && !this.#created.has(streamId)) {
      const hold = this.#scheduleHold(record, now);
      if (hold === "wait") return;
      if (hold === "expired") { this.#endExpiredSchedule(record); return; }
      if (hold === "silent") { this.#endSilently(record); return; }
      if (hold === "notify") {
        const pace = this.#pace(record, now);
        if (pace === "wait") return;
        if (pace === "end") { this.#endPaced(record); return; }
      }
    }
    if (this.#scheduleFence?.matches(record) && !this.#scheduleFence.allowed(record)) {
      this.#endDisallowedSchedule(record, now);
      return;
    }
    // The card that promised a tail is delivered: its chunks live in the ledger, so a restart or a failed send resumes here.
    if (record.terminalVersion !== null && record.ackedVersion >= record.terminalVersion && record.fallbackState === "none" && !this.#tailSettled.has(streamId)) void this.#sendAnswerMessages(streamId);
    if (this.#quarantined.has(streamId) || record.fallbackState === "required" || record.fallbackState === "sent" || record.fallbackState === "failed") {
      if (record.terminalVersion !== null && record.fallbackState !== "sent" && record.fallbackState !== "failed"
        && !this.#fallbackSent.has(streamId) && !this.#fallbackFailed.has(streamId)) {
        const nextAt = this.#fallbackNextAttemptAt.get(streamId) ?? 0;
        if (now >= nextAt) void this.#sendFallback(streamId, record.terminalVersion);
      }
      if (record.fallbackState === "sent" || record.fallbackState === "failed") this.#known.delete(streamId);
      return;
    }
    if (record.terminalVersion !== null && record.ackedVersion >= record.terminalVersion && record.inflightOwner === null && this.#tailSettled.has(streamId)) {
      this.#known.delete(streamId);
      return;
    }
    const facts = this.#visibility(streamId);
    const blocked = this.#bodyBlocked(streamId, facts);
    this.#facts.set(streamId, facts);
    const inflight = this.#inflight.get(streamId);
    if (inflight !== undefined) {
      if (record.inflightOwner === null && record.ackedVersion >= inflight.version) {
        this.#inflight.delete(streamId);
        this.#created.add(streamId);
        this.#retries.delete(streamId);
      } else if (now - inflight.startedAt > inflight.timeoutMs) {
        void this.#staleTimeout(streamId, inflight, record);
      }
      return;
    }
    const retries = this.#retries.get(streamId) ?? 0;
    const lastAttempt = this.#lastAttempt.get(streamId) ?? 0;
    const delay = retries <= 1 ? 0 : Math.min(30_000, 1_000 * 2 ** Math.min(retries - 1, 5));
    if (retries > 0 && now - lastAttempt < delay) return;
    const claim = this.#ledger.claimStreamSend(OWNER, streamId);
    if (claim === null) return;
    const created = this.#created.has(streamId) || record.createState === "created";
    const preview = this.#isPreview(record);
    const lastUpdate = this.#lastUpdateAt.get(streamId);
    if (!claim.terminal && created && lastUpdate !== undefined && now - lastUpdate < (preview ? this.#previewThrottleMs : this.#throttleMs)) {
      this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "retry" });
      return;
    }
    if (preview && !created && claim.terminal) {
      // The task ended before any preview was shown: there is nothing to end, and a preview started now could outlive the final message.
      this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "created" });
      this.#markTerminal(streamId, claim.version);
      return;
    }
    const content = preview ? this.#previewContent(record, facts, blocked, claim.terminal) : null;
    if (preview && created && !claim.terminal && content === this.#lastPreview.get(streamId)) {
      // The log grew without changing the answer text (a status or stage event): nothing to send.
      this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "updated" });
      return;
    }
    const summaryInput = !preview && claim.terminal ? this.#summaryInput(record, facts, blocked) : null;
    const gen = (this.#generation.get(streamId) ?? 0) + 1;
    this.#generation.set(streamId, gen);
    this.#lastAttempt.set(streamId, now);
    const baseTimeoutMs = created ? this.#updateTimeoutMs : this.#createTimeoutMs;
    this.#inflight.set(streamId, { version: claim.version, startedAt: now, timeoutMs: baseTimeoutMs + (summaryInput !== null ? SUMMARY_WAIT_MS : 0), terminal: claim.terminal });
    const resolveMaxChars = !preview && record.conversationKind === "direct" && record.targetKind !== "robot" && this.#send.streamingMaxChars !== undefined;
    if (summaryInput !== null || resolveMaxChars) {
      void (async () => {
        const summary = summaryInput === null ? undefined : await this.#resolveSummary(summaryInput);
        if (this.#generation.get(streamId) !== gen || !this.#inflight.has(streamId)) return;
        const maxChars = resolveMaxChars
          ? await this.#send.streamingMaxChars!(streamId, record.connectionId)
          : this.#send.capabilities(record.connectionId).streamingMaxChars;
        if (this.#generation.get(streamId) !== gen || !this.#inflight.has(streamId)) return;
        // Summary and capability resolution cross an await: refresh visibility, then fence the actual send.
        const currentFacts = this.#visibility(streamId), held = this.#bodyBlocked(streamId, currentFacts);
        this.#facts.set(streamId, currentFacts);
        this.#sendClaim(record, claim, gen, created, now, false, null, currentFacts, held, maxChars, summary);
      })().catch(error => { void this.#deliver(streamId, claim, gen, Promise.reject(error), created ? "updated" : "created", false, record); });
      return;
    }
    this.#sendClaim(record, claim, gen, created, now, preview, content, facts, blocked, preview ? undefined : this.#send.capabilities(record.connectionId).streamingMaxChars);
  }

  #longReplyThreshold(conversationKind: "direct" | "group"): number {
    try {
      const custom = this.#longReplyThresholdChars?.(conversationKind);
      if (custom !== undefined && Number.isSafeInteger(custom) && custom >= 1) return custom;
    } catch { /* fall back to default threshold */ }
    return resolveLongReplyThreshold(conversationKind);
  }

  #monologueView(record: StreamRecordView, page: ReadPage): MonologueView {
    const sanitize = (text: string) => replyPathPolicy().sanitize(text);
    const sanitizedEvents = page.events.map(logged =>
      logged.event.kind === "body.commit"
        ? { ...logged, event: { ...logged.event, text: sanitize(logged.event.text) } }
        : logged,
    );
    const runEventLast = narrationFromRunEvents(sanitizedEvents, { requireAnswerForReplying: true }).at(-1);
    const replying = runEventLast?.kind === "lifecycle" && runEventLast.code === "replying";
    const eventView = monologueFromRunEvents(sanitizedEvents, { replying, limit: MONOLOGUE_WINDOW_LINES });

    if (this.#traceSteps !== undefined) {
      try {
        const steps = this.#traceSteps(record.streamId);
        if (steps !== null && steps !== undefined && steps.length > 0) {
          const traceView = monologueFromTrace(steps, { replying, limit: MONOLOGUE_WINDOW_LINES });
          if (traceView.active) {
            if (!traceView.hasModelThoughts && eventView.hasModelThoughts) return eventView;
            const lines = traceView.lines.map(sanitize).filter(line => line.trim() !== "");
            if (lines.length > 0) {
              return { lines, active: true, hasModelThoughts: traceView.hasModelThoughts };
            }
          }
        }
      } catch { /* fall back to run-events monologue */ }
    }
    return eventView;
  }

  #narrationView(record: StreamRecordView, page: ReadPage): NarrationView {
    if (this.#traceSteps !== undefined) {
      try {
        const steps = this.#traceSteps(record.streamId);
        if (steps !== null && steps !== undefined && steps.length > 0) {
          const traceInputs = narrationFromTrace(steps);
          const lastTrace = traceInputs.at(-1);
          if (lastTrace !== undefined && lastTrace.kind !== "lifecycle") {
            const runEventLast = narrationFromRunEvents(page.events, { requireAnswerForReplying: true }).at(-1);
            if (runEventLast?.kind === "lifecycle" && runEventLast.code === "replying") {
              traceInputs.push({ kind: "lifecycle", code: "replying" });
            }
          }
          const traceView = narrate(traceInputs);
          if (traceView.toolSteps > 0 || traceView.source === "model") {
            const sanitize = (text: string) => replyPathPolicy().sanitize(text);
            return {
              ...traceView,
              headline: sanitize(traceView.headline),
              recent: traceView.recent.map(sanitize),
            };
          }
        }
      } catch { /* fall back to run-events narration */ }
    }
    return narrate(narrationFromRunEvents(
      page.events.map(logged => logged.event.kind === "body.commit" ? { ...logged, event: { ...logged.event, text: replyPathPolicy().sanitize(logged.event.text) } } : logged),
      { requireAnswerForReplying: true },
    ));
  }

  /** A long terminal answer with a signed link earns a model digest; everything else keeps the mechanical head. */
  #summaryInput(record: StreamRecordView, facts: VisibilityFacts, blocked: boolean): { streamId: string; taskId: string; body: string } | null {
    if (this.#summarizeAnswer === undefined || record.targetKind === "robot") return null;
    if (!this.#committedAllowed(record, facts, blocked, true)) return null;
    const rawFinal = this.#cardFinalBody(record);
    if (rawFinal === null || rawFinal.trim() === "") return null;
    const final = replyPathPolicy().sanitize(rawFinal);
    const threshold = this.#longReplyThreshold(record.conversationKind);
    const artifactThreshold = Math.min(threshold, GROUP_CARD_KEY_ANSWER_CHARS);
    if (final.length <= artifactThreshold) return null;
    const taskId = this.#taskId?.(record.streamId) ?? record.intakeId;
    let linked = false;
    if (final.length > threshold) {
      try { linked = (this.#reportUrl?.(taskId) ?? null) !== null; } catch { linked = false; }
    }
    if (!linked) {
      try { linked = (this.#artifactLinks?.(record.streamId, rawFinal) ?? []).some(link => link.report === true); } catch { linked = false; }
    }
    if (!linked) return null;
    return { streamId: record.streamId, taskId, body: final };
  }

  async #resolveSummary(input: { streamId: string; taskId: string; body: string }): Promise<string | null> {
    const cached = this.#summaryCache.get(input.streamId);
    if (cached !== undefined && cached.body === input.body) return cached.summary;
    const pending = this.#summaryInflight.get(input.streamId);
    if (pending !== undefined) return pending;
    const task = (async () => {
      let summary: string | null = null;
      try { summary = await this.#summarizeAnswer!(input); } catch { summary = null; }
      if (summary !== null && summary.trim() !== "") {
        this.#summaryCache.set(input.streamId, { body: input.body, summary });
      } else {
        summary = null;
        const failures = (this.#summaryFailures.get(input.streamId) ?? 0) + 1;
        this.#summaryFailures.set(input.streamId, failures);
        // Two strikes: stop paying for a model that cannot summarize this answer.
        if (failures >= 2) this.#summaryCache.set(input.streamId, { body: input.body, summary: null });
      }
      this.#summaryInflight.delete(input.streamId);
      return summary;
    })();
    this.#summaryInflight.set(input.streamId, task);
    return task;
  }

  #sendClaim(record: StreamRecordView, claim: StreamClaimView, gen: number, created: boolean, now: number, preview: boolean,
    content: string | null, facts: VisibilityFacts, blocked: boolean, maxChars?: number, summary?: string | null): void {
    const streamId = record.streamId;
    const card = content === null ? this.#cardContent(record, claim, facts, blocked, maxChars, summary) : null;
    const text = content ?? card!.text;
    const inflight = this.#inflight.get(streamId);
    if (inflight && !preview && maxChars !== undefined && Number.isSafeInteger(maxChars) && maxChars > 1 && text.length > maxChars) {
      // A long snapshot uses serial bounded requests. Allow each chunk the
      // ordinary send budget, including a UTF-16 boundary losing one code unit.
      const baseTimeoutMs = created ? this.#updateTimeoutMs : this.#createTimeoutMs;
      inflight.timeoutMs = baseTimeoutMs * Math.ceil(text.length / (maxChars - 1));
    }
    const hasReply = card?.hasReply ?? false;
    if (preview) { this.#lastPreview.set(streamId, text); this.#lastUpdateAt.set(streamId, now); }
    if (!created) {
      const create = this.#scheduledSend(record, `${claim.version}:create`, false, () => this.#send.startStream({
        target: this.#target(record),
        streamId,
        templateId: "run-event-card",
        contentKey: "content",
        content: text,
        ...(card?.progress === undefined ? {} : { progress: card.progress }),
        title: preview ? PREVIEW_TITLE : card?.waitingForInput ? "等你回复" : "思考中",
        ...(card?.waitingForInput ? { waitingForInput: true } : {}),
        ...(card?.questionInteraction ? { questionInteraction: card.questionInteraction } : {}),
        feedbackEnabled: false,
      }));
      const finalizedCreate = claim.terminal ? create.then(async receipt => {
        if (this.#generation.get(streamId) !== gen) return receipt;
        return await this.#scheduledSend(record, `${claim.version}:final`, true, () => this.#send.updateStream({ connectionId: record.connectionId, streamId,
          operationId: stableOperationId(streamId, claim.version), contentKey: "content", content: text, ...(card?.progress === undefined ? {} : { progress: card.progress }), full: true, final: true, ...(card?.waitingForInput ? { waitingForInput: true } : {}),
          ...(card?.questionInteraction ? { questionInteraction: card.questionInteraction } : {}), ...(card?.generationMeta === undefined ? {} : { generationMeta: card.generationMeta }), error: !preview && this.#terminalError(record) })) ?? receipt;
      }) : create;
      void this.#deliver(streamId, claim, gen, finalizedCreate, "created", hasReply, record, card?.publicReply, card?.tail);
    } else {
      this.#lastUpdateAt.set(streamId, now);
      void this.#deliver(streamId, claim, gen, this.#scheduledSend(record, `${claim.version}:update`, claim.terminal, () => this.#send.updateStream({
        connectionId: record.connectionId,
        streamId,
        operationId: stableOperationId(streamId, claim.version),
        contentKey: "content",
        content: text,
        ...(card?.progress === undefined ? {} : { progress: card.progress }),
        full: true,
        final: claim.terminal,
        ...(card?.waitingForInput ? { waitingForInput: true } : {}),
        ...(card?.questionInteraction ? { questionInteraction: card.questionInteraction } : {}),
        ...(card?.generationMeta === undefined ? {} : { generationMeta: card.generationMeta }),
        error: !preview && claim.terminal && this.#terminalError(record),
      })), "updated", hasReply, record, card?.publicReply, card?.tail);
    }
  }

  /** `wait`: the run is still working quietly; `expired`: log retention pruned an abandoned non-terminal run; `silent`: it ended with the no-reply sentinel; `send`: show it (question, approval, any other end). */
  #scheduleHold(record: StreamRecordView, now: number): "wait" | "expired" | "silent" | "send" | "notify" {
    const page = this.#cardPage(record);
    const events = page.events;
    const terminal = events.findLast(e => e.event.kind === "terminal")?.event;
    if (terminal === undefined) {
      if (page.expired) {
        if (record.terminalVersion !== null) return "send";
        if (now - record.updatedAt >= this.#scheduleExpiredGraceMs) return "expired";
        return "wait";
      }
      return events.some(e => e.event.kind === "question" || (e.event.kind === "status" && e.event.code.startsWith("waiting_"))) ? "send" : "wait";
    }
    if (terminal.kind !== "terminal" || terminal.code !== "completed" || terminal.resultOutputId === undefined || events.some(e => e.event.kind === "question")) return "send";
    let body: string | null = null;
    try { body = this.#log.finalBody(record.intakeId); } catch { body = null; }
    // A scheduled occurrence is proactive work, so silence is allowed; the rule table says whether to send nothing, pace or send at once.
    const plan = planResult({ status: "completed", text: body, silenceAllowed: true, proactive: true });
    return plan?.action === "suppress" ? "silent" : plan?.pacing === "apply" ? "notify" : "send";
  }

  /**
   * Pacing of a clean, non-silent scheduled result (quiet hours, repeat of what was told, merge window). `wait` holds the stream
   * (durable: the ledger record and the run log persist, and a restart asks again); `end` means the occurrence is already recorded
   * as suppressed or merged and the stream closes without a send. The fence fails open: an unavailable policy delivers as before.
   */
  #pace(record: StreamRecordView, now: number): "send" | "wait" | "end" {
    const until = this.#paceUntil.get(record.streamId);
    if (until !== undefined && now < until) return "wait";
    let verdict: ReturnType<ReturnType<typeof scheduleStreamFence>["pace"]> | undefined;
    try {
      let body: string | null = null;
      try { body = this.#log.finalBody(record.intakeId); } catch { body = null; }
      verdict = this.#scheduleFence?.pace?.(record, body ?? "", now);
    } catch { verdict = undefined; }
    if (verdict === undefined || verdict.action === "deliver") { this.#paceUntil.delete(record.streamId); return "send"; }
    if (verdict.action === "wait") { this.#paceUntil.set(record.streamId, verdict.recheckAt); return "wait"; }
    this.#paceUntil.delete(record.streamId);
    return "end";
  }

  #endPaced(record: StreamRecordView): void {
    if (record.terminalVersion === null) return;
    const claim = this.#ledger.claimStreamSend(OWNER, record.streamId);
    if (claim === null) return;
    this.#ledger.settleStreamSend(OWNER, record.streamId, claim.version, { status: "created" });
    if (claim.terminal) this.#markTerminal(record.streamId, claim.version);
    this.#trace({ kind: "channel.schedule_paced", title: "定时任务结果已按节奏策略处理，未单独发送", detail: { stream_id: record.streamId }, level: "info" });
  }

  /** Records `silent` through the fence, then closes the stream without sending. A rejected binding closes a terminal stream so it stops polling. */
  #endSilently(record: StreamRecordView): void {
    if (record.terminalVersion === null) return;
    if (this.#scheduleFence?.silent(record) !== true) {
      if (!this.#scheduleFence?.allowed(record)) this.#endDisallowedSchedule(record);
      return;
    }
    const claim = this.#ledger.claimStreamSend(OWNER, record.streamId);
    if (claim === null) return;
    this.#ledger.settleStreamSend(OWNER, record.streamId, claim.version, { status: "created" });
    if (claim.terminal) this.#markTerminal(record.streamId, claim.version);
    this.#known.delete(record.streamId);
    this.#trace({ kind: "channel.schedule_silent", title: "定时任务无需通知，未发送消息", detail: { stream_id: record.streamId }, level: "info" });
  }

  /** Settles an abandoned non-terminal scheduled stream whose run log expired so it leaves `pendingStreamIds()` permanently. */
  #endExpiredSchedule(record: StreamRecordView): void {
    if (record.inflightOwner !== null) return;
    if (record.ackedVersion >= record.targetVersion && record.fallbackState !== "required") {
      this.#known.delete(record.streamId);
      return;
    }
    const claim = this.#ledger.claimStreamSend(OWNER, record.streamId);
    if (claim === null) return;
    try {
      this.#ledger.settleStreamSend(OWNER, record.streamId, claim.version, { status: "failed", errorCode: "schedule_log_expired" });
      this.#known.delete(record.streamId);
      this.#trace({ kind: "channel.schedule_expired", title: "定时任务流式记录已过期，停止重试", detail: { stream_id: record.streamId }, level: "warn" });
    } catch { /* a missed settle is retried on the next tick */ }
  }

  /** Settles a terminal (or abandoned expired) scheduled stream that the fence permanently disallowed so it leaves `pendingStreamIds()` instead of re-reading logs on every tick. */
  #endDisallowedSchedule(record: StreamRecordView, now = this.#now()): void {
    if (record.inflightOwner !== null) return;
    if (record.terminalVersion === null && !(this.#cardPage(record).expired && now - record.updatedAt >= this.#scheduleExpiredGraceMs)) return;
    const targetVersion = record.terminalVersion ?? record.targetVersion;
    if (record.ackedVersion >= targetVersion && record.fallbackState !== "required") {
      this.#known.delete(record.streamId);
      return;
    }
    const claim = this.#ledger.claimStreamSend(OWNER, record.streamId);
    if (claim === null) return;
    try {
      this.#ledger.settleStreamSend(OWNER, record.streamId, claim.version, { status: "failed", errorCode: "schedule_delivery_stopped" });
      this.#known.delete(record.streamId);
    } catch { /* a missed settle is retried on the next tick */ }
  }

  #scheduledSend<T>(record: StreamRecordView, key: string, terminal: boolean, send: () => Promise<T>): Promise<T> {
    const fence = this.#scheduleFence;
    if (!fence?.matches(record)) return send();
    const sendKey = `${record.streamId}:${key}`;
    return (async () => {
      if (!fence.before(record, sendKey)) throw new Error("schedule_delivery_stopped");
      try {
        const receipt = await send();
        // A question ends a card segment, but the occurrence is delivered only when the task itself ends.
        const taskEnded = terminal && this.#cardPage(record).events.some(e => e.event.kind === "terminal");
        fence.sent(record, sendKey, taskEnded);
        return receipt;
      } catch (error) { fence.failed(record, channelDeliveryCode(error) ?? "send_rejected"); throw error; }
    })();
  }

  async #deliver(
    streamId: string,
    claim: StreamClaimView,
    gen: number,
    call: Promise<SendReceipt | void>,
    status: "created" | "updated",
    hasReply: boolean,
    record: StreamRecordView,
    publicReply?: string,
    tail?: readonly string[],
  ): Promise<void> {
    try {
      const receipt = await call;
      if (this.#generation.get(streamId) !== gen) return;
      const receiptId = typeof receipt === "object" && receipt !== null ? receipt.providerMessageId : undefined;
      this.#ledger.settleStreamSend(OWNER, streamId, claim.version, {
        status,
        ...(publicReply === undefined ? {} : { publicReply }),
        ...(claim.terminal && tail !== undefined && tail.length > 0 ? { tail } : {}),
        ...(receiptId === undefined ? {} : { receipt: receiptId }),
      });
      this.#inflight.delete(streamId);
      this.#retries.delete(streamId);
      if (status === "created") this.#created.add(streamId);
      if (hasReply) this.#notifyReplyStarted(record);
      if (claim.terminal) this.#markTerminal(streamId, claim.version);
      if (claim.terminal) void this.#sendAnswerMessages(streamId);
    } catch (error) {
      if (this.#generation.get(streamId) !== gen) return;
      const code = channelDeliveryCode(error);
      this.#trace({ kind: "channel.stream_send_failed", title: "任务卡片投递失败", detail: { stream_id: streamId, error_code: code ?? "send_rejected" }, level: "error" });
      this.#inflight.delete(streamId);
      // The send left the process and no definite answer came back: the card (or its final content) may be there. Recorded
      // for the terminal version only; nothing about what is sent or when changes.
      const unknown = isUnknownOutcomeSendError(error) ? { sendUnknown: true } : {};
      if (this.#scheduleFence?.matches(record)) {
        this.#scheduleFence.failed(record, code ?? "send_rejected");
        this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "failed", errorCode: "send_rejected", ...unknown });
        return;
      }
      if (code === undefined) {
        const retries = (this.#retries.get(streamId) ?? 0) + 1;
        this.#retries.set(streamId, retries);
        if (retries >= 8) {
          // The give-up path settles nothing itself (the fallback releases the claim); the doubt is written first, only when there is one.
          if (unknown.sendUnknown === true) { try { this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "retry", sendUnknown: true }); } catch { /* the quarantine path below handles the claim as before */ } }
          this.#quarantine(streamId, claim);
          return;
        }
        try { this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "retry", ...unknown }); }
        catch (settleError) { this.#trace({ kind: "channel.stream_settle_failed", title: "流式投递回写失败", detail: { stream_id: streamId, error: settleError instanceof Error ? settleError.name : "error" }, level: "error" }); }
        return;
      }
      try { this.#ledger.settleStreamSend(OWNER, streamId, claim.version, { status: "failed", errorCode: code, ...unknown }); }
      catch { /* the claim stays until releaseStreamClaims on the next start */ }
      this.#quarantine(streamId, claim);
    }
  }

  #quarantine(streamId: string, claim: StreamClaimView): void {
    this.#ledger.requireStreamFallback?.(streamId);
    this.#quarantined.add(streamId);
    this.#degrade(streamId);
    if (claim.terminal) void this.#sendFallback(streamId, claim.version);
  }

  async #sendFallback(streamId: string, version: number): Promise<void> {
    if (this.#fallbackInflight.has(streamId) || this.#fallbackSent.has(streamId) || this.#fallbackFailed.has(streamId)) return;
    const record = this.#ledger.streamRecord(streamId);
    if (record === null || record.terminalVersion === null || record.terminalVersion !== version || record.fallbackState === "sent" || record.fallbackState === "failed") return;
    if (this.#scheduleFence?.matches(record)) {
      this.#scheduleFence.failed(record, "card_unavailable");
      this.#endDisallowedSchedule(record);
      return;
    }
    this.#fallbackInflight.add(streamId);
    try {
      // A previous send or receipt write can have failed before releasing its claim.
      if (record.inflightOwner === OWNER) this.#ledger.settleStreamSend(OWNER, streamId, version, { status: "retry" });
      const claim = this.#ledger.claimStreamSend(OWNER, streamId);
      if (claim === null) return;
      const cachedReceipt = this.#fallbackReceipts.get(streamId);
      const outcome: FallbackOutcome = cachedReceipt !== undefined
        ? { status: "sent", receipt: cachedReceipt }
        : await this.#fallback(streamId);
      if (outcome.status === "sent") {
        this.#fallbackAttempts.delete(streamId);
        this.#fallbackNextAttemptAt.delete(streamId);
        this.#fallbackReceipts.set(streamId, outcome.receipt);
        this.#ledger.settleStreamSend(OWNER, streamId, version, { status: "finalized", receipt: outcome.receipt.providerMessageId, ...(outcome.receipt.publicReply === undefined ? {} : { publicReply: outcome.receipt.publicReply }) });
        this.#fallbackSent.add(streamId);
        this.#notifyReplyStarted(record);
        this.#fallbackReceipts.delete(streamId);
        this.#known.delete(streamId);
        return;
      }
      if (outcome.status === "wait") {
        this.#fallbackNextAttemptAt.set(streamId, this.#now() + 1_000);
        this.#ledger.settleStreamSend(OWNER, streamId, version, { status: "retry" });
        return;
      }
      if (outcome.status === "retry" && outcome.chunkManaged === true) {
        this.#fallbackNextAttemptAt.set(streamId, outcome.nextAttemptAt ?? (this.#now() + FALLBACK_BACKOFF_MS[0]!));
        this.#ledger.settleStreamSend(OWNER, streamId, version, { status: "retry" });
        return;
      }
      const attempts = (this.#fallbackAttempts.get(streamId) ?? 0) + 1;
      const exhausted = outcome.status === "failed" || attempts >= FALLBACK_MAX_ATTEMPTS;
      if (exhausted) {
        this.#fallbackAttempts.delete(streamId);
        this.#fallbackNextAttemptAt.delete(streamId);
        this.#fallbackFailed.add(streamId);
        try { this.#ledger.abandonStreamTail?.(streamId, "fallback", outcome.errorCode); } catch { /* best effort */ }
        this.#ledger.settleStreamSend(OWNER, streamId, version, { status: "failed", errorCode: outcome.errorCode, ...(outcome.outcomeUnknown ? { sendUnknown: true } : {}) });
        this.#known.delete(streamId);
        return;
      }
      this.#fallbackAttempts.set(streamId, attempts);
      const delay = FALLBACK_BACKOFF_MS[Math.min(attempts, FALLBACK_BACKOFF_MS.length) - 1]!;
      this.#fallbackNextAttemptAt.set(streamId, outcome.nextAttemptAt ?? (this.#now() + delay));
      this.#ledger.settleStreamSend(OWNER, streamId, version, { status: "retry", ...(outcome.outcomeUnknown ? { sendUnknown: true } : {}) });
    } catch {
      this.#trace({ kind: "channel.stream_settle_failed", title: "成品回退投递回写失败", detail: { stream_id: streamId, error_code: "send_rejected" }, level: "error" });
      if (!this.#fallbackReceipts.has(streamId)) {
        const attempts = (this.#fallbackAttempts.get(streamId) ?? 0) + 1;
        this.#fallbackAttempts.set(streamId, attempts);
        const delay = FALLBACK_BACKOFF_MS[Math.min(attempts, FALLBACK_BACKOFF_MS.length) - 1]!;
        this.#fallbackNextAttemptAt.set(streamId, this.#now() + delay);
      }
    } finally { this.#fallbackInflight.delete(streamId); }
  }

  async #staleTimeout(streamId: string, inflight: InflightSend, record: StreamRecordView): Promise<void> {
    if (this.#scheduleFence?.matches(record)) {
      this.#scheduleFence.failed(record, "send_timeout");
      this.#generation.set(streamId, (this.#generation.get(streamId) ?? 0) + 1);
      this.#inflight.delete(streamId);
      this.#ledger.settleStreamSend(OWNER, streamId, inflight.version, { status: "failed", errorCode: "send_rejected", sendUnknown: true });
      return;
    }
    this.#trace({ kind: "channel.stream_timeout", title: "任务卡片投递超时", detail: { stream_id: streamId, error_code: "send_timeout" }, level: "warn" });
    // A preview update replaces the whole text, so a late one is harmless: retry without asking the channel.
    const isolatesStaleUpdates = this.#isPreview(record) || this.#send.capabilities(record.connectionId).isolatesStaleUpdates;
    this.#generation.set(streamId, (this.#generation.get(streamId) ?? 0) + 1);
    this.#inflight.delete(streamId);
    if (isolatesStaleUpdates) {
      try { this.#ledger.settleStreamSend(OWNER, streamId, inflight.version, { status: "retry", sendUnknown: true }); }
      catch { /* the next start releases a claim that this settle missed */ }
      return;
    }
    try { this.#ledger.settleStreamSend(OWNER, streamId, inflight.version, { status: "failed", errorCode: "send_rejected", sendUnknown: true }); }
    catch { /* same as a missed settle: releaseStreamClaims retries it */ }
    this.#quarantine(streamId, { streamId, version: record.terminalVersion ?? inflight.version, mode: record.mode, degraded: true, terminal: record.terminalVersion !== null });
  }

  #historyLink(record: StreamRecordView): string {
    const url = this.#taskUrl?.(record.streamId) ?? `${this.#consoleUrl}#tasks/${encodeURIComponent(record.intakeId)}`;
    // A relative link works in Console but cannot be opened from a channel card.
    if (!/^https?:\/\//u.test(url)) return "\n\n查看完整执行过程：请打开 Console「我的任务」。";
    return `\n\n[查看完整执行过程](${url})`;
  }

  /** Deliver the card's tail as plain messages from the ledger: in order, one at a time, resuming at the first chunk not yet sent. */
  async #sendAnswerMessages(streamId: string): Promise<void> {
    if (this.#tailInflight.has(streamId)) return;
    const ledger = this.#ledger;
    if (ledger.claimStreamTailChunk === undefined || ledger.settleStreamTailChunk === undefined || ledger.abandonStreamTail === undefined) return;
    this.#tailInflight.add(streamId);
    try {
      for (;;) {
        const record = ledger.streamRecord(streamId);
        if (record === null) return;
        const sendPlain = this.#send.sendPlain;
        const probe = ledger.streamTailState?.(streamId, "tail") ?? null;
        if (probe === null || probe.open === 0) { this.#tailSettled.add(streamId); return; }
        if (sendPlain === undefined) {
          ledger.abandonStreamTail(streamId, "tail", "channel_unsupported");
          this.#trace({ kind: "channel.answer_messages_unavailable", title: "通道不支持长答案后续消息", detail: { stream_id: streamId }, level: "warn" });
          this.#tailSettled.add(streamId);
          return;
        }
        // Each provider call can outlive the permissions used to build the card; check right before the claim and send.
        try {
          const facts = this.#visibility(streamId);
          if (!this.#committedAllowed(record, facts, this.#bodyBlocked(streamId, facts), true)) {
            ledger.abandonStreamTail(streamId, "tail", "visibility_denied");
            this.#trace({ kind: "channel.answer_messages_visibility_denied", title: "长答案后续消息不再可见，已停止", detail: { stream_id: streamId }, level: "warn" });
            this.#tailSettled.add(streamId);
            return;
          }
        } catch {
          ledger.abandonStreamTail(streamId, "tail", "visibility_check_failed");
          this.#trace({ kind: "channel.answer_messages_visibility_failed", title: "长答案后续消息可见性复核失败，按受限处理", detail: { stream_id: streamId }, level: "warn" });
          this.#tailSettled.add(streamId);
          return;
        }
        const now = this.#now();
        const claimed = ledger.claimStreamTailChunk(OWNER, streamId, "tail", now);
        if (claimed.status === "done") { this.#tailSettled.add(streamId); return; }
        if (claimed.status === "wait") return;
        const prefix = claimed.total === 1 ? "（接上文）\n\n" : `（接上文 ${claimed.idx + 1}/${claimed.total}）\n\n`;
        try {
          const receipt = await sendPlain.call(this.#send, streamId, this.#target(record), prefix + claimed.text);
          ledger.settleStreamTailChunk(OWNER, streamId, "tail", claimed.idx, claimed.attempts, { status: "sent", ...(typeof receipt === "object" && receipt !== null ? { receipt: receipt.providerMessageId } : {}) });
        } catch (error) {
          const errorCode = channelDeliveryCode(error) ?? "send_rejected";
          this.#trace({ kind: "channel.answer_message_failed", title: "长答案后续消息投递失败", detail: { stream_id: streamId, index: claimed.idx, attempt: claimed.attempts, error_code: errorCode }, level: "warn" });
          try {
            const unknown = isUnknownOutcomeSendError(error) ? { outcomeUnknown: true } : {};
            if (!isRetryableSendError(error) || claimed.attempts >= TAIL_MAX_ATTEMPTS) {
              ledger.settleStreamTailChunk(OWNER, streamId, "tail", claimed.idx, claimed.attempts, { status: "failed", errorCode, ...unknown });
              this.#trace({ kind: "channel.answer_messages_failed", title: "长答案后续消息放弃投递", detail: { stream_id: streamId, from_index: claimed.idx, error_code: errorCode }, level: "error" });
              this.#tailSettled.add(streamId);
            } else {
              const delay = TAIL_BACKOFF_MS[Math.min(claimed.attempts, TAIL_BACKOFF_MS.length) - 1]!;
              ledger.settleStreamTailChunk(OWNER, streamId, "tail", claimed.idx, claimed.attempts, { status: "retry", errorCode, nextAttemptAt: now + delay, ...unknown });
            }
          } catch { /* a missed settle leaves the chunk 'sending'; the next start releases and resends it */ }
          return;
        }
        // A settle that fails here leaves the chunk 'sending' and is resent after the next start: a duplicate, never a hole.
        this.#trace({ kind: "channel.answer_message_sent", title: "长答案后续消息已投递", detail: { stream_id: streamId, index: claimed.idx, count: claimed.total }, level: "info" });
      }
    } catch (error) {
      this.#trace({ kind: "channel.answer_messages_failed", title: "长答案后续消息这一轮失败", detail: { stream_id: streamId, error: error instanceof Error ? error.name : "error" }, level: "error" });
    } finally { this.#tailInflight.delete(streamId); }
  }

  async #fallback(streamId: string): Promise<FallbackOutcome> {
    const record = this.#ledger.streamRecord(streamId);
    if (record === null) return { status: "failed", errorCode: "stream_missing" };
    // A preview has no finalized copy: the answer reaches the conversation as its own delivery, so there is nothing to fall back to.
    if (this.#isPreview(record)) return { status: "sent", receipt: { providerMessageId: `${streamId}:preview`, mode: "proactive" } };
    let bodyAllowed = false;
    let questionAllowed = false;
    const page = this.#cardPage(record);
    const question = record.conversationKind === "group" && page.events.some(e => e.event.kind === "terminal") ? undefined : page.events.find(e => e.event.kind === "question")?.event;
    try {
      const facts = this.#visibility(streamId);
      questionAllowed = !this.#bodyBlocked(streamId, facts) && question?.kind === "question" && eventAudience(question, facts) !== null;
      bodyAllowed = this.#committedAllowed(record, facts, this.#bodyBlocked(streamId, facts), record.terminalVersion !== null);
    } catch {
      this.#trace({
        kind: "channel.stream_fallback_visibility_failed",
        title: "流式回退可见性复核失败，按受限处理",
        detail: { stream_id: streamId },
        level: "warn",
      });
    }
    const finalBody = this.#cardFinalBody(record);
    const safeFinalBody = record.conversationKind === "group" && finalBody !== null ? cardSafeMarkdown(finalBody) : finalBody;
    const summaryLead = this.#fallbackSummaryLead(record, finalBody, bodyAllowed);
    const body = [bodyAllowed ? (safeFinalBody === null ? null : summaryLead + safeFinalBody) : record.conversationKind === "group" && finalBody?.trim() ? "结果仅向发起人提供，请查看私聊或控制台。" : null, questionAllowed && question?.kind === "question" ? question.text : null].filter(Boolean).join("\n");
    const completed = this.#terminalCode(record) === "completed";
    const fallbackBody = body === null || body.trim() === ""
      ? record.conversationKind === "group" && record.terminalVersion !== null ? "请在 Console 查看执行轨迹。" : PROGRESS_UNAVAILABLE_TEXT
      : body;
    const quote = this.#questionQuote(record);
    const history = record.conversationKind === "group" && record.terminalVersion !== null ? this.#historyLink(record) : "";
    const inner = completed ? fallbackBody : `${this.#terminalText(record)}\n${fallbackBody}`;
    const clean = replyPathPolicy().sanitize(`${quote === "" ? "" : `${quote}\n\n`}${inner}`) + history;
    const text = clean;
    // The finalized card carries the in-card @ chip after the quote; the plain-message
    // fallback and publicReply stay quote-only (the sample-message API cannot render a chip).
    const mention = this.#mention(record);
    const finalizedText = mention.lead === "" ? clean
      : replyPathPolicy().sanitize(`${quote === "" ? "" : `${quote}\n\n`}${mention.lead} ${stripLeadingMentionAddress(inner, mention.name)}`) + history;
    const publicReply = record.conversationKind === "group" && bodyAllowed && finalBody?.trim() && page.events.some(e => e.event.kind === "terminal" && e.event.code === "completed") ? { publicReply: clean } : {};
    // The card already exists and can no longer be updated. A finalized card
    // here would be a second card for the same task; deliver plain messages
    // instead and keep the original card as the task's only card.
    const cardExists = record.createState === "created" || this.#created.has(streamId);
    if (cardExists && this.#send.sendPlain !== undefined && text.trim() !== "") {
      try {
        const chunks = splitAnswerMessages(text, ANSWER_MESSAGE_CHARS);
        const ledger = this.#ledger;
        if (ledger.syncStreamTail === undefined || ledger.claimStreamTailChunk === undefined || ledger.settleStreamTailChunk === undefined || ledger.streamTailState === undefined) {
          // A ledger without durable chunks cannot say what was accepted; keep the old whole-answer behaviour.
          let providerMessageId = `${streamId}:plain`;
          for (let index = 0; index < chunks.length; index += 1) {
            const prefix = chunks.length === 1 ? "（完整回答）\n\n" : `（完整回答 ${index + 1}/${chunks.length}）\n\n`;
            const receipt = await this.#send.sendPlain(streamId, this.#target(record), prefix + chunks[index]!);
            if (index === 0 && typeof receipt === "object" && receipt !== null) providerMessageId = receipt.providerMessageId;
          }
          void this.#settleAbandonedCard(record);
          return { status: "sent", receipt: { providerMessageId, mode: "proactive", ...publicReply } };
        }
        // Chunks the channel already accepted stay accepted: a retry continues after them instead of sending them again.
        ledger.syncStreamTail(streamId, "fallback", chunks);
        const existingTail = ledger.streamTailState(streamId, "fallback");
        if (existingTail !== null && existingTail.failed > 0) {
          return { status: "failed", errorCode: "tail_failed" };
        }
        for (;;) {
          const now = this.#now();
          const claimed = ledger.claimStreamTailChunk(OWNER, streamId, "fallback", now);
          if (claimed.status === "done") break;
          if (claimed.status === "wait") return { status: "wait" };
          const prefix = claimed.total === 1 ? "（完整回答）\n\n" : `（完整回答 ${claimed.idx + 1}/${claimed.total}）\n\n`;
          try {
            const receipt = await this.#send.sendPlain(streamId, this.#target(record), prefix + claimed.text);
            ledger.settleStreamTailChunk(OWNER, streamId, "fallback", claimed.idx, claimed.attempts, { status: "sent", ...(typeof receipt === "object" && receipt !== null ? { receipt: receipt.providerMessageId } : {}) });
          } catch (error) {
            const errorCode = channelDeliveryCode(error) ?? "send_rejected";
            const outcomeUnknown = isUnknownOutcomeSendError(error);
            const permanent = !isRetryableSendError(error) || claimed.attempts >= FALLBACK_MAX_ATTEMPTS;
            this.#trace({
              kind: "channel.stream_fallback_failed",
              title: permanent ? "流式通道回退消息放弃投递" : "流式通道回退消息失败",
              detail: { stream_id: streamId, index: claimed.idx, attempt: claimed.attempts, error_code: errorCode, ...(permanent ? { abandoned: true } : {}) },
              level: "error",
            });
            if (permanent) {
              try { ledger.settleStreamTailChunk(OWNER, streamId, "fallback", claimed.idx, claimed.attempts, { status: "failed", errorCode, ...(outcomeUnknown ? { outcomeUnknown: true } : {}) }); } catch { /* released on the next start */ }
              return { status: "failed", errorCode };
            }
            const delay = FALLBACK_BACKOFF_MS[Math.min(claimed.attempts, FALLBACK_BACKOFF_MS.length) - 1]!;
            const nextAttemptAt = now + delay;
            try { ledger.settleStreamTailChunk(OWNER, streamId, "fallback", claimed.idx, claimed.attempts, { status: "retry", errorCode, nextAttemptAt, ...(outcomeUnknown ? { outcomeUnknown: true } : {}) }); } catch { /* released on the next start */ }
            return { status: "retry", errorCode, nextAttemptAt, chunkManaged: true };
          }
        }
        const finalTail = ledger.streamTailState(streamId, "fallback");
        if (finalTail !== null && finalTail.failed > 0) {
          return { status: "failed", errorCode: "tail_failed" };
        }
        void this.#settleAbandonedCard(record);
        return { status: "sent", receipt: { providerMessageId: finalTail?.firstReceipt ?? `${streamId}:plain`, mode: "proactive", ...publicReply } };
      } catch (error) {
        const errorCode = channelDeliveryCode(error) ?? "unknown";
        const retryable = isRetryableSendError(error);
        const outcomeUnknown = isUnknownOutcomeSendError(error);
        this.#trace({
          kind: "channel.stream_fallback_failed",
          title: retryable ? "流式通道回退消息失败" : "流式通道回退消息被永久拒绝",
          detail: { stream_id: streamId, error_code: errorCode, ...(!retryable ? { abandoned: true } : {}) },
          level: "error",
        });
        return retryable
          ? { status: "retry", errorCode, ...(outcomeUnknown ? { outcomeUnknown: true } : {}) }
          : { status: "failed", errorCode };
      }
    }
    try {
      const receipt = await this.#send.sendFinalized({
        target: this.#target(record),
        idempotencyKey: `${streamId}:finalized`,
        replyToMessageId: record.intakeId,
        presentation: { kind: "text", text: finalizedText, format: "markdown", title: "" },
      });
      if (cardExists) void this.#settleAbandonedCard(record);
      return { status: "sent", receipt: { ...receipt, ...publicReply } };
    } catch (error) {
      const errorCode = channelDeliveryCode(error) ?? "unknown";
      const retryable = isRetryableSendError(error);
      const outcomeUnknown = isUnknownOutcomeSendError(error);
      this.#trace({
        kind: "channel.stream_fallback_failed",
        title: retryable ? "流式通道回退成品消息失败" : "流式通道回退成品消息被永久拒绝",
        detail: { stream_id: streamId, error_code: errorCode, ...(!retryable ? { abandoned: true } : {}) },
        level: "error",
      });
      return retryable
        ? { status: "retry", errorCode, ...(outcomeUnknown ? { outcomeUnknown: true } : {}) }
        : { status: "failed", errorCode };
    }
  }

  /** The quarantined card keeps its spinning placeholder while the answer arrives as messages.
   * One best-effort short finalize stops the spinner; the send that failed may have failed on
   * length or a single timeout, so a small terminal body can still land. Callers must not await
   * it: updates are exactly what quarantine saw fail or hang, and the fallback's acknowledgement
   * cannot wait on one. Failure only traces. */
  async #settleAbandonedCard(record: StreamRecordView): Promise<void> {
    try {
      const quote = this.#questionQuote(record);
      await this.#send.updateStream({
        connectionId: record.connectionId,
        streamId: record.streamId,
        operationId: `${stableOperationId(record.streamId, record.terminalVersion ?? record.targetVersion)}:abandoned`,
        contentKey: "content",
        content: replyPathPolicy().sanitize(`${quote === "" ? "" : `${quote}\n\n`}${this.#terminalText(record)}\n\n本轮回复已改为消息送达。`),
        full: true,
        final: true,
        error: this.#terminalError(record),
      });
    } catch (error) {
      this.#trace({ kind: "channel.stream_abandoned_finalize_failed", title: "遗弃卡片终结更新失败", detail: { stream_id: record.streamId, error_code: channelDeliveryCode(error) ?? "send_rejected" }, level: "warn" });
    }
  }

  /** The fallback stays lossless; a digest already computed for the card only leads the full text, never replaces it. */
  #fallbackSummaryLead(record: StreamRecordView, finalBody: string | null, bodyAllowed: boolean): string {
    if (!bodyAllowed || finalBody === null) return "";
    const cached = this.#summaryCache.get(record.streamId);
    if (cached === undefined || cached.summary === null) return "";
    const threshold = this.#longReplyThreshold(record.conversationKind);
    if (finalBody.length <= Math.min(threshold, GROUP_CARD_KEY_ANSWER_CHARS)) return "";
    const taskId = this.#taskId?.(record.streamId) ?? record.intakeId;
    let report: string | null = null;
    try { report = this.#reportUrl?.(taskId) ?? null; } catch { report = null; }
    const link = report === null ? "" : `\n\n**[打开完整报告](${report})**`;
    return `【要点】${replyPathPolicy().sanitize(cached.summary)}${link}\n\n`;
  }

  #markTerminal(streamId: string, version: number): void {
    this.#lastPreview.delete(streamId);
    try {
      this.#ledger.markStreamTerminal(streamId, version);
    } catch { /* the terminal barrier is idempotent per version */ }
  }

  #degrade(streamId: string): void {
    try {
      this.#ledger.setStreamDegraded(streamId, true);
    } catch { /* the degraded flag is best effort */ }
  }

  #trace(step: StreamTraceStep): void {
    const trace = this.#tracePort;
    if (trace === undefined) return;
    try {
      trace(step);
    } catch { /* the trace is best effort */ }
  }

  #target(record: StreamRecordView): MessageTarget {
    const intake = record.conversationKind === "group" ? this.#ledger.getIntake?.(record.intakeId) : null;
    // A group card addresses the intake's own sender (the asker): the group record carries no
    // recipient and its host account is the task host, not the asker. A direct card keeps the
    // retarget gate so a redirected recipient never inherits someone else's display name.
    const groupSender = intake?.provider === "dingtalk" ? intake.sender : null;
    const senderId = groupSender?.subjectId ?? record.recipient?.subjectId ?? record.hostAccountId;
    const mount = record.conversationKind === "group" ? this.#topicMountId?.(record.intakeId) : null;
    return {
      connectionId: record.connectionId,
      conversationId: record.conversationId,
      inboundTransportEventId: record.intakeId,
      conversationKind: record.conversationKind,
      senderId,
      ...(groupSender ? { senderDisplayName: groupSender.displayName } : intake && intake.sender.subjectId === senderId ? { senderDisplayName: intake.sender.displayName } : {}),
      ...(mount == null ? {} : { openRepliedMsgId: mount }),
      replyToMessageId: null,
    };
  }

  #questionQuote(record: StreamRecordView): string {
    if (record.conversationKind !== "group") return "";
    const intake = this.#ledger.getIntake?.(record.intakeId);
    if (intake?.provider !== "dingtalk") return "";
    // The intake body is cleared once claimed; the durable inbox event is the question's source at terminal render.
    const question = this.#inboxQuestion?.(record.intakeId) ?? this.#ledger.intakeBody?.(record.intakeId) ?? "";
    return questionQuoteLine(intake.sender.displayName, question);
  }

  // The in-card @ chip names the intake's own sender (the asker), mirroring #target.
  #mention(record: StreamRecordView): { lead: string; name: string } {
    if (record.conversationKind !== "group") return { lead: "", name: "" };
    const intake = this.#ledger.getIntake?.(record.intakeId);
    if (intake?.provider !== "dingtalk") return { lead: "", name: "" };
    return { lead: mentionAnchorLine(intake.sender.subjectId, intake.sender.displayName), name: intake.sender.displayName };
  }

  #tailPage(taskId: string): ReadPage {
    return this.#log.readPage(taskId, 0, Number.MAX_SAFE_INTEGER);
  }

  #notifyReplyStarted(record: StreamRecordView): void {
    if (this.#replyStarted === undefined || this.#isPreview(record)) return;
    const start = cardStartSeq(record.intakeId, record.streamId);
    try {
      void this.#replyStarted(record, { questionReadSeq: start }).catch(() => {
        this.#trace({ kind: "channel.reaction_removal_failed", title: "收到表情撤销失败", detail: { stream_id: record.streamId }, level: "warn" });
      });
    } catch { /* Reaction cleanup must never retry a successfully delivered answer. */ }
  }

  #cardPage(record: StreamRecordView): ReadPage {
    return this.#isPreview(record) || record.conversationKind === "group" || this.#ledger.loopStreamState?.(record.streamId) ? this.#tailPage(record.intakeId)
      : cardPage(this.#tailPage(record.intakeId), record.intakeId, record.streamId);
  }

  #cardFinalBody(record: StreamRecordView): string | null {
    // A scheduled result that took other results into one combined message (pacing) shows that text instead of its own.
    if (this.#scheduleFence?.matches(record)) { const combined = this.#scheduleFence.combinedBody?.(record); if (combined !== null && combined !== undefined) return combined; }
    if (record.conversationKind === "group") {
      const terminal = this.#cardPage(record).events.findLast(e => e.event.kind === "terminal")?.event;
      return terminal?.kind === "terminal" && terminal.resultOutputId !== undefined ? this.#log.finalBody(record.intakeId) : null;
    }
    const page = this.#cardPage(record);
    const terminal = page.events.findLast(e => e.event.kind === "terminal")?.event;
    if (terminal?.kind === "terminal" && terminal.resultOutputId !== undefined) {
      const result = page.events.findLast(e => e.event.kind === "body.commit" && e.event.outputId === terminal.resultOutputId)?.event;
      if (result?.kind === "body.commit" && result.purpose === "progress") return null;
    }
    if (terminal?.kind === "terminal" && terminal.resultOutputId === undefined && terminal.code !== "completed") {
      // Interrupted drafts are presentation-only; they never become accepted
      // results in the durable log. Progress must not masquerade as an answer.
      return this.#directDraft(page, true) ?? (page.events.flatMap(e => e.event.kind === "body.commit" && e.event.purpose !== "progress" ? [e.event.text] : []).join("\n") || null);
    }
    const question = page.events.some(e => e.event.kind === "question");
    if (!question && cardStartSeq(record.intakeId, record.streamId) === 0) return this.#log.finalBody(record.intakeId);
    if (question) return page.events.flatMap(e => e.event.kind === "body.commit" ? [e.event.text] : []).join("\n") || null;
    const final = page.events.findLast(e => e.event.kind === "body.commit")?.event;
    return final?.kind === "body.commit" ? final.text : null;
  }

  /** A bounded card's provisional reply, reconstructed across pump restarts. */
  #directDraft(page: ReadPage, terminal: boolean): string | null {
    let current: { outputId: string; text: string } | null = null;
    let retained: { outputId: string; text: string } | null = null;
    let checking = false;
    for (const { event } of page.events) {
      if (event.kind === "body.start") {
        if (current?.text.trim()) retained = current;
        current = { outputId: event.outputId, text: "" };
      } else if (event.kind === "body.delta") {
        if (current === null || current.outputId !== event.outputId) current = { outputId: event.outputId, text: "" };
        current.text += event.delta;
      } else if (event.kind === "body.commit") {
        if (event.purpose === "progress" && event.outputId.startsWith("host-progress:")) continue;
        if (event.purpose !== "progress") { retained = null; checking = false; }
        else if (retained?.outputId === event.outputId) retained = null;
        if (current?.outputId === event.outputId) current = null;
      } else if (event.kind === "body.reset") {
        if (event.reasonCode === "completion_rejected") {
          if (current?.outputId === event.outputId && current.text.trim()) retained = current;
          checking = true;
        } else if (!["tool_turn", "empty_output", "empty_delivery"].includes(event.reasonCode) || current?.text.trim()) {
          // Unknown, safety, permission and evidence rejections must clear all
          // provisional text, including a draft retained from an earlier turn.
          retained = null;
          checking = false;
        }
        current = null;
      } else if (event.kind === "question") {
        current = null; retained = null; checking = false;
      }
    }
    const draft = current?.text.trim() ? current : retained;
    if (draft === null) return null;
    return terminal ? `以下为未完成的部分回复，尚未验证：\n\n${draft.text}`
      : checking || draft === retained ? `以下为暂存回复，尚未验证，正在检查和修订：\n\n${draft.text}` : draft.text;
  }

  #terminalCode(record: StreamRecordView): string | null {
    const last = this.#cardPage(record).events.findLast(e => e.event.kind === "terminal")?.event;
    return last?.kind === "terminal" ? last.code : null;
  }

  #terminalError(record: StreamRecordView): boolean {
    return ["failed", "stream_lost", "partial"].includes(this.#terminalCode(record) ?? "");
  }

  #terminalText(record: StreamRecordView): string {
    const event = this.#cardPage(record).events.findLast(e => e.event.kind === "terminal")?.event;
    const code = this.#terminalCode(record);
    if (event === undefined && this.#cardPage(record).events.some(e => e.event.kind === "question")) return STATUS_TEXT.waiting_input;
    if (event?.kind === "terminal" && event.reasonCode && code !== "completed") return failureText(event.reasonCode, (this.#taskId?.(record.streamId) ?? record.intakeId).slice(0, 8)) + (event.modelFailureLine ? `\n${event.modelFailureLine}` : "");
    return code === null ? "任务已结束" : code === "completed" ? "已完成" : code === "cancelled" ? "任务已取消" : code === "not_started" ? "任务未开始"
      : code === "stream_lost" ? "进度记录已中断" : code === "partial" ? "任务未完成" : "任务失败";
  }

  #isPreview(record: StreamRecordView): boolean {
    try { return this.#preview?.(record) === true; } catch { return false; }
  }

  /**
   * What the open conversation shows as the answer so far: the text of the model turn that is streaming now, or the one that
   * just ended while nothing else has happened since. A tool step, a status change or a question after it ends the text, so the
   * conversation's running-state line is visible again between turns. Terminal sends carry no text: the answer itself arrives
   * as the task's result message.
   */
  #previewContent(record: StreamRecordView, facts: VisibilityFacts, blocked: boolean, terminal: boolean): string {
    if (terminal || blocked || eventAudience({ kind: "body.delta", outputId: "o", delta: "" }, facts) === null) return "";
    let candidate: string | null = null;
    let committed = "";
    let open = false;
    for (const logged of this.#tailPage(record.intakeId).events) {
      const event = logged.event;
      if (event.kind === "body.start") { candidate = ""; open = true; }
      else if (event.kind === "body.delta") { candidate = `${candidate ?? ""}${event.delta}`; open = true; }
      else if (event.kind === "body.reset") { candidate = null; committed = ""; open = false; }
      else if (event.kind === "body.commit") { committed = event.text; candidate = null; open = true; }
      else if (event.kind === "stage" || event.kind === "status" || event.kind === "question") { candidate = null; committed = ""; open = false; }
    }
    const text = open ? candidate ?? committed : "";
    return text.length <= CHANNEL_OUTBOX_BODY_MAX_CHARS ? text : text.slice(-CHANNEL_OUTBOX_BODY_MAX_CHARS);
  }

  #committedAllowed(record: StreamRecordView, facts: VisibilityFacts, blocked: boolean, terminal: boolean): boolean {
    if (blocked) return false;
    if (record.conversationKind === "group") return (terminal || facts.publicGroupResult === true) && facts.conversationKind === "group" && !facts.tainted && facts.approvalActive;
    return eventAudience({ kind: "body.commit", outputId: "o", text: "" }, facts) !== null;
  }

  #cardContent(record: StreamRecordView, claim: StreamClaimView, facts: VisibilityFacts, blocked: boolean, maxChars?: number, summary?: string | null): { text: string; hasReply: boolean; publicReply?: string; tail?: string[]; waitingForInput: boolean; questionInteraction?: StreamStart["questionInteraction"]; progress?: readonly string[]; generationMeta?: string } {
    const loop = this.#ledger.loopStreamState?.(record.streamId);
    if (loop && ((!claim.terminal && ["waiting", "paused", "pausing", "stopping", "blocked"].includes(loop.status)) || (claim.terminal && loop.status === "stopped"))) {
      const labels: Record<string,string> = {waiting:"等待下次检查",paused:"持续任务已暂停",pausing:"正在暂停",stopping:"正在停止",stopped:"持续任务已停止",blocked:"持续任务需要处理，请查看 Console"};
      const wakeDate = loop.nextWakeAt === null ? null : new Date(loop.nextWakeAt);
      const wake = loop.status === "waiting" && wakeDate !== null && Number.isFinite(wakeDate.getTime()) ? `\n下次检查：${wakeDate.toISOString()}` : "";
      const allowed = !blocked && eventAudience({kind:"body.delta",outputId:"loop",delta:""},facts) !== null;
      const summary = allowed && loop.summary.trim() ? `\n${loop.summary}` : "";
      const quote = this.#questionQuote(record);
      const mention = this.#mention(record);
      const loopBody = `${labels[loop.status]}${wake}${summary}`;
      const loopHead = mention.lead === "" ? loopBody : `${mention.lead} ${stripLeadingMentionAddress(loopBody, mention.name)}`;
      return {text:replyPathPolicy().sanitize(`${quote === "" ? "" : `${quote}\n\n`}${loopHead}`) + (claim.terminal && record.conversationKind === "group" ? this.#historyLink(record) : ""),hasReply:true,waitingForInput:false,...(record.conversationKind === "group" && this.#send.capabilities(record.connectionId).structuredProgress === true ? {progress:[]} : {})};
    }
    const page = this.#cardPage(record);
    const logMissing = page.expired || page.events.length === 0;
    const allowsCommitted = this.#committedAllowed(record, facts, blocked, claim.terminal);
    let tailChunks: string[] = [];
    const committed: string[] = [];
    let candidate: string | null = null;
    let status: StatusCode | null = null;
    let question: string | null = null;
    let questionInteraction: StreamStart["questionInteraction"];
    // One shared presenter turns the run's notes and real tool steps into concise live trace lines.
    const view = this.#narrationView(record, page);
    let fullAnswerShown = false;
    for (const logged of page.events) {
      const event = logged.event;
      if (event.kind === "status") { status = event.code; if (event.code !== "waiting_input") { question = null; questionInteraction = undefined; } }
      else if (event.kind === "question") { question = event.text; questionInteraction = event.interaction; status = "waiting_input"; }
    }
    if (claim.terminal) {
      if (record.conversationKind === "group" && page.events.some(e => e.event.kind === "terminal")) question = null;
      const rawFinal = this.#cardFinalBody(record);
      if (rawFinal !== null && rawFinal.trim() !== "") {
        // Sanitize before splitting: a credential label can end in the card
        // while its value starts the continuation and loses its redaction context.
        const final = replyPathPolicy().sanitize(rawFinal);
        // Long answers above the configured threshold collapse into an unslop digest + signed
        // report link; answers below the threshold render inline in the card.
        const taskId = this.#taskId?.(record.streamId) ?? record.intakeId;
        const threshold = this.#longReplyThreshold(record.conversationKind);
        let report: string | null = null;
        if (record.targetKind !== "robot" && final.length > threshold) {
          try { report = this.#reportUrl?.(taskId) ?? null; } catch { report = null; }
        }
        // Artifact reports (for example a generated .md) are stored outside
        // the answer body; link them so they open in the browser, not a download.
        let links: Array<{ label: string; url: string; report?: boolean }> = [];
        try { links = this.#artifactLinks?.(record.streamId, rawFinal) ?? []; } catch { links = []; }
        const reportArtifact = links.some(link => link.report === true);
        const artifactThreshold = Math.min(threshold, GROUP_CARD_KEY_ANSWER_CHARS);
        const keyAnswer = summary !== undefined && summary !== null && summary.trim() !== ""
          ? replyPathPolicy().sanitize(summary)
          : splitCardBody(final, GROUP_CARD_KEY_ANSWER_CHARS).head;
        let display: string;
        if (report !== null) {
          display = `${keyAnswer}\n\n…（全文 ${final.length} 字，以上为重点结论）\n\n**[打开完整报告](${report})**`;
        } else if (reportArtifact && final.length > artifactThreshold) {
          // A detailed report is linked, so the card only needs the key answer.
          display = `${keyAnswer}\n\n…（重点摘要，完整报告见下方产物）`;
        } else {
          const { head, tail } = record.targetKind === "conversation" ? splitCardBody(final) : { head: final, tail: "" };
          fullAnswerShown = tail === "";
          display = tail === "" ? final : `${head}\n\n…（全文较长，后续内容见下方消息）`;
          if (tail !== "" && allowsCommitted) tailChunks = splitAnswerMessages(tail, ANSWER_MESSAGE_CHARS);
        }
        // Resolve the model's artifact references in place instead of adding a
        // second report section. Only host-verified revision links may replace them.
        const linked = new Set<string>();
        display = display.replace(/\[([^\]\n]+)\]\((artifact:\/\/[^\s)]+|https?:\/\/[^\s)]+)\)/gu, (original, label: string, target: string) => {
          const revision = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu.exec(target)?.[0]?.toLowerCase();
          const link = links.find(item => item.url === target || (target.startsWith("artifact://") && revision !== undefined && item.url.toLowerCase().includes(revision)));
          if (link === undefined) return original;
          linked.add(link.url);
          return `[${label}](${link.url})`;
        });
        const missingLinks = links.filter(link => !linked.has(link.url));
        if (missingLinks.length > 0) display += `\n\n**产物报告：**\n${missingLinks.map(link => `- [${link.label}](${link.url})`).join("\n")}`;
        fullAnswerShown = fullAnswerShown && missingLinks.length === 0;
        committed.push(record.conversationKind === "group" ? cardSafeMarkdown(display) : display);
      }
    } else {
      for (const logged of page.events) {
        const event = logged.event;
        if (event.kind === "body.commit") {
          // Older event logs contain synthetic tool receipts. Keep their audit
          // history, but do not render them or let them clear an answer draft.
          if (event.purpose === "progress" && event.outputId.startsWith("host-progress:")) continue;
          if (event.purpose === "progress") {
            if (record.conversationKind === "group") committed.length = 0;
          } else {
            if (record.conversationKind === "group") committed.length = 0;
            committed.push(event.text);
          }
          candidate = null;
        } else if (event.kind === "body.start") {
          candidate = "";
          if (record.conversationKind === "group") committed.length = 0;
        } else if (event.kind === "body.delta") {
          candidate = `${candidate ?? ""}${event.delta}`;
        } else if (event.kind === "body.reset") {
          candidate = null;
        }
      }
      if (record.conversationKind === "direct") candidate = this.#directDraft(page, false);
    }
    // A model turn can stream a full draft before the completion gate rejects it.
    // Group cards show progress until the runtime commits an answer.
    const allowsCandidate = record.conversationKind !== "group" && !blocked && eventAudience({ kind: "body.delta", outputId: "o", delta: "" }, facts) !== null;
    const allowsQuestion = !blocked && question !== null && eventAudience({ kind: "question", text: question }, facts) !== null;
    const degraded = claim.degraded || (logMissing && !claim.terminal);
    const hasReply = claim.terminal || allowsQuestion || (!degraded && (
      (allowsCommitted && committed.some(text => text.trim() !== "")) || (allowsCandidate && candidate !== null && candidate.trim() !== "")
    ));
    const answerVisible = (allowsCommitted && committed.some(text => text.trim() !== "")) || (allowsCandidate && candidate !== null && candidate.trim() !== "");
    const groupReply = record.conversationKind === "group" && answerVisible;
    const structuredProgress = record.conversationKind === "group" && this.#send.capabilities(record.connectionId).structuredProgress === true;
    // Human-style inner monologue ("人的自言自语"): rolling 4-thought Markdown blockquote in the card body,
    // replacing plain-text tool/skill chatter. Always clear native plain-text progress rows so they never duplicate or show raw text.
    const monologue = this.#monologueView(record, page);
    const showMonologue = monologue.active && !claim.terminal && !allowsQuestion && !degraded && allowsCommitted && !answerVisible;
    const progress = structuredProgress ? [] : undefined;
    const monologueBlock = showMonologue ? formatMonologueMarkdown(monologue.lines) : "";
    const suspended = status === "waiting_input" || status === "waiting_approval" || status === "waiting_account";
    const completedTerminal = claim.terminal && page.events.some(e => e.event.kind === "terminal" && e.event.code === "completed");
    // Suppress redundant body "思考中" once the Markdown monologue block is showing.
    const hideRedundantRunningStatus = !claim.terminal && status === "running" && showMonologue;
    const statusText = completedTerminal
      ? (answerVisible || degraded || allowsQuestion ? "" : record.conversationKind === "group" && !allowsCommitted && committed.length > 0 ? "结果仅向发起人提供，请查看私聊或控制台。" : this.#terminalText(record))
      : groupReply && !claim.terminal
        ? ""
        : claim.terminal
          ? `${this.#terminalText(record)}${record.conversationKind === "group" && !allowsCommitted && committed.length > 0 ? "\n结果仅向发起人提供，请查看私聊或控制台。" : ""}`
          : status === null || hideRedundantRunningStatus ? "" : `${STATUS_TEXT[status]}${record.conversationKind === "group" && (status === "waiting_approval" || status === "waiting_account" || (status === "waiting_input" && !allowsQuestion)) ? "\n请发起人查看私聊或控制台处理。" : ""}`;
    const mention = this.#mention(record);
    const payloadInput = {
      separateParagraphs: record.conversationKind === "group",
      committed: allowsCommitted ? committed : [],
      candidate: allowsCandidate ? candidate : null,
      degraded,
      stageText: monologueBlock,
      quote: this.#questionQuote(record),
      statusText,
      question: allowsQuestion ? question : null,
    };
    const payload = buildCardPayload({ ...payloadInput, mention: mention.lead, mentionName: mention.name });
    const history = record.conversationKind === "group" && (claim.terminal || (suspended && !allowsQuestion)) ? this.#historyLink(record) : "";
    const body = replyPathPolicy().sanitize(payload);
    let clean = body + history;
    // Display-only recap for a completed plain answer: emitted in the card's dedicated generationMeta footer so the answer body and copy button stay clean, never part of publicReply or any stored answer text.
    const terminalEvent = page.events.find(e => e.event.kind === "terminal" && e.event.code === "completed");
    const recap = claim.terminal && fullAnswerShown && allowsCommitted && !degraded && terminalEvent !== undefined && page.events[0] !== undefined
      ? narrationRecap(view, terminalEvent.at - page.events[0].at) : "";
    let generationMeta: string | undefined = recap === "" ? undefined : replyPathPolicy().sanitize(recap);
    // The public reply keeps the question quote but never the card-only @ chip markup.
    const publicClean = mention.lead === "" ? clean : replyPathPolicy().sanitize(buildCardPayload(payloadInput)) + history;
    // Private task pages enforce the owner's access. Keep the full durable answer there,
    // and update this same card with its entry point instead of exceeding a verified limit.
    // Group answers retain their existing audience/delivery behavior.
    if (record.conversationKind === "direct" && record.targetKind !== "robot" && maxChars !== undefined && Number.isSafeInteger(maxChars) && maxChars > 0 && clean.length > maxChars) {
      const head = claim.terminal ? (completedTerminal ? "" : `${this.#terminalText(record)}\n\n`) : "任务正在执行\n\n";
      const entry = `${head}内容超过卡片显示长度，请在任务页查看全文。${this.#historyLink(record)}`;
      if (entry.length <= maxChars) {
        clean = entry;
        generationMeta = undefined;
      }
    }
    // The progress window is bounded above; the answer is never a lossy tail preview.
    // Provider rejection must enter the existing delivery fallback/retry path.
    // Direct-chat cards end at a question; inspect the complete durable log as
    // well so a delayed send cannot resurrect choices after reply or task end.
    let activeToken: string | undefined;
    for (const logged of this.#tailPage(record.intakeId).events) {
      const event = logged.event;
      if (event.kind === "question") activeToken = event.interaction?.token;
      else if (event.kind === "terminal" || (event.kind === "status" && event.code !== "waiting_input")) activeToken = undefined;
    }
    if (questionInteraction?.token !== activeToken) questionInteraction = undefined;
    const waitingForInput = (allowsQuestion || suspended) && !page.events.some(e => e.event.kind === "terminal");
    return { text: clean, hasReply, waitingForInput, ...(tailChunks.length > 0 ? { tail: tailChunks } : {}), ...(claim.terminal && groupReply && !degraded && page.events.some(e => e.event.kind === "terminal" && e.event.code === "completed") ? { publicReply: publicClean } : {}), ...(progress === undefined ? {} : { progress }), ...(generationMeta === undefined ? {} : { generationMeta }), ...(allowsQuestion && waitingForInput && questionInteraction ? { questionInteraction } : {}) };
  }
}
