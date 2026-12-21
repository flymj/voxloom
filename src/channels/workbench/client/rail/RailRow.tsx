import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import type { AvatarKind } from "../conversation/ConversationAvatar.tsx";
import { ConversationAvatar } from "../conversation/ConversationAvatar.tsx";
import { CardInfo, type RowCard } from "./CardInfo.tsx";

const ROW =
  "group flex min-h-[44px] w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus/70";

export interface RailRowProps {
  avatar: { kind: AvatarKind; id: string; name: string; busy?: boolean };
  title: string;
  /** Small pill after the title: 共享, 协调, 已停用. */
  pill?: { text: string; tone?: "quiet" | "warn" | "accent" };
  /** The Agent's specialty, a quiet label after the title. */
  specialty?: string;
  /** Shows the info button and the card it opens. */
  card?: RowCard;
  snippet?: string;
  time?: string;
  active?: boolean;
  /** Greyed and not a button; `explanation` is its title and accessible name. */
  disabled?: { explanation: string; label: string };
  /** Indented member row: smaller avatar, no snippet column. */
  compact?: boolean;
  onSelect?: () => void;
  agentId?: string;
  teamId?: string;
  children?: ReactNode;
}

const PILL_TONE = {
  quiet: "bg-ink/[0.08] text-ink-secondary",
  accent: "bg-accent/15 text-accent-text",
  warn: "bg-warning/15 text-warning",
} as const;

export function RailRow({ avatar, title, pill, specialty, card, snippet, time, active, disabled, compact, onSelect, agentId, teamId }: RailRowProps) {
  const body = (
    <>
      <ConversationAvatar {...avatar} size={compact ? 22 : 28} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span dir="auto" className={cn("min-w-0 truncate text-[13px]", active ? "font-semibold text-ink" : "font-medium text-ink")}>{title}</span>
          {specialty && <span data-row-specialty="" className="min-w-0 max-w-[45%] shrink truncate text-[12px] leading-4 text-ink-tertiary">{specialty}</span>}
          {pill && <em className={cn("shrink-0 rounded-full px-1.5 text-[12px] font-semibold not-italic leading-4", PILL_TONE[pill.tone ?? "quiet"])}>{pill.text}</em>}
        </span>
        {snippet !== undefined && snippet !== "" && <span dir="auto" className="truncate text-[12px] leading-[18px] text-ink-secondary">{snippet}</span>}
      </span>
      {time ? <time className="shrink-0 self-start pt-0.5 text-[12px] tabular-nums text-ink-tertiary">{time}</time> : null}
    </>
  );
  if (disabled) {
    return (
      <span
        role="group"
        aria-disabled="true"
        tabIndex={0}
        title={disabled.explanation}
        aria-label={disabled.label}
        className={cn(ROW, "cursor-not-allowed opacity-50", compact && "min-h-9")}
      >
        {body}
      </span>
    );
  }
  const row = (
    <button
      type="button"
      data-agent={agentId}
      title={title}
      data-team={teamId}
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
      className={cn(ROW, compact && "min-h-9", active ? "bg-raised" : "hover:bg-raised/50")}
    >
      {body}
    </button>
  );
  if (!card) return row;
  return <div className="group relative">{row}<CardInfo card={card} /></div>;
}
