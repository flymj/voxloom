import type {
  CodingArtifact,
  CodingAttemptStatus,
  CodingEvidence,
  CodingRepositoryResult,
  CodingTaskResultDraft,
} from "./task-attempt-model.ts";
import { repositorySettlementStatus } from "./repository-evidence.ts";

export interface CodingExecutorObservation {
  executorStatus: "completed" | "waiting" | "partial" | "failed" | "cancelled";
  resultText: string;
  errorText: string;
  missingEvidence: string[];
  facts: string[];
  evidence: CodingEvidence[];
  artifacts: CodingArtifact[];
  repositoryResults?: readonly CodingRepositoryResult[];
}

export type CodingAttemptReduction =
  | { status: "completed"; result: CodingTaskResultDraft }
  | { status: "waiting_user"; prompt: string }
  | { status: "failed"; failure: string }
  | { status: "cancelled"; failure: string };

export function reduceCodingExecutorObservation(
  observation: CodingExecutorObservation,
): CodingAttemptReduction {
  const resultText = observation.resultText.trim();
  const errorText = observation.errorText.trim();

  if (observation.executorStatus === "cancelled") {
    return {
      status: "cancelled",
      failure: errorText || "coding task was cancelled",
    };
  }

  if (observation.executorStatus === "waiting") {
    const prompt = resultText || errorText;
    return prompt === ""
      ? { status: "failed", failure: "executor requested input without a prompt" }
      : { status: "waiting_user", prompt };
  }

  if (observation.repositoryResults?.some((item) =>
    repositorySettlementStatus(item) !== "completed"
  )) {
    return {
      status: "failed",
      failure: errorText || "one or more repository outcomes are incomplete",
    };
  }

  if (resultText === "") {
    return {
      status: "failed",
      failure: errorText || "coding executor produced no usable result",
    };
  }

  const evidenceGaps = uniqueNonEmpty(observation.missingEvidence)
    .map((item) => `缺少证据：${item}`);
  const degraded = observation.executorStatus !== "completed" ||
    evidenceGaps.length > 0;
  const gaps = degraded
    ? evidenceGaps.length > 0
      ? evidenceGaps
      : [errorText || "执行未完全满足验收条件"]
    : [];

  return {
    status: "completed",
    result: {
      quality: gaps.length === 0 ? "complete" : "with_gaps",
      summary: resultText,
      facts: uniqueNonEmpty(observation.facts),
      evidence: [...observation.evidence],
      artifacts: [...observation.artifacts],
      gaps,
      ...(observation.repositoryResults === undefined
        ? {}
        : {
            repositoryResults: observation.repositoryResults.map((item) => ({
              ...item,
              // The settled projection records the settlement meaning; the
              // Runtime's own per-repository verdict stays preserved in the
              // receipt and the raw executor outcome.
              status: repositorySettlementStatus(item),
              receipt: { ...item.receipt },
            })),
          }),
    },
  };
}

export function isTerminalCodingAttemptStatus(
  status: CodingAttemptStatus,
): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function uniqueNonEmpty(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
