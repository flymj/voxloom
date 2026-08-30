import type {
  InstallationWorkspaceIdentity,
  WorkspaceManager,
} from "../workspaces/workspace-manager.ts";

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
