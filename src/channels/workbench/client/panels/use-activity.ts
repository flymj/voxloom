import { useCallback, useEffect, useRef, useState } from "react";
import { isAbortError, WorkbenchApiError } from "../transport/api.ts";
import type { WorkbenchActivity, WorkbenchActivityCall } from "../transport/types.ts";
import { ACTIVITY_POLL_MS, callIsOpen, mergeCall, sortCalls, validCall } from "../state/activity.ts";
import { reportError } from "../state/actions.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { t } from "@/lib/i18n";

export interface Activity {
  calls: WorkbenchActivityCall[];
  /** The id of the call whose cancel is on its way. */
  cancelling: string | null;
  cancel: (callId: string) => Promise<void>;
}

const NONE: Activity = { calls: [], cancelling: null, cancel: async () => {} };

/**
 * The helper calls the lead made in one conversation. It reads when the conversation opens and whenever `taskKey` changes
 * (the task started, moved on or finished), and again every few seconds while `working` (a task runs) or any listed call is
 * still open. A new conversation or an unmount ends the timer; answers of an earlier conversation are dropped.
 */
export function useActivity(conversationId: string | null, taskKey: string, working: boolean): Activity {
  const { context } = useStore();
  const [calls, setCalls] = useState<WorkbenchActivityCall[]>([]);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const epoch = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keep = useRef({ working, calls });
  keep.current = { working, calls };
  const base = conversationId === null ? "" : `/conversations/${encodeURIComponent(conversationId)}/activity`;

  useEffect(() => {
    epoch.current += 1;
    setCalls([]);
    setCancelling(null);
    return () => { epoch.current += 1; };
  }, [conversationId]);

  useEffect(() => {
    if (conversationId === null) return;
    const mine = epoch.current;
    let stopped = false;
    const tick = async () => {
      try {
        const payload = await context.api.request<WorkbenchActivity>(base);
        if (mine !== epoch.current) return;
        if (!Array.isArray(payload?.calls)) throw new Error("activity");
        const next = sortCalls(payload.calls.filter(validCall));
        keep.current = { ...keep.current, calls: next };
        setCalls(next);
      } catch (error) {
        if (mine !== epoch.current || isAbortError(error)) return;
        if (error instanceof WorkbenchApiError && [401, 403, 404].includes(error.status)) {
          keep.current = { ...keep.current, calls: [] };
          setCalls([]);
        }
      }
      if (!stopped && mine === epoch.current && (keep.current.working || keep.current.calls.some(callIsOpen))) timer.current = setTimeout(tick, ACTIVITY_POLL_MS);
    };
    tick().catch(() => {});
    return () => {
      stopped = true;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [conversationId, taskKey, base, context]);

  const cancel = useCallback(async (callId: string): Promise<void> => {
    const mine = epoch.current;
    setCancelling(callId);
    try {
      const result = await context.api.request<{ call?: unknown }>(`${base}/${encodeURIComponent(callId)}/cancel`, { method: "POST", body: {} });
      if (mine !== epoch.current) return;
      if (validCall(result?.call)) {
        const call = result.call;
        setCalls((current) => mergeCall(current, call));
        // The server answered but the call is still open: the stop did not take, and a silent button would look broken.
        if (call.canCancel) reportError(context, new Error(t("wb.activity.cancelFailed")));
      }
    } catch (error) {
      if (mine === epoch.current && !isAbortError(error)) reportError(context, error instanceof WorkbenchApiError ? error : new Error(t("wb.activity.cancelFailed")));
    } finally {
      if (mine === epoch.current) setCancelling(null);
    }
  }, [base, context]);

  return conversationId === null ? NONE : { calls, cancelling, cancel };
}
