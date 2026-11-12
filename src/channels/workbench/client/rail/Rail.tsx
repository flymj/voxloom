import { Search } from "lucide-react";
import { useMemo } from "react";
import { t } from "@/lib/i18n";
import { enterIsComposing } from "../composer/ime-guard.ts";
import { WorkspaceLine } from "../panels/WorkspaceLine.tsx";
import { AccountMenu } from "../shell/AccountMenu.tsx";
import { openAgent, openRoomEditor, reportError, setFilter, toggleRail } from "../state/actions.ts";
import { buildRail, formatRailTime, roomSnippet, snippetOf } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeConversation, conversationBusy } from "../state/store.ts";
import { cardHasContent, entryCard } from "../state/cards.ts";
import { RailRow } from "./RailRow.tsx";
import { RailSection } from "./RailSection.tsx";
import { TeamTree } from "./TeamTree.tsx";

export const RAIL_ID = "workbench-rail";

export function Rail() {
  const { state, context } = useStore();
  const session = state.session;
  const operator = state.auth.mode === "operator";
  const model = useMemo(
    () => buildRail({
      agents: session?.agents ?? [],
      teams: session?.teams ?? [],
      filter: state.rail.filter,
      operator,
      sharingAvailable: session?.sharingAvailable ?? false,
    }),
    [session, state.rail.filter, operator],
  );
  const now = Date.now();
  const busy = conversationBusy(activeConversation(state));
  const { collapsed } = state.rail;
  const isOpen = (kind: "sections" | "teams", id: string) => (model.searching ? true : !collapsed[kind].includes(id));
  const open = (agentId: string, teamId: string | null) => {
    openAgent(context, agentId, teamId).catch((error: unknown) => reportError(context, error));
  };
  const { activeAgentId, activeTeamId } = state;
  const directActive = (agentId: string) => activeTeamId === null && agentId === activeAgentId;

  return (
    <aside
      id={RAIL_ID}
      aria-label={t("wb.rail.label")}
      data-drawer-open={state.rail.drawerOpen ? "true" : "false"}
      className="flex w-72 shrink-0 flex-col border-r border-edge bg-panel max-[720px]:hidden max-[720px]:data-[drawer-open=true]:fixed max-[720px]:data-[drawer-open=true]:inset-y-0 max-[720px]:data-[drawer-open=true]:left-0 max-[720px]:data-[drawer-open=true]:z-40 max-[720px]:data-[drawer-open=true]:flex max-[720px]:data-[drawer-open=true]:w-[min(20rem,85vw)] max-[720px]:data-[drawer-open=true]:shadow-xl"
    >
      <div className="px-3 pb-1 pt-3">
        <p className="text-[10px] font-semibold tracking-[0.12em] text-ink-tertiary">VOXLOOM</p>
        <strong className="block truncate text-[15px] font-semibold">
          {operator ? t("wb.who.spaceOperator") : t("wb.who.spacePersonal")}
        </strong>
      </div>
      <label className="relative mx-3 my-2 block">
        <span className="sr-only">{t("wb.rail.search")}</span>
        <Search size={14} aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-2.5 my-auto text-ink-tertiary" />
        <input
          key={state.auth.formEpoch}
          type="search"
          autoComplete="off"
          placeholder={t("wb.rail.search")}
          onInput={(event) => setFilter(context, event.currentTarget.value)}
          onKeyDownCapture={(event) => { if (enterIsComposing(event.nativeEvent)) event.preventDefault(); }}
          className="h-8 w-full rounded-lg border border-hairline/60 bg-inset pl-8 pr-2 text-[13px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent"
        />
      </label>
      <div id="thread-list" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        {model.rooms.visible && (
          <RailSection
            id="rooms"
            label={t("wb.rail.rooms")}
            count={model.rooms.rows.length}
            open={isOpen("sections", "rooms")}
            onToggle={() => toggleRail(context, "sections", "rooms")}
            onAdd={model.rooms.canCreate ? () => openRoomEditor(context) : undefined}
            addLabel={t("wb.rail.createRoom")}
          >
            {model.rooms.rows.map((room) => (
              <RailRow
                key={room.agentId}
                avatar={{ kind: "room", id: room.agentId, name: room.displayName }}
                title={room.displayName}
                snippet={roomSnippet(room)}
                time={room.lastMessage ? formatRailTime(room.lastMessage.occurredAt, now) : ""}
                active={directActive(room.agentId)}
                agentId={room.agentId}
                onSelect={() => open(room.agentId, null)}
              />
            ))}
          </RailSection>
        )}
        {model.teams.length > 0 && (
          <RailSection
            id="teams"
            label={t("wb.rail.teams")}
            count={model.teams.length}
            open={isOpen("sections", "teams")}
            onToggle={() => toggleRail(context, "sections", "teams")}
          >
            {model.teams.map((node) => (
              <TeamTree
                key={node.team.teamId}
                node={node}
                open={isOpen("teams", node.team.teamId)}
                activeAgentId={activeAgentId}
                activeTeamId={activeTeamId}
                busy={busy}
                now={now}
                onToggle={(teamId) => toggleRail(context, "teams", teamId)}
                onOpen={open}
              />
            ))}
          </RailSection>
        )}
        {model.direct.length > 0 && (
          <RailSection
            id="direct"
            label={t("wb.rail.direct")}
            count={model.direct.length}
            open={isOpen("sections", "direct")}
            onToggle={() => toggleRail(context, "sections", "direct")}
          >
            {model.direct.map((agent) => {
              const active = directActive(agent.agentId);
              const compact = entryCard(agent);
              return (
                <RailRow
                  key={agent.agentId}
                  avatar={{ kind: "agent", id: agent.agentId, name: agent.displayName, busy: active && busy }}
                  title={agent.displayName}
                  {...(agent.shared ? { pill: { text: t("wb.rail.shared") } } : {})}
                  {...(compact?.specialty ? { specialty: compact.specialty } : {})}
                  {...(cardHasContent(compact) ? { card: { compact, cardRef: agent.agentId, name: agent.displayName } } : {})}
                  snippet={agent.shared ? t("wb.rail.sharedSub", { owner: agent.ownerDisplayName || "" }) : snippetOf(agent.lastMessage, active && busy)}
                  time={agent.lastMessage ? formatRailTime(agent.lastMessage.occurredAt, now) : ""}
                  active={active}
                  agentId={agent.agentId}
                  onSelect={() => open(agent.agentId, null)}
                />
              );
            })}
          </RailSection>
        )}
        {session !== null && model.empty === "none" && <p className="px-2 py-6 text-center text-[13px] text-ink-secondary">{t("wb.rail.emptyNone")}</p>}
        {session !== null && model.empty === "no-match" && <p className="px-2 py-6 text-center text-[13px] text-ink-secondary">{t("wb.rail.emptyNoMatch")}</p>}
      </div>
      <div className="border-t border-edge p-2">
        <WorkspaceLine />
        <AccountMenu />
      </div>
    </aside>
  );
}
