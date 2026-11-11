import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { t } from "@/lib/i18n";

export type RailSectionId = "rooms" | "teams" | "direct";

export function RailSection({
  id,
  label,
  count,
  open,
  onToggle,
  onAdd,
  addLabel,
  children,
}: {
  id: RailSectionId;
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  onAdd?: (() => void) | undefined;
  addLabel?: string;
  children: ReactNode;
}) {
  const bodyId = `rail-group-${id}`;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section data-rail-group={id} className="flex flex-col gap-0.5">
      <h2 className="sticky top-0 z-10 m-0 flex h-7 items-center gap-1 bg-panel px-0.5 text-[11px] font-semibold text-ink-secondary">
        <button
          type="button"
          data-toggle-section={id}
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-left outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70"
        >
          <Chevron size={12} aria-hidden="true" className="shrink-0" />
          <span>{label}</span>
          <span className="tabular-nums" aria-label={t("wb.rail.count", { count })}>({count})</span>
        </button>
        {onAdd && (
          <button
            type="button"
            data-room-create=""
            aria-label={addLabel}
            title={addLabel}
            onClick={onAdd}
            className="flex size-[22px] shrink-0 items-center justify-center rounded-md text-ink-secondary outline-none hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70"
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        )}
      </h2>
      <div id={bodyId} hidden={!open} className="flex flex-col gap-0.5">
        {children}
      </div>
    </section>
  );
}
