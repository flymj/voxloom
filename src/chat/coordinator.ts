import {
  CHAT_RUN_TIMEOUT_MS,
  ChatError,
  isChatRunCancelledOrFailed,
  type ChatDirectory,
  type ChatRun,
  type WorkerChatOutput,
} from "./model.ts";
import type { ChatStore } from "./store.ts";
import { mentionedAgents } from "./mentions.ts";

export interface ChatExecutionPort {
  dispatch(run: ChatRun): Promise<void>;
  cancel(run: ChatRun): Promise<void>;
  release?(run: ChatRun): void;
  poll(
    run: ChatRun,
  ): Promise<{
    events: { sequence: number; output: WorkerChatOutput }[];
    complete: boolean;
  }>;
}

/** The platform alone authorizes room membership; leaf workers execute as the Agent owner. */
export class ChatCoordinator {
  #timer: ReturnType<typeof setInterval> | undefined;
  #pending: Promise<void> | null = null;
  #closed = false;
  constructor(
    readonly store: ChatStore,
    readonly directory: ChatDirectory,
    readonly execution: ChatExecutionPort,
  ) {}
  start(): void {
    if (this.#closed || this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.wake(), 500);
    this.#timer.unref?.();
    this.wake();
  }
  wake(): void {
    void this.tick().catch(() => {});
  }
  close(): void {
    this.#closed = true;
    clearInterval(this.#timer);
  }
  #allowed(run: ChatRun): boolean {
    const userId = run.initiatorUserId ?? (run.author.kind === "human" ? run.author.id.slice("human:".length) : null);
    if (userId === null || !this.store.runAllowed(run)) return false;
    const agent = this.directory.get(userId, run);
    return agent !== null && agent.revision === run.agentRevision &&
      (run.roomKind !== "group" || agent.pzoneAccess !== "off");
  }
  #routeRelays(): void {
    for (const { message, run } of this.store.pendingRelays()) {
      if (this.#closed) return;
      const targets = this.#allowed(run)
        ? // A reply addresses the names its author actually saw. This also lets
        // queued runs finish safely across display-name migrations.
        mentionedAgents(message.body, run.context?.members ?? this.store.roomMembers(run.roomId)).flatMap(actor => {
          if (!this.store.isActorMember(actor.id, run.roomId) || actor.ownerAccountId === undefined || actor.agentId === undefined) return [];
          const agent = this.directory.get(run.initiatorUserId!, { ownerAccountId: actor.ownerAccountId, agentId: actor.agentId });
          return agent !== null && agent.pzoneAccess !== "off" ? [agent] : [];
        })
        : [];
      // Routing and its idempotency marker commit together, including empty/revoked targets.
      this.store.relay(message.id, targets);
    }
  }
  async #cancel(run: ChatRun): Promise<void> {
    if (this.#closed) return;
    // Persist before awaiting a worker. Restarts/network failures must not reopen admission.
    this.store.cancel(run.runId);
    try {
      await this.execution.cancel(run);
      if (!this.#closed) { this.store.acknowledgeCancellation(run.runId); this.execution.release?.(run); }
    } catch {
      /* Durable cancellation retries on the next tick. */
    }
  }
  async #advance(run: ChatRun): Promise<void> {
    if (this.#closed) return;
    try {
      if (!this.#allowed(run)) {
        await this.#cancel(run);
        return;
      }
      if (Date.now() - run.createdAt > CHAT_RUN_TIMEOUT_MS) {
        this.store.fail(run.runId);
        await this.#cancel(run);
        return;
      }
      if (run.status === "queued") {
        await this.execution.dispatch(run);
        if (this.#closed) return;
        if (!this.#allowed(run)) {
          await this.#cancel(run);
          return;
        }
        this.store.markRunning(run.runId);
      }
      const page = await this.execution.poll(run);
      if (this.#closed) return;
      if (!this.#allowed(run)) {
        await this.#cancel(run);
        return;
      }
      for (const event of page.events) {
        if (!this.#allowed(run)) {
          await this.#cancel(run);
          return;
        }
        this.store.output(run.runId, event.sequence, event.output);
      }
      if (page.complete) { this.store.finish(run.runId); this.execution.release?.(run); }
    } catch (error) {
      if (this.#closed) return;
      if (
        error instanceof ChatError &&
        error.code === "invalid_worker_response"
      ) {
        if (this.#allowed(run)) this.store.fail(run.runId);
        await this.#cancel(run);
      } else if (
        error instanceof ChatError &&
        [400, 403, 404, 409].includes(error.status)
      )
        await this.#cancel(run);
      // Transport failures retry the same persisted run/message IDs, never a new invocation.
    }
  }
  tick(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#pending !== null) return this.#pending;
    const pending = (async () => {
      this.#routeRelays();
      const queue = [
        ...this.store.pendingCancellations(),
        ...this.store.activeRuns(),
      ];
      // Bounded worker concurrency prevents one slow account from blocking every other account.
      await Promise.all(
        Array.from({ length: Math.min(8, queue.length) }, async () => {
          while (!this.#closed) {
            const run = queue.shift();
            if (run === undefined) return;
            if (isChatRunCancelledOrFailed(run.status))
              await this.#cancel(run);
            else await this.#advance(run);
          }
        }),
      );
      this.#routeRelays();
    })().finally(() => {
      if (this.#pending === pending) this.#pending = null;
    });
    this.#pending = pending;
    return pending;
  }
}
