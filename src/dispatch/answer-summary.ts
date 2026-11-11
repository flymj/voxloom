import { resolveAgentRuntimeModel } from "../accounts/personal-tools/agent-run.ts";
import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";
import type { VoxLoomPaths } from "../config/paths.ts";

export const SUMMARY_MAX_CHARS = 200;

const SUMMARY_SYSTEM_PROMPT =
  "把回答压缩成不超过200字的中文要点。只写结论和关键事实；用口语短句，说人话，说重点；" +
  "禁止开场白、客套、自我评价（“以下是总结”“希望对你有帮助”）；禁止 markdown、标题、列表符号、emoji；" +
  "不复述问题；直接输出摘要本身。";

const LEADING_BOILERPLATE =
  /^(?:好的[，,。.!！]?\s*|没问题[，,。.!！]?\s*|以下是(?:总结|摘要|要点|回答|内容)[：:，,]?\s*|(?:总结|摘要|要点|结论)[：:]\s*|简单来说[，,]?\s*|总的来说[，,]?\s*|一句话[：:，,]?\s*)/;

/** Strip markdown/emoji/boilerplate and clamp to a plain-language digest of at most SUMMARY_MAX_CHARS code points. */
export function clampSummary(text: string): string | null {
  let cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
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
  if (cleaned === "") return null;
  const points = Array.from(cleaned);
  if (points.length <= SUMMARY_MAX_CHARS) return cleaned;
  let cut = -1;
  for (let i = SUMMARY_MAX_CHARS - 1; i >= SUMMARY_MAX_CHARS - 40; i -= 1) {
    const point = points[i];
    if (point !== undefined && "。！？；".includes(point)) { cut = i + 1; break; }
  }
  const result = (cut > 0 ? points.slice(0, cut).join("") : points.slice(0, SUMMARY_MAX_CHARS).join("")).trim();
  return result === "" ? null : result;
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
