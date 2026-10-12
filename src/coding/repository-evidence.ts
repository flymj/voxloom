import type { CodingRepositoryResult } from "./task-attempt-model.ts";

export type RepositorySettlementStatus = "completed" | "partial" | "failed";

/**
 * Settlement meaning of one repository outcome, re-derived from the Runtime's
 * attributed tool receipts.
 *
 * The Runtime's `repository_results` counts `denied` tool calls — read-only
 * process-ceiling refusals (`repository_scope_process_denied`), path-boundary
 * refusals (`repository_scope_path_denied`), read-only write refusals — as
 * failed operations, so a member the model only attempted to affect reports
 * `failed` or `partial`. Those refusals are permission design behavior: the
 * governance layer worked and nothing executed, so they are not execution
 * failure evidence. A member whose non-succeeded operations are all
 * governance refusals therefore settles as completed evidence, while genuine
 * failures (a tool transport that ran and failed, a non-zero command exit, a
 * timeout, a revoked admission) still keep the Runtime's own verdict.
 *
 * The Runtime's own per-repository verdict and the refused receipts are
 * preserved verbatim in the durable receipt; only settlement semantics
 * consult this classification.
 */
export function repositorySettlementStatus(
  result: CodingRepositoryResult,
): RepositorySettlementStatus {
  if (result.status === "completed") return "completed";
  const statuses = attributedToolReceiptStatuses(result.receipt);
  // Without attributable receipts the Runtime's own verdict stays
  // authoritative: this classification must never widen success beyond what
  // the durable evidence supports.
  if (statuses === null || statuses.length === 0) return result.status;
  const unfinished = statuses.filter((status) => status !== "succeeded");
  if (unfinished.length === 0) return "completed";
  return unfinished.every((status) => status === "denied")
    ? "completed"
    : result.status;
}

function attributedToolReceiptStatuses(
  receipt: Record<string, unknown> | undefined,
): string[] | null {
  // Projection fixtures may omit the receipt entirely; without attributable
  // evidence the Runtime's own verdict stays authoritative.
  if (receipt === undefined) return null;
  const receipts = receipt["tool_receipts"];
  if (!Array.isArray(receipts)) return null;
  const statuses: string[] = [];
  for (const value of receipts) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    statuses.push(String((value as Record<string, unknown>)["status"] ?? ""));
  }
  return statuses;
}
