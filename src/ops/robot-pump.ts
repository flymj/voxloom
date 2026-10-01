import type { Registry } from "../storage/registry.ts";
import type { OpsTaskScope } from "./ops-task-schema.ts";
import type { OpsTaskStore } from "./ops-task-store.ts";
import {
  deliverOutbox, projectOutboxItems, type OutboxSender, type RobotOutboxStore, type TaskFacts,
} from "./robot-outbox.ts";
import type { RobotSubscription, RobotSubscriptionStore } from "./robot-subscription.ts";

export interface RobotSubscriptionPumpOptions {
  registry: Registry;
  subscriptions: RobotSubscriptionStore;
  outbox: RobotOutboxStore;
  sender: OutboxSender;
  tasks: OpsTaskStore;
  /** Trusted account operator identity, same value the Console OpsAdmin uses. */
  operatorId: string;
  /** Credential values that must never leave in a push. */
  knownSecrets?: () => readonly string[];
  now?: () => number;
  eventPageSize?: number;
}
export interface PumpReport { projected: number; delivered: number; subscriptions: number }

/** Event-driven outbound publication for board tasks. It only reads durable task
 * facts and the owner's subscriptions; it never mutates task state, never grants
 * execution authority and never treats a failed push as an execution fact. */
export class RobotSubscriptionPump {
  readonly #options: RobotSubscriptionPumpOptions;
  constructor(options: RobotSubscriptionPumpOptions) {
    if (typeof options.operatorId !== "string" || options.operatorId.trim() === "") {
      throw new Error("robot subscription pump requires the trusted operator identity");
    }
    if (options.eventPageSize !== undefined && (!Number.isSafeInteger(options.eventPageSize) ||
      options.eventPageSize < 1 || options.eventPageSize > 100)) {
      throw new Error("robot subscription pump page size is invalid");
    }
    this.#options = options;
  }

  async pumpScope(scope: { boardId: string; installationId: string; agentId: string }): Promise<PumpReport> {
    const report: PumpReport = { projected: 0, delivered: 0, subscriptions: 0 };
    for (const subscription of this.#options.subscriptions.listActive(scope.boardId, scope.installationId, scope.agentId)) {
      const pumped = await this.pumpSubscription(subscription);
      report.projected += pumped.projected;
      report.delivered += pumped.delivered;
      report.subscriptions += 1;
    }
    return report;
  }

  async pumpSubscription(subscription: RobotSubscription): Promise<{ projected: number; delivered: number }> {
    const now = (this.#options.now ?? Date.now)();
    const scope = this.scopeFor(subscription);
    if (scope === null || !subscription.enabled) return { projected: 0, delivered: 0 };
    // Page the board fully: stopping at the first page would silently stop
    // publishing for every task beyond the page limit in the current epoch.
    const taskIds: string[] = [];
    if (subscription.taskScope === null) {
      let after: number | undefined;
      for (;;) {
        const page = this.#options.tasks.listBoard(scope, { limit: 100, ...(after === undefined ? {} : { after }) });
        for (const task of page.items) taskIds.push(task.taskId);
        if (page.nextCursor === null) break;
        after = page.nextCursor;
      }
    } else {
      taskIds.push(subscription.taskScope);
    }
    let projected = 0;
    for (const taskId of taskIds) {
      const task = this.#options.tasks.get(taskId);
      if (task === null || !sameScope(task.scope, scope)) continue;
      // Per-task high-water mark: task cursors are per-task counters.
      const cursor = this.#options.outbox.highestCursorForTask(subscription.subscriptionId, task.taskId);
      const page = this.#options.tasks.events(task.taskId, task.scope, { after: cursor, limit: this.#options.eventPageSize ?? 50 });
      if (page.items.length === 0) continue;
      const facts: TaskFacts = { taskId: task.taskId, status: task.status, prompt: task.prompt, createdAt: task.createdAt,
        explicitTargetIds: [...task.explicitTargetIds],
        targetDisplayNames: Object.fromEntries(task.snapshot.targets.map(ref => [ref.targetId, ref.targetId])),
        result: task.result === null ? null : {
          ...(task.result.summary === undefined ? {} : { summary: task.result.summary }),
          limitations: [...task.result.limitations],
        } };
      const items = projectOutboxItems({ subscription, events: page.items, taskFacts: facts, now,
        existingSourceEventIds: this.#options.outbox.sourceEventIds(subscription.subscriptionId),
        knownSecrets: [...(this.#options.knownSecrets?.() ?? [])] });
      if (items.length > 0) {
        this.#options.outbox.enqueue(items, now);
        projected += items.length;
      }
    }
    const delivered = await deliverOutbox({ outbox: this.#options.outbox, subscription, sender: this.#options.sender, now,
      expectedEpoch: scope.bindingEpoch,
      epochOfTask: id => this.#options.tasks.get(id)?.scope.bindingEpoch ?? null });
    return { projected, delivered };
  }

  /** The current binding epoch of the retained installation; a rebind moves tasks
   * to a new epoch and old-epoch history is deliberately not re-broadcast. */
  private scopeFor(subscription: RobotSubscription): OpsTaskScope | null {
    const installation = this.#options.registry.getInstallation(subscription.installationId);
    if (installation === null || installation.provider !== "board" || installation.connectionId !== subscription.boardId ||
      installation.agentId !== subscription.agentId) return null;
    return { provider: "board", boardId: subscription.boardId, installationId: subscription.installationId,
      bindingEpoch: installation.bindingEpoch, agentId: subscription.agentId, operatorId: this.#options.operatorId };
  }
}

function sameScope(actual: OpsTaskScope, expected: OpsTaskScope): boolean {
  return actual.provider === expected.provider && actual.boardId === expected.boardId &&
    actual.installationId === expected.installationId && actual.bindingEpoch === expected.bindingEpoch &&
    actual.agentId === expected.agentId && actual.operatorId === expected.operatorId;
}
