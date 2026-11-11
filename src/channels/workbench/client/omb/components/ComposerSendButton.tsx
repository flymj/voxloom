// Adapted from OpenMausBot src/components/ComposerSendButton.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { ArrowUp } from "lucide-react";
import { cn } from "@/lib/cn";

/** The composer's round submit button; while a send is on its way it shows a spinner and says so to assistive tech. */
export function ComposerSendButton({ label, title, disabled, sending = false }: {
  label: string;
  title: string;
  disabled: boolean;
  sending?: boolean;
}) {
  return (
    <button
      type="submit"
      disabled={disabled}
      aria-label={label}
      aria-busy={sending || undefined}
      title={title}
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink outline-none transition-colors hover:brightness-110 focus-visible:ring-2 focus-visible:ring-focus/70",
        "disabled:cursor-default disabled:bg-raised disabled:text-ink-tertiary disabled:hover:brightness-100",
      )}
    >
      {sending
        ? <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-ink-tertiary border-t-accent" />
        : <ArrowUp size={16} strokeWidth={1.75} absoluteStrokeWidth aria-hidden="true" />}
    </button>
  );
}
