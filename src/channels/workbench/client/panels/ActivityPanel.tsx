import { t } from "@/lib/i18n";
import { ActivityCall } from "../conversation/rows/ActivityCall.tsx";
import type { Activity } from "./use-activity.ts";

/** The strip under the header: the helper calls of this conversation, newest first, with a cancel for the ones the person may stop. */
export function ActivityPanel({ activity }: { activity: Activity }) {
  const calls = [...activity.calls].reverse();
  return (
    <section aria-label={t("wb.activity.title")} data-activity-panel="" className="flex max-h-[40dvh] shrink-0 flex-col overflow-y-auto border-b border-edge bg-panel py-1">
      {calls.length === 0 ? (
        <p role="status" className="px-4 py-3 text-[12px] text-ink-secondary">{t("wb.activity.empty")}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-hairline/30">
          {calls.map((call) => (
            <ActivityCall key={call.callId} call={call} cancelling={activity.cancelling === call.callId} onCancel={(callId) => { activity.cancel(callId).catch(() => {}); }} />
          ))}
        </ul>
      )}
    </section>
  );
}
