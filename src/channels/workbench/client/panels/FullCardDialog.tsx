import { useEffect, useState } from "react";
import { Dialog } from "@/components/Dialog";
import { Hint, Section } from "@/components/field";
import { t } from "@/lib/i18n";
import { isAbortError } from "../transport/api.ts";
import type { WorkbenchCardFull } from "../transport/types.ts";
import { loadAgentCard } from "../state/panel-actions.ts";
import { consoleUrl } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { StrengthTags } from "./CompactCard.tsx";

function TextSection({ label, text }: { label: string; text: string }) {
  return text ? <Section label={label}><p className="text-[13px] leading-relaxed text-ink">{text}</p></Section> : null;
}

function ListSection({ label, items }: { label: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <Section label={label}>
      <ul className="flex list-disc flex-col gap-1.5 ps-4 text-[13px] leading-relaxed text-ink marker:text-ink-tertiary">{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </Section>
  );
}

function CardContent({ card }: { card: WorkbenchCardFull }) {
  const { state } = useStore();
  const fill = card.isOwner ? `${consoleUrl(window.location.href, state.session?.consoleOrigin ?? "")}#agents/${encodeURIComponent(card.agentId)}` : "";
  return (
    <div data-full-card="" className="flex flex-col gap-4">
      <p className="text-[12px] text-ink-secondary">{t("wb.card.owner", { name: card.ownerDisplayName })}</p>
      {card.profileFilled ? (
        <>
          {card.specialty && <p className="text-[14px] font-semibold text-ink">{card.specialty}</p>}
          {card.tagline && <p className="text-[13px] leading-relaxed text-ink-secondary">{card.tagline}</p>}
          {card.intro && <p className="whitespace-pre-line text-[13px] leading-relaxed text-ink">{card.intro}</p>}
          {card.strengths.length > 0 && <Section label={t("wb.card.strengths")}><StrengthTags strengths={card.strengths} /></Section>}
          <TextSection label={t("wb.card.whenToCall")} text={card.whenToCall} />
          <TextSection label={t("wb.card.notFor")} text={card.notFor} />
          <ListSection label={t("wb.card.examples")} items={card.examples} />
        </>
      ) : (
        <div className="flex flex-col gap-1">
          <Hint>{t("wb.card.empty")}</Hint>
          {fill && <a data-card-console="" href={fill} target="_blank" rel="noopener noreferrer" className="text-[13px] text-accent-text underline">{t("wb.card.fillIn")}</a>}
        </div>
      )}
      <ListSection label={t("wb.card.skills")} items={card.skills} />
      <ListSection label={t("wb.card.knowledge")} items={card.knowledge} />
      <ListSection label={t("wb.card.tools")} items={card.tools} />
      <Section label={t("wb.card.record")}>
        {card.recordLine ? <p data-card-record="" className="text-[13px] leading-relaxed text-ink">{card.recordLine}</p> : <Hint>{t("wb.card.noRecord")}</Hint>}
      </Section>
    </div>
  );
}

/** One Agent's full card, read when the dialog opens. A card that cannot be read says so and nothing else. */
export function FullCardDialog({ cardRef, name, onClose }: { cardRef: string; name: string; onClose: () => void }) {
  const { context } = useStore();
  const [card, setCard] = useState<WorkbenchCardFull | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setCard(null);
    setFailed(false);
    loadAgentCard(context, cardRef).then(
      (loaded) => { if (live) setCard(loaded); },
      (error: unknown) => { if (live && !isAbortError(error)) setFailed(true); },
    );
    return () => { live = false; };
  }, [context, cardRef]);
  return (
    <Dialog title={t("wb.card.title", { name: card?.name || name })} closeLabel={t("wb.dialog.close")} onClose={onClose} width="max-w-[480px]">
      {card ? <CardContent card={card} /> : <Hint live tone={failed ? "danger" : "muted"}>{failed ? t("wb.card.failed") : t("wb.card.loading")}</Hint>}
    </Dialog>
  );
}
