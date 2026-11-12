import { t } from "@/lib/i18n";
import type { WorkbenchCardCompact } from "../transport/types.ts";

export function StrengthTags({ strengths, max }: { strengths: readonly string[]; max?: number }) {
  if (strengths.length === 0) return null;
  return (
    <ul data-card-strengths="" className="flex flex-wrap gap-1">
      {(max === undefined ? strengths : strengths.slice(0, max)).map((tag) => (
        <li key={tag} className="ui-chip rounded-lg bg-ink/[0.08] text-start text-ink-secondary [overflow-wrap:anywhere]">{tag}</li>
      ))}
    </ul>
  );
}

function Line({ label, text }: { label: string; text: string }) {
  if (!text) return null;
  return (
    <p className="text-[12px] leading-relaxed text-ink-secondary">
      <span className="font-semibold text-ink">{label}</span> {text}
    </p>
  );
}

/** What a list or menu can say about an Agent: the tagline, strengths, when to ask and when not to, and the record line. */
export function CompactCard({ card }: { card: WorkbenchCardCompact }) {
  return (
    <div data-compact-card="" className="flex flex-col gap-1.5">
      {card.specialty && <p className="text-[13px] font-semibold leading-5 text-ink">{card.specialty}</p>}
      {card.tagline && <p className="text-[12px] leading-relaxed text-ink-secondary">{card.tagline}</p>}
      <StrengthTags strengths={card.strengths ?? []} />
      <Line label={t("wb.card.whenToCall")} text={card.whenToCall} />
      <Line label={t("wb.card.notFor")} text={card.notFor} />
      {card.record && <p data-card-record="" className="text-[12px] leading-relaxed text-ink-tertiary">{card.record}</p>}
    </div>
  );
}
