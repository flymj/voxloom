import type {
  CodingTaskReference,
  CodingTaskResult,
} from "../coding/task-attempt-model.ts";
import type { CodingTaskBrief } from "../coding/task-model.ts";
import type { PublicPathPolicy } from "../presentation/public-path-policy.ts";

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

export function renderCodingTaskAcknowledgement(
  brief: CodingTaskBrief,
  _conversationKind: "group" | "direct",
): string {
  const steps = brief.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const assumptions = brief.schemaVersion !== "voxloom.coding-task-brief.v2" ||
      brief.assumptions.length === 0
    ? ""
    : `\n\n默认假设：${brief.assumptions.join("；")}`;
  return `收到，已交给后台 Coding Agent 处理。\n\n我的理解：${brief.intention}${assumptions}\n\n任务拆分：\n${steps}\n\n完成后我会回复你最初的这条消息。`;
}

export function renderCodingTaskForegroundPreamble(
  brief: CodingTaskBrief,
): string {
  const steps = brief.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const deliverables = brief.deliverables.length === 0
    ? ""
    : `\n\n预期交付：${brief.deliverables.join("、")}`;
  const assumptions = brief.schemaVersion !== "voxloom.coding-task-brief.v2" ||
      brief.assumptions.length === 0
    ? ""
    : `\n\n默认假设：${brief.assumptions.join("；")}`;
  return `收到，我会在当前会话完成这个任务。\n\n我的理解：${brief.intention}${assumptions}\n\n初步拆解：\n${steps}${deliverables}`;
}

export function renderCodingTaskDeferredAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "收到，已交给后台 Coding Agent 处理。",
    "当前执行容量已满，任务已转入后台队列。",
  );
}

export function renderCodingTaskRecoveryAcknowledgement(
  brief: CodingTaskBrief,
  conversationKind: "group" | "direct",
): string {
  return renderCodingTaskAcknowledgement(brief, conversationKind).replace(
    "收到，已交给后台 Coding Agent 处理。",
    "前台执行已中断，任务已转入后台恢复。",
  );
}
