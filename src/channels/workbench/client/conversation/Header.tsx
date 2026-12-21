import { Menu } from "lucide-react";
import { useState } from "react";
import { t } from "@/lib/i18n";
import { WorkingDots } from "@/components/WorkingDots";
import { FullCardDialog } from "../panels/FullCardDialog.tsx";
import { RoomMembersDialog } from "../panels/RoomMembersDialog.tsx";
import { RAIL_ID } from "../rail/Rail.tsx";
import { setDrawer } from "../state/actions.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation, activeTeam, conversationBusy } from "../state/store.ts";
import { agentCardRef } from "../state/cards.ts";
import { headerSubtitle } from "../state/view-models.ts";
import { ConversationAvatar } from "./ConversationAvatar.tsx";
import { useClock } from "./use-clock.ts";

/** The stage's top bar: drawer button, avatar, title, the subtitle (fixed text, else the activity or the last time) and a slot for actions. */
export function Header({ actions }: { actions?: React.ReactNode }) {
  const { state, context } = useStore();
  const agent = activeAgent(state);
  const team = activeTeam(state);
  const conversation = activeConversation(state);
  const busy = conversationBusy(conversation);
  const now = useClock(conversation?.task?.state === "running");
  const title = !agent
    ? t("wb.stage.titleNone")
    : team
      ? t("wb.stage.titleTeam", { name: team.name })
      : agent.isRoom
        ? t("wb.stage.titleRoom", { name: agent.displayName })
        : agent.displayName;
  const subtitle = agent ? headerSubtitle({ agent, team, agents: state.session?.agents ?? [], conversation, now }) : "";
  const [dialog, setDialog] = useState<{ kind: "members" } | { kind: "card"; ref: string; name: string } | null>(null);
  const openCard = () => {
    if (!agent) return;
    const ref = agentCardRef(agent);
    setDialog(ref === null ? { kind: "members" } : { kind: "card", ref, name: agent.displayName });
  };
  const cardLabel = agent ? t(agent.isRoom ? "wb.head.cardRoom" : "wb.head.card", { name: agent.displayName }) : "";
  const working = busy && agent !== null && !agent.isRoom && team === null;
  return (
    <header className="relative flex min-h-12 shrink-0 items-center gap-2 border-b border-edge px-3 py-1">
      <button
        type="button"
        aria-label={t("wb.rail.label")}
        aria-expanded={state.rail.drawerOpen}
        aria-controls={RAIL_ID}
        onClick={() => setDrawer(context, !state.rail.drawerOpen)}
        className="hidden size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 max-[720px]:flex"
      >
        <Menu size={18} aria-hidden="true" />
      </button>
      {agent ? (
        <button type="button" data-header-card="" tabIndex={-1} aria-hidden="true" onClick={openCard} className="shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-focus/70">
          <ConversationAvatar kind={team ? "team" : agent.isRoom ? "room" : "agent"} id={team ? team.teamId : agent.agentId} name={team ? team.name : agent.displayName} busy={busy} size={28} />
        </button>
      ) : (
        <ConversationAvatar kind="agent" id="" name="·" size={28} />
      )}
      <div className="min-w-[7rem] flex-[0_1_auto]">
        <h1 className="truncate text-[15px] font-semibold leading-5">
          {agent ? <button type="button" data-header-card="" title={title} aria-label={cardLabel} onClick={openCard} className="min-h-6 max-w-full truncate rounded text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus/70">{title}</button> : title}
        </h1>
        {subtitle && (
          <p data-stage-status="" className="flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-ink-secondary">
            {working && <WorkingDots size={3} />}
            <span className="truncate">{subtitle}</span>
          </p>
        )}
      </div>
      <div data-stage-actions="" className="flex min-w-0 flex-[1_0_2rem] items-center justify-end">{actions}</div>
      {dialog?.kind === "card" && <FullCardDialog cardRef={dialog.ref} name={dialog.name} onClose={() => setDialog(null)} />}
      {dialog?.kind === "members" && agent?.isRoom && (
        <RoomMembersDialog room={agent} onFullCard={(ref, name) => setDialog({ kind: "card", ref, name })} onClose={() => setDialog(null)} />
      )}
      {busy && <div aria-hidden="true" data-busy-bar="" className="pointer-events-none absolute inset-x-0 -bottom-px h-0.5 animate-status-pulse bg-accent/70" />}
    </header>
  );
}
