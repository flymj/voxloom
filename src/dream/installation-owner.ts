import { decidePrivateTaskIntake, type ChannelSenderContext } from "../dispatch/private-task-intake.ts";
import type { SubmitIntakeInput } from "../accounts/personal-tools/channel-ledger.ts";
import type { ConversationInstallation } from "../domain.ts";
import type { Registry } from "../storage/registry.ts";

/**
 * M5: the account a DM installation belongs to NOW, resolved the way the dispatcher resolves a sender (the latest inbound event of the
 * conversation through the same intake probe and sender lookup). Null when unknown, unbound or not a human DM. Synchronous.
 */
export function createInstallationOwnerResolver(input: {
  registry: Pick<Registry, "latestConversationInbox" | "resolveInstallationAgent">;
  inspectSender: (input: SubmitIntakeInput) => ChannelSenderContext;
  hostAccountId: string;
}): (installation: ConversationInstallation) => string | null {
  return installation => {
    const inbox = input.registry.latestConversationInbox(installation.connectionId, installation.conversationId);
    if (inbox === null) return null;
    const event = inbox.event;
    if (event.provider !== "dingtalk" || event.conversationKind !== "direct") return null;
    const agent = input.registry.resolveInstallationAgent(installation);
    if (agent === null) return null;
    const probe = decidePrivateTaskIntake({
      event: { ...event, messageType: "text", attachments: [], text: event.text.trim() || "[附件]" },
      hostAccountId: input.hostAccountId, installationId: installation.installationId,
      agentId: agent.agentId, agentRevision: agent.revision, clientId: event.recipientClientId ?? null,
      receiverRobotCode: event.recipientRobotCode,
    });
    if (probe.action !== "submit") return null;
    const context = input.inspectSender(probe.input);
    return context.bound && context.accountId !== undefined && context.accountId !== "" ? context.accountId : null;
  };
}
