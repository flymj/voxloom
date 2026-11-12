import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { WorkingDots } from "@/components/WorkingDots";
import { t } from "@/lib/i18n";
import { callIsWorking } from "../../state/activity.ts";
import type { ActivityRowModel } from "../../state/view-models.ts";
import { ActivityCall } from "./ActivityCall.tsx";

/** "调用了 N 位同事": the helper calls one task of the lead made, folded until opened. */
export function ActivityRow({ row }: { row: ActivityRowModel }) {
  const [open, setOpen] = useState(false);
  const working = row.calls.some(callIsWorking);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <article data-row="activity" data-task={row.taskId} className="flex w-full flex-col items-start">
      <div className="w-full max-w-[min(100%,36rem)] rounded-xl border border-hairline/40 bg-panel">
        <button
          type="button"
          data-activity-toggle=""
          aria-expanded={open}
          aria-label={`${t(working ? "wb.activity.groupWorking" : "wb.activity.group", { count: row.calls.length })}，${t(open ? "wb.activity.collapseGroup" : "wb.activity.expandGroup")}`}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-start text-[13px] text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-focus/70"
        >
          <Chevron size={14} aria-hidden="true" className="shrink-0" />
          <span data-activity-label="">{t("wb.activity.group", { count: row.calls.length })}</span>
          {working && <WorkingDots size={3} />}
        </button>
        {open && <ul className="flex flex-col divide-y divide-hairline/30 border-t border-hairline/30">{row.calls.map((call) => <ActivityCall key={call.callId} call={call} />)}</ul>}
      </div>
    </article>
  );
}
