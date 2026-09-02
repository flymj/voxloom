import { expect, test } from "bun:test";

import { createCodingTaskResult } from "../src/coding/task-attempt-model.ts";
import {
  projectCodingTaskReference,
  renderCodingTaskAcknowledgement,
  renderCodingTaskForegroundPreamble,
} from "../src/dispatch/task-admission-service.ts";
import { PublicPathPolicy } from "../src/presentation/public-path-policy.ts";

const brief = {
  schemaVersion: "voxloom.coding-task-brief.v2" as const,
  intention: "修复登录错误并准备合并请求",
  steps: ["定位登录失败路径", "实现并验证修复"],
  deliverables: ["Pull Request"],
  assumptions: ["默认检查当前检出版本", "不对外发布"],
  userVisibleScope: "在绑定编程空间内检查并修改登录实现",
  source: "model" as const,
};

test("renders a spoken acknowledgement without the internal investigation form", () => {
  const group = renderCodingTaskAcknowledgement(brief, "group");
  const direct = renderCodingTaskAcknowledgement(brief, "direct");
  expect(group).toBe(
    "好，我去处理：修复登录错误并准备合并请求\n\n完成后我会回复你最初的这条消息。",
  );
  expect(group).not.toContain("任务拆分");
  expect(group).not.toContain("默认假设");
  expect(group).not.toContain("定位登录失败路径");
  expect(group).not.toContain("在绑定编程空间内检查并修改登录实现");
  expect(direct).toBe(group);
  expect(renderCodingTaskForegroundPreamble(brief)).toBe(
    "好，我在当前会话做这件事：修复登录错误并准备合并请求",
  );
  expect(renderCodingTaskForegroundPreamble({
    ...brief,
    spoken: "我去修登录，修好回你。",
  })).toBe("好，我在当前会话做这件事：我去修登录，修好回你。");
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
