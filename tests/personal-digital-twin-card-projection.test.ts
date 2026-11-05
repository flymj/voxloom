import { expect, test } from "bun:test";
import { projectTwinCard, projectTwinTrace } from "../src/accounts/personal-tools/digital-twin/card-projection.ts";

test("completed final replaces trace with the final answer", () => {
  const events = [
    { readSeq: 1, at: 1, source: { taskId: "t", runRound: 1, sourceSeq: 1 }, event: { kind: "status", code: "received" } },
    { readSeq: 2, at: 2, source: { taskId: "t", runRound: 1, sourceSeq: 2 }, event: { kind: "stage", code: "run_started" } },
    { readSeq: 3, at: 3, source: { taskId: "t", runRound: 1, sourceSeq: 3 }, event: { kind: "body.commit", outputId: "p1", purpose: "progress", text: "查询仓库" } },
    { readSeq: 4, at: 4, source: { taskId: "t", runRound: 1, sourceSeq: 4 }, event: { kind: "stage", code: "tool_batch" } },
    { readSeq: 5, at: 5, source: { taskId: "t", runRound: 1, sourceSeq: 5 }, event: { kind: "terminal", code: "completed", resultOutputId: "out" } },
  ] as never;
  expect(projectTwinCard({ events, lastSeq: 0, finalText: "最终答案", failed: false })).toMatchObject({
    flowStatus: 3,
    title: "任务已完成",
    content: "最终答案",
    lastSeq: 5,
  });
});

test("running trace is bounded and redacted", () => {
  const events = Array.from({ length: 20 }, (_, i) => ({
    readSeq: i + 1,
    at: i + 1,
    source: { taskId: "t", runRound: 1, sourceSeq: i + 1 },
    event: { kind: "body.commit", outputId: `p${i}`, purpose: "progress", text: `步骤 ${i} password=secret` },
  })) as never;
  const result = projectTwinCard({ events, lastSeq: 0, finalText: null, failed: false });
  expect(result.flowStatus).toBe(2);
  expect(result.content.split("\n").length).toBeLessThanOrEqual(9);
  expect(result.content).toContain("已收到，正在处理");
  expect(result.content).not.toContain("secret");
});

test("failed task collapses to a safe failure line", () => {
  const result = projectTwinCard({ events: [], lastSeq: 0, finalText: null, failed: true });
  expect(result).toMatchObject({ flowStatus: 5, title: "任务未完成" });
  expect(result.content).toBe("本次任务未完成，详情可在 Console 查看。");
});

test("host trace becomes short human steps without raw identifiers", () => {
  const steps = [
    { seq: 1, kind: "task.admitted", title: "任务已接收，准备执行" },
    { seq: 2, kind: "run.started", title: "运行开始" },
    { seq: 3, kind: "model.tool.request.completed", title: "工具请求", detail: { projected_tool_name: "mcp_x__web_search_deadbeef", arguments: { query: "NVIDIA CUDA 13.1 EGM" } } },
    { seq: 4, kind: "model.tool.request.completed", title: "工具请求", detail: { projected_tool_name: "mcp_x__web_fetch_deadbeef", arguments: { url: "https://docs.nvidia.com/cuda/programming-guide/secret-path?q=1" } } },
    { seq: 5, kind: "model.tool.request.completed", title: "工具请求", detail: { projected_tool_name: "read_artifact", arguments: { handle: "artifact://agent-run/run-1/hash" } } },
    { seq: 6, kind: "model.tool.request.completed", title: "工具请求", detail: { projected_tool_name: "read_file", arguments: { path: "/Users/owner/private/report.md" } } },
    { seq: 7, kind: "run.completed", title: "运行完成" },
  ] as never;
  const result = projectTwinTrace({ steps, lastSeq: 0 });
  expect(result.flowStatus).toBe(2);
  expect(result.lastSeq).toBe(7);
  expect(result.content.split("\n")).toEqual([
    "已收到，正在处理…",
    "",
    "- 已收到任务，准备处理",
    "- 开始执行",
    "- 正在搜索：NVIDIA CUDA 13.1 EGM",
    "- 正在阅读：docs.nvidia.com",
    "- 正在读取工具返回的内容",
    "- 正在查看文件：report.md",
    "- 正在整理最终答案",
  ]);
  expect(result.content).not.toContain("artifact://");
  expect(result.content).not.toContain("/Users/owner");
  expect(result.content).not.toContain("secret-path");
});

test("trace progress deduplicates consecutive lines, redacts secrets and stays bounded", () => {
  const query = Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, kind: "model.tool.request.completed", title: "工具请求", detail: { projected_tool_name: "web_search", arguments: { query: i % 2 === 0 ? "同一个问题" : `问题 password=abcdefghijklmnop ${i}` } } })) as never;
  const result = projectTwinTrace({ steps: query, lastSeq: 0 });
  const lines = result.content.split("\n");
  expect(lines[0]).toBe("已收到，正在处理…");
  expect(lines).toHaveLength(9);
  expect(lines[1]).toBe("");
  expect(result.content).toContain("- 正在搜索：同一个问题");
  expect(result.content).toContain("password=[REDACTED]");
  expect(result.content).not.toContain("abcdefghijklmnop");
  expect(result.flowStatus).toBe(2);
});
