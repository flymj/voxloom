import { ChevronDown, ChevronRight } from "lucide-react";
import { t } from "@/lib/i18n";
import { formatRailTime, snippetOf, type TeamNode } from "../state/selectors.ts";
import { RailRow } from "./RailRow.tsx";

export interface TeamTreeProps {
  node: TeamNode;
  open: boolean;
  activeAgentId: string | null;
  activeTeamId: string | null;
  /** Whether the open conversation is busy; only the active row shows it. */
  busy: boolean;
  now: number;
  onToggle: (teamId: string) => void;
  onOpen: (agentId: string, teamId: string | null) => void;
}

export function TeamTree({ node, open, activeAgentId, activeTeamId, busy, now, onToggle, onOpen }: TeamTreeProps) {
  const { team, members } = node;
  const active = team.teamId === activeTeamId;
  const panel = `team-members-${team.teamId}`;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section data-team-node={team.teamId} className="flex flex-col gap-0.5">
      <div className="grid grid-cols-[20px_minmax(0,1fr)] items-center gap-0.5">
        <button
          type="button"
          data-toggle-team={team.teamId}
          aria-expanded={open}
          aria-controls={panel}
          aria-label={t(open ? "wb.rail.teamCollapse" : "wb.rail.teamExpand", { name: team.name })}
          onClick={() => onToggle(team.teamId)}
          className="flex h-8 items-center justify-center rounded-md text-ink-secondary outline-none hover:bg-raised/50 hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70"
        >
          <Chevron size={12} aria-hidden="true" />
        </button>
        <RailRow
          avatar={{ kind: "team", id: team.teamId, name: team.name }}
          title={team.name}
          {...(team.enabled ? {} : { pill: { text: t("wb.rail.teamOff"), tone: "warn" as const } })}
          snippet={snippetOf(team.lastMessage, active && busy)}
          time={team.lastMessage ? formatRailTime(team.lastMessage.occurredAt, now) : ""}
          active={active}
          {...(team.conversationId
            ? { agentId: team.coordinatorAgentId, teamId: team.teamId, onSelect: () => onOpen(team.coordinatorAgentId, team.teamId) }
            : { disabled: { explanation: t("wb.rail.teamNotOpenable"), label: t("wb.rail.memberLabelPlain", { name: team.name, why: t("wb.rail.teamNotOpenable") }) } })}
        />
      </div>
      <div
        id={panel}
        role="group"
        aria-label={t("wb.rail.teamMembers", { name: team.name })}
        hidden={!open}
        className="ml-[26px] flex flex-col gap-0.5 border-l border-hairline/50 pl-2"
      >
        {members.map((member) => {
          const label = member.isCoordinator ? t("wb.rail.coordinator") : member.role || "";
          const avatar = { kind: "agent" as const, id: member.agentId, name: member.displayName };
          if (!member.openable) {
            const why = t("wb.rail.notOpenable");
            return (
              <RailRow
                key={member.agentId}
                compact
                avatar={avatar}
                title={member.displayName}
                {...(member.isCoordinator ? { pill: { text: label, tone: "accent" as const } } : {})}
                {...(!member.isCoordinator && member.role ? { snippet: member.role } : {})}
                disabled={{ explanation: why, label: t(label ? "wb.rail.memberLabel" : "wb.rail.memberLabelPlain", { name: member.displayName, label, why }) }}
              />
            );
          }
          return (
            <RailRow
              key={member.agentId}
              compact
              avatar={avatar}
              title={member.displayName}
              {...(member.isCoordinator ? { pill: { text: label, tone: "accent" as const } } : {})}
              {...(!member.isCoordinator && member.role ? { snippet: member.role } : {})}
              active={activeTeamId === null && member.agentId === activeAgentId}
              agentId={member.agentId}
              onSelect={() => onOpen(member.agentId, null)}
            />
          );
        })}
      </div>
    </section>
  );
}
