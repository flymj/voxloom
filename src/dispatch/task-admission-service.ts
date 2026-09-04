import type {
  CodingTaskReference,
  CodingTaskResult,
} from "../coding/task-attempt-model.ts";
import type { CodingTaskBrief, CodingTaskDelegate } from "../coding/task-model.ts";
import type { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import { delegateAttributionName } from "../presentation/delegate-attribution.ts";

export function projectCodingTaskReference(input: {
  taskId: string;
  result: CodingTaskResult;
  pathPolicy: PublicPathPolicy;
}): CodingTaskReference {
  const sanitize = (value: string, maximum = 2_000) =>
    Array.from(input.pathPolicy.sanitize(value)).slice(0, maximum).join("");
  return {
    taskId: input.taskId,
    resultId: input.result.resultId,
    resultDigest: input.result.resultDigest,
    summary: sanitize(input.result.summary),
    facts: input.result.facts.slice(0, 32).map((value) => sanitize(value)),
    evidence: input.result.evidence.slice(0, 64).map((item) => ({
      kind: item.kind,
      label: sanitize(item.label, 500),
      locator: sanitize(item.locator, 1_000),
      digest: item.digest,
    })),
    artifacts: input.result.artifacts.slice(0, 32).map((item) => ({
      kind: item.kind,
      label: sanitize(item.label, 500),
      reference: sanitize(item.reference, 1_000),
      digest: item.digest,
    })),
    gaps: input.result.gaps.slice(0, 32).map((value) => sanitize(value)),
  };
}

export function spokenCodingTaskBrief(brief: CodingTaskBrief): string {
  if (
    brief.schemaVersion === "voxloom.coding-task-brief.v2" &&
    brief.spoken !== undefined &&
    brief.spoken.trim() !== ""
  ) {
    return brief.spoken.trim();
  }
  return brief.intention.trim();
}

export function renderCodingTaskAcknowledgement(
  brief: CodingTaskBrief,
  _conversationKind: "group" | "direct",
  delegate?: CodingTaskDelegate | null,
): string {
  const spoken = spokenCodingTaskBrief(brief);
  // "我去处理" is false once the work runs on a remote delegate, so the
  // delegated wording names who was asked. The closing sentence is unchanged:
  // the facade still owns the channel the reply arrives on.
  const opening = delegate === undefined || delegate === null
    ? "好，我去处理："
    : `好，我交给${delegateAttributionName(delegate)}处理：`;
  return `${opening}${spoken}\n\n完成后我会回复你最初的这条消息。`;
}

export function renderCodingTaskForegroundPreamble(
  brief: CodingTaskBrief,
): string {
  return `好，我在当前会话做这件事：${spokenCodingTaskBrief(brief)}`;
}

export function renderCodingTaskDeferredAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "好，我去处理：",
    "当前执行容量已满，已转入后台：",
  );
}

export function renderCodingTaskRecoveryAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "好，我去处理：",
    "前台执行已中断，已转入后台恢复：",
  );
}

export function renderCodingTaskStreamingUnavailableAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "好，我去处理：",
    "当前会话不支持前台流式执行，已转入后台：",
  );
}
