import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AutomationScheduler,
  ensureLocalAutomationResources,
  type AutomationRuntimePort,
} from "../src/automation/scheduler.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const scratch: string[] = [];

function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(path);
  return path;
}

async function subprocessCli(dataDir: string, args: string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const process = Bun.spawn(
    ["bun", "src/main.ts", "--data-dir", dataDir, ...args, "--json"],
    { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

afterEach(() => {
  delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;
  for (const path of scratch.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("automation resources and routines", () => {
  test("CLI rotates a DingTalk secret without reflecting it", async () => {
    const dataDir = temporaryDirectory("voxloom-channel-rotate-");
    await runCli(["--data-dir", dataDir, "init", "--json"]);
    process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = "initial-private-secret";
    const createdResult = await runCli([
      "--data-dir",
      dataDir,
      "channel",
      "add",
      "--name",
      "DingTalk",
      "--client-id",
      "rotate-client",
      "--robot-code",
      "rotate-robot",
      "--json",
    ]);
    const created = JSON.parse(createdResult.stdout) as {
      connectionId: string;
      revision: number;
      secretGeneration: number;
    };
    process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = "rotated-private-secret";
    const rotatedResult = await runCli([
      "--data-dir",
      dataDir,
      "channel",
      "rotate-secret",
      "--connection",
      created.connectionId,
      "--expected-revision",
      String(created.revision),
      "--json",
    ]);
    expect(rotatedResult.code).toBe(0);
    expect(rotatedResult.stdout).not.toContain("rotated-private-secret");
    expect(JSON.parse(rotatedResult.stdout)).toMatchObject({
      secretGeneration: created.secretGeneration + 1,
      revision: created.revision + 1,
    });
  });

  // Several cold CLI processes share this test's wall-clock budget.
  test("CLI covers settings, model providers, models, and Runtime Skill roots", async () => {
    const dataDir = temporaryDirectory("voxloom-config-cli-");
    await runCli(["--data-dir", dataDir, "init", "--json"]);

    const configured = await runCli([
      "--data-dir",
      dataDir,
      "config",
      "set",
      "--knowloom-mcp-url",
      "http://127.0.0.1:9200/mcp/",
      "--json",
    ]);
    expect(JSON.parse(configured.stdout)).toMatchObject({
      knowloomMcpUrl: "http://127.0.0.1:9200/mcp/",
    });

    const provider = await subprocessCli(dataDir, [
      "provider",
      "upsert",
      "--provider",
      "fixture",
      "--label",
      "Fixture",
      "--base-url",
      "http://127.0.0.1:9/v1",
      "--api-key",
      "sk-private-fixture",
      "--format",
      "openai-responses",
    ]);
    expect(provider.code).toBe(0);
    expect(provider.stdout).not.toContain("sk-private-fixture");
    const model = await subprocessCli(dataDir, [
      "model",
      "upsert",
      "--model",
      "fixture:one",
      "--provider",
      "fixture",
      "--upstream-model",
      "one",
      "--label",
      "One",
      "--format",
      "openai-responses",
    ]);
    expect(model.code).toBe(0);
    expect(model.stdout).toContain("openai-responses");
    const catalog = await subprocessCli(dataDir, [
      "model",
      "list",
    ]);
    expect(catalog.stdout).toContain("fixture:one");
    expect(catalog.stdout).not.toContain("sk-private-fixture");

    const skillRoot = join(dataDir, "operator-skills");
    mkdirSync(skillRoot);
    const added = await subprocessCli(dataDir, [
      "skill-root",
      "add",
      "--path",
      skillRoot,
    ]);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain(skillRoot);
  }, 30_000);

  test("CLI initializes and configures the local node, pools, routines, and plans jobs", async () => {
    const dataDir = temporaryDirectory("voxloom-automation-cli-");
    const initialized = await runCli(["--data-dir", dataDir, "init", "--json"]);
    expect(initialized.code).toBe(0);
    const resources = JSON.parse(initialized.stdout) as {
      nodeId: string;
      workspacePoolId: string;
    };

    const nodes = await runCli(["--data-dir", dataDir, "node", "list", "--json"]);
    expect(JSON.parse(nodes.stdout)).toEqual([
      expect.objectContaining({
        nodeId: resources.nodeId,
        local: true,
        enabled: true,
      }),
    ]);

    const extraRoot = join(dataDir, "extra-pool");
    mkdirSync(extraRoot);
    const poolResult = await runCli([
      "--data-dir",
      dataDir,
      "workspace-pool",
      "add",
      "--name",
      "Extra",
      "--path",
      extraRoot,
      "--labels",
      "project-a,fast",
      "--max-concurrent-leases",
      "2",
      "--json",
    ]);
    expect(poolResult.code).toBe(0);
    const pool = JSON.parse(poolResult.stdout) as { workspacePoolId: string };

    const agentResult = await runCli([
      "--data-dir",
      dataDir,
      "agent",
      "add",
      "--name",
      "Routine Agent",
      "--model",
      "fixture:model",
      "--instructions",
      "Return the requested report.",
      "--json",
    ]);
    const agent = JSON.parse(agentResult.stdout) as { agentId: string };
    const routineResult = await runCli([
      "--data-dir",
      dataDir,
      "routine",
      "add",
      "--name",
      "Pulse",
      "--agent",
      agent.agentId,
      "--message",
      "Report current status",
      "--every-seconds",
      "60",
      "--workspace-pool",
      pool.workspacePoolId,
      "--json",
    ]);
    expect(routineResult.code).toBe(0);
    const routine = JSON.parse(routineResult.stdout) as { routineId: string };
    const jobResult = await runCli([
      "--data-dir",
      dataDir,
      "routine",
      "run-now",
      "--routine",
      routine.routineId,
      "--json",
    ]);
    const job = JSON.parse(jobResult.stdout) as { jobId: string; revision: number };
    const plan = await runCli([
      "--data-dir",
      dataDir,
      "job",
      "plan",
      "--job",
      job.jobId,
      "--json",
    ]);
    expect(JSON.parse(plan.stdout)).toMatchObject({
      runnable: true,
      nodeId: resources.nodeId,
      workspacePoolId: pool.workspacePoolId,
    });
    const cancelled = await runCli([
      "--data-dir",
      dataDir,
      "job",
      "cancel",
      "--job",
      job.jobId,
      "--expected-revision",
      String(job.revision),
      "--json",
    ]);
    const cancelledJob = JSON.parse(cancelled.stdout) as {
      status: string;
      revision: number;
    };
    expect(cancelledJob.status).toBe("cancelled");
    const retried = await runCli([
      "--data-dir",
      dataDir,
      "job",
      "retry",
      "--job",
      job.jobId,
      "--expected-revision",
      String(cancelledJob.revision),
      "--json",
    ]);
    expect(JSON.parse(retried.stdout)).toMatchObject({
      status: "queued",
      revision: cancelledJob.revision + 1,
    });
  });

  test("a due routine runs in an allocated workspace and releases its lease", async () => {
    const dataDir = temporaryDirectory("voxloom-automation-scheduler-");
    const paths = resolvePaths(dataDir);
    const registry = Registry.open(paths.registryDb);
    const now = 10_000;
    try {
      const resources = ensureLocalAutomationResources(registry, paths, now);
      const agent = registry.createAgent({
        displayName: "Routine Agent",
        modelId: "fixture:model",
        instructions: "Return the result.",
        capabilityPacks: ["assistant"],
        limits: {},
        knowloomKb: null,
      });
      const routine = registry.createRoutine({
        displayName: "Pulse",
        agentId: agent.agentId,
        message: "Report status",
        everySeconds: 60,
        workspacePoolId: resources.workspacePoolId,
        firstRunAt: now,
      });
      const inputs: GenericRunInput[] = [];
      const runtime: AutomationRuntimePort = {
        run: async (input) => {
          inputs.push(input);
          return {
            correlationId: input.correlationId,
            runtimeSessionId: "session-1",
            runtimeRunId: "run-1",
            status: "completed",
            resultText: "healthy",
            errorText: "",
          };
        },
      };
      const scheduler = new AutomationScheduler({
        registry,
        runtime,
        paths,
        nodeId: resources.nodeId,
        workerId: "test-worker",
        leaseMs: 3_000,
        now: () => now,
      });

      const result = await scheduler.tick(now);
      expect(result).toMatchObject({
        materializedJobs: 1,
        completedJobId: expect.any(String),
        failedJobId: null,
      });
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        message: "Report status",
        requestedCapabilities: ["read"],
        workspaceRoot: expect.stringContaining("resource-workspaces/run-"),
      });
      const jobs = registry.listAutomationJobs({ routineId: routine.routineId });
      expect(jobs).toEqual([
        expect.objectContaining({
          status: "completed",
          resultText: "healthy",
          attemptCount: 1,
        }),
      ]);
      expect(registry.listResourceLeases({ jobId: jobs[0]!.jobId })).toEqual([
        expect.objectContaining({ state: "released" }),
      ]);
      await scheduler.stop();
    } finally {
      registry.close();
    }
  });

  test("a queued routine runs with its pinned Agent revision and Skill references", async () => {
    const dataDir = temporaryDirectory("voxloom-automation-skill-revision-");
    const paths = resolvePaths(dataDir);
    const registry = Registry.open(paths.registryDb);
    const now = 20_000;
    try {
      const resources = ensureLocalAutomationResources(registry, paths, now);
      const pinnedSkill = { name: "daily-report", digest: "a".repeat(64) };
      const latestSkill = { name: "daily-report", digest: "b".repeat(64) };
      const pinned = registry.createAgent({
        displayName: "Routine Agent",
        modelId: "fixture:pinned",
        thinkingEffort: "low",
        instructions: "Use the pinned instructions.",
        capabilityPacks: ["assistant"],
        skills: [pinnedSkill],
      });
      const routine = registry.createRoutine({
        displayName: "Pinned pulse",
        agentId: pinned.agentId,
        message: "Report status",
        everySeconds: 60,
        workspacePoolId: resources.workspacePoolId,
        firstRunAt: now,
      });
      const [job] = registry.materializeDueRoutines(now);
      expect(job).toMatchObject({
        routineId: routine.routineId,
        agentId: pinned.agentId,
        agentRevision: pinned.revision,
        status: "queued",
      });
      const latest = registry.updateAgent(pinned.agentId, pinned.revision, {
        modelId: "fixture:latest",
        thinkingEffort: "max",
        instructions: "Use the latest instructions.",
        skills: [latestSkill],
      });
      expect(latest.revision).toBe(pinned.revision + 1);

      const inputs: GenericRunInput[] = [];
      const scheduler = new AutomationScheduler({
        registry,
        runtime: {
          run: async (input) => {
            inputs.push(input);
            return {
              correlationId: input.correlationId,
              runtimeSessionId: "session-pinned",
              runtimeRunId: "run-pinned",
              status: "completed",
              resultText: "healthy",
              errorText: "",
            };
          },
        },
        paths,
        nodeId: resources.nodeId,
        workerId: "pinned-worker",
        leaseMs: 3_000,
        now: () => now,
      });

      const result = await scheduler.tick(now);
      expect(result.completedJobId).toBe(job!.jobId);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toMatchObject({
        instructionRevision: pinned.revision,
        agentId: pinned.agentId,
        skills: [pinnedSkill],
        modelId: "fixture:pinned",
        thinkingEffort: "low",
        instructions: expect.arrayContaining(["Use the pinned instructions."]),
      });
      expect(JSON.stringify(inputs[0])).not.toContain(latestSkill.digest);
      expect(JSON.stringify(inputs[0])).not.toContain("fixture:latest");
      await scheduler.stop();
    } finally {
      registry.close();
    }
  });
});
