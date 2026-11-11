import { Palette } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import {
  SKINS,
  applySkinChoice,
  readSkinChoice,
  subscribeSkin,
  type SkinChoice,
} from "@/lib/skins";
import { MENU_HEADING, MENU_NOTE, MENU_ROW } from "@/components/menu-recipe";

function SkinPicker() {
  const [choice, setChoice] = useState<SkinChoice>(readSkinChoice);
  useSyncExternalStore(subscribeSkin, () => document.documentElement.dataset.skin ?? "");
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

export function App() {
  return (
    <div className="flex h-full bg-app text-ink">
      <nav
        aria-label={t("wb.rail.label")}
        className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto border-r border-edge bg-panel p-3"
      >
        <h1 className="px-2 pt-1 text-[15px] font-semibold">{t("wb.title")}</h1>
        <p className={MENU_NOTE}>{t("wb.rail.empty")}</p>
        <SkinPicker />
      </nav>
      <main aria-label={t("wb.stage.label")} className="flex min-w-0 flex-1 items-center justify-center bg-app p-6">
        <p className="text-[14px] text-ink-secondary">{t("wb.stage.empty")}</p>
      </main>
    </div>
  );
}
