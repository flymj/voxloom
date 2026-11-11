import { Menu } from "lucide-react";
import { t } from "@/lib/i18n";
import { ConversationAvatar } from "../conversation/ConversationAvatar.tsx";
import { RAIL_ID } from "../rail/Rail.tsx";
import { setDrawer } from "../state/actions.ts";
import { mentionMates } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, activeConversation, activeTeam, conversationBusy } from "../state/store.ts";

export function Stage() {
  const { state, context } = useStore();
  const agent = activeAgent(state);
  const team = activeTeam(state);
  const busy = conversationBusy(activeConversation(state));
  const agents = state.session?.agents ?? [];
  const title = !agent
    ? t("wb.stage.titleNone")
    : team
      ? t("wb.stage.titleTeam", { name: team.name })
      : agent.isRoom
        ? t("wb.stage.titleRoom", { name: agent.displayName })
        : agent.displayName;
  const mates = agent && !(agent.shared && !agent.isRoom) ? mentionMates(agent, team, agents) : [];
  const empty = !agent
    ? t("wb.stage.emptyNone")
    : agent.isRoom
      ? t("wb.stage.emptyRoom")
      : mates.length
        ? t("wb.stage.emptyMates", { name: agent.displayName })
        : t("wb.stage.emptyAgent", { name: agent.displayName });
  return (
    <main aria-label={t("wb.stage.label")} className="flex min-w-0 flex-1 flex-col bg-app">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-edge px-3">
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
          <ConversationAvatar
            kind={team ? "team" : agent.isRoom ? "room" : "agent"}
            id={team ? team.teamId : agent.agentId}
            name={team ? team.name : agent.displayName}
            busy={busy}
            size={28}
          />
        ) : (
          <ConversationAvatar kind="agent" id="" name="·" size={28} />
        )}
        <h1 className="min-w-0 truncate text-[15px] font-semibold">{title}</h1>
      </header>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <p className="max-w-md text-center text-[14px] leading-relaxed text-ink-secondary">{empty}</p>
      </div>
    </main>
  );
}
