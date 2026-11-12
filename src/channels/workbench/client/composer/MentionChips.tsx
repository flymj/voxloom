import { t } from "@/lib/i18n";
import type { MentionChoiceRow } from "../state/cards.ts";

/** One chip per Agent a room can address; a chip appends `@name ` to the draft. The Agent's specialty is the chip's hover text. */
export function MentionChips({ rows, disabled, onPick }: { rows: readonly MentionChoiceRow[]; disabled: boolean; onPick: (name: string) => void }) {
  if (rows.length === 0) return null;
  return (
    <div role="group" aria-label={t("wb.composer.chips")} data-mention-chips="" className="mb-2 flex flex-wrap justify-end gap-1.5">
      {rows.map((row) => (
        <button
          key={row.name}
          type="button"
          data-mention={row.name}
          disabled={disabled}
          title={row.caption || undefined}
          onClick={() => onPick(row.name)}
          className="ui-chip max-w-64 cursor-pointer bg-raised text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 disabled:cursor-default disabled:opacity-50"
        >
          <span className="max-w-36 shrink-0 truncate">@{row.name}</span>
          {row.caption ? <span data-chip-caption="" className="min-w-0 truncate text-ink-tertiary max-[520px]:hidden">{row.caption}</span> : null}
        </button>
      ))}
    </div>
  );
}
