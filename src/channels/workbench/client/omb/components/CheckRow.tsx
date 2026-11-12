// Adapted from OpenMausBot src/components/BotPickerList.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export interface CheckRowProps {
  label: string;
  caption?: string;
  /** An avatar or icon before the label. */
  leading?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

/** One pickable row: a round tick at the end, a label with an optional caption under it. */
export function CheckRow({ label, caption, leading, checked, disabled = false, onToggle }: CheckRowProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-raised/50 focus-visible:ring-2 focus-visible:ring-focus/70 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
    >
      {leading}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[14px] text-ink">{label}</span>
        {caption && <span className="truncate text-[12px] leading-4 text-ink-secondary">{caption}</span>}
      </span>
      <span className={cn("flex size-[18px] shrink-0 items-center justify-center rounded-full border", checked ? "border-accent bg-accent text-accent-ink" : "border-hairline/60")}>
        {checked && <Check size={12} aria-hidden="true" />}
      </span>
    </button>
  );
}

/** A labelled group of rows with the line shown when there are none. */
export function CheckList({ label, empty, children }: { label: string; empty: string; children: ReactNode[] | ReactNode }) {
  const rows = Array.isArray(children) ? children : [children];
  return (
    <div role="group" aria-label={label} className="flex max-h-52 flex-col gap-0.5 overflow-y-auto">
      {rows.length === 0 ? <p className="px-2 py-3 text-center text-[13px] text-ink-secondary">{empty}</p> : children}
    </div>
  );
}
