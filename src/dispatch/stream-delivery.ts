import { createHash } from "node:crypto";

import { ANSWER_MESSAGE_CHARS, CARD_BODY_MAX_CHARS, continuationText, splitFirstPart, splitMarkdown } from "../channels/delivery-limits.ts";

import {
  ChannelReactionError,
  type ChannelAdapter,
  type MessageTarget,
} from "../channels/contracts.ts";
import type {
  CardState,
  RunReceipt,
  RuntimeOutputEvent,
} from "../domain.ts";
import type { InboxRecord, Registry } from "../storage/registry.ts";
import {
  replyPathPolicy,
  type PublicPathPolicy,
} from "../presentation/public-path-policy.ts";
import { PublicStreamProjector } from "../presentation/public-stream-projector.ts";
import { formatGenerationMetadata } from "../presentation/generation-metadata.ts";

export const PROCESSING_CONTENT = "正在整理答案…";
export const SAFE_FAILURE_CONTENT = "这次没有顺利完成，请稍后再试。";
export const RECOVERABLE_FAILURE_CONTENT =
  "这一轮没有完成。再发一次通常就能恢复；如果反复出现，请把发生时间告诉管理员。";
// A recorded run error means the service side failed before or during the
// turn (knowledge service, executor, transport). Asking the person to
// rephrase their question would misplace the cause, so this copy names the
// service side and never echoes the internal error text.
export const SERVICE_FAILURE_CONTENT =
  "这次没能开始回答：知识服务或执行环境暂时不可用。稍后再试一次；如果一直这样，请把发生时间告诉管理员。";

export function publicReplyText(run: {
  status: string;
  resultText: string;
  errorText?: string;
}): string {
  const trimmed = run.resultText.trim();
  if (run.status === "completed" || run.status === "partial") {
    return trimmed === "" ? SAFE_FAILURE_CONTENT : run.resultText;
  }
  if (trimmed !== "") return run.resultText;
  return (run.errorText ?? "").trim() === ""
    ? RECOVERABLE_FAILURE_CONTENT
    : SERVICE_FAILURE_CONTENT;
}

const DEFAULT_FLUSH_MS = 250;
const DEFAULT_FLUSH_CHARACTERS = 256;

export interface DeliveryScheduler {
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export interface StreamDeliveryOptions {
  registry: Registry;
  channels: ChannelAdapter;
  inbox: InboxRecord;
  templateId: string;
  contentKey: string;
  modelId: string;
  now?: () => number;
  timeZone?: string;
  scheduler?: DeliveryScheduler;
  flushMs?: number;
  flushCharacters?: number;
  reactionEnabled?: boolean;
  pathPolicy?: PublicPathPolicy;
  titlePathPolicy?: PublicPathPolicy;
}

export interface StreamFinishResult {
  presented: boolean;
}

const defaultScheduler: DeliveryScheduler = {
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return timer;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCardVisible(state: CardState): boolean {
  return state === "delivered" || state === "streaming" || state === "finalized";
}

function canReconcileCard(state: CardState): boolean {
  return isCardVisible(state) || state === "failed";
}

export function stableOperationId(streamId: string, sequence: number): string {
  const bytes = Buffer.from(
    createHash("sha256")
      .update(streamId, "utf8")
      .update("\0", "utf8")
      .update(String(sequence), "utf8")
      .digest()
      .subarray(0, 16),
  );
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function cardTitle(question: string): string {
  const normalized = question.replace(/\s+/g, " ").trim();
  if (normalized === "") return "VoxLoom 回答";
  const clipped = [...normalized].slice(0, 32).join("");
  return clipped === normalized ? clipped : `${clipped}…`;
}

/** The asker's question led back at the top of a group reply as a Markdown
 * blockquote, so interleaved conversations keep their context: "> name: question".
 * Empty when nothing was asked. */
export function questionQuoteLine(senderDisplayName: string | undefined, question: string): string {
  const normalized = question.replace(/\s+/g, " ").trim();
  if (normalized === "") return "";
  const clipped = [...normalized].slice(0, 200).join("");
  const text = clipped === normalized ? clipped : `${clipped}…`;
  const name = senderDisplayName?.trim() ?? "";
  return `> ${name === "" ? text : `${name}: ${text}`}`;
}

function escapeAnchorText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A DingTalk @ chip rendered inside the card body: the markdown anchor pairs
 * with the create-side cardAtUserIds list so the mention shows as clickable text
 * (the deliver-model atUserIds map only fires the notification). Empty without a name. */
export function mentionAnchorLine(senderId: string, senderDisplayName: string | undefined): string {
  const name = senderDisplayName?.trim() ?? "";
  const id = senderId.trim();
  if (name === "" || id === "") return "";
  return `<a atId="${escapeAnchorText(id)}">${escapeAnchorText(name)}</a>`;
}

/** The @ chip already addresses the asker, so a model answer that opens by naming
 * them ("周楠树，…") would show the name twice. Drop a leading "<name>" only when a
 * separator (addressing punctuation or whitespace) follows, leaving a name used as
 * the answer's subject ("周楠树是…") intact. */
export function stripLeadingMentionAddress(content: string, senderDisplayName: string | undefined): string {
  const name = senderDisplayName?.trim() ?? "";
  if (name === "") return content;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return content.replace(new RegExp(`^${escaped}(?:[，,：:、]\\s*|\\s+)`, "u"), "");
}

export class StreamDelivery {
  readonly #registry: Registry;
  readonly #channels: ChannelAdapter;
  readonly #inbox: InboxRecord;
  readonly #target: MessageTarget;
  readonly #templateId: string;
  readonly #contentKey: string;
  readonly #modelId: string;
  readonly #now: () => number;
  readonly #timeZone: string | undefined;
  readonly #deliveryStartedAt: number;
  readonly #scheduler: DeliveryScheduler;
  readonly #flushMs: number;
  readonly #flushCharacters: number;
  readonly #reactionEnabled: boolean;
  readonly #pathPolicy: PublicPathPolicy;
  readonly #titlePathPolicy: PublicPathPolicy;
  readonly #projector: PublicStreamProjector;
  #pendingCharacters = 0;
  #timer: unknown = null;
  #tail: Promise<void> = Promise.resolve();
  #backgroundError: unknown = null;
  #initialContent = "";
  #questionQuote = "";
  #mentionLead = "";
  #senderName = "";
  #outputStartedAt: number | null = null;

  constructor(options: StreamDeliveryOptions) {
    if (options.templateId.trim() === "") throw new Error("templateId is required");
    if (options.contentKey.trim() === "") throw new Error("contentKey is required");
    this.#registry = options.registry;
    this.#channels = options.channels;
    this.#inbox = options.inbox;
    this.#target = {
      connectionId: options.inbox.event.connectionId,
      conversationId: options.inbox.event.conversationId,
      conversationKind:
        options.inbox.event.conversationKind === "direct" ? "direct" : "group",
      senderId: options.inbox.event.senderId,
      senderDisplayName: options.inbox.event.senderDisplayName,
      inboundTransportEventId: options.inbox.event.transportEventId,
      ...(options.inbox.event.openRepliedMsgId === undefined
        ? {}
        : { openRepliedMsgId: options.inbox.event.openRepliedMsgId }),
    };
    this.#templateId = options.templateId;
    this.#contentKey = options.contentKey;
    this.#modelId = options.modelId;
    this.#now = options.now ?? Date.now;
    this.#timeZone = options.timeZone;
    this.#deliveryStartedAt = this.#now();
    this.#scheduler = options.scheduler ?? defaultScheduler;
    this.#flushMs = options.flushMs ?? DEFAULT_FLUSH_MS;
    this.#flushCharacters =
      options.flushCharacters ?? DEFAULT_FLUSH_CHARACTERS;
    this.#reactionEnabled = options.reactionEnabled ?? true;
    this.#pathPolicy = options.pathPolicy ?? replyPathPolicy();
    this.#titlePathPolicy = options.titlePathPolicy ?? this.#pathPolicy;
    this.#projector = new PublicStreamProjector(this.#pathPolicy);
    this.#questionQuote = options.inbox.event.provider === "dingtalk" && options.inbox.event.conversationKind === "group"
      ? this.#pathPolicy.sanitize(questionQuoteLine(options.inbox.event.senderDisplayName, options.inbox.event.text))
      : "";
    this.#mentionLead = options.inbox.event.provider === "dingtalk" && options.inbox.event.conversationKind === "group"
      ? mentionAnchorLine(options.inbox.event.senderId, options.inbox.event.senderDisplayName)
      : "";
    this.#senderName = options.inbox.event.senderDisplayName?.trim() ?? "";
    if (!Number.isSafeInteger(this.#flushMs) || this.#flushMs < 1) {
      throw new Error("flushMs must be a positive integer");
    }
    if (
      !Number.isSafeInteger(this.#flushCharacters) ||
      this.#flushCharacters < 1
    ) {
      throw new Error("flushCharacters must be a positive integer");
    }
  }

  get afterSequence(): number {
    return this.#registry.ensureMessageEffect(this.#inbox.inboxId).runtimeCursor;
  }

  async start(initialContent = ""): Promise<void> {
    await this.#enqueue(async () => {
      let effect = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
      if (initialContent.trim() !== "") {
        this.#initialContent = `${this.#pathPolicy.sanitize(initialContent.trim())}\n\n---\n\n`;
      }
      if (this.#initialContent !== "" && effect.content === "") {
        effect = this.#registry.recordCardState(this.#inbox.inboxId, {
          status: effect.cardState,
          content: this.#initialContent,
        });
      }
      if (
        this.#reactionEnabled &&
        (effect.reactionState === "not_requested" || effect.reactionState === "requested")
      ) {
        this.#registry.recordReactionState(this.#inbox.inboxId, "requested");
        try {
          const reactionReceipt = await this.#channels.react(this.#target);
          this.#registry.recordReactionState(
            this.#inbox.inboxId,
            "applied",
            "",
            typeof reactionReceipt === "string" ? reactionReceipt : "",
          );
        } catch (error) {
          this.#registry.recordReactionState(
            this.#inbox.inboxId,
            error instanceof ChannelReactionError && error.outcome === "unknown"
              ? "requested"
              : "apply_failed",
            errorText(error),
          );
        }
      }
      const current = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
      if (!isCardVisible(current.cardState)) {
        // Deliver the card shell immediately so the user sees a pending
        // answer before the first model token arrives; streaming updates
        // then replace the placeholder in place.
        await this.#ensureCard(
          current.content !== "" ? current.content : PROCESSING_CONTENT,
        );
      } else if (current.reactionState !== "removed") {
        // Recovery: an earlier attempt already presented the card.
        await this.#removeReaction();
      }
    });
  }

  async onOutput(event: RuntimeOutputEvent): Promise<void> {
    await this.#enqueue(async () => {
      if (
        this.#outputStartedAt === null &&
        (event.kind === "started" || event.kind === "delta")
      ) {
        this.#outputStartedAt = event.occurredAt;
      }
      // A settle must first complete the pending stream filtering: a
      // trailing token buffered while waiting for path context (e.g.
      // "README.md" after "I will inspect ") is released into the settled
      // text instead of being dropped when the projector resets below.
      let settleRemainder = "";
      if (event.kind === "progress") {
        settleRemainder = this.#projector.finish();
      }
      if (event.kind === "started" || event.kind === "discarded" || event.kind === "progress") {
        this.#projector.reset();
      }
      const projectedEvent: RuntimeOutputEvent = event.kind === "delta"
        ? { ...event, delta: this.#projector.push(event.delta) }
        : event.kind === "progress" && settleRemainder !== ""
        ? { ...event, delta: settleRemainder }
        : event;
      this.#registry.recordOutputEvent(this.#inbox.inboxId, projectedEvent);
      let effect = this.#registry.getMessageEffect(this.#inbox.inboxId)!;
      if (event.kind === "started") {
        if (this.#initialContent !== "") {
          effect = this.#registry.recordCardState(this.#inbox.inboxId, {
            status: effect.cardState,
            content: this.#initialContent,
          });
        }
        this.#pendingCharacters = 0;
        this.#cancelTimer();
        return;
      }
      if (event.kind === "discarded") {
        this.#pendingCharacters = 0;
        this.#cancelTimer();
        if (isCardVisible(effect.cardState)) {
          await this.#sendUpdate(PROCESSING_CONTENT, false, false);
        }
        return;
      }
      if (event.kind === "progress") {
        // A tool turn settled its intermediate prose. Unlike a discard, the
        // settled content stays on the card (still processing, never final)
        // until the Runtime reopens a candidate stream or completes the run.
        this.#pendingCharacters = 0;
        this.#cancelTimer();
        if (isCardVisible(effect.cardState) && effect.content.trim() !== "") {
          await this.#sendUpdate(effect.content, false, false);
        }
        return;
      }
      if (event.kind === "accepted") return;

      if (projectedEvent.kind !== "delta" || projectedEvent.delta === "") return;

      if (!isCardVisible(effect.cardState)) {
        await this.#ensureCard(effect.content);
        this.#pendingCharacters = 0;
        return;
      }
      this.#pendingCharacters += [...projectedEvent.delta].length;
      if (
        effect.providerSequence === 0 ||
        this.#pendingCharacters >= this.#flushCharacters
      ) {
        // The very first content chunk flushes immediately (and takes the
        // "thinking" reaction off inside #flush) so the answer starts
        // appearing the moment the model produces it; later chunks ride the
        // time/size coalescing budget.
        this.#cancelTimer();
        await this.#flush();
      } else {
        this.#scheduleFlush();
      }
    });
  }

  async finish(
    run: RunReceipt,
    options: { allowApplicationTerminalResult?: boolean } = {},
  ): Promise<StreamFinishResult> {
    let result: StreamFinishResult = { presented: false };
    await this.#enqueue(async () => {
      this.#cancelTimer();
      const effect = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
      const projectedRemainder = this.#projector.finish();
      if (effect.cardState === "finalized") {
        // A restart between the card and its continuation: queue what is still missing.
        this.#continueAfterCard(run.resultText.trim() === "" ? "" : this.#pathPolicy.sanitize(run.resultText));
        await this.#removeReaction(true);
        result = { presented: true };
        return;
      }
      // Partial runs preserved a final answer even though the Runtime's
      // completion gate rejected the turn: degrade to delivering that answer
      // instead of discarding it.
      const deliverable =
        run.status === "completed" ||
        (run.status === "partial" && run.resultText.trim() !== "") ||
        (options.allowApplicationTerminalResult === true &&
          run.resultText.trim() !== "");
      if (!deliverable) {
        try {
          if (canReconcileCard(effect.cardState)) {
            // Failsafe: the failure notice goes out as normal content with a
            // final flag — DingTalk renders an empty bubble when the update
            // carries the error flag. A failed Runtime turn is recoverable
            // conversation, not a transport crash.
            await this.#sendUpdate(this.#cardHead(publicReplyText(run)), true, false, "", "failed");
            this.#continueAfterCard(publicReplyText(run));
            result = { presented: true };
          }
        } finally {
          await this.#removeReaction(true);
        }
        return;
      }
      if (
        run.status === "completed" &&
        effect.outputDisposition !== "accepted" &&
        run.resultText.trim() === ""
      ) {
        // No public output projection AND no durable answer: fail closed.
        throw new Error("Runtime completed without an accepted public output");
      }
      // Intent may classify a turn into a work workflow (e.g. plan) whose
      // model turns emit no run.output.* projection; the durable run receipt
      // still carries the canonical answer, so present that instead of
      // failing the delivery.
      const finalText =
        run.resultText.trim() === ""
          ? `${effect.content}${projectedRemainder}`
          : this.#pathPolicy.sanitize(run.resultText);
      const head = this.#cardHead(finalText);
      if (!isCardVisible(effect.cardState)) {
        await this.#ensureCard(head);
      }
      // The reaction marks "thinking"; drop it before the answer finalizes
      // so the lifecycle reads reaction → card → reaction removed → final.
      await this.#removeReaction();
      const completedAt = this.#now();
      const generationMeta = formatGenerationMetadata({
        modelId: this.#modelId,
        startedAt: this.#outputStartedAt ?? this.#deliveryStartedAt,
        completedAt,
        content: finalText,
        ...(this.#timeZone === undefined ? {} : { timeZone: this.#timeZone }),
      });
      await this.#sendUpdate(head, true, false, generationMeta);
      this.#continueAfterCard(finalText);
      await this.#removeReaction(true);
      result = { presented: true };
    });
    return result;
  }

  /** The channel renders a bounded card; other channels show any length in place. */
  #cardParts(content: string): { head: string; tail: string } {
    const provider = this.#inbox.event.provider;
    if (provider !== "dingtalk" && provider !== "feishu") return { head: content, tail: "" };
    const around = this.#withQuote("").length;
    return splitFirstPart(content, CARD_BODY_MAX_CHARS - around);
  }

  #cardHead(content: string): string {
    return this.#cardParts(content).head;
  }

  #continueAfterCard(content: string): void {
    const { tail } = this.#cardParts(this.#pathPolicy.sanitize(content));
    if (tail === "") return;
    // Already queued by an earlier attempt: the first stored copy stands.
    if (this.#registry.getOutboundByInbox(`${this.#inbox.inboxId}~002`) !== null) return;
    const parts = splitMarkdown(tail, ANSWER_MESSAGE_CHARS);
    this.#registry.enqueueReplyParts({
      inboxId: this.#inbox.inboxId,
      connectionId: this.#target.connectionId,
      conversationId: this.#target.conversationId,
      inboundTransportEventId: this.#target.inboundTransportEventId,
      body: { text: "", format: "text" },
      availableAt: this.#now(),
    }, parts.map((part, index) => ({ text: continuationText(part, index + 1, parts.length), format: "text" as const })), 2);
  }

  async idle(): Promise<void> {
    await this.#tail;
    if (this.#backgroundError !== null) throw this.#backgroundError;
  }

  async #ensureCard(content: string): Promise<void> {
    content = this.#withQuote(this.#pathPolicy.sanitize(content));
    const current = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
    if (isCardVisible(current.cardState)) return;
    this.#registry.recordCardState(this.#inbox.inboxId, { status: "creating" });
    try {
      await this.#channels.startStream({
        target: this.#target,
        streamId: current.outTrackId,
        templateId: this.#templateId,
        contentKey: this.#contentKey,
        content,
        title: cardTitle(this.#titlePathPolicy.sanitize(this.#inbox.event.text)),
        feedbackEnabled: true,
        generationMeta: "",
      });
      this.#registry.recordCardState(this.#inbox.inboxId, {
        status: "delivered",
        content,
      });
    } catch (error) {
      this.#registry.recordCardState(this.#inbox.inboxId, {
        status: "failed",
        error: errorText(error),
      });
      throw error;
    }
  }

  async #removeReaction(strict = false): Promise<void> {
    if (!this.#reactionEnabled) return;
    const current = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
    if (
      current.reactionState === "not_requested" ||
      current.reactionState === "apply_failed" ||
      current.reactionState === "removed"
    ) {
      return;
    }
    this.#registry.recordReactionState(this.#inbox.inboxId, "removal_requested");
    try {
      await this.#channels.removeReaction(
        this.#target,
        current.reactionReceipt || undefined,
      );
      this.#registry.recordReactionState(this.#inbox.inboxId, "removed");
    } catch (error) {
      this.#registry.recordReactionState(
        this.#inbox.inboxId,
        "removal_failed",
        errorText(error),
      );
      if (strict) throw error;
    }
  }

  async #flush(): Promise<void> {
    this.#pendingCharacters = 0;
    const effect = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
    if (!isCardVisible(effect.cardState) || effect.outputDisposition !== "started") {
      return;
    }
    await this.#sendUpdate(effect.content, false, false);
    // Real output is now visible in the card: take the "thinking" reaction
    // off this message. Later flushes are no-ops via the reaction states.
    await this.#removeReaction();
  }

  async #sendUpdate(
    content: string,
    final: boolean,
    error: boolean,
    generationMeta = "",
    terminalStatus?: "failed",
  ): Promise<void> {
    content = this.#withQuote(this.#cardHead(this.#pathPolicy.sanitize(content)));
    const current = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
    const providerSequence = current.providerSequence + 1;
    try {
      await this.#channels.updateStream({
        connectionId: this.#target.connectionId,
        streamId: current.outTrackId,
        operationId: stableOperationId(current.outTrackId, providerSequence),
        contentKey: this.#contentKey,
        content,
        full: true,
        final,
        error,
        generationMeta,
        ...(terminalStatus === undefined ? {} : { terminalStatus }),
      });
      this.#registry.recordCardState(this.#inbox.inboxId, {
        status: final ? "finalized" : "streaming",
        providerSequence,
        content,
      });
    } catch (cause) {
      this.#registry.recordCardState(this.#inbox.inboxId, {
        status: current.cardState,
        error: errorText(cause),
      });
      throw cause;
    }
  }

  /** Group replies lead with the asker's question quote, then the @ chip opens the
   * answer body inline. Registry content may already carry this head; never double it. */
  #withQuote(content: string): string {
    const lead = this.#mentionLead === "" ? "" : `${this.#mentionLead} `;
    const head = this.#questionQuote === "" ? lead : `${this.#questionQuote}\n\n${lead}`;
    if (head === "" || content.startsWith(head)) return content;
    const body = this.#mentionLead === "" ? content : stripLeadingMentionAddress(content, this.#senderName);
    return `${head}${body}`;
  }

  #scheduleFlush(): void {
    if (this.#timer !== null) return;
    this.#timer = this.#scheduler.schedule(() => {
      this.#timer = null;
      void this.#enqueue(async () => {
        await this.#flush();
      }).catch(() => {});
    }, this.#flushMs);
  }

  #cancelTimer(): void {
    if (this.#timer === null) return;
    this.#scheduler.cancel(this.#timer);
    this.#timer = null;
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const work = this.#tail.then(async () => {
      if (this.#backgroundError !== null) throw this.#backgroundError;
      await task();
    });
    this.#tail = work.catch((error) => {
      if (this.#backgroundError === null) this.#backgroundError = error;
    });
    return work;
  }
}
