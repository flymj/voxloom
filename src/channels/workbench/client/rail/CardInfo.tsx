import { Info } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CompactCard } from "../panels/CompactCard.tsx";
import { FullCardDialog } from "../panels/FullCardDialog.tsx";
import type { WorkbenchCardCompact } from "../transport/types.ts";
import { popoverPlace, type PopoverPlace } from "./card-place.ts";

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
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<PopoverPlace | null>(null);
  usePopoverDismiss(open, root, () => {
    // Escape from inside the card puts the focus back on the button; a press elsewhere leaves it where it went.
    const inside = popover.current?.contains(document.activeElement) === true;
    setOpen(false);
    if (inside) button.current?.focus();
  });
  // Fixed to the viewport so the rail's own scrolling and its footer neither clip the card nor hide its end; measured before paint.
  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    const measure = () => {
      if (button.current && popover.current) setPlace(popoverPlace(button.current.getBoundingClientRect(), popover.current.scrollHeight, { width: window.innerWidth, height: window.innerHeight }));
    };
    measure();
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    return () => { window.removeEventListener("resize", measure); document.removeEventListener("scroll", measure, true); };
  }, [open]);
  return (
    <div ref={root} className="absolute bottom-1 end-1">
      <button
        ref={button}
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
        <div
          ref={popover}
          role="dialog"
          aria-label={t("wb.card.title", { name: card.name })}
          data-card-popover=""
          style={place ?? { left: 0, top: 0 }}
          className="fixed z-50 flex w-[min(16rem,calc(100vw-2rem))] flex-col gap-2 overflow-y-auto rounded-xl border border-hairline/40 bg-raised p-3 shadow-lg"
        >
          <CompactCard card={card.compact} />
          <button type="button" data-card-full="" onClick={() => { button.current?.focus(); setOpen(false); setFull(true); }} className="ui-button ui-button-sm self-start">{t("wb.card.full")}</button>
        </div>
      )}
      {full && <FullCardDialog cardRef={card.cardRef} name={card.name} onClose={() => setFull(false)} />}
    </div>
  );
}
