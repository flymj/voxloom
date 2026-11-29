import type {
  InstallationWorkspaceIdentity,
  WorkspaceManager,
} from "../workspaces/workspace-manager.ts";
import { canonicalDigest } from "./canonical-digest.ts";
import type {
  CodingAttemptQueuedV1,
  CodingDeliveryRecoveryRequestedV1,
  CodingDeliveryRequestedV1,
  CodingDeliveryStartedV1,
} from "./coding-events.ts";

const REGISTRY_SCHEDULE_PROJECTION = "coding-registry-schedule-v1";

export interface CodingTaskOutboxRegistry {
  ensureCodingAttemptSchedule(input: {
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  getCodingAttemptSchedule?(attemptId: string): {
    status: string;
    installationId: string;
  } | null;
  resumeCodingAttemptSchedule?(
    attemptId: string,
    availableAt: number,
  ): unknown;
  ensureCodingDeliverySchedule(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
  }): unknown;
  getCodingDeliverySchedule?(deliveryId: string): { attemptCount: number } | null;
  recoverDeadLetterCodingDeliverySchedule?(input: {
    deliveryId: string;
    attemptId: string;
    installationId: string;
    availableAt: number;
    recoveredAt: number;
    expectedAttemptCount: number;
    recoverySequence: number;
  }): unknown;
}

export interface CodingTaskOutboxReconcilerOptions {
  registry: CodingTaskOutboxRegistry;
  workspaces: WorkspaceManager;
}

export interface CodingTaskOutboxReconcileResult {
  attemptsMaterialized: number;
  deliveriesMaterialized: number;
}

/**
 * Bridges installation-owned workspace transactions into the global lease
 * registry. The registry rows contain opaque identifiers only; executable
 * specifications, permissions and user content stay in the private workspace.
 */
export class CodingTaskOutboxReconciler {
  readonly #registry: CodingTaskOutboxRegistry;
  readonly #workspaces: WorkspaceManager;

  constructor(options: CodingTaskOutboxReconcilerOptions) {
    this.#registry = options.registry;
    this.#workspaces = options.workspaces;
  }

  reconcileInstallation(
    identity: InstallationWorkspaceIdentity,
    now: number,
  ): CodingTaskOutboxReconcileResult {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("coding task outbox reconciliation time is invalid");
    }
    const store = this.#workspaces.open(identity);
    let attemptsMaterialized = 0;
    let deliveriesMaterialized = 0;

    const eventStore = store.domainEvents();
    const checkpoint = eventStore.loadCheckpoint(REGISTRY_SCHEDULE_PROJECTION);
    if (checkpoint !== null && checkpoint.projectionVersion !== 1) {
      throw new Error("coding registry schedule projection version changed");
    }
    let position = checkpoint?.globalPosition ?? 0;
    while (true) {
      const page = eventStore.readAfter(position, 200);
      if (page.length === 0) break;
      for (const event of page) {
        if (event.globalPosition !== position + 1) {
          throw new Error("coding registry schedule event position is not contiguous");
        }
        if (event.eventType === "CodingAttemptQueued") {
          const payload = event.payload as CodingAttemptQueuedV1;
          const attempt = store.getCodingTaskAttempt(payload.attemptId);
          if (attempt === null) {
            throw new Error(`coding attempt ${payload.attemptId} not found`);
          }
          const scheduled = this.#registry.getCodingAttemptSchedule?.(
            payload.attemptId,
          );
          if (
            scheduled?.status === "waiting_user" &&
            attempt.status === "queued" &&
            this.#registry.resumeCodingAttemptSchedule !== undefined
          ) {
            this.#registry.resumeCodingAttemptSchedule(
              payload.attemptId,
              payload.availableAt,
            );
          } else {
            this.#registry.ensureCodingAttemptSchedule({
              attemptId: payload.attemptId,
              installationId: identity.installationId,
              availableAt: payload.availableAt,
            });
          }
          store.markCodingScheduleIntentMaterialized(payload.attemptId, now);
          attemptsMaterialized += 1;
        } else if (
          event.eventType === "AcceptanceDeliveryRequested" ||
          event.eventType === "TerminalDeliveryRequested"
        ) {
          const payload = event.payload as CodingDeliveryRequestedV1;
          this.#registry.ensureCodingDeliverySchedule({
            deliveryId: payload.delivery.deliveryId,
            attemptId: payload.delivery.attemptId,
            installationId: identity.installationId,
            availableAt: payload.delivery.createdAt,
          });
          store.markCodingDeliveryScheduleIntentMaterialized(
            payload.delivery.deliveryId,
            now,
          );
          deliveriesMaterialized += 1;
        } else if (event.eventType === "CodingDeliveryRecoveryRequested") {
          const payload = event.payload as CodingDeliveryRecoveryRequestedV1;
          if (
            this.#registry.getCodingDeliverySchedule === undefined ||
            this.#registry.recoverDeadLetterCodingDeliverySchedule === undefined
          ) {
            throw new Error("coding delivery recovery schedule support is unavailable");
          }
          // Registry increments this counter before the sender appends its start
          // event. Read it first to fence a claim concurrent with this replay,
          // including old repair events that predate a recorded delivery start.
          const scheduled = this.#registry.getCodingDeliverySchedule(payload.deliveryId);
          if (scheduled === null) {
            throw new Error(`coding delivery schedule ${payload.deliveryId} not found`);
          }
          const starts = eventStore.readAggregate("coding_delivery", payload.deliveryId)
            .filter((item) => item.eventType === "CodingDeliveryStarted");
          const priorStart = starts.findLast((item) => item.aggregateSequence < event.aggregateSequence);
          const nextStart = starts.find((item) => item.aggregateSequence > event.aggregateSequence);
          const expectedAttemptCount = priorStart !== undefined
            ? (priorStart.payload as CodingDeliveryStartedV1).attemptNumber
            : nextStart !== undefined
            ? (nextStart.payload as CodingDeliveryStartedV1).attemptNumber - 1
            : scheduled.attemptCount;
          this.#registry.recoverDeadLetterCodingDeliverySchedule({
            deliveryId: payload.deliveryId,
            attemptId: payload.attemptId,
            installationId: identity.installationId,
            availableAt: payload.availableAt,
            recoveredAt: payload.recoveredAt,
            expectedAttemptCount,
            recoverySequence: event.aggregateSequence,
          });
          store.markCodingDeliveryScheduleIntentMaterialized(
            payload.deliveryId,
            now,
          );
          deliveriesMaterialized += 1;
        }
        position = event.globalPosition;
      }
      eventStore.saveCheckpoint({
        projectionName: REGISTRY_SCHEDULE_PROJECTION,
        projectionVersion: 1,
        globalPosition: position,
        stateDigest: canonicalDigest({
          installationId: identity.installationId,
          globalPosition: position,
          lastEventId: page.at(-1)!.eventId,
        }),
      });
    }

    for (const intent of store.listPendingCodingScheduleIntents()) {
      if (intent.installationId !== identity.installationId) {
        throw new Error("coding attempt schedule intent belongs to another installation");
      }
      const attempt = store.getCodingTaskAttempt(intent.attemptId);
      if (attempt === null) {
        throw new Error(`coding attempt ${intent.attemptId} not found`);
      }
      const task = store.getLogicalCodingTask(attempt.taskId);
      if (task === null || task.installationId !== identity.installationId) {
        throw new Error("coding attempt schedule intent has no owned logical task");
      }
      if (store.hasIncompleteScopedCodingAdmission(task.taskId, attempt.attemptId)) continue;
      const scheduled = this.#registry.getCodingAttemptSchedule?.(intent.attemptId);
      if (
        scheduled?.status === "waiting_user" &&
        attempt.status === "queued" &&
        this.#registry.resumeCodingAttemptSchedule !== undefined
      ) {
        this.#registry.resumeCodingAttemptSchedule(
          intent.attemptId,
          intent.availableAt,
        );
      } else {
        this.#registry.ensureCodingAttemptSchedule({
          attemptId: intent.attemptId,
          installationId: identity.installationId,
          availableAt: intent.availableAt,
        });
      }
      store.markCodingScheduleIntentMaterialized(intent.attemptId, now);
      attemptsMaterialized += 1;
    }

    for (const intent of store.listPendingCodingDeliveryScheduleIntents()) {
      if (intent.installationId !== identity.installationId) {
        throw new Error("coding delivery schedule intent belongs to another installation");
      }
      const delivery = store.getCodingTaskDelivery(intent.deliveryId);
      if (delivery === null || delivery.attemptId !== intent.attemptId) {
        throw new Error("coding delivery schedule intent has no matching delivery");
      }
      const attempt = store.getCodingTaskAttempt(intent.attemptId);
      if (attempt === null) {
        throw new Error(`coding attempt ${intent.attemptId} not found`);
      }
      const task = store.getLogicalCodingTask(attempt.taskId);
      if (task === null || task.installationId !== identity.installationId) {
        throw new Error("coding delivery schedule intent has no owned logical task");
      }
      if (store.hasIncompleteScopedCodingAdmission(task.taskId, attempt.attemptId)) continue;
      this.#registry.ensureCodingDeliverySchedule({
        deliveryId: intent.deliveryId,
        attemptId: intent.attemptId,
        installationId: identity.installationId,
        availableAt: intent.availableAt,
      });
      store.markCodingDeliveryScheduleIntentMaterialized(intent.deliveryId, now);
      deliveriesMaterialized += 1;
    }

    return { attemptsMaterialized, deliveriesMaterialized };
  }
}
