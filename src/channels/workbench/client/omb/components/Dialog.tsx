// Adapted from OpenMausBot src/components/BotInstructionsDialog.tsx and KeyboardShortcutsModal.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { X } from "lucide-react";
import { useId, useRef, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";

const PANEL = "animate-pop-in ui-modal flex max-h-[min(760px,calc(100dvh-2rem))] w-full flex-col overflow-hidden text-ink shadow-2xl shadow-black/40 outline-none";

export interface DialogProps {
  title: string;
  closeLabel: string;
  onClose: () => void;
  /** Turns the panel into a form; the footer's submit button then submits it. */
  onSubmit?: () => void;
  footer?: ReactNode;
  /** Tailwind max-width class of the panel. */
  width?: string;
  children: ReactNode;
}

/** A modal over the page: focus stays inside, Escape closes, the page behind is dimmed. Only the backdrop carries the dimming; no ancestor of a field gets a transform or filter. */
export function Dialog({ title, closeLabel, onClose, onSubmit, footer, width = "max-w-[520px]", children }: DialogProps) {
  const titleId = useId();
  const panel = useRef<HTMLElement | null>(null);
  useModalDialog(panel, onClose);
  const inside = (
    <>
      <header className="flex items-start justify-between gap-4 px-5 pb-3 pt-5">
        <h2 id={titleId} className="min-w-0 truncate text-[16px] font-semibold leading-6">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-4">{children}</div>
      {footer && <footer className="flex items-center justify-end gap-2 border-t border-hairline/40 px-5 py-3">{footer}</footer>}
    </>
  );
  const props = { ref: (node: HTMLElement | null) => { panel.current = node; }, role: "dialog", "aria-modal": true, "aria-labelledby": titleId, tabIndex: -1, className: cn(PANEL, width) } as const;
  return createPortal(
    <div className="ui-scrim fixed inset-0 z-50 flex items-center justify-center p-4">
      {onSubmit ? (
        <form {...props} onSubmit={(event: FormEvent) => { event.preventDefault(); onSubmit(); }}>{inside}</form>
      ) : (
        <div {...props}>{inside}</div>
      )}
    </div>,
    document.body,
  );
}
