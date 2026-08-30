import { expect, test } from "bun:test";

import {
  projectCodingTaskReference,
  renderCodingTaskAcknowledgement,
  TaskAdmissionService,
  type CodingTaskPreparation,
  type CodingTaskPreparationPort,
} from "../src/dispatch/task-admission-service.ts";
import { createCodingTaskResult } from "../src/coding/task-attempt-model.ts";
import { PublicPathPolicy } from "../src/presentation/public-path-policy.ts";

function service(result: unknown): TaskAdmissionService {
  const preparation: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      return result as never;
    },
  };
  return new TaskAdmissionService(preparation, { timeoutMs: 25 });
}

const input = {
  correlationId: "prepare:inbox-1",
  sessionScopeId: "coding-task-prepare:inbox-1",
  workspaceId: "workspace-1",
  instructionRevision: 3,
  modelId: "fixture:model",
  workspaceDisplayName: "VoxLoom",
  message: "请修复登录错误并提交 PR",
};

test("accepts one strict model brief and renders group/direct acknowledgements", async () => {
  const result = await service({
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修复登录错误并准备合并请求",
      steps: ["定位登录失败路径", "实现并验证修复"],
      deliverables: ["Pull Request"],
      source: "model",
    },
  }).prepare(input);

  expect(result).toEqual({
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "修复登录错误并准备合并请求",
      steps: ["定位登录失败路径", "实现并验证修复"],
      deliverables: ["Pull Request"],
      source: "model",
    },
  });
  if (result.status !== "ready") throw new Error("expected ready brief");
  const group = renderCodingTaskAcknowledgement(result.brief, "group");
  const direct = renderCodingTaskAcknowledgement(result.brief, "direct");
  expect(group).toContain("收到，已交给后台 Coding Agent 处理");
  expect(group).toContain("我的理解：修复登录错误并准备合并请求");
  expect(group).toContain("1. 定位登录失败路径");
  expect(group).toContain("任务拆分：");
  expect(group).toContain("完成后我会回复你最初的这条消息");
  expect(direct).toBe(group);
});

test("passes through one bounded clarification without admitting a task", async () => {
  expect(
    await service({
      status: "clarification_required",
      question: "需要修改哪个登录入口？",
    }).prepare(input),
  ).toEqual({
    status: "clarification_required",
    question: "需要修改哪个登录入口？",
  });
});

test("uses a deterministic fallback for malformed, excessive, or failed preparation", async () => {
  const expected: CodingTaskPreparation = {
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "请修复登录错误并提交 PR",
      steps: [
        "检查当前代码状态",
        "实现请求的改动",
        "运行相关验证",
        "汇总交付结果",
      ],
      deliverables: ["Pull Request"],
      source: "fallback",
    },
  };
  expect(
    await service({
      status: "ready",
      brief: {
        schemaVersion: "voxloom.coding-task-brief.v1",
        intention: "x".repeat(501),
        steps: ["one", "two"],
        deliverables: [],
        source: "model",
        authority: "write",
      },
    }).prepare(input),
  ).toEqual(expected);

  const failing: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      throw new Error("model unavailable");
    },
  };
  expect(
    await new TaskAdmissionService(failing, { timeoutMs: 25 }).prepare(input),
  ).toEqual(expected);
});

test("fails closed when model preparation cannot prove a contextual request is self-contained", async () => {
  const failing: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      throw new Error("model unavailable");
    },
  };
  for (const message of [
    "按刚才方案把它改掉",
    "照做",
    "就这么改",
    "apply those changes",
    "make those edits",
    "go ahead",
    "好的，开始吧",
  ]) {
    const result = await new TaskAdmissionService(failing, { timeoutMs: 25 }).prepare({
      ...input,
      message,
      conversationContext: [{
        direction: "assistant",
        actorDisplayName: "Builder",
        text: "建议统一 UI 和 CLI 的环境变量解析。",
      }],
    });

    expect(result).toEqual({
      status: "clarification_required",
      question: "我暂时无法可靠解析当前请求所引用的上下文，请把要执行的具体改动再发一条。",
    });
  }
});

test("admits a self-contained request after preparation times out despite conversation history", async () => {
  const pending: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      return await new Promise(() => {});
    },
  };

  const result = await new TaskAdmissionService(pending, {
    timeoutMs: 5,
    settlementMarginMs: 0,
  }).prepare({
    ...input,
    message: "请只读检查 VoxLoom 的代码，说明异步 Coding Task 在哪里入队，不修改代码。",
    conversationContext: [{
      direction: "assistant",
      actorDisplayName: "Builder",
      text: "我们之前讨论过另一个部署问题。",
    }],
  });

  expect(result).toMatchObject({
    status: "ready",
    brief: {
      intention: "请只读检查 VoxLoom 的代码，说明异步 Coding Task 在哪里入队，不修改代码。",
      source: "fallback",
    },
  });
});

test("gives an explicitly contextual request a longer model-resolution margin", async () => {
  const delayed: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        status: "ready",
        brief: {
          schemaVersion: "voxloom.coding-task-brief.v1",
          intention: "按前序方案统一环境变量解析",
          steps: ["定位 UI 与 CLI 的解析差异", "统一实现并验证"],
          deliverables: [],
          source: "model",
        },
      };
    },
  };

  const result = await new TaskAdmissionService(delayed, {
    timeoutMs: 5,
    contextualTimeoutMs: 50,
  }).prepare({
    ...input,
    message: "照做",
    conversationContext: [{
      direction: "assistant",
      actorDisplayName: "Builder",
      text: "建议统一 UI 和 CLI 的环境变量解析。",
    }],
  });

  expect(result).toMatchObject({
    status: "ready",
    brief: { intention: "按前序方案统一环境变量解析", source: "model" },
  });
});

test("adds a configurable settlement margin to the model preparation budget", async () => {
  const delayed: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        status: "ready",
        brief: {
          schemaVersion: "voxloom.coding-task-brief.v1",
          intention: "使用模型生成的任务拆分",
          steps: ["检查协议", "验证任务拆分"],
          deliverables: [],
          source: "model",
        },
      };
    },
  };

  const result = await new TaskAdmissionService(delayed, {
    timeoutMs: 5,
    contextualTimeoutMs: 5,
    settlementMarginMs: 20,
  }).prepare(input);

  expect(result).toMatchObject({
    status: "ready",
    brief: { intention: "使用模型生成的任务拆分", source: "model" },
  });
});

test("times out preparation and safely retains ordinary code markup", async () => {
  const pending: CodingTaskPreparationPort = {
    async prepareCodingTask() {
      return await new Promise(() => {});
    },
  };
  const result = await new TaskAdmissionService(pending, {
    timeoutMs: 5,
    settlementMarginMs: 0,
  }).prepare({
    ...input,
    message: "\u0000请修改 <button> 并 commit",
  });

  expect(result).toEqual({
    status: "ready",
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v1",
      intention: "请修改 <button> 并 commit",
      steps: [
        "检查当前代码状态",
        "实现请求的改动",
        "运行相关验证",
        "汇总交付结果",
      ],
      deliverables: ["Commit"],
      source: "fallback",
    },
  });
});

test("sanitizes repository paths before a task brief can become public", async () => {
  const failing: CodingTaskPreparationPort = {
    async prepareCodingTask() { throw new Error("fallback"); },
  };
  const result = await new TaskAdmissionService(failing, {
    timeoutMs: 25,
    pathPolicy: new PublicPathPolicy({
      roots: [{ path: "/Users/name/project", displayName: "Project" }],
    }),
  }).prepare({
    ...input,
    message: "请检查 /Users/name/project/src/app.ts 和 /private/tmp/debug.log",
  });
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error("expected ready brief");
  expect(result.brief.intention).toBe("请检查 src/app.ts 和 [本地路径已隐藏]");
  expect(renderCodingTaskAcknowledgement(result.brief, "group"))
    .not.toContain("/Users/name");
});

test("projects an immutable result reference without authority or private paths", () => {
  const result = createCodingTaskResult({
    resultId: "task-prior:attempt:1:result",
    attemptId: "task-prior:attempt:1",
    draft: {
      quality: "with_gaps",
      summary: "实现位于 /Users/name/project/src/dispatch.ts",
      facts: ["入口会读取 /Users/name/project/src/config.ts"],
      evidence: [{
        kind: "source",
        label: "调度入口",
        locator: "/Users/name/project/src/dispatch.ts:20",
        digest: "sha256:evidence",
      }],
      artifacts: [{
        kind: "report",
        label: "外部诊断",
        reference: "/private/tmp/report.txt",
        digest: "sha256:artifact",
      }],
      gaps: ["尚未检查 /private/tmp/slow-volume"],
    },
    createdAt: 100,
  });
  const reference = projectCodingTaskReference({
    taskId: "task-prior",
    result,
    pathPolicy: new PublicPathPolicy({
      roots: [{ path: "/Users/name/project", displayName: "Project" }],
    }),
  });

  expect(reference).toMatchObject({
    taskId: "task-prior",
    resultId: result.resultId,
    resultDigest: result.resultDigest,
    summary: "实现位于 src/dispatch.ts",
    facts: ["入口会读取 src/config.ts"],
    evidence: [{ locator: "src/dispatch.ts:20" }],
    artifacts: [{ reference: "[本地路径已隐藏]" }],
    gaps: ["尚未检查 [本地路径已隐藏]"],
  });
  expect(JSON.stringify(reference)).not.toMatch(/authority|permission|capabilit/iu);
  expect(JSON.stringify(reference)).not.toContain("/Users/name");
  expect(JSON.stringify(reference)).not.toContain("/private/tmp");
});
