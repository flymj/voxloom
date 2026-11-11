// Adapted from OpenMausBot src/components/SidebarPopoverMenu.tsx and ChatMoreMenu.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useMenuMotion } from "@/components/MenuMotion";
import { MENU_HEADING, MENU_ICON, MENU_ITEM, MENU_ITEM_SEPARATOR, MENU_SHEET } from "@/components/menu-recipe";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { cn } from "@/lib/cn";

export type MenuEntry =
  | { kind: "item"; key: string; label: string; icon?: ReactNode; trailing?: ReactNode; checked?: boolean; disabled?: boolean; title?: string; onSelect: () => void }
  | { kind: "link"; key: string; label: string; icon?: ReactNode; href: string; id?: string }
  | { kind: "heading"; key: string; label: string }
  | { kind: "separator"; key: string };

export function nextMenuIndex(key: string, current: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowDown": return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp": return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

const rowsOf = (menu: HTMLElement | null) => (menu ? [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')] : []);

export interface PopoverMenuProps {
  /** Names the trigger and the menu. */
  label: string;
  entries: MenuEntry[];
  /** Content under the entries that is not a menu item, such as a preferences section. */
  footer?: ReactNode;
  /** What the trigger button shows. */
  trigger: ReactNode;
  triggerClassName: string;
  triggerRef?: Ref<HTMLButtonElement>;
  triggerAttributes?: Record<string, string>;
  align?: "start" | "end";
  placement?: "above" | "below";
  className?: string;
}

/**
 * A button that opens a menu of rows. Escape and an outside press close it with focus back on the button; arrows,
 * Home and End walk the rows. Choosing a row closes the menu.
 */
export function PopoverMenu({ label, entries, footer, trigger, triggerClassName, triggerRef, triggerAttributes, align = "start", placement = "below", className }: PopoverMenuProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const byKeyboard = useRef(false);
  useEffect(() => {
    if (!open || !byKeyboard.current) return;
    byKeyboard.current = false;
    rowsOf(menu.current)[0]?.focus();
  }, [open]);
  const motion = useMenuMotion(open);
  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) button.current?.focus();
  };
  usePopoverDismiss(open, root, () => close(true));
  const move = (event: KeyboardEvent) => {
    const rows = rowsOf(menu.current);
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = nextMenuIndex(event.key, at, rows.length);
    if (next === null) return;
    event.preventDefault();
    rows[next]?.focus();
  };
  const setRef = (node: HTMLButtonElement | null) => {
    button.current = node;
    if (typeof triggerRef === "function") triggerRef(node);
    else if (triggerRef) (triggerRef as { current: HTMLButtonElement | null }).current = node;
  };
  return (
    <div ref={root} className={cn("relative", className)}>
      <button
        ref={setRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => {
          byKeyboard.current = event.detail === 0 && !open;
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" || open) return;
          event.preventDefault();
          byKeyboard.current = true;
          setOpen(true);
        }}
        className={triggerClassName}
        {...triggerAttributes}
      >
        {trigger}
      </button>
      {motion.shown && (
        <div
          id={id}
          {...motion.exitProps}
          className={cn("absolute z-50 max-h-[70vh] w-60 overflow-y-auto", align === "end" ? "right-0" : "left-0", placement === "above" ? "bottom-full mb-1" : "top-full mt-1", MENU_SHEET, motion.className)}
        >
          <div ref={menu} role="menu" aria-label={label} onKeyDown={move} className="flex flex-col gap-1">
            {entries.map((entry) => {
              if (entry.kind === "heading") return <div key={entry.key} role="presentation" className={cn(MENU_HEADING, "truncate")}>{entry.label}</div>;
              if (entry.kind === "separator") return <div key={entry.key} role="separator" className={MENU_ITEM_SEPARATOR} />;
              if (entry.kind === "link") {
                return (
                  <a key={entry.key} role="menuitem" id={entry.id} href={entry.href} className={cn(MENU_ITEM, "hover:bg-menu-hover")} onClick={() => close(false)}>
                    {entry.icon && <span className={cn("flex size-4 shrink-0 items-center justify-center", MENU_ICON)}>{entry.icon}</span>}
                    {entry.label}
                  </a>
                );
              }
              return (
                <button
                  key={entry.key}
                  type="button"
                  role={entry.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                  {...(entry.checked === undefined ? {} : { "aria-checked": entry.checked })}
                  data-menu-key={entry.key}
                  title={entry.title}
                  disabled={entry.disabled}
                  className={cn(MENU_ITEM, "hover:bg-menu-hover disabled:opacity-60")}
                  onClick={() => {
                    close(false);
                    entry.onSelect();
                  }}
                >
                  {entry.icon && <span className={cn("flex size-4 shrink-0 items-center justify-center", MENU_ICON)}>{entry.icon}</span>}
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                  {entry.trailing}
                </button>
              );
            })}
          </div>
          {footer}
        </div>
      )}
    </div>
  );
}
