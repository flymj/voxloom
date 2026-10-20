import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AutomationScheduler, ensureLocalAutomationResources, type AutomationRuntimePort } from "../src/automation/scheduler.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const scratch: string[] = [];
const savedActive = process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE;
afterEach(() => {
  if (savedActive === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE;
  else process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE = savedActive;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function runRoutine(options: { workspaceWrite: boolean; allow: boolean; readOnlyDirectories?: boolean }) {
  delete process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE;
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-sched-ws-"));
  scratch.push(dataDir);
  const paths = resolvePaths(dataDir);
  const registry = Registry.open(paths.registryDb);
  const now = 10_000;
  try {
    writeSettings(paths, { workspaceWriteWithoutSandbox: options.allow });
    const resources = ensureLocalAutomationResources(registry, paths, now);
    const agent = registry.createAgent({
      displayName: "Routine Agent",
      modelId: "fixture:model",
      instructions: "Return the result.",
      ...(options.readOnlyDirectories === true ? { workspaceDirectories: [{ kind: "home" as const, path: "", access: "read_only" as const, isDefault: true }] } : {}),
      limits: {},
      knowloomKb: null,
    });
    registry.createRoutine({
      displayName: "Pulse",
      agentId: agent.agentId,
      message: "Report status",
      everySeconds: 60,
      workspacePoolId: resources.workspacePoolId,
      firstRunAt: now,
      workspaceWrite: options.workspaceWrite,
    });
    const inputs: GenericRunInput[] = [];
    const runtime: AutomationRuntimePort = {
      run: async (input) => {
        inputs.push(input);
        return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: "r", status: "completed", resultText: "ok", errorText: "" };
      },
    };
    const scheduler = new AutomationScheduler({ registry, runtime, paths, nodeId: resources.nodeId, workerId: "w", leaseMs: 3_000, now: () => now });
    await scheduler.tick(now);
    await scheduler.stop();
    expect(inputs).toHaveLength(1);
    return { input: inputs[0]!, home: join(paths.agentHomesDir, agent.agentId) };
  } finally {
    registry.close();
  }
}

test("workspaceWrite routine writes into the agent home when allowed", async () => {
  const { input, home } = await runRoutine({ workspaceWrite: true, allow: true });
  expect(input.requestedCapabilities).toEqual(["read", "write"]);
  expect(input.workspaceRoot).toBeUndefined();
  expect(input.workspaceId).toBeDefined();
  expect(input.repositoryRoot).toBe(realpathSync(home));
  expect(input.repositories?.[0]?.accessMode).toBe("controlled_write");
  expect(input.instructions.join("\n")).toContain("modify files only inside the Agent working directories");
});

test("workspaceWrite routine that is not allowed stays read-only and says why", async () => {
  const { input } = await runRoutine({ workspaceWrite: true, allow: false });
  expect(input.requestedCapabilities).toEqual(["read"]);
  expect(input.workspaceRoot).toContain("resource-workspaces/run-");
  expect(input.repositoryRoot).toBeUndefined();
  expect(input.instructions.join("\n")).toContain("定时任务的工作目录写入未生效：未启用沙箱");
});

test("workspaceWrite routine on an Agent whose directories are all read-only stays read", async () => {
  const { input } = await runRoutine({ workspaceWrite: true, allow: true, readOnlyDirectories: true });
  expect(input.requestedCapabilities).toEqual(["read"]);
  expect(input.instructions.join("\n")).toContain("定时任务的工作目录写入未生效：Agent 的工作目录都是只读");
});

test("a routine without the switch is unchanged", async () => {
  const { input } = await runRoutine({ workspaceWrite: false, allow: true });
  expect(input.requestedCapabilities).toEqual(["read"]);
  expect(input.workspaceRoot).toContain("resource-workspaces/run-");
  expect(input.instructions.join("\n")).not.toContain("写入未生效");
});
