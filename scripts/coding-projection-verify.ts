#!/usr/bin/env bun
import { CodingEventImporter } from "../src/coding/coding-event-import.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { verifyCodingProjection } from "../src/coding/coding-projection-verifier.ts";
import { intakeEventProjector } from "../src/intake/intake-events.ts";
import { resolvePaths } from "../src/config/paths.ts";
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
  const installations = registry.listInstallations();
  const reports = installations.map((installation) => {
    const store = workspaces.open(installation);
    const imported = new CodingEventImporter(store).importAll({
      channel: installation.provider,
    });
    for (const task of store.listLogicalCodingTasks()) {
      const eventSourced = store.domainEvents().readAggregate("coding_task", task.taskId)
        .some((event) => event.eventType === "CodingTaskAdmitted");
      if (eventSourced) {
        registry.disableLegacyCodingTaskMessageSchedules(task.taskId, Date.now());
      }
    }
    const projection = verifyCodingProjection(store);
    const checkpoint = store.domainEvents().loadCheckpoint(codingEventProjector.name);
    const latestPosition = store.domainEvents().latestPosition();
    const intakeCheckpoint = store.domainEvents().loadCheckpoint(intakeEventProjector.name);
    return {
      importedTaskCount: imported.filter((item) =>
        store.domainEvents().readCommand(`legacy-import:${item.taskId}`).length > 0
      ).length,
      latestPosition,
      checkpointPosition: checkpoint?.globalPosition ?? 0,
      lag: Math.max(0, latestPosition - (checkpoint?.globalPosition ?? 0)),
      ...projection,
      intakeProjection: {
        ...projection.intakeProjection,
        checkpointPosition: intakeCheckpoint?.globalPosition ?? 0,
        lag: Math.max(0, latestPosition - (intakeCheckpoint?.globalPosition ?? 0)),
      },
    };
  });
  const result = {
    schemaVersion: "voxloom.coding-projection-release-gate.v1",
    installationCount: installations.length,
    matches: reports.every((report) =>
      report.matches &&
      report.lag === 0 &&
      report.intakeProjection.lag === 0 &&
      report.intakeProjection.matches
    ),
    reports,
  };
  process.stdout.write(`${json ? JSON.stringify(result) : JSON.stringify(result, null, 2)}\n`);
  if (!result.matches) process.exitCode = 1;
} finally {
  workspaces.close();
  registry.close();
}
