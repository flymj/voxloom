import { EllipsisVertical, ExternalLink, LogOut } from "lucide-react";
import { PopoverMenu, type MenuEntry } from "@/components/PopoverMenu";
import { t } from "@/lib/i18n";
import { logout, reportError } from "../state/actions.ts";
import { consoleUrl } from "../state/selectors.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { SkinPicker } from "./SkinPicker.tsx";

export function accountDisplayName(operator: boolean, user: { displayName: string; username: string } | null): string {
  if (operator) return t("wb.who.operatorName");
  return (user && (user.displayName || user.username)) || t("wb.who.spacePersonal");
}

/** Who is signed in, and a menu with the Console link, the skin choice and sign-out. */
export function AccountMenu() {
  const { state, context } = useStore();
  const name = accountDisplayName(state.auth.mode === "operator", state.auth.user);
  const entries: MenuEntry[] = [
    { kind: "heading", key: "who", label: name },
    { kind: "link", key: "console", id: "console-link", label: t("wb.who.console"), icon: <ExternalLink size={16} aria-hidden="true" />, href: consoleUrl(window.location.href, state.session?.consoleOrigin ?? "") },
    {
      kind: "item",
      key: "logout",
      label: t("wb.who.logout"),
      icon: <LogOut size={16} aria-hidden="true" />,
      onSelect: () => { logout(context).catch((error: unknown) => reportError(context, error)); },
    },
  ];
  return (
    <div className="flex items-center gap-1">
      <span className="min-w-0 flex-1 truncate px-1 text-[13px] text-ink-secondary">{t("wb.who.label", { name })}</span>
      <PopoverMenu
        label={t("wb.who.menu")}
        placement="above"
        align="end"
        entries={entries}
        footer={<><div role="separator" className="mx-1.5 h-px shrink-0 bg-hairline/50" /><SkinPicker /></>}
        trigger={<EllipsisVertical size={16} aria-hidden="true" />}
        triggerClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 aria-expanded:bg-raised"
      />
    </div>
  );
}
