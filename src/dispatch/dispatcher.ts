import type { ChannelAdapter } from "../channels/contracts.ts";
import type { OutboundMessage, RunReceipt } from "../domain.ts";
import type {
  GenericRunInput,
  RuntimeRunResult,
} from "../runtime/runtime-host.ts";
import {
  type InboxRecord,
  type Registry,
} from "../storage/registry.ts";

const SETUP_HINT =
  "这个群还没有绑定 VoxLoom Agent。管理员可以先运行 voxloom group discovered，再用 voxloom group bind 完成绑定。";
const SETUP_HINT_WINDOW_MS = 24 * 60 * 60 * 1_000;
const SAFE_FAILURE_REPLY = "这次没有顺利完成，请稍后再试。";
const DEFAULT_POLL_MS = 250;

export interface RuntimePort {
  run(input: GenericRunInput): Promise<RuntimeRunResult>;
}

export interface DispatcherDependencies {
  registry: Registry;
  runtime: RuntimePort;
  channels: ChannelAdapter;
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function retryDelay(attemptCount: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, attemptCount - 1));
}

function outboundBody(run: RunReceipt): OutboundMessage {
  return {
    text: run.status === "completed" ? run.resultText : SAFE_FAILURE_REPLY,
    format: "text",
  };
}

export class Dispatcher {
  readonly #registry: Registry;
  readonly #runtime: RuntimePort;
  readonly #channels: ChannelAdapter;
  readonly #workerId: string;
  readonly #leaseMs: number;
  readonly #maxAttempts: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #queue: Promise<void> = Promise.resolve();

  constructor(dependencies: DispatcherDependencies) {
    if (dependencies.workerId.trim() === "") throw new Error("workerId is required");
    if (!Number.isSafeInteger(dependencies.leaseMs) || dependencies.leaseMs < 1) {
      throw new Error("leaseMs must be a positive integer");
    }
    if (
      !Number.isSafeInteger(dependencies.maxAttempts) ||
      dependencies.maxAttempts < 1
    ) {
      throw new Error("maxAttempts must be a positive integer");
    }
    this.#registry = dependencies.registry;
    this.#runtime = dependencies.runtime;
    this.#channels = dependencies.channels;
    this.#workerId = dependencies.workerId;
    this.#leaseMs = dependencies.leaseMs;
    this.#maxAttempts = dependencies.maxAttempts;
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, DEFAULT_POLL_MS);
    this.#timer.unref?.();
  }

  tick(now = Date.now()): Promise<void> {
    const work = this.#queue.then(() => this.#tickOnce(now));
    this.#queue = work.catch(() => {});
    return work;
  }

  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#queue;
  }

  async #tickOnce(now: number): Promise<void> {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("dispatcher time must be a nonnegative integer");
    }
    const inbox = this.#registry.claimInbox(
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (inbox !== null) await this.#processInbox(inbox, now);

    const outbound = this.#registry.claimOutbound(
      this.#workerId,
      now,
      this.#leaseMs,
    );
    if (outbound === null) return;
    const health = this.#channels.health(outbound.connectionId);
    if (health.state !== "ready") {
      this.#registry.deferOutbound(
        outbound.outboundId,
        `channel ${health.state}`,
        now + 1_000,
      );
      return;
    }
    try {
      const receipt = await this.#channels.send(
        {
          connectionId: outbound.connectionId,
          conversationId: outbound.conversationId,
          inboundTransportEventId: outbound.inboundTransportEventId,
        },
        outbound.body,
      );
      this.#registry.completeOutbound(outbound.outboundId, receipt.providerMessageId);
    } catch (error) {
      if (outbound.attemptCount >= this.#maxAttempts) {
        this.#registry.deadLetterOutbound(outbound.outboundId, errorText(error));
      } else {
        this.#registry.retryOutbound(
          outbound.outboundId,
          errorText(error),
          now + retryDelay(outbound.attemptCount),
        );
      }
    }
  }

  async #processInbox(inbox: InboxRecord, now: number): Promise<void> {
    const event = inbox.event;
    try {
      if (event.conversationKind === "group") {
        this.#registry.discover({
          provider: event.provider,
          connectionId: event.connectionId,
          conversationId: event.conversationId,
          conversationKind: event.conversationKind,
          displayName: event.conversationTitle || event.conversationId,
          seenAt: event.receivedAt,
        });
      }

      const installation = this.#registry.findInstallation(
        event.provider,
        event.connectionId,
        event.conversationId,
      );
      if (installation === null) {
        if (
          event.conversationKind === "group" &&
          this.#registry.claimSetupHint(
            event.provider,
            event.connectionId,
            event.conversationId,
            now,
            SETUP_HINT_WINDOW_MS,
          )
        ) {
          this.#registry.enqueueOutbound({
            inboxId: inbox.inboxId,
            connectionId: event.connectionId,
            conversationId: event.conversationId,
            inboundTransportEventId: event.transportEventId,
            body: { text: SETUP_HINT, format: "text" },
            availableAt: now,
          });
        }
        this.#registry.completeInbox(inbox.inboxId);
        return;
      }

      const agent = this.#registry.getAgent(installation.agentId);
      if (!installation.enabled || agent === null || !agent.enabled) {
        this.#registry.completeInbox(inbox.inboxId);
        return;
      }
      if (
        event.conversationKind !== "group" ||
        !event.mentioned ||
        event.messageType === "unsupported" ||
        event.text.trim() === ""
      ) {
        this.#registry.completeInbox(inbox.inboxId);
        return;
      }

      let run = this.#registry.getRun(inbox.inboxId);
      if (run === null || run.status === "running") {
        const result = await this.#runtime.run({
          correlationId: inbox.inboxId,
          sessionScopeId: installation.installationId,
          workspaceId: installation.workspaceId,
          instructionRevision: installation.revision,
          instructions: [agent.instructions],
          modelId: agent.modelId,
          message: event.text,
        });
        run = this.#registry.recordRun({
          inboxId: inbox.inboxId,
          installationId: installation.installationId,
          runtimeSessionId: result.runtimeSessionId,
          runtimeRunId: result.runtimeRunId,
          status: result.status,
          resultText: result.resultText,
          errorText: result.errorText,
        });
      }
      this.#enqueueRunResult(inbox, run, now);
    } catch (error) {
      if (inbox.attemptCount >= this.#maxAttempts) {
        const terminal = this.#terminalFailure(inbox, error);
        this.#enqueueRunResult(inbox, terminal, now);
      } else {
        this.#registry.retryInbox(
          inbox.inboxId,
          errorText(error),
          now + retryDelay(inbox.attemptCount),
        );
      }
    }
  }

  #terminalFailure(inbox: InboxRecord, error: unknown): RunReceipt {
    const installation = this.#registry.findInstallation(
      inbox.event.provider,
      inbox.event.connectionId,
      inbox.event.conversationId,
    );
    if (installation === null) {
      this.#registry.deadLetterInbox(inbox.inboxId, errorText(error));
      throw error;
    }
    const existing = this.#registry.getRun(inbox.inboxId);
    if (existing !== null) return existing;
    return this.#registry.recordRun({
      inboxId: inbox.inboxId,
      installationId: installation.installationId,
      runtimeSessionId: "unavailable",
      runtimeRunId: `unavailable:${inbox.inboxId}`,
      status: "failed",
      resultText: "",
      errorText: "Runtime execution failed after retries",
    });
  }

  #enqueueRunResult(inbox: InboxRecord, run: RunReceipt, now: number): void {
    this.#registry.enqueueOutbound({
      inboxId: inbox.inboxId,
      connectionId: inbox.event.connectionId,
      conversationId: inbox.event.conversationId,
      inboundTransportEventId: inbox.event.transportEventId,
      body: outboundBody(run),
      availableAt: now,
    });
    this.#registry.completeInbox(inbox.inboxId);
  }
}
