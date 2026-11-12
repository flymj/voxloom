// Adapted from OpenMausBot src/components/ChatErrorBanner.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "@/lib/i18n";

/** An inline problem in the conversation, optionally with one action and a dismiss button. Its text is shown as text. */
export function ChatErrorBanner({ message, action, onDismiss }: { message: string; action?: ReactNode; onDismiss?: () => void }) {
  return (
    <div role="alert" className="flex w-fit max-w-full items-start gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger">
      <p className="min-w-0 flex-1 break-words">{message}</p>
      {action}
      {onDismiss && (
        <button type="button" onClick={onDismiss} aria-label={t("chat.error.dismiss")} title={t("chat.error.dismiss")} className="shrink-0 rounded p-0.5 hover:bg-danger/10">
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
