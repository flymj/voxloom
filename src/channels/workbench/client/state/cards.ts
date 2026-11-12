import type { AgentGrantRef } from "../../../../accounts/store.ts";
import type { ChatActor } from "../../../../chat/model.ts";
import type { SessionAgent, SessionRoom, WorkbenchCardCompact } from "../transport/types.ts";

/** The compact card an Agent's own entry carries (a room's Agents carry theirs in `cards`). */
export function entryCard(agent: SessionAgent): WorkbenchCardCompact | null {
  return agent.isRoom ? null : agent.card ?? null;
}

/** A card that says something about the Agent: owner-written text, or an observed record. */
export function cardHasContent(card: WorkbenchCardCompact | null | undefined): card is WorkbenchCardCompact {
  return card != null && Boolean(card.specialty || card.tagline || card.whenToCall || card.notFor || card.record || card.strengths?.length);
}

/** Specialty and the first few strengths on one line: what a list shows next to a name. */
export function cardCaption(card: WorkbenchCardCompact | null | undefined, strengths: number): string {
  if (card == null) return "";
  return [card.specialty, ...(card.strengths ?? []).slice(0, strengths)].filter(Boolean).join(" · ");
}

/** Everything a filter may match on: specialty, strengths and the tagline. */
export function cardSearchText(card: WorkbenchCardCompact | null | undefined): string {
  return card == null ? "" : [card.specialty, card.tagline, ...(card.strengths ?? [])].join(" ").toLowerCase();
}

/** The `:ref` segment of GET /agents/:ref/card for an Agent addressed from the rail or the header. */
export function agentCardRef(agent: SessionAgent): string | null {
  return agent.isRoom ? null : agent.agentId;
}

/** The ref of one of a room's Agents, addressed within that room. */
export function roomAgentCardRef(room: Pick<SessionRoom, "roomId">, member: ChatActor): string {
  return `room:${room.roomId}:${member.id}`;
}

export function sameRef(left: AgentGrantRef, right: AgentGrantRef): boolean {
  return left.ownerAccountId === right.ownerAccountId && left.agentId === right.agentId;
}

export function roomAgents(room: Pick<SessionRoom, "members">): ChatActor[] {
  return (room.members ?? []).filter((member) => member.kind === "agent");
}

/** The room's default addressee as an Agent member; null when none is set or it is no longer on the roster. */
export function defaultAddressee(room: Pick<SessionRoom, "members" | "defaultAgentRef">): ChatActor | null {
  const ref = room.defaultAgentRef;
  if (ref == null) return null;
  return roomAgents(room).find((member) => member.ownerAccountId === ref.ownerAccountId && member.agentId === ref.agentId) ?? null;
}

export interface MentionChoiceRow {
  name: string;
  caption: string;
  /** Lower-case text a filter matches besides the name. */
  match: string;
}

/** The rows of the @ list and chips: one per Agent member, named by handle, with what its card says. */
export function roomMentionRows(agent: SessionAgent): MentionChoiceRow[] {
  if (!agent.isRoom) return [];
  return roomAgents(agent).map((member) => {
    const card = agent.cards?.[member.id];
    return { name: member.handle, caption: cardCaption(card, 2), match: cardSearchText(card) };
  });
}
