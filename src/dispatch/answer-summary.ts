import { resolveAgentRuntimeModel } from "../accounts/personal-tools/agent-run.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import type { VoxLoomPaths } from "../config/paths.ts";

export const SUMMARY_MAX_CHARS = 250;

const SUMMARY_SYSTEM_PROMPT =
  "把长报告压缩成不超过250字的极简核心结论。第一句直接给结论、根因或结果，保留关键数字、报错码、服务名和核心命令（关键标识/命令可用行内反引号）；" +
  "禁止开场白、客套、铺垫、自我评价（“以下是总结”“根据分析”“总体来看”“希望对你有帮助”）；" +
  "禁止标题、多行代码块、表格、列表符号、emoji；不复述问题；直接输出干货本身。";

const LEADING_BOILERPLATE =
  /^(?:好的[，,。.!！]?\s*|没问题[，,。.!！]?\s*|以下是(?:总结|摘要|要点|回答|内容|核心结论)[：:，,]?\s*|(?:总结|摘要|要点|结论|核心结论|核心要点|简要总结|排查结果如下|核心结论如下)[：:]\s*|简单来说[：:，,]?\s*|总的来说[：:，,]?\s*|总体来看[：:，,]?\s*|综上所述[：:，,]?\s*|根据(?:上述|以上)?分析[：:，,]?\s*|经过排查[：:，,]?\s*|一句话[：:，,]?\s*)/;

/** Strip heavy markdown/emoji/boilerplate while keeping inline code (`error_code` / commands), clamped to SUMMARY_MAX_CHARS. */
export function clampSummary(text: string): string | null {
  let cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_~>#]+/g, "")
    .replace(/^\s*(?:[-+•·]|\d+[.)])\s+/gm, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{200D}\u{FE0F}\u{20E3}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  for (let i = 0; i < 3; i += 1) {
    const next = cleaned.replace(LEADING_BOILERPLATE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  // Balance a stray trailing backtick if the model emitted an unclosed inline span.
  if ((cleaned.match(/`/g) ?? []).length % 2 === 1) {
    const lastTick = cleaned.lastIndexOf("`");
    cleaned = (cleaned.slice(0, lastTick) + cleaned.slice(lastTick + 1)).trim();
  }
  if (cleaned === "") return null;
  const points = Array.from(cleaned);
  if (points.length <= SUMMARY_MAX_CHARS) return cleaned;
  let cut = -1;
  for (let i = SUMMARY_MAX_CHARS - 1; i >= SUMMARY_MAX_CHARS - 40; i -= 1) {
    const point = points[i];
    if (point !== undefined && "。！？；".includes(point)) { cut = i + 1; break; }
  }
  let sliced = (cut > 0 ? points.slice(0, cut).join("") : points.slice(0, SUMMARY_MAX_CHARS).join("")).trim();
  // Never leave an unclosed inline code span after truncation.
  if ((sliced.match(/`/g) ?? []).length % 2 === 1) {
    const lastTick = sliced.lastIndexOf("`");
    sliced = (lastTick > 0 ? sliced.slice(0, lastTick) : sliced.replace(/`/g, "")).trim();
  }
  return sliced === "" ? null : sliced;
}

interface SummaryRuntime {
  completePrompt(input: {
    requestId: string;
    telemetry: { source: "unknown"; correlationId: string };
    modelId: string;
    systemPrompt: string;
    message: string;
    signal: AbortSignal;
  }): Promise<string>;
}

interface SummaryLedger {
  streamRecord(streamId: string): { intakeId: string } | null;
  getIntake(intakeId: string): { userId: string | null; agentId: string } | null;
}

/** A tool-free model digest of a long final answer; any failure or timeout resolves to null so the card falls back to a mechanical head. */
export function createAnswerSummaryPort(deps: {
  runtime: SummaryRuntime;
  paths: VoxLoomPaths;
  ledger: SummaryLedger;
}): (input: { streamId: string; taskId: string; body: string }) => Promise<string | null> {
  return async input => {
    try {
      const record = deps.ledger.streamRecord(input.streamId);
      const intake = record === null ? null : deps.ledger.getIntake(record.intakeId);
      const ownerAccountId = intake?.userId ?? undefined;
      const modelId = resolveAgentRuntimeModel(
        deps.paths,
        { agentId: intake?.agentId ?? "answer-summary", ...(ownerAccountId === undefined ? {} : { ownerAccountId }) },
        PLATFORM_DEFAULT_MODEL_ID,
      );
      const text = await deps.runtime.completePrompt({
        requestId: `answer-summary:${crypto.randomUUID()}`,
        telemetry: { source: "unknown", correlationId: "answer-summary" },
        modelId,
        systemPrompt: SUMMARY_SYSTEM_PROMPT,
        message: input.body.slice(0, 20_000),
        signal: AbortSignal.timeout(15_000),
      });
      return clampSummary(text);
    } catch {
      return null;
    }
  };
}
