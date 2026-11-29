import type { ConsentConfig, RoomOptions, RoomRoster, SessionRoom, ShareChoice, ShareConfig, WorkbenchCardFull } from "../transport/types.ts";
import { guard, openAgent, refreshSession, reportError, type ActionContext } from "./actions.ts";

/** The share choices of one of the signed-in account's own Agents, and what can be chosen. */
export function loadShare(context: ActionContext, agentId: string): Promise<ShareConfig> {
  return context.api.request<ShareConfig>(`/shares/${encodeURIComponent(agentId)}`);
}

export async function saveShare(context: ActionContext, agentId: string, choice: ShareChoice): Promise<void> {
  const generation = context.getState().generation;
  await context.api.request(`/shares/${encodeURIComponent(agentId)}`, { method: "PUT", body: choice });
  guard(context, generation);
}

const consentPath = (sharedRef: string) => `/shares/consent/${encodeURIComponent(sharedRef)}`;

/** Which of the signed-in account's own Agents the shared Agent `sharedRef` may consult. */
export function loadConsent(context: ActionContext, sharedRef: string, isCurrent: () => boolean): Promise<ConsentConfig> {
  return context.api.request<ConsentConfig>(consentPath(sharedRef), { isCurrent });
}

export async function saveConsent(context: ActionContext, sharedRef: string, agentIds: string[]): Promise<void> {
  const accountId = context.getState().auth.user?.userId;
  await context.api.request(consentPath(sharedRef), {
    method: "PUT",
    body: { agentIds },
    isCurrent: () => context.getState().auth.user?.userId === accountId,
  });
}

/** The room as the roster editor needs it. */
export type EditableRoom = Pick<SessionRoom, "agentId" | "roomId" | "displayName" | "groupId" | "memberIds" | "agentRefs" | "canManage"> & Partial<Pick<SessionRoom, "members" | "defaultAgentRef">>;

/** What the room dialog needs: the groups to choose from and, when editing, the room as the server holds it now. */
export async function loadRoomEditor(context: ActionContext, roomId: string | null): Promise<{ options: RoomOptions; room: EditableRoom | null }> {
  const generation = context.getState().generation;
  const options = await context.api.request<RoomOptions>("/rooms/options");
  const room = roomId === null ? null : (await context.api.request<{ room: EditableRoom }>(`/rooms/${encodeURIComponent(roomId)}`)).room;
  guard(context, generation);
  return { options: { groups: options.groups || [] }, room };
}

export interface NewRoom extends RoomRoster {
  groupId: string;
  title: string;
}

/** Creates the room, or replaces the members of `current`; answers the room's Agent id for opening. */
export async function saveRoom(context: ActionContext, current: EditableRoom | null, input: NewRoom): Promise<string> {
  const generation = context.getState().generation;
  const { memberIds, agentRefs } = input;
  const result = await context.api.request<{ room: EditableRoom }>(
    current === null ? "/rooms" : `/rooms/${encodeURIComponent(current.roomId)}/members`,
    current === null ? { method: "POST", body: input } : { method: "PUT", body: { memberIds, agentRefs } },
  );
  guard(context, generation);
  return result.room.agentId;
}

/** Refresh after a committed room save, and open it if that save still owns navigation. */
export async function showRoom(context: ActionContext, agentId: string, ownsNavigation: () => boolean): Promise<void> {
  const { generation, selection } = context.getState();
  let roomSelection = selection;
  let superseded = false;
  const isCurrent = () => !superseded && ownsNavigation() && context.getState().generation === generation && context.getState().selection === roomSelection;
  try {
    await refreshSession({
      ...context,
      dispatch(action) {
        // The refresh itself can clear a missing conversation. Distinguish
        // that from the user selecting another conversation during the read.
        superseded = !isCurrent();
        const current = context.getState();
        if (action.type === "session/loaded" && current.selection !== roomSelection && current.activeAgentId === null) {
          context.dispatch({ ...action, preservePendingThread: true });
        } else {
          context.dispatch(action);
        }
        roomSelection = context.getState().selection;
      },
    });
    if (!isCurrent()) return;
    const opening = openAgent(context, agentId, null, ownsNavigation);
    roomSelection = context.getState().selection;
    await opening;
  } catch (error) {
    if (isCurrent()) reportError(context, error);
  }
}

/** The full card of an Agent the person can see; `ref` is the one path segment the card route names. */
export async function loadAgentCard(context: ActionContext, ref: string): Promise<WorkbenchCardFull> {
  const generation = context.getState().generation;
  const result = await context.api.request<{ card: WorkbenchCardFull }>(`/agents/${encodeURIComponent(ref)}/card`);
  guard(context, generation);
  return result.card;
}

/** Sets or clears the room's default addressee; the room as the server now holds it replaces the session's entry. */
export async function saveDefaultAgent(context: ActionContext, roomId: string, agentRef: { ownerAccountId: string; agentId: string } | null): Promise<SessionRoom> {
  const generation = context.getState().generation;
  const result = await context.api.request<{ room: SessionRoom }>(`/rooms/${encodeURIComponent(roomId)}/default-agent`, { method: "PUT", body: { agentRef } });
  guard(context, generation);
  context.dispatch({ type: "room/updated", room: result.room });
  return result.room;
}
