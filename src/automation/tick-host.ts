import type { VoxLoomPaths } from "../config/paths.ts";
import { RuntimeHost } from "../runtime/runtime-host.ts";
import { Registry } from "../storage/registry.ts";
import {
  AutomationScheduler,
  ensureLocalAutomationResources,
  type AutomationTickResult,
} from "./scheduler.ts";

export async function runAutomationTick(
  paths: VoxLoomPaths,
  options: { untilIdle: boolean; maxJobs: number },
): Promise<{
  nodeId: string;
  results: AutomationTickResult[];
}> {
  const registry = Registry.open(paths.registryDb);
  let runtime: RuntimeHost | null = null;
  try {
    const resources = ensureLocalAutomationResources(registry, paths);
    runtime = await RuntimeHost.start({ paths, sessionStore: registry });
    const scheduler = new AutomationScheduler({
      registry,
      runtime,
      paths,
      nodeId: resources.nodeId,
      workerId: `voxloom-tick:${process.pid}`,
      leaseMs: 30_000,
    });
    const results = options.untilIdle
      ? await scheduler.runUntilIdle(options.maxJobs)
      : [await scheduler.tick()];
    await scheduler.stop();
    return { nodeId: resources.nodeId, results };
  } finally {
    if (runtime !== null) await runtime.close();
    registry.close();
  }
}
