import type { ChatDirectory } from "../../chat/model.ts";
import type { PersonalAgentView } from "./http-contract.ts";

/**
 * The Agents `userId` may start a personal task with. Visibility is exactly the chat directory's (own, registered and
 * public; never another user's private Agent). Only the public projection leaves: no instructions, model, skills,
 * resources or paths. The strict response schema in http-contract.ts is the second line of defense.
 */
export function personalAgentViews(directory: Pick<ChatDirectory, "list">, userId: string): PersonalAgentView[] {
  return directory.list(userId).map((agent) => ({
    ownerAccountId: agent.ownerAccountId, agentId: agent.agentId, revision: agent.revision,
    name: agent.displayName, access: agent.pzoneAccess,
    serviceProfile: agent.serviceProfile === undefined ? null : { ...agent.serviceProfile },
  }));
}
