import { describe, expect, test } from "bun:test";

import type { AerieCodingResultV1 } from "../src/aerie/coding-result-contract.ts";
import { mapAerieCodingResult } from "../src/coding/aerie-result-mapper.ts";

function completed(overrides: Partial<AerieCodingResultV1> = {}): AerieCodingResultV1 {
  return {
    schemaVersion: "aerie.coding-result.v1",
    runId: "run-1",
    status: "completed",
    summary: "Found the root cause.",
    details: "The UI resolves its home before applying the configured environment.",
    proposedQuality: "complete",
    facts: ["The CLI and UI use different initialization paths."],
    evidence: [{ kind: "source", label: "resolver", locator: "src:resolver", digest: "sha256:evidence" }],
    artifacts: [{ kind: "comment", label: "analysis", reference: "result:analysis", digest: "sha256:artifact" }],
    gaps: [],
    waitingQuestion: null,
    error: null,
    ...overrides,
  };
}

describe("Aerie terminal result mapper", () => {
  test("keeps lifecycle complete while degrading missing evidence to with gaps", () => {
    expect(mapAerieCodingResult(completed({ evidence: [] }))).toEqual({
      lifecycle: "completed",
      result: expect.objectContaining({
        quality: "with_gaps",
        summary: "The UI resolves its home before applying the configured environment.",
        gaps: ["source evidence unavailable"],
      }),
    });
  });

  test("maps waiting, failed, and cancelled without inventing a partial lifecycle", () => {
    expect(mapAerieCodingResult({
      ...completed(), status: "waiting_user", summary: "", details: "",
      proposedQuality: null, facts: [], evidence: [], artifacts: [], gaps: [],
      waitingQuestion: "Which branch should I inspect?", error: null,
    })).toEqual({ lifecycle: "waiting_user", question: "Which branch should I inspect?" });
    expect(mapAerieCodingResult({
      ...completed(), status: "failed", summary: "", details: "",
      proposedQuality: null, facts: [], evidence: [], artifacts: [], gaps: [],
      waitingQuestion: null,
      error: { code: "runtime_unavailable", message: "Runtime unavailable", retryable: true },
    })).toEqual({
      lifecycle: "failed", code: "runtime_unavailable", message: "Runtime unavailable", retryable: true,
    });
    expect(mapAerieCodingResult({
      ...completed(), status: "cancelled", summary: "", details: "",
      proposedQuality: null, facts: [], evidence: [], artifacts: [], gaps: [],
      waitingQuestion: null, error: null,
    })).toEqual({ lifecycle: "cancelled", reason: "coding task was cancelled" });
  });

  test("fails an unusable completed result instead of publishing it", () => {
    expect(mapAerieCodingResult(completed({ details: "   " }))).toEqual({
      lifecycle: "failed",
      code: "aerie_result_empty",
      message: "Aerie completed without a substantive result",
      retryable: false,
    });
  });
});
