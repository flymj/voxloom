import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { PersonalControlError } from "../accounts/personal-tools/control-validation.ts";
import { isInterruptedReason } from "../accounts/personal-tools/run-outcome-kind.ts";
import { RunAdmissionError, type RunSnapshot, type TaskRunPort } from "./ports.ts";

type RunService = Pick<PersonalToolsService, "admitConnectorTask" | "task" | "channelTaskOutcome" | "taskEventsPage" | "replyChannelTask" | "cancelTask">;

const PROGRESS_PAGE = 200;

function admissionError(error: unknown): RunAdmissionError {
  if (error instanceof RunAdmissionError) return error;
  if (error instanceof PersonalControlError) {
    // The Agent or request cannot run at all: hand the task back. Anything else may pass.
    const permanent = error.code === "NOT_FOUND" || error.code === "INVALID_INPUT" || error.code === "CONFLICT";
    return new RunAdmissionError(error.code, !permanent);
  }
  return new RunAdmissionError("UNAVAILABLE", true);
}

/** Personal tasks are the Run engine: this adapts the personal service to the connector's narrow port. */
export function createPersonalRunPort(service: RunService): TaskRunPort {
  const snapshot = (phase: RunSnapshot["phase"], rest: Partial<Omit<RunSnapshot, "phase">> = {}): RunSnapshot => ({ phase, question: null, resultText: null, reason: null, ...rest });
  return {
    async admit(input) {
      try {
        const view = await service.admitConnectorTask(input.userId, { agentId: input.agentId, input: input.text, idempotencyKey: input.idempotencyKey, origin: input.origin });
        return { requestId: view.request.requestId };
      } catch (error) { throw admissionError(error); }
    },
    async inspect(userId, requestId) {
      let outcome: Awaited<ReturnType<RunService["channelTaskOutcome"]>>;
      try { outcome = await service.channelTaskOutcome(userId, requestId); }
      catch (error) {
        if (error instanceof PersonalControlError && error.code === "NOT_FOUND") return snapshot("unknown", { reason: "not_found" });
        throw error;
      }
      switch (outcome.status) {
        case "waiting_for_input": return snapshot("waiting_input", { question: outcome.question ?? "" });
        case "completed": return snapshot("completed", { resultText: outcome.resultText });
        case "cancelled": return snapshot("cancelled", { reason: outcome.reason });
        case "failed":
          if (isInterruptedReason(outcome.reason) || outcome.reason === "stream_lost") return snapshot("interrupted", { reason: outcome.reason });
          return snapshot("failed", { reason: outcome.reason });
        case "unknown":
        case "unavailable": return snapshot("unknown", { reason: outcome.reason ?? outcome.status });
        default: return snapshot("active");
      }
    },
    async progress(userId, requestId, after) {
      const page = service.taskEventsPage(userId, requestId, after, PROGRESS_PAGE);
      if (page.expired) return { lines: [], cursor: after };
      const lines: string[] = [];
      let cursor = after;
      for (const logged of page.events) {
        cursor = Math.max(cursor, logged.readSeq);
        const event = logged.event;
        if (event.kind === "body.commit" && event.purpose === "progress" && event.text.trim() !== "") lines.push(event.text);
      }
      return { lines, cursor };
    },
    async reply(userId, requestId, message) {
      try { await service.replyChannelTask(userId, requestId, message); return true; }
      catch (error) {
        if (error instanceof PersonalControlError && error.code === "CONFLICT") return false;
        throw error;
      }
    },
    async cancel(userId, requestId) { await service.cancelTask(userId, requestId); },
  };
}
