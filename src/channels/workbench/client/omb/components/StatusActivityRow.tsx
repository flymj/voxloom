// Adapted from OpenMausBot src/components/StatusActivityRow.tsx and ToolActivity.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { WorkingDots } from "./WorkingDots";

/** What the other side is doing right now: a label, up to three earlier thoughts dimmer, and the current thought. */
export function StatusActivityRow({ label, step, recent = [] }: { label: string; step?: string; recent?: readonly string[] }) {
  return (
    <div data-status-activity="" className="flex w-fit max-w-full items-start gap-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
      <span className="mt-[7px] shrink-0"><WorkingDots size={3.5} /></span>
      <span className="min-w-0 break-words">
        <span data-status-label="" className="leading-5">{label}</span>
        {recent.map((line, index) => <span key={index} data-status-recent="" className="block leading-5 text-ink-tertiary">{line}</span>)}
        {step ? <span data-status-step="" className="block leading-5 text-ink">{step}</span> : null}
      </span>
    </div>
  );
}
