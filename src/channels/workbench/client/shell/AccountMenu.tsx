import { EllipsisVertical, ExternalLink, LogOut } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useMenuMotion } from "@/components/MenuMotion";
import { MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "@/components/menu-recipe";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { logout, reportError } from "../state/actions.ts";
import { consoleUrl } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { SkinPicker } from "./SkinPicker.tsx";

export function accountDisplayName(operator: boolean, user: { displayName: string; username: string } | null): string {
  if (operator) return t("wb.who.operatorName");
  return (user && (user.displayName || user.username)) || t("wb.who.spacePersonal");
}

export function AccountMenu() {
  const { state, context } = useStore();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const motion = useMenuMotion(open);
  usePopoverDismiss(open, root, () => {
    setOpen(false);
    trigger.current?.focus();
  });
  const operator = state.auth.mode === "operator";
  const href = consoleUrl(window.location.href, state.session?.consoleOrigin ?? "");
  const name = accountDisplayName(operator, state.auth.user);
  return (
    <div ref={root} className="relative flex items-center gap-1">
      <span className="min-w-0 flex-1 truncate px-1 text-[13px] text-ink-secondary">{t("wb.who.label", { name })}</span>
      <button
        ref={trigger}
        type="button"
        aria-label={t("wb.who.menu")}
        title={t("wb.who.menu")}
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((value) => !value)}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 aria-expanded:bg-raised"
      >
        <EllipsisVertical size={16} aria-hidden="true" />
      </button>
      {motion.shown && (
        <div
          id={popoverId}
          role="group"
          aria-label={t("wb.who.menu")}
          {...motion.exitProps}
          className={cn("absolute bottom-full left-0 z-50 mb-1 max-h-[70vh] w-60 overflow-y-auto", MENU_SHEET, motion.className)}
        >
          <a className={cn(MENU_ITEM, "hover:bg-menu-hover")} href={href} id="console-link">
            <ExternalLink size={16} aria-hidden="true" />
            {t("wb.who.console")}
          </a>
          <button
            type="button"
            className={cn(MENU_ITEM, "hover:bg-menu-hover")}
            onClick={() => {
              setOpen(false);
              logout(context).catch((error: unknown) => reportError(context, error));
            }}
          >
            <LogOut size={16} aria-hidden="true" />
            {t("wb.who.logout")}
          </button>
          <div role="separator" className={MENU_ITEM_SEPARATOR} />
          <SkinPicker />
        </div>
      )}
    </div>
  );
}
