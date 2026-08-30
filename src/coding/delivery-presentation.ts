import type {
  ChannelCapabilities,
  FinalizedPresentation,
} from "../channels/contracts.ts";
import type { CodingDeliveryRequestV1 } from "./coding-events.ts";
import type { CodingTaskResult } from "./task-attempt-model.ts";

export function renderCodingDeliveryPresentation(input: {
  request: CodingDeliveryRequestV1;
  result: CodingTaskResult | null;
  responseId: string;
  capabilities: ChannelCapabilities;
}): FinalizedPresentation {
  if (input.request.stage === "acceptance") {
    return input.request.presentation.kind === "text"
      ? input.request.presentation
      : {
          kind: "text",
          format: "text",
          text: input.request.presentation.body,
        };
  }

  if (input.request.terminalStatus === "completed" && input.result !== null) {
    const title = changedCode(input.result) ? "代码修改完成" : "代码分析完成";
    const body = resultBody(input.result);
    if (
      input.capabilities.finalizedResultCard &&
      input.capabilities.feedbackActions
    ) {
      return {
        kind: "result_card",
        title,
        body,
        responseId: input.responseId,
        feedback: ["positive", "negative"],
      };
    }
    return { kind: "text", format: "markdown", text: `## ${title}\n\n${body}` };
  }

  const fallback = presentationText(input.request.presentation);
  if (input.request.terminalStatus === "waiting_user") {
    return {
      kind: "text",
      format: "markdown",
      text: `## 需要你的确认\n\n${fallback || "请补充任务继续执行所需的信息。"}`,
    };
  }
  if (input.request.terminalStatus === "cancelled") {
    return {
      kind: "text",
      format: "markdown",
      text: `## 代码任务已取消\n\n${fallback || "任务已经停止。"}`,
    };
  }
  return {
    kind: "text",
    format: "markdown",
    text: `## 代码任务未完成\n\n${fallback || "执行没有产出可发布结果；可以从这条消息重试。"}`,
  };
}

function changedCode(result: CodingTaskResult): boolean {
  return result.artifacts.some((item) =>
    item.kind === "patch" || item.kind === "commit" || item.kind === "pull_request"
  );
}

function resultBody(result: CodingTaskResult): string {
  const sections = [result.summary.trim()];
  if (result.facts.length > 0) {
    sections.push(`**关键结论**\n${result.facts.map((fact) => `- ${fact}`).join("\n")}`);
  }
  if (result.artifacts.length > 0) {
    sections.push(
      `**交付物**\n${result.artifacts.map((item) => `- ${item.label}`).join("\n")}`,
    );
  }
  if (result.gaps.length > 0) {
    sections.push(`**已知缺口**\n${result.gaps.map((gap) => `- ${gap}`).join("\n")}`);
  }
  return sections.filter((section) => section !== "").join("\n\n");
}

function presentationText(presentation: FinalizedPresentation): string {
  return presentation.kind === "text" ? presentation.text.trim() : presentation.body.trim();
}
