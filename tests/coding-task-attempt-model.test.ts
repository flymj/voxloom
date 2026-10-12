import { describe, expect, test } from "bun:test";

import {
  assertCodingTaskResult,
  attemptId,
  createCodingTaskResult,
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

  test("does not complete a multi-repository result with an unfinished member", () => {
    expect(reduceCodingExecutorObservation({
      executorStatus: "partial",
      resultText: "仓库 A 已完成，仓库 B 只完成了一部分",
      errorText: "repository B incomplete",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: [
        { repositoryId: "repo-a", status: "completed" },
        { repositoryId: "repo-b", status: "partial" },
      ],
    } as never)).toEqual({
      status: "failed",
      failure: "repository B incomplete",
    });
  });

  test("preserves waiting and cancellation before applying repository completeness", () => {
    const incompleteRepositories = [{
      repositoryId: "repo-a",
      status: "partial" as const,
      summary: "repository work is paused",
      receipt: {},
    }];
    expect(reduceCodingExecutorObservation({
      executorStatus: "waiting",
      resultText: "请选择目标分支",
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: incompleteRepositories,
    })).toEqual({ status: "waiting_user", prompt: "请选择目标分支" });

    expect(reduceCodingExecutorObservation({
      executorStatus: "cancelled",
      resultText: "",
      errorText: "cancelled by user",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: incompleteRepositories,
    })).toEqual({ status: "cancelled", failure: "cancelled by user" });

    expect(reduceCodingExecutorObservation({
      executorStatus: "completed",
      resultText: "repository summary",
      errorText: "repository A incomplete",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: incompleteRepositories,
    })).toEqual({ status: "failed", failure: "repository A incomplete" });
  });

  test("governance denials are permission behavior, not repository failure evidence", () => {
    const answer = "两仓库核对完成：holmes 侧实读源码验证，xtest 侧本轮仅能推断。";
    // run 9cb2b60b shape: the read-only member refused every attempted effect
    // (bash under a read-only member, out-of-boundary paths). The Runtime
    // counts those `denied` calls as failures, so the member reports failed.
    const deniedOnlyRepository = {
      repositoryId: "repo-xtest",
      status: "failed" as const,
      summary: "0 recorded operations succeeded; 2 failed or were denied. This is operation evidence, not a verification verdict.",
      receipt: {
        scope_digest: "scope-1",
        base_head: "3f9c1d2",
        tool_call_count: 2,
        completed_count: 0,
        failed_count: 2,
        tool_receipts: [
          { tool_call_id: "call-bash", tool_id: "run_command", status: "denied" },
          { tool_call_id: "call-write", tool_id: "write_file", status: "denied" },
        ],
      },
    };
    expect(reduceCodingExecutorObservation({
      executorStatus: "completed",
      resultText: answer,
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: [deniedOnlyRepository],
    })).toEqual({
      status: "completed",
      result: {
        quality: "complete",
        summary: answer,
        facts: [],
        evidence: [],
        artifacts: [],
        gaps: [],
        // The settled projection upgrades the denied-only member to
        // completed settlement semantics; the Runtime's own failed verdict
        // and the refused receipts stay preserved inside the receipt.
        repositoryResults: [{ ...deniedOnlyRepository, status: "completed" }],
      },
    });

    // Succeeded reads plus a governance refusal still settle completed: the
    // refusal is by-design permission behavior, not unfinished work.
    const readsPlusDenialRepository = {
      repositoryId: "repo-holmes",
      status: "partial" as const,
      summary: "3 recorded operations succeeded; 1 failed or were denied.",
      receipt: {
        scope_digest: "scope-1",
        tool_call_count: 4,
        completed_count: 3,
        failed_count: 1,
        tool_receipts: [
          { tool_call_id: "call-read-1", tool_id: "read_file", status: "succeeded" },
          { tool_call_id: "call-read-2", tool_id: "read_file", status: "succeeded" },
          { tool_call_id: "call-read-3", tool_id: "grep", status: "succeeded" },
          { tool_call_id: "call-bash", tool_id: "run_command", status: "denied" },
        ],
      },
    };
    expect(reduceCodingExecutorObservation({
      executorStatus: "completed",
      resultText: answer,
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: [readsPlusDenialRepository],
    })).toMatchObject({ status: "completed", result: { summary: answer } });
  });

  test("genuine tool failures still fail the repository settlement", () => {
    const genuinelyFailedRepository = {
      repositoryId: "repo-holmes",
      status: "failed" as const,
      summary: "0 recorded operations succeeded; 1 failed or were denied.",
      receipt: {
        scope_digest: "scope-1",
        tool_call_count: 1,
        completed_count: 0,
        failed_count: 1,
        tool_receipts: [
          { tool_call_id: "call-command", tool_id: "run_command", status: "failed" },
        ],
      },
    };
    expect(reduceCodingExecutorObservation({
      executorStatus: "completed",
      resultText: "有答案但命令真实失败",
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: [genuinelyFailedRepository],
    })).toEqual({
      status: "failed",
      failure: "one or more repository outcomes are incomplete",
    });

    // A member that recorded no attributed operations keeps the Runtime's
    // own verdict: unfinished evidence still blocks settlement.
    const noOperationsRepository = {
      repositoryId: "repo-untouched",
      status: "partial" as const,
      summary: "No repository operations recorded",
      receipt: {
        scope_digest: "scope-1",
        tool_call_count: 0,
        completed_count: 0,
        failed_count: 0,
        tool_receipts: [],
      },
    };
    expect(reduceCodingExecutorObservation({
      executorStatus: "completed",
      resultText: "仅从上下文回答",
      errorText: "",
      missingEvidence: [],
      facts: [],
      evidence: [],
      artifacts: [],
      repositoryResults: [noOperationsRepository],
    })).toEqual({
      status: "failed",
      failure: "one or more repository outcomes are incomplete",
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

    expect(() => createCodingTaskResult({
      resultId: "task-1:attempt:1:result",
      attemptId: "task-1:attempt:1",
      draft: {
        quality: "complete",
        summary: "两个仓库都已完成",
        facts: [],
        evidence: [],
        artifacts: [],
        gaps: [],
        repositoryResults: [
          {
            repositoryId: "repo-a",
            status: "completed",
            summary: "done",
            receipt: { repository_scope_digest: "scope-1" },
          },
          {
            repositoryId: "repo-a",
            status: "completed",
            summary: "duplicate",
            receipt: { repository_scope_digest: "scope-1" },
          },
        ],
      },
      createdAt: 1,
    } as never)).toThrow(/duplicate repository results/u);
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
