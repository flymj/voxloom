import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  aerieExecutionCompatibilityIdentity,
  inspectAerieReadiness,
} from "../src/aerie/readiness.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";

describe("Aerie executor compatibility identity", () => {
  test("survives code-only Runtime and binary upgrades but changes across Pack or data lineage", () => {
    const baseline = aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v1",
      cliVersion: "0.1.8",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v1",
      codingResultContractDigest: `sha256:${"d".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v1",
      agentPackDigest: `sha256:${"a".repeat(64)}`,
      dataIdentity: "data-1",
    });
    expect(aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v2",
      cliVersion: "0.1.8",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v1",
      codingResultContractDigest: `sha256:${"d".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v2",
      agentPackDigest: `sha256:${"a".repeat(64)}`,
      dataIdentity: "data-1",
    })).toBe(baseline);
    expect(aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v1",
      cliVersion: "0.1.8",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v1",
      codingResultContractDigest: `sha256:${"d".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v1",
      agentPackDigest: `sha256:${"b".repeat(64)}`,
      dataIdentity: "data-1",
    })).not.toBe(baseline);
    expect(aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v1",
      cliVersion: "0.1.8",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v1",
      codingResultContractDigest: `sha256:${"d".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v1",
      agentPackDigest: `sha256:${"a".repeat(64)}`,
      dataIdentity: "data-2",
    })).not.toBe(baseline);
    expect(aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v1",
      cliVersion: "0.2.0",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v1",
      codingResultContractDigest: `sha256:${"d".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v1",
      agentPackDigest: `sha256:${"a".repeat(64)}`,
      dataIdentity: "data-1",
    })).not.toBe(baseline);
    expect(aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v1",
      cliVersion: "0.1.8",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v2" as never,
      codingResultContractDigest: `sha256:${"d".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v1",
      agentPackDigest: `sha256:${"a".repeat(64)}`,
      dataIdentity: "data-1",
    })).not.toBe(baseline);
    expect(aerieExecutionCompatibilityIdentity({
      binaryIdentity: "sha256:binary-v1",
      cliVersion: "0.1.8",
      machineContract: "aerie.machine.v1",
      linkedResendContract: "aerie.linked-resend.v1",
      codingResultContractDigest: `sha256:${"e".repeat(64)}`,
      transport: "in-process",
      codingContract: "flyclaw.coding.v3",
      runtimeBuildId: "runtime-v1",
      agentPackDigest: `sha256:${"a".repeat(64)}`,
      dataIdentity: "data-1",
    })).not.toBe(baseline);
  });
});

describe("inspectAerieReadiness when only a remote Agent codes", () => {
  test("a remote-only installation does not claim the local executor is configured", async () => {
    // Reached without an Aerie binary: with codingExecutor "runtime" and no
    // requireAerie, inspectAerieReadiness returns before probing anything, and
    // its status is driven purely by `configured`. Before the filter, one remote
    // Agent carrying `coding` made this "ready" — a claim that this machine is
    // set up for local coding when nothing local will ever run, which is what
    // doctor would then report to an operator.
    const root = mkdtempSync(join(tmpdir(), "voxloom-local-executor-"));
    const paths = resolvePaths(root, { VOXLOOM_CODING_EXECUTOR: "runtime" });
    const registry = Registry.open(paths.registryDb);
    try {
      registry.createAgent({
        displayName: "远端编码专家",
        instructions: "在远端环境里执行编码工作。",
        modelId: "qca:remote",
        capabilityPacks: ["coding"],
        kind: "qca",
        qcaAgentId: "agent_00o8tennlspa8gg24bn9",
        qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      });

      const report = await inspectAerieReadiness(paths, registry);

      expect(report.kind).toBe("runtime");
      expect(report.status).toBe("unused");
    } finally {
      registry.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a local coding Agent still makes it configured", async () => {
    // The companion case: the filter must withdraw remote Agents only. Without
    // this, a mutation making `configured` constantly false would pass the test
    // above while silently reporting every installation as unused.
    const root = mkdtempSync(join(tmpdir(), "voxloom-local-executor-"));
    const paths = resolvePaths(root, { VOXLOOM_CODING_EXECUTOR: "runtime" });
    const registry = Registry.open(paths.registryDb);
    try {
      registry.createAgent({
        displayName: "本地编码者",
        instructions: "在本机执行编码工作。",
        modelId: "bailian:qwen3.8-flash",
        capabilityPacks: ["assistant", "coding"],
      });

      const report = await inspectAerieReadiness(paths, registry);

      expect(report.status).toBe("ready");
    } finally {
      registry.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
