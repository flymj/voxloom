import { createHash } from "node:crypto";

import type {
  ChannelAdapter,
  MessageTarget,
} from "../channels/contracts.ts";
import type {
  CardState,
  RunReceipt,
  RuntimeOutputEvent,
} from "../domain.ts";
import type { InboxRecord, Registry } from "../storage/registry.ts";

export const PROCESSING_CONTENT = "正在整理答案…";
export const SAFE_FAILURE_CONTENT = "这次没有顺利完成，请稍后再试。";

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
  scheduler?: DeliveryScheduler;
  flushMs?: number;
  flushCharacters?: number;
  reactionEnabled?: boolean;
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

function stableOperationId(streamId: string, sequence: number): string {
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

export class StreamDelivery {
  readonly #registry: Registry;
  readonly #channels: ChannelAdapter;
  readonly #inbox: InboxRecord;
  readonly #target: MessageTarget;
  readonly #templateId: string;
  readonly #contentKey: string;
  readonly #scheduler: DeliveryScheduler;
  readonly #flushMs: number;
  readonly #flushCharacters: number;
  readonly #reactionEnabled: boolean;
  #pendingCharacters = 0;
  #timer: unknown = null;
  #tail: Promise<void> = Promise.resolve();
  #backgroundError: unknown = null;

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
      inboundTransportEventId: options.inbox.event.transportEventId,
    };
    this.#templateId = options.templateId;
    this.#contentKey = options.contentKey;
    this.#scheduler = options.scheduler ?? defaultScheduler;
    this.#flushMs = options.flushMs ?? DEFAULT_FLUSH_MS;
    this.#flushCharacters =
      options.flushCharacters ?? DEFAULT_FLUSH_CHARACTERS;
    this.#reactionEnabled = options.reactionEnabled ?? true;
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

  async start(): Promise<void> {
    await this.#enqueue(async () => {
      const effect = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
      if (!this.#reactionEnabled) return;
      if (effect.reactionState === "not_requested" || effect.reactionState === "requested") {
        this.#registry.recordReactionState(this.#inbox.inboxId, "requested");
        try {
          await this.#channels.react(this.#target, "👀");
          this.#registry.recordReactionState(this.#inbox.inboxId, "applied");
        } catch (error) {
          this.#registry.recordReactionState(
            this.#inbox.inboxId,
            "apply_failed",
            errorText(error),
          );
        }
      }
      const current = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
      if (
        isCardVisible(current.cardState) &&
        current.reactionState !== "removed"
      ) {
        await this.#removeReaction();
      }
    });
  }

  async onOutput(event: RuntimeOutputEvent): Promise<void> {
    await this.#enqueue(async () => {
      this.#registry.recordOutputEvent(this.#inbox.inboxId, event);
      const effect = this.#registry.getMessageEffect(this.#inbox.inboxId)!;
      if (event.kind === "started") {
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
      if (event.kind === "accepted") return;

      if (!isCardVisible(effect.cardState)) {
        await this.#ensureCard(effect.content);
        this.#pendingCharacters = 0;
        return;
      }
      this.#pendingCharacters += [...event.delta].length;
      if (this.#pendingCharacters >= this.#flushCharacters) {
        this.#cancelTimer();
        await this.#flush();
      } else {
        this.#scheduleFlush();
      }
    });
  }

  async finish(run: RunReceipt): Promise<StreamFinishResult> {
    let result: StreamFinishResult = { presented: false };
    await this.#enqueue(async () => {
      this.#cancelTimer();
      const effect = this.#registry.ensureMessageEffect(this.#inbox.inboxId);
      if (effect.cardState === "finalized") {
        await this.#removeReaction(true);
        result = { presented: true };
        return;
      }
      if (run.status !== "completed") {
        try {
          if (canReconcileCard(effect.cardState)) {
            await this.#sendUpdate(SAFE_FAILURE_CONTENT, true, true);
            result = { presented: true };
          }
        } finally {
          await this.#removeReaction(true);
        }
        return;
      }
      if (effect.outputDisposition !== "accepted") {
        throw new Error("Runtime completed without an accepted public output");
      }
      if (!isCardVisible(effect.cardState)) {
        await this.#ensureCard(run.resultText);
      }
      await this.#sendUpdate(run.resultText, true, false);
      await this.#removeReaction(true);
      result = { presented: true };
    });
    return result;
  }

  async idle(): Promise<void> {
    await this.#tail;
    if (this.#backgroundError !== null) throw this.#backgroundError;
  }

  async #ensureCard(content: string): Promise<void> {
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
      });
      this.#registry.recordCardState(this.#inbox.inboxId, {
        status: "delivered",
        content,
      });
      await this.#removeReaction();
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
      await this.#channels.removeReaction(this.#target, "👀");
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
  }

  async #sendUpdate(content: string, final: boolean, error: boolean): Promise<void> {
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
