import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractPartialEnvelope,
  extractSavedDraftPath,
  formatPriorFailureContext,
  MAX_INLINE_CODING_INPUT_CHARS,
  PARTIAL_SUMMARY_TOTAL_MAX_CHARS,
  prepareBoundedCodingInput,
  saveAndSummarizePartialResult,
  saveOversizedCompletedCopy,
  summarizeOversizedResult,
} from "../src/runtime/run-text-fallback.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "vox-text-fallback-"));
  cleanup.push(dir);
  return dir;
}

test("prepareBoundedCodingInput leaves normal prompts untouched", () => {
  const ws = tempWorkspace();
  const res = prepareBoundedCodingInput({ message: "帮我复核一下 M5 进展", workspaceDir: ws });
  expect(res.spilledPath).toBeNull();
  expect(res.message).toBe("帮我复核一下 M5 进展");
});

test("prepareBoundedCodingInput spills > 18,000 char prompts to workspace and stays under Runtime limit", () => {
  const ws = tempWorkspace();
  const headMarker = "# LLM 推理论文精选 2026.12.11\n";
  const tailMarker = "\n请重点复核 CPU 选型和 OPD 计算口径。";
  const big = headMarker + "正文材料段落。\n".repeat(3_200) + tailMarker;
  expect(big.length).toBeGreaterThan(20_000);

  const res = prepareBoundedCodingInput({ message: big, workspaceDir: ws });
  expect(res.spilledPath).not.toBeNull();
  expect(res.spilledPath!.startsWith(".voxloom/inputs/input-")).toBe(true);
  expect(res.message.length).toBeLessThanOrEqual(MAX_INLINE_CODING_INPUT_CHARS);
  expect(res.message).toContain(res.spilledPath!);
  expect(res.message).toContain(headMarker.trim());
  expect(res.message).toContain(tailMarker.trim());

  const fullOnDisk = readFileSync(join(ws, res.spilledPath!), "utf8");
  expect(fullOnDisk).toBe(big);
});

test("prepareBoundedCodingInput falls back cleanly when workspace is unavailable and preserves surrogate pairs", () => {
  const big = "🚀".repeat(12_000); // 24,000 UTF-16 code units
  const res = prepareBoundedCodingInput({ message: big, workspaceDir: null });
  expect(res.spilledPath).toBeNull();
  expect(res.message.length).toBeLessThanOrEqual(MAX_INLINE_CODING_INPUT_CHARS);
  expect(res.message).toBe(res.message.toWellFormed());
});

test("saveAndSummarizePartialResult persists draft + goal_gaps and returns concise summary for medium drafts", () => {
  const ws = tempWorkspace();
  const draft = "三处重点核查结论：\n\n1. SandWeaver 为 8×GH200 + 30×8 vCPU。\n2. TraCT 在 1P1D 下 P99 TTFT 为 1.61s。";
  const gaps = [
    "UnifiedKV 49%–77% goodput baseline unverified.",
    "TraCT 4.86s vs 1.61s attribution unverified.",
  ];
  const out = saveAndSummarizePartialResult({
    workspaceDir: ws,
    runId: "coding-run-ae0114eb",
    reason: "termination_goal_unconfirmed",
    draft,
    gaps,
  });

  expect(out.savedPath).toBe(".voxloom/saved-outputs/partial-coding-run-ae0114eb.md");
  const saved = readFileSync(join(ws, out.savedPath!), "utf8");
  expect(saved).toContain(draft);
  expect(saved).toContain(gaps[0]!);
  expect(saved).toContain(gaps[1]!);

  expect(out.summaryText).toContain(out.savedPath!);
  expect(out.summaryText).toContain(gaps[0]!);
  expect(out.summaryText).toContain(draft);
  expect(out.summaryText).toContain("继续");
});

test("saveAndSummarizePartialResult bounds huge drafts to a structured summary while preserving full text on disk", () => {
  const ws = tempWorkspace();
  const hugeDraft = [
    "## 第一部分：核心发现",
    "关键细节 A：".repeat(800),
    "## 第二部分：实验对比",
    "关键细节 B：".repeat(800),
    "## 第三部分：最终建议",
    "最终结论：建议保留独立环境池估算公式并补充 P99 延迟核验。",
  ].join("\n\n");
  expect(hugeDraft.length).toBeGreaterThan(10_000);

  const out = saveAndSummarizePartialResult({
    workspaceDir: ws,
    runId: "coding-run-huge-01",
    reason: "termination_goal_unconfirmed",
    draft: hugeDraft,
    gaps: ["Check TileKV exact ratio."],
  });

  expect(out.savedPath).not.toBeNull();
  expect(readFileSync(join(ws, out.savedPath!), "utf8")).toContain(hugeDraft);
  expect(out.summaryText.length).toBeLessThanOrEqual(PARTIAL_SUMMARY_TOTAL_MAX_CHARS);
  expect(out.summaryText).toContain("内容提纲");
  expect(out.summaryText).toContain("第一部分：核心发现");
  expect(out.summaryText).toContain("最终建议");
  expect(out.summaryText).toContain("完整正文请查看工作区文件");
});

test("extractPartialEnvelope captures partial_draft, fallback final_answer, and deduplicated outstanding gaps", () => {
  const snap = extractPartialEnvelope({
    reason: "termination_goal_unconfirmed",
    final_answer: "",
    partial_draft: "完整复核草稿",
    outstanding: {
      goal_gaps: ["gap A", "gap B", "gap A"],
      missing_evidence: ["verification"],
    },
  });
  expect(snap).toEqual({
    reason: "termination_goal_unconfirmed",
    draft: "完整复核草稿",
    gaps: ["gap A", "gap B", "verification"],
  });
});

test("saveOversizedCompletedCopy writes full text and summarizeOversizedResult stays strictly within code-point bound", () => {
  const ws = tempWorkspace();
  const longText = [
    "## 概览",
    "开头核心摘要内容。",
    "## 详述",
    "详细数据条目。\n".repeat(3_500),
    "## 结论",
    "尾部最终总结建议。",
  ].join("\n\n");
  expect(Array.from(longText).length).toBeGreaterThan(20_000);

  const saved = saveOversizedCompletedCopy({ workspaceDir: ws, runId: "run-long-1", text: longText });
  expect(saved).toBe(".voxloom/saved-outputs/output-run-long-1.md");
  expect(existsSync(join(ws, saved!))).toBe(true);
  expect(readFileSync(join(ws, saved!), "utf8")).toBe(longText);

  const summary = summarizeOversizedResult(longText, 20_000, saved);
  expect(Array.from(summary).length).toBeLessThanOrEqual(20_000);
  expect(summary).toContain("结构化摘要");
  expect(summary).toContain("尾部最终总结建议");
  expect(summary).toContain(saved!);
});

test("formatPriorFailureContext builds bounded untrusted context with reason, original request, and saved draft path", () => {
  expect(formatPriorFailureContext([])).toBeNull();
  const block = formatPriorFailureContext([
    {
      taskId: "c6cb75ba-fff4-4d70-9287-932e605e2a2b",
      status: "failed",
      reasonCode: "termination_goal_unconfirmed",
      userInput: "请帮我复核 SandWeaver 和 TraCT 论文的核心数据与口径。",
      partialSummary: "已保存草稿 `.voxloom/saved-outputs/partial-coding-run-ae0114eb.md`（共 2375 字）。",
    },
  ]);
  expect(block).not.toBeNull();
  expect(block!).toContain("PRIOR_FAILED_OR_INTERRUPTED_TURNS");
  expect(block!).toContain("<untrusted_prior_failed_turns>");
  expect(block!).toContain("termination_goal_unconfirmed");
  expect(block!).toContain(".voxloom/saved-outputs/partial-coding-run-ae0114eb.md");
  expect(block!).toContain("SandWeaver 和 TraCT");
  expect(extractSavedDraftPath(block!)).toBe(".voxloom/saved-outputs/partial-coding-run-ae0114eb.md");
});
