import { Palette } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { MENU_HEADING, MENU_NOTE, MENU_ROW } from "@/components/menu-recipe";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { SKINS, applySkinChoice, readSkinChoice, subscribeSkin, type SkinChoice } from "@/lib/skins";

export function SkinPicker() {
  const [choice, setChoice] = useState<SkinChoice>(readSkinChoice);
  useSyncExternalStore(subscribeSkin, () => document.documentElement.dataset["skin"] ?? "");
  const pick = (next: SkinChoice) => {
    applySkinChoice(next);
    setChoice(next);
  };
  const option = (value: SkinChoice, label: string) => (
    <button
      key={value}
      type="button"
      aria-pressed={choice === value}
      data-skin-option={value}
      className={cn(MENU_ROW, "aria-pressed:bg-ink/[0.08] aria-pressed:font-medium")}
      onClick={() => pick(value)}
    >
      {label}
    </button>
  );
  return (
    <section aria-labelledby="wb-skin-title" className="flex flex-col gap-0.5">
      <h2 id="wb-skin-title" className={cn(MENU_HEADING, "flex items-center gap-2")}>
        <Palette size={14} aria-hidden="true" />
        {t("wb.skin.title")}
      </h2>
      {option("system", t("wb.skin.system"))}
      <p className={MENU_NOTE}>{t("wb.skin.systemHint")}</p>
      {SKINS.map((skin) => option(skin.id, skin.name))}
    </section>
  );
}
