import { t } from "@/lib/i18n";

/** One chip per colleague the open conversation can hand work to; a chip appends `@name ` to the draft. */
export function MentionChips({ names, disabled, onPick }: { names: readonly string[]; disabled: boolean; onPick: (name: string) => void }) {
  if (names.length === 0) return null;
  return (
    <div role="group" aria-label={t("wb.composer.chips")} data-mention-chips="" className="mb-2 flex flex-wrap justify-end gap-1.5">
      {names.map((name) => (
        <button
          key={name}
          type="button"
          data-mention={name}
          disabled={disabled}
          onClick={() => onPick(name)}
          className="ui-chip max-w-48 cursor-pointer truncate bg-raised text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 disabled:cursor-default disabled:opacity-50"
        >
          @{name}
        </button>
      ))}
    </div>
  );
}
