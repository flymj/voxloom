import type {
  ChannelCapabilities,
  FinalizedPresentation,
} from "../channels/contracts.ts";
import type { CodingDeliveryRequestV1 } from "./coding-events.ts";
import type { CodingTaskResult } from "./task-attempt-model.ts";
import { taskOutcomeText } from "../presentation/task-outcome-text.ts";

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
    const body = resultBody(input.result);
    if (
      input.capabilities.finalizedResultCard &&
      input.capabilities.feedbackActions
    ) {
      return {
        kind: "result_card",
        title: "任务回复",
        body,
        responseId: input.responseId,
        feedback: ["positive", "negative"],
      };
    }
    return { kind: "text", format: "markdown", text: body };
  }

  const fallback = presentationText(input.request.presentation);
  const outcome = input.request.terminalStatus === "waiting_user" ? "waiting"
    : input.request.terminalStatus === "cancelled" ? "cancelled" : "failed";
  return {
    kind: "text",
    format: "markdown",
    // A cancelled task says only that; a waiting or failed one keeps what the run reported.
    text: taskOutcomeText({ outcome, answer: fallback }),
  };
}

/** The Agent's answer; structured facts stand in only when it wrote none, and files are named in the answer itself. */
function resultBody(result: CodingTaskResult): string {
  const answer = result.summary.trim() || result.facts.map((fact) => `- ${fact}`).join("\n");
  return taskOutcomeText({ outcome: "completed", answer,
    gaps: result.gaps.length > 0 || result.quality === "with_gaps" ? result.gaps : null });
}

function presentationText(presentation: FinalizedPresentation): string {
  return presentation.kind === "text" ? presentation.text.trim() : presentation.body.trim();
}
