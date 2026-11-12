import { useEffect } from "react";

export const TOAST_MS = 4000;

export function Toast({ toast, onDismiss, durationMs = TOAST_MS }: { toast: { id: number; text: string } | null; onDismiss: (id: number) => void; durationMs?: number }) {
  const id = toast?.id;
  useEffect(() => {
    if (id === undefined) return;
    const timer = setTimeout(() => onDismiss(id), durationMs);
    return () => clearTimeout(timer);
  }, [id, durationMs, onDismiss]);
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center px-4">
      {toast && (
        <p className="pointer-events-auto max-w-md rounded-lg bg-menu px-3 py-2 text-[13px] text-ink shadow-lg ring-1 ring-hairline/50">{toast.text}</p>
      )}
    </div>
  );
}
