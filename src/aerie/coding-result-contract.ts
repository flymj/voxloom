import { z } from "zod";

import contractSchema from "../../contracts/aerie-coding-result-v1.schema.json";
import { canonicalDigest } from "../coding/canonical-digest.ts";

const bounded = (maximum: number, allowEmpty = false) => {
  const schema = z.string().max(maximum);
  return allowEmpty ? schema : schema.trim().min(1);
};

const evidenceSchema = z.object({
  kind: bounded(64),
  label: bounded(500),
  locator: bounded(1_000),
  digest: bounded(256),
}).strict();

const artifactSchema = z.object({
  kind: bounded(64),
  label: bounded(500),
  reference: bounded(1_000),
  digest: bounded(256),
}).strict();

const errorSchema = z.object({
  code: bounded(128),
  message: bounded(4_000),
  retryable: z.boolean(),
}).strict();

function containsLocalAbsolutePath(value: string): boolean {
  const withoutWeb = value.replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/giu, "");
  return (
    /\bfile:\/\/\/??[^\s"'<>]+/iu.test(withoutWeb) ||
    /(?:^|[\s("'=])(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>]*/u.test(withoutWeb) ||
    /(?:^|[\s("'=])\/(?!\/)[^\s"'<>]*/u.test(withoutWeb)
  );
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).flatMap(stringsIn);
  }
  return [];
}

export const aerieCodingResultV1Schema = z.object({
  schemaVersion: z.literal("aerie.coding-result.v1"),
  runId: bounded(512),
  status: z.enum(["completed", "failed", "waiting_user", "cancelled"]),
  summary: bounded(2_000, true),
  details: bounded(64_000, true),
  proposedQuality: z.enum(["complete", "with_gaps"]).nullable(),
  facts: z.array(bounded(2_000)).max(64),
  evidence: z.array(evidenceSchema).max(128),
  artifacts: z.array(artifactSchema).max(64),
  gaps: z.array(bounded(2_000)).max(64),
  waitingQuestion: bounded(2_000).nullable(),
  error: errorSchema.nullable(),
}).strict().superRefine((value, context) => {
  if (value.status === "completed") {
    if (value.summary.trim() === "") {
      context.addIssue({ code: "custom", path: ["summary"], message: "completed result summary is required" });
    }
    if (value.details.trim() === "") {
      context.addIssue({ code: "custom", path: ["details"], message: "completed result details are required" });
    }
    if (value.proposedQuality === null) {
      context.addIssue({ code: "custom", path: ["proposedQuality"], message: "completed result quality is required" });
    }
    if (value.proposedQuality === "with_gaps" && value.gaps.length === 0) {
      context.addIssue({ code: "custom", path: ["gaps"], message: "with_gaps result requires at least one gap" });
    }
    if (value.proposedQuality === "complete" && value.gaps.length > 0) {
      context.addIssue({ code: "custom", path: ["gaps"], message: "complete result cannot contain gaps" });
    }
    if (value.waitingQuestion !== null || value.error !== null) {
      context.addIssue({ code: "custom", message: "completed result cannot wait or fail" });
    }
  } else if (value.status === "failed") {
    if (value.error === null) {
      context.addIssue({ code: "custom", path: ["error"], message: "failed result error is required" });
    }
    if (value.proposedQuality !== null || value.waitingQuestion !== null) {
      context.addIssue({ code: "custom", message: "failed result has invalid terminal fields" });
    }
  } else if (value.status === "waiting_user") {
    if (value.waitingQuestion === null) {
      context.addIssue({ code: "custom", path: ["waitingQuestion"], message: "waiting result question is required" });
    }
    if (value.proposedQuality !== null || value.error !== null) {
      context.addIssue({ code: "custom", message: "waiting result has invalid terminal fields" });
    }
  } else if (
    value.proposedQuality !== null ||
    value.waitingQuestion !== null
  ) {
    context.addIssue({ code: "custom", message: "cancelled result has invalid terminal fields" });
  }
  if (stringsIn(value).some(containsLocalAbsolutePath)) {
    context.addIssue({ code: "custom", message: "Aerie coding result contains a local path" });
  }
});

export type AerieCodingResultV1 = z.infer<typeof aerieCodingResultV1Schema>;

export const AERIE_CODING_RESULT_V1_DIGEST = canonicalDigest(contractSchema);

export function parseAerieCodingResult(
  value: unknown,
  options: { expectedRunId?: string } = {},
): AerieCodingResultV1 {
  const result = aerieCodingResultV1Schema.parse(value);
  if (
    options.expectedRunId !== undefined &&
    result.runId !== options.expectedRunId
  ) {
    throw new Error("Aerie coding result run ID mismatch");
  }
  return result;
}
