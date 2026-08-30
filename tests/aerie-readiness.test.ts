import { describe, expect, test } from "bun:test";

import { aerieExecutionCompatibilityIdentity } from "../src/aerie/readiness.ts";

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
