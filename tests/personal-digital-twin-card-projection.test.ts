import { expect, test } from "bun:test";
import { projectTwinCard, projectTwinTrace, twinCardFinalContent } from "../src/accounts/personal-tools/digital-twin/card-projection.ts";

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
  expect(result.content.split("\n").length).toBeLessThanOrEqual(5);
  expect(result.content).not.toContain("secret");
});

test("failed task collapses to a safe failure line", () => {
  const result = projectTwinCard({ events: [], lastSeq: 0, finalText: null, failed: true });
  expect(result).toMatchObject({ flowStatus: 5, title: "任务未完成" });
  expect(result.content).toBe("本次任务未完成，详情可在 Console 查看。");
});

const tool = (seq: number, name: string, args: Record<string, unknown>) => ({ seq, kind: "model.tool.request.completed", title: "工具请求", detail: { projected_tool_name: name, arguments: args } });
const text = (seq: number, value: string) => ({ seq, kind: "model.text", title: "文本", detail: { text: value } });

test("a usable model note is the headline and earlier beats are the recent list", () => {
  const steps = [
    { seq: 1, kind: "task.admitted", title: "任务已接收" },
    { seq: 2, kind: "run.started", title: "运行开始" },
    text(3, "我先查一下 CUDA 的最新资料。"),
    tool(4, "web_search", { query: "CUDA EGM" }),
    text(5, "资料找到了，我再核对一下文档。"),
    tool(6, "web_fetch", { url: "https://docs.nvidia.com/cuda/secret-path" }),
  ] as never;
  const result = projectTwinTrace({ steps, lastSeq: 0 });
  expect(result).toMatchObject({ title: "思考中", flowStatus: 2, lastSeq: 6 });
  expect(result.content.split("\n")).toEqual(["资料找到了，我再核对一下文档。", "", "- 开始处理", "- 我先查一下 CUDA 的最新资料。"]);
  expect(result.content).not.toContain("secret-path");
});

test("without a usable note the headline is derived and merges counts", () => {
  const steps = [
    { seq: 1, kind: "task.admitted", title: "任务已接收" },
    tool(2, "web_search", { query: "同一个问题" }),
    tool(3, "mcp_x__web_fetch_deadbeef", { url: "https://a.example.com/x" }),
    tool(4, "mcp_x__web_fetch_deadbeef", { url: "https://docs.nvidia.com/cuda/programming-guide/secret-path?q=1" }),
    tool(5, "read_file", { path: "/Users/owner/private/report.md" }),
  ];
  const result = projectTwinTrace({ steps: steps as never, lastSeq: 0 });
  expect(result.flowStatus).toBe(2);
  expect(result.content.split("\n")[0]).toBe("正在查看文件：report.md");
  expect(result.content).toContain("- 搜索了 1 次");
  expect(result.content).toContain("查阅了 2 个网页");
  expect(result.content).not.toContain("/Users/owner");
  const web = projectTwinTrace({ steps: steps.slice(0, 4) as never, lastSeq: 0 });
  expect(web.content.split("\n")[0]).toBe("已查阅 1 个网页，正在看 docs.nvidia.com");
  expect(web.content).not.toContain("secret-path");
});

test("only the received line keeps flowStatus 1", () => {
  expect(projectTwinTrace({ steps: [{ seq: 1, kind: "task.admitted", title: "x" }] as never, lastSeq: 0 })).toMatchObject({ flowStatus: 1, content: "已收到，正在处理…" });
  expect(projectTwinTrace({ steps: [], lastSeq: 0 })).toMatchObject({ flowStatus: 1, content: "已收到，正在处理…", lastSeq: 0 });
});

test("event-log fallback uses the same narration", () => {
  const events = [
    { readSeq: 1, at: 1, source: { taskId: "t", runRound: 1, sourceSeq: 1 }, event: { kind: "stage", code: "run_started" } },
    { readSeq: 2, at: 2, source: { taskId: "t", runRound: 1, sourceSeq: 2 }, event: { kind: "body.commit", outputId: "p1", purpose: "progress", text: "我先看看仓库。" } },
    { readSeq: 3, at: 3, source: { taskId: "t", runRound: 1, sourceSeq: 3 }, event: { kind: "stage", code: "tool_batch" } },
  ] as never;
  const result = projectTwinCard({ events, lastSeq: 0, finalText: null, failed: false });
  expect(result).toMatchObject({ flowStatus: 2, lastSeq: 3 });
  expect(result.content.split("\n")[0]).toBe("我先看看仓库。");
});

test("trace progress redacts secrets, drops unusable notes and stays within the byte cap", () => {
  const steps = [text(1, "token=abcdefghijklmnop 在 /etc/passwd 里"), tool(2, "web_search", { query: `问题 password=abcdefghijklmnop ${"长".repeat(20_000)}` })] as never;
  const result = projectTwinTrace({ steps, lastSeq: 0 });
  expect(result.content).not.toContain("abcdefghijklmnop");
  expect(result.content).not.toContain("/etc/passwd");
  expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(6 * 1024);
  const many = Array.from({ length: 30 }, (_, i) => [text(i * 2 + 1, `第 ${i} 句进展。`), tool(i * 2 + 2, "web_search", { query: `q${i}` })]).flat() as never;
  expect(projectTwinTrace({ steps: many, lastSeq: 0 }).content.split("\n").length).toBeLessThanOrEqual(4);
});

test("final content appends the recap only when there is one and trims the recap first", () => {
  expect(twinCardFinalContent("答案", "")).toBe("答案");
  expect(twinCardFinalContent("答案", "搜索 2 次，用时 12 秒")).toBe("答案\n\n（搜索 2 次，用时 12 秒）");
  const answer = "答".repeat(32_760);
  const trimmed = twinCardFinalContent(answer, "搜索 2 次，用时 12 秒");
  expect(trimmed.startsWith(answer)).toBe(true);
  expect(trimmed.length).toBeLessThanOrEqual(32_768);
  expect(twinCardFinalContent("答".repeat(32_768), "搜索 2 次")).toBe("答".repeat(32_768));
});
