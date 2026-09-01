#!/usr/bin/env bun
import { resolvePaths } from "../src/config/paths.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { verifyCodingProjection } from "../src/coding/coding-projection-verifier.ts";
import {
  eventSourcedCodingTaskIds,
  repairMissingActivationResendApprovals,
  repairProjectionOnlyCodingContinuations,
  repairProjectionOnlyCodingDeliverySchedules,
} from "../src/coding/coding-event-repair.ts";
import { CodingTaskOutboxReconciler } from "../src/coding/task-outbox-reconciler.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const args = Bun.argv.slice(2);
const dataDirIndex = args.indexOf("--data-dir");
if (dataDirIndex >= 0 && args[dataDirIndex + 1]?.startsWith("--") !== false) {
  throw new Error("--data-dir requires a value");
}
const paths = resolvePaths(dataDirIndex >= 0 ? args[dataDirIndex + 1] : undefined);
const json = args.includes("--json");
const registry = Registry.open(paths.registryDb);
const workspaces = new WorkspaceManager(paths.workspacesDir);
try {
  const reconciler = new CodingTaskOutboxReconciler({ registry, workspaces });
  const reports = registry.listInstallations().map((installation) => {
    const store = workspaces.open(installation);
    const continuationRepairs = repairProjectionOnlyCodingContinuations(
      store,
      installation.provider,
    );
    store.projectionRunner().rebuild(codingEventProjector);
    const activationRepairs = repairMissingActivationResendApprovals(store);
    store.projectionRunner().rebuild(codingEventProjector);
    const repairedDeliveries = repairProjectionOnlyCodingDeliverySchedules(
      store,
      registry,
      installation.installationId,
      Date.now(),
    );
    const repairedLegacySchedules = eventSourcedCodingTaskIds(store)
      .map((taskId) => ({
        taskId,
        disabledScheduleCount:
          registry.disableLegacyCodingTaskMessageSchedules(taskId, Date.now()),
      }))
      .filter((repair) => repair.disabledScheduleCount > 0);
    store.projectionRunner().rebuild(codingEventProjector);
    const outbox = reconciler.reconcileInstallation(installation, Date.now());
    const repaired = [...continuationRepairs, ...activationRepairs];
    return {
      installationId: installation.installationId,
      repaired,
      repairedDeliveries,
      repairedLegacySchedules,
      outbox,
      verification: verifyCodingProjection(store),
    };
  });
  const result = {
    schemaVersion: "voxloom.coding-projection-repair.v2",
    repairedAttemptCount: reports.reduce(
      (count, report) => count + report.repaired.length,
      0,
    ),
    repairedDeliveryCount: reports.reduce(
      (count, report) => count + report.repairedDeliveries.length,
      0,
    ),
    repairedLegacyScheduleCount: reports.reduce(
      (count, report) =>
        count + report.repairedLegacySchedules.reduce(
          (installationCount, repair) =>
            installationCount + repair.disabledScheduleCount,
          0,
        ),
      0,
    ),
    matches: reports.every((report) => report.verification.matches),
    reports,
  };
  process.stdout.write(`${json ? JSON.stringify(result) : JSON.stringify(result, null, 2)}\n`);
  if (!result.matches) process.exitCode = 1;
} finally {
  workspaces.close();
  registry.close();
}
