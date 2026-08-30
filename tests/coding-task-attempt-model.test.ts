import { describe, expect, test } from "bun:test";

import {
  assertCodingTaskResult,
  attemptId,
  initialAttemptId,
  permissionSnapshotId,
  resultId,
  taskSpecId,
  type CodingTaskResult,
} from "../src/coding/task-attempt-model.ts";
import { reduceCodingExecutorObservation } from "../src/coding/task-result-reducer.ts";
import {
  createWaitingPromptAnchor,
  verifyWaitingPromptAnchor,
} from "../src/coding/task-lineage.ts";

describe("coding task attempt result reduction", () => {
  test("turns a usable executor partial into a completed result with explicit gaps", () => {
    expect(reduceCodingExecutorObservation({
      executorStatus: "partial",
      resultText: "找到主流程，但缺一个源码引用",
      errorText: "required goal obligations remain unsatisfied",
      missingEvidence: ["obl-source"],
      facts: ["CLI 与 UI 读取了不同的配置入口"],
      evidence: [],
      artifacts: [],
    })).toEqual({
      status: "completed",
      result: {
        quality: "with_gaps",
        summary: "找到主流程，但缺一个源码引用",
        facts: ["CLI 与 UI 读取了不同的配置入口"],
        evidence: [],
        artifacts: [],
        gaps: ["缺少证据：obl-source"],
      },
    });
  });

  test("keeps execution lifecycle independent from answer quality", () => {
    expect(reduceCodingExecutorObservation({
      executorStatus: "completed",
      resultText: "分析和证据都已完成",
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
    })).toEqual({
      status: "completed",
      result: {
        quality: "complete",
        summary: "分析和证据都已完成",
        facts: [],
        evidence: [],
        artifacts: [],
        gaps: [],
      },
    });

    expect(reduceCodingExecutorObservation({
      executorStatus: "partial",
      resultText: "   ",
      errorText: "completion gate rejected empty output",
      missingEvidence: ["obl-source"],
      facts: [],
      evidence: [],
      artifacts: [],
    })).toEqual({
      status: "failed",
      failure: "completion gate rejected empty output",
    });

    expect(reduceCodingExecutorObservation({
      executorStatus: "waiting",
      resultText: "请选择目标分支",
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
    })).toEqual({
      status: "waiting_user",
      prompt: "请选择目标分支",
    });
  });

  test("rejects result quality gaps and content digest contradictions", () => {
    const withoutGaps: CodingTaskResult = {
      resultId: "task-1:attempt:1:result",
      attemptId: "task-1:attempt:1",
      quality: "with_gaps",
      summary: "有答案",
      facts: [],
      evidence: [],
      artifacts: [],
      gaps: [],
      resultDigest: "sha256:not-used",
      createdAt: 1,
    };
    expect(() => assertCodingTaskResult(withoutGaps)).toThrow(
      "with_gaps result requires at least one gap",
    );

    const badDigest: CodingTaskResult = {
      ...withoutGaps,
      quality: "complete",
      resultDigest: "sha256:wrong",
    };
    expect(() => assertCodingTaskResult(badDigest)).toThrow(
      "coding task result digest mismatch",
    );
  });
});

test("deterministic attempt identities keep semantic and physical work separate", () => {
  expect(initialAttemptId("task-1")).toBe("task-1:attempt:1");
  expect(attemptId("task-1", 3)).toBe("task-1:attempt:3");
  expect(permissionSnapshotId("task-1:attempt:3")).toBe(
    "task-1:attempt:3:authority",
  );
  expect(taskSpecId("task-1:attempt:3")).toBe("task-1:attempt:3:spec");
  expect(resultId("task-1:attempt:3")).toBe("task-1:attempt:3:result");
  expect(() => attemptId("task-1", 0)).toThrow("attempt number must be positive");
});

test("waiting prompt anchors bind one attempt revision to its frozen authority", () => {
  const payload = {
    attemptId: "task-1:attempt:1",
    waitingPromptId: "task-1:attempt:1:waiting:3",
    expectedAttemptRevision: 3,
  };
  const anchor = createWaitingPromptAnchor(payload, "sha256:authority-a");

  expect(anchor).not.toContain(payload.attemptId);
  expect(verifyWaitingPromptAnchor(anchor, "sha256:authority-a")).toEqual(payload);
  expect(() => verifyWaitingPromptAnchor(anchor, "sha256:authority-b")).toThrow(
    "waiting prompt anchor signature mismatch",
  );
  expect(() => verifyWaitingPromptAnchor(`${anchor}x`, "sha256:authority-a")).toThrow(
    "waiting prompt anchor",
  );
});
