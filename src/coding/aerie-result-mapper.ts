import type { AerieCodingResultV1 } from "../aerie/coding-result-contract.ts";
import type {
  CodingArtifact,
  CodingEvidence,
  CodingTaskResultDraft,
} from "./task-attempt-model.ts";
import { clipResultText } from "../presentation/task-outcome-text.ts";

export type CodingTerminalDecision =
  | { lifecycle: "completed"; result: CodingTaskResultDraft }
  | { lifecycle: "failed"; code: string; message: string; retryable: boolean }
  | { lifecycle: "waiting_user"; question: string }
  | { lifecycle: "cancelled"; reason: string };

const EVIDENCE_KINDS = new Set<CodingEvidence["kind"]>([
  "source", "test", "command", "artifact", "commit", "comment",
]);
const ARTIFACT_KINDS = new Set<CodingArtifact["kind"]>([
  "comment", "patch", "commit", "pull_request", "report", "other",
]);

export function mapAerieCodingResult(
  result: AerieCodingResultV1,
): CodingTerminalDecision {
  if (result.status === "failed") {
    return {
      lifecycle: "failed",
      code: result.error?.code || "aerie_failed",
      message: result.error?.message || "Aerie failed without an error message",
      retryable: result.error?.retryable === true,
    };
  }
  if (result.status === "waiting_user") {
    return {
      lifecycle: "waiting_user",
      question: result.waitingQuestion?.trim() || "Aerie requires user input",
    };
  }
  if (result.status === "cancelled") {
    return {
      lifecycle: "cancelled",
      reason: result.error?.message.trim() || "coding task was cancelled",
    };
  }

  const details = result.details.trim();
  if (details === "") {
    return {
      lifecycle: "failed",
      code: "aerie_result_empty",
      message: "Aerie completed without a substantive result",
      retryable: false,
    };
  }
  const evidence = result.evidence.map((item): CodingEvidence => ({
    kind: EVIDENCE_KINDS.has(item.kind as CodingEvidence["kind"])
      ? item.kind as CodingEvidence["kind"]
      : "artifact",
    label: item.label,
    locator: item.locator,
    digest: item.digest,
  }));
  const artifacts = result.artifacts.map((item): CodingArtifact => ({
    kind: ARTIFACT_KINDS.has(item.kind as CodingArtifact["kind"])
      ? item.kind as CodingArtifact["kind"]
      : "other",
    label: item.label,
    reference: item.reference,
    digest: item.digest,
  }));
  const gaps = [...new Set(result.gaps.map((item) => item.trim()).filter(Boolean))];
  if (evidence.length === 0 && !gaps.includes("source evidence unavailable")) {
    gaps.push("source evidence unavailable");
  }
  return {
    lifecycle: "completed",
    result: {
      quality: gaps.length === 0 && result.proposedQuality === "complete"
        ? "complete"
        : "with_gaps",
      summary: clipResultText(details, 6_000),
      facts: [...new Set(result.facts.map((item) => item.trim()).filter(Boolean))],
      evidence,
      artifacts,
      gaps,
    },
  };
}
