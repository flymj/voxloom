// Adapted from OpenMausBot src/components/MessageActions.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { Check, Copy, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";

export const ACTION_ICON = { size: 17, strokeWidth: 1.5 } as const;

export const messageActionClass =
  "inline-flex size-7 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-ink/10 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";

/** The row's hover actions: copy. They show on hover, on keyboard focus and always on touch screens; the row is a `group`. */
export function MessageActions({ text, className }: { text: string; className?: string }) {
  const { state, copy } = useCopyFeedback(text);
  const label = state === "failed" ? t("common.copyFailed") : state === "copied" ? t("code.copiedTitle") : t("chat.copyMessage");
  return (
    <div className={cn("flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 touch:opacity-100", className)}>
      <button type="button" onClick={copy} title={label} aria-label={label} data-message-copy="" className={messageActionClass}>
        {state === "failed" ? <X {...ACTION_ICON} className="text-danger" aria-hidden="true" /> : state === "copied" ? <Check {...ACTION_ICON} className="text-success" aria-hidden="true" /> : <Copy {...ACTION_ICON} aria-hidden="true" />}
      </button>
      {state !== "idle" && <span role="status" className="sr-only">{label}</span>}
    </div>
  );
}
