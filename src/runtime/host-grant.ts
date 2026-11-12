import { isWorkbenchOperator } from "../channels/workbench/model.ts";
import type { ChannelEvent } from "../domain.ts";

/**
 * Host control grants (host_skills, robot_push) belong only to turns a person
 * typed. Bots (PZone/Chat agents), senders of unknown kind, Workbench team
 * delegations (sender is another Agent) and shared Chat never qualify.
 */
export function humanTriggeredEvent(event: Pick<ChannelEvent, "provider" | "senderId" | "senderKind">): boolean {
  if (event.provider === "chat") return false;
  if (event.senderKind !== undefined && event.senderKind !== "human") return false;
  if (event.provider === "workbench" && !isWorkbenchOperator(event.senderId)) return false;
  return true;
}

/** The owner surface is the local Workbench operator, never a delegated peer. */
export function ownerSurfaceEvent(event: Pick<ChannelEvent, "provider" | "senderId">): boolean {
  return event.provider === "workbench" && isWorkbenchOperator(event.senderId);
}
