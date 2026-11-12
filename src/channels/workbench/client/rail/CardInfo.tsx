import { Info } from "lucide-react";
import { useRef, useState } from "react";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CompactCard } from "../panels/CompactCard.tsx";
import { FullCardDialog } from "../panels/FullCardDialog.tsx";
import type { WorkbenchCardCompact } from "../transport/types.ts";

export interface RowCard {
  compact: WorkbenchCardCompact;
  /** The `:ref` segment the card route takes for this Agent. */
  cardRef: string;
  name: string;
}

/** An info button that shows with the row's hover, focus or touch and opens the Agent's compact card; the full card is one click further. */
export function CardInfo({ card }: { card: RowCard }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  usePopoverDismiss(open, root, () => setOpen(false));
  return (
    <div ref={root} className="absolute bottom-1 end-1">
      <button
        type="button"
        data-card-info=""
        aria-label={t("wb.card.info", { name: card.name })}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "flex size-6 items-center justify-center rounded-md text-ink-tertiary opacity-0 outline-none hover:bg-raised hover:text-ink focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-focus/70 group-hover:opacity-100 touch:opacity-100",
          open && "opacity-100",
        )}
      >
        <Info size={14} aria-hidden="true" />
      </button>
      {open && (
        <div role="dialog" aria-label={t("wb.card.title", { name: card.name })} data-card-popover="" className="absolute end-0 top-7 z-30 flex w-[min(16rem,calc(100vw-2rem))] flex-col gap-2 rounded-xl border border-hairline/40 bg-raised p-3 shadow-lg">
          <CompactCard card={card.compact} />
          <button type="button" data-card-full="" onClick={() => { setOpen(false); setFull(true); }} className="ui-button ui-button-sm self-start">{t("wb.card.full")}</button>
        </div>
      )}
      {full && <FullCardDialog cardRef={card.cardRef} name={card.name} onClose={() => setFull(false)} />}
    </div>
  );
}
