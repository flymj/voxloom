import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { InitialsAvatar } from "@/components/InitialsAvatar";
import { WorkingDots } from "@/components/WorkingDots";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { callIsWorking, CALL_STATE_KEYS } from "../../state/activity.ts";
import { avatarMark, avatarTone } from "../../state/selectors.ts";
import type { WorkbenchActivityCall } from "../../transport/types.ts";

const CHIP_TONE: Readonly<Record<WorkbenchActivityCall["state"], string>> = {
  submitted: "bg-ink/[0.08] text-ink-secondary",
  running: "bg-accent/15 text-accent-text",
  input_required: "bg-warning/15 text-warning",
  auth_required: "bg-warning/15 text-warning",
  completed: "bg-accent/15 text-accent-text",
  failed: "bg-danger/15 text-danger",
  cancelled: "bg-ink/[0.08] text-ink-secondary",
  unknown: "bg-ink/[0.08] text-ink-secondary",
};

export function StateChip({ state }: { state: WorkbenchActivityCall["state"] }) {
  return <em data-call-state={state} className={cn("shrink-0 rounded-full px-1.5 text-[10px] font-semibold not-italic leading-4", CHIP_TONE[state])}>{t(CALL_STATE_KEYS[state])}</em>;
}

export function peerName(call: Pick<WorkbenchActivityCall, "targetName" | "targetOwnerName">): string {
  return call.targetOwnerName ? t("wb.activity.peer", { name: call.targetName, owner: call.targetOwnerName }) : call.targetName;
}

/** One helper call: who, in what state, what the lead asked; opening it shows the request and, once there is one, the result excerpt. */
export function ActivityCall({ call, onCancel, cancelling = false }: { call: WorkbenchActivityCall; onCancel?: (callId: string) => void; cancelling?: boolean }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  const name = peerName(call);
  return (
    <li data-activity-call={call.callId} data-state={call.state} className="flex flex-col gap-1 px-3 py-2">
      <div className="flex items-start gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex min-w-0 flex-1 items-start gap-2 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-focus/70">
          <InitialsAvatar initials={avatarMark(call.targetName)} size={22} fontSize={11} className="mt-px font-bold text-app" style={{ background: avatarTone(call.targetName) }} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              <span dir="auto" className="min-w-0 truncate text-[13px] font-medium text-ink">{name}</span>
              <StateChip state={call.state} />
              {call.own && <em data-call-own="" className="shrink-0 rounded-full bg-accent/15 px-1.5 text-[10px] font-semibold not-italic leading-4 text-accent-text">{t("wb.activity.own")}</em>}
              {call.detached && <em data-call-background="" className="shrink-0 rounded-full bg-ink/[0.08] px-1.5 text-[10px] font-semibold not-italic leading-4 text-ink-secondary">{t("wb.activity.background")}</em>}
              {callIsWorking(call) && <span className="shrink-0 text-ink-secondary" data-call-working=""><WorkingDots size={3} /></span>}
            </span>
            {!open && call.brief && <span dir="auto" className="truncate text-[12px] leading-4 text-ink-secondary">{call.brief}</span>}
          </span>
          <Chevron size={14} aria-hidden="true" className="mt-1 shrink-0 text-ink-tertiary" />
        </button>
        {onCancel && call.canCancel && (
          <button type="button" data-call-cancel={call.callId} disabled={cancelling} aria-label={t("wb.activity.cancelLabel", { name: call.targetName })} onClick={() => onCancel(call.callId)} className="ui-button ui-button-sm shrink-0">{t("wb.activity.cancel")}</button>
        )}
      </div>
      {open && (
        <div data-activity-detail="" className="ms-[30px] flex flex-col gap-1 text-[12px] leading-relaxed">
          {call.brief && <p dir="auto" className="whitespace-pre-line text-ink-secondary"><span className="font-semibold text-ink">{t("wb.activity.brief")}</span> {call.brief}</p>}
          <p dir="auto" data-activity-result="" className="whitespace-pre-line text-ink-secondary"><span className="font-semibold text-ink">{t("wb.activity.result")}</span> {call.result || t("wb.activity.noResult")}</p>
        </div>
      )}
    </li>
  );
}
