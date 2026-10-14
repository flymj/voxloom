import type { ChannelStreamingPorts } from "../accounts/personal-tools/channel-coordinator.ts";
import { loadTaskCardVerdict, taskCardVerdictForIdentity } from "../accounts/personal-tools/run-events/e0-verdict.ts";
import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { effectiveCodingCardTemplateId, type ChannelConnection } from "../domain.ts";

export interface ChannelStreamingFactsPorts {
  service: Pick<PersonalToolsService, "runEventLog" | "producesRunEvents" | "taskEventSink" | "taskProducerDrained">;
  getConnection(connectionId: string, userId: string): ChannelConnection | null;
  verdictPath: string;
}

/**
 * Production streaming ports for the channel coordinator: the mode decision reads the E0 verdict fresh on every
 * admission (a verdict rewrite takes effect on the next admission decision; the flag itself still needs a restart),
 * the connection template from the registry row and producer support from the service's execution wiring.
 */
export function createChannelStreamingPorts(ports: ChannelStreamingFactsPorts): ChannelStreamingPorts {
  return {
    modeInput: ({ intake, userId }) => {
      // A workbench conversation streams its answer as a live preview (no card template, no E0 verdict); its durable messages stay on
      // the delivery path. Whether the installation produces run events is the only condition.
      if (intake.provider === "workbench") return { verdict: null, connectionTemplateConfigured: false, producerSupported: ports.service.producesRunEvents, workbench: true };
      // Shared group tasks keep progress and the public result on the same verified card.
      if (intake.conversationKind === "group" && intake.capabilitySource == null) return { verdict: null, connectionTemplateConfigured: false, producerSupported: false };
      const connection = ports.getConnection(intake.connectionId, userId);
      const templateId = connection === null ? null : effectiveCodingCardTemplateId(connection);
      return {
        verdict: taskCardVerdictForIdentity(loadTaskCardVerdict(ports.verdictPath), { connectionId: intake.connectionId, templateId }),
        connectionTemplateConfigured: templateId !== null,
        producerSupported: ports.service.producesRunEvents,
      };
    },
    sink: ({ userId, taskId }) => ports.service.taskEventSink(taskId, userId),
    readPage: (taskId, after, limit) => ports.service.runEventLog.readPage(taskId, after, limit),
    producerDrained: (taskId) => ports.service.taskProducerDrained(taskId),
    terminal: (taskId) => ports.service.runEventLog.terminal(taskId),
  };
}
