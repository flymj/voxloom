import { cn } from "@/lib/cn";
import { BUTTON } from "@/components/field";
import { t } from "@/lib/i18n";
import type { LoopView } from "../transport/types.ts";
import { loopActions, loopStatusText, safeLink, type LoopAction } from "./loop-model.ts";

const SETTLING = new Set(["pausing", "stopping"]);

/** One continuous task: its goal, state, the Agent's last summary, when it looks again, and the controls its state allows. */
export function LoopCard({ loop, busy, onControl }: { loop: LoopView; busy: boolean; onControl: (action: LoopAction) => void }) {
  const attention = loop.status === "blocked" || loop.status === "failed";
  const links = (loop.resources ?? []).flatMap((resource) => {
    const href = safeLink(resource);
    return href === null ? [] : [{ resource, href }];
  });
  return (
    <article data-loop-id={loop.loopId} className="flex flex-col gap-1.5 rounded-xl border border-hairline/40 bg-card p-3.5">
      <div className="flex items-start gap-2">
        <strong className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13px] font-semibold text-ink">{loop.goal}</strong>
        <span data-loop-status={loop.status} className={cn("ui-chip shrink-0 bg-inset", attention ? "text-danger" : "text-ink-secondary")}>{loopStatusText(loop.status)}</span>
      </div>
      {loop.summary && <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink-secondary">{loop.summary}</p>}
      {loop.nextWakeAt !== null && <small className="text-[12px] text-ink-secondary">{t("wb.loop.nextCheck", { time: new Date(loop.nextWakeAt).toLocaleString() })}</small>}
      {loop.lastError && (attention || loop.status === "paused") && <p className="break-words text-[12px] text-danger">{t("wb.loop.attention", { error: loop.lastError })}</p>}
      {links.map(({ resource, href }) => (
        <a key={resource} href={href} target="_blank" rel="noopener noreferrer" className="truncate text-[12px] text-accent-text hover:underline">{resource}</a>
      ))}
      <div className="flex flex-wrap gap-2 pt-0.5">
        {loopActions(loop.status).map((action) => (
          <button
            key={action}
            type="button"
            data-loop-action={action}
            disabled={busy || SETTLING.has(loop.status)}
            onClick={() => onControl(action)}
            className={cn(BUTTON, "ui-button-sm")}
          >
            {action === "resume" && loop.status === "blocked" ? t("wb.loop.action.resumeBlocked") : t(`wb.loop.action.${action}`)}
          </button>
        ))}
      </div>
    </article>
  );
}
