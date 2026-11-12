// Adapted from OpenMausBot src/components/ApprovalCard.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
// Layout and button recipes only: every string arrives as text through props and is rendered as text.
import { Check, Clock3, ShieldCheck, X } from "lucide-react";

import { cn } from "@/lib/cn";

export interface ApprovalLine {
  label: string;
  tag?: { text: string; strong: boolean };
  detail: string;
}

export interface ApprovalCardProps {
  id: string;
  title: string;
  lines: readonly ApprovalLine[];
  /** pending: the buttons and the countdown; anything else shows only its outcome line. */
  status: "pending" | "approved" | "rejected" | "expired";
  outcome: string;
  countdown?: string;
  /** A pending card whose time ran out, or whose decision is on its way, keeps its buttons but cannot be pressed. */
  disabled?: boolean;
  progress?: string;
  approveLabel: string;
  rejectLabel: string;
  onDecide: (decision: "approve" | "reject") => void;
}

export function ApprovalCard({ id, title, lines, status, outcome, countdown, disabled = false, progress, approveLabel, rejectLabel, onDecide }: ApprovalCardProps) {
  const pending = status === "pending";
  return (
    <section
      data-approval={id}
      data-approval-state={status}
      className={cn("w-full max-w-[min(var(--chat-bubble-max),calc(100%-82px))] rounded-2xl border bg-card p-4 text-[13px]", pending ? "border-accent/40" : "border-hairline/30 opacity-80")}
    >
      <h4 className="flex items-center gap-1.5 text-[15px] font-semibold text-ink">
        {pending ? <ShieldCheck size={15} className="shrink-0 text-accent" aria-hidden="true" /> : status === "approved" ? <Check size={15} className="shrink-0 text-success" aria-hidden="true" /> : status === "expired" ? <Clock3 size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" /> : <X size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />}
        <span className="min-w-0 break-words">{title}</span>
      </h4>
      {lines.length > 0 && (
        <dl className="mt-2 space-y-2">
          {lines.map((line, index) => (
            <div key={index}>
              <dt className="flex flex-wrap items-baseline gap-2 text-ink">
                <span className="min-w-0 break-words font-medium">{line.label}</span>
                {line.tag && (
                  <span className={cn("rounded-full px-2 py-px text-[11px]", line.tag.strong ? "bg-accent/15 text-accent-text" : "bg-ink/[0.06] text-ink-secondary")}>{line.tag.text}</span>
                )}
              </dt>
              <dd className="mt-0.5 whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[13px] leading-relaxed text-ink">{line.detail}</dd>
            </div>
          ))}
        </dl>
      )}
      {pending ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {countdown !== undefined && <span data-expires="" className="me-auto text-ink-secondary tabular-nums">{countdown}</span>}
          <button type="button" data-approval-act="approve" disabled={disabled} onClick={() => onDecide("approve")} className="ui-button ui-button-sm ui-button-primary">{approveLabel}</button>
          <button type="button" data-approval-act="reject" disabled={disabled} onClick={() => onDecide("reject")} className="ui-button ui-button-sm">{rejectLabel}</button>
          {progress && <span data-approval-progress="" className="basis-full text-ink-secondary">{progress}</span>}
        </div>
      ) : null}
      {!pending || outcome ? <p data-approval-outcome="" className="mt-3 text-ink-secondary">{outcome}</p> : null}
    </section>
  );
}
