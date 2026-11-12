// Adapted from OpenMausBot src/components/MentionMenu.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import type { RefObject } from "react";
import { cn } from "@/lib/cn";
import { ComposerMenuRow } from "./ComposerMenuRow";
import { InitialsAvatar } from "./InitialsAvatar";
import type { MenuMotion } from "./MenuMotion";

export interface MentionChoice {
  id: string;
  name: string;
  caption?: string;
}

/** The @ list above the composer. The host owns the rows, the highlighted one and the labels. */
export function MentionMenu({ listRef, motion, choices, highlight, ariaLabel, kindLabel, onPick, onHighlight, className }: {
  listRef: RefObject<HTMLDivElement | null>;
  motion: MenuMotion;
  choices: readonly MentionChoice[];
  highlight: number;
  ariaLabel: string;
  kindLabel: string;
  onPick: (choice: MentionChoice) => void;
  onHighlight: (index: number) => void;
  className?: string;
}) {
  if (!motion.shown) return null;
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={ariaLabel}
      className={cn("absolute bottom-full start-2 z-20 mb-2 max-h-72 w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg", motion.className, className)} {...motion.exitProps}
    >
      {choices.map((choice, i) => (
        <ComposerMenuRow
          key={choice.id}
          id={`composer-mention-${i}`}
          data-mention-index={i}
          role="option"
          aria-selected={i === highlight}
          onClick={() => onPick(choice)}
          onMouseEnter={() => onHighlight(i)}
          selected={i === highlight}
          icon={<InitialsAvatar initials={Array.from(choice.name)[0] ?? "@"} size={24} />}
          name={choice.name}
          {...(choice.caption ? { caption: choice.caption } : {})}
          kind={kindLabel}
        />
      ))}
    </div>
  );
}
