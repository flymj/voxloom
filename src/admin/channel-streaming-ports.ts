import type { ChannelStreamingPorts } from "../accounts/personal-tools/channel-coordinator.ts";
import { loadTaskCardVerdict } from "../accounts/personal-tools/run-events/e0-verdict.ts";
import type { PersonalToolsService } from "../accounts/personal-tools/service.ts";
import { effectiveCodingCardTemplateId, type ChannelConnection } from "../domain.ts";

export interface ChannelStreamingFactsPorts {
  service: Pick<PersonalToolsService, "runEventLog" | "producesRunEvents" | "taskEventSink" | "taskProducerDrained">;
  getConnection(connectionId: string): ChannelConnection | null;
  verdictPath: string;
}

/**
 * Production streaming ports for the channel coordinator: the mode decision reads the E0 verdict fresh on every
 * admission (a verdict rewrite takes effect on the next admission decision; the flag itself still needs a restart),
 * the connection template from the registry row and producer support from the service's execution wiring.
 */
export function createChannelStreamingPorts(ports: ChannelStreamingFactsPorts): ChannelStreamingPorts {
  return {
    modeInput: ({ intake }) => {
      const connection = ports.getConnection(intake.connectionId);
      return {
        verdict: loadTaskCardVerdict(ports.verdictPath),
        connectionTemplateConfigured: connection !== null && effectiveCodingCardTemplateId(connection) !== null,
        producerSupported: ports.service.producesRunEvents,
      };
    },
    sink: ({ userId, taskId }) => ports.service.taskEventSink(taskId, userId),
    readPage: (taskId, after, limit) => ports.service.runEventLog.readPage(taskId, after, limit),
    producerDrained: (taskId) => ports.service.taskProducerDrained(taskId),
  };
}
