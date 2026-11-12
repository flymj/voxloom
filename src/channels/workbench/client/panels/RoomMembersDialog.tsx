import { Dialog } from "@/components/Dialog";
import { Section } from "@/components/field";
import { t } from "@/lib/i18n";
import { defaultAddressee, roomAgents, roomAgentCardRef, cardHasContent } from "../state/cards.ts";
import type { SessionRoom } from "../transport/types.ts";
import { ConversationAvatar } from "../conversation/ConversationAvatar.tsx";
import { CompactCard } from "./CompactCard.tsx";

/** Who is in a room: the people, and each Agent with what its card says so a person knows whom to @. */
export function RoomMembersDialog({ room, onFullCard, onClose }: { room: SessionRoom; onFullCard: (ref: string, name: string) => void; onClose: () => void }) {
  const answerer = defaultAddressee(room);
  const people = (room.members ?? []).filter((member) => member.kind === "human");
  return (
    <Dialog title={t("wb.room.membersTitle", { name: room.displayName })} closeLabel={t("wb.dialog.close")} onClose={onClose} width="max-w-[520px]">
      <div className="flex flex-col gap-4">
        <Section label={t("wb.room.people")}>
          <ul className="flex flex-col gap-1 text-[13px] text-ink">{people.map((member) => <li key={member.id}>{member.displayName}</li>)}</ul>
        </Section>
        <Section label={t("wb.room.agents")}>
          <ul className="flex flex-col gap-3">
            {roomAgents(room).map((member) => {
              const card = room.cards?.[member.id];
              return (
                <li key={member.id} data-room-agent={member.id} className="flex items-start gap-2.5">
                  <ConversationAvatar kind="agent" id={member.id} name={member.displayName} size={28} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <p className="flex items-baseline gap-1.5 text-[14px] font-medium text-ink">
                      <span className="truncate">{member.displayName}</span>
                      {answerer?.id === member.id && <em className="shrink-0 rounded-full bg-accent/15 px-1.5 text-[10px] font-semibold not-italic leading-4 text-accent-text">{t("wb.room.defaultMark")}</em>}
                    </p>
                    {cardHasContent(card) && <CompactCard card={card} />}
                    <button type="button" data-card-full="" onClick={() => onFullCard(roomAgentCardRef(room, member), member.displayName)} className="ui-button ui-button-sm self-start">{t("wb.card.full")}</button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Section>
      </div>
    </Dialog>
  );
}
