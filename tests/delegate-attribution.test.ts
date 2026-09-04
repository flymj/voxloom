import { describe, expect, test } from "bun:test";

import {
  delegateAttributionName,
  delegateSignature,
} from "../src/presentation/delegate-attribution.ts";
import type { CodingTaskDelegate } from "../src/coding/task-model.ts";

function delegate(displayName: string): CodingTaskDelegate {
  return {
    agentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
    displayName,
    agentRevision: 4,
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaAgentVersion: 7,
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
    qcaSessionId: "",
  };
}

describe("delegate attribution", () => {
  test("names the delegate verbatim when the name is already safe", () => {
    expect(delegateAttributionName(delegate("远端专家"))).toBe("远端专家");
  });

  test("strips control characters, @ and collapsed whitespace from a delegate name", () => {
    expect(delegateAttributionName(delegate("远端\n专\t家 @ops"))).toBe("远端 专 家 ops");
  });

  test("falls back to a generic name when a delegate name sanitizes to nothing", () => {
    expect(delegateAttributionName(delegate("@@@"))).toBe("远端执行者");
    expect(delegateAttributionName(delegate("   "))).toBe("远端执行者");
  });

  test("signs a completion with the delegate name", () => {
    expect(delegateSignature(delegate("远端专家"), true)).toBe("\n\n由 远端专家 执行并回复。");
  });

  test("adds nothing to a completion that has no delegate", () => {
    expect(delegateSignature(null, true)).toBe("");
  });

  test("adds nothing when the delegate produced no answer", () => {
    // The wording claims the delegate executed and replied, so a failed or
    // cancelled task must not carry it.
    expect(delegateSignature(delegate("远端专家"), false)).toBe("");
  });
});
