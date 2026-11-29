import { Bot, Ellipsis, Handshake, Repeat2, Share2, Users } from "lucide-react";
import { useRef, useState } from "react";
import { PopoverMenu, type MenuEntry } from "@/components/PopoverMenu";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent } from "../state/store.ts";
import type { Activity } from "./use-activity.ts";
import type { Loops } from "./use-loops.ts";
import { RoomDialogHost } from "./RoomDialog.tsx";
import { ConsentDialogHost } from "./ConsentDialog.tsx";
import { ShareDialogHost } from "./ShareDialog.tsx";
import { useConsentCount } from "./use-consent.ts";
import type { StageAction } from "./stage-action.ts";
import { useActionFit } from "./use-action-fit.ts";
import { useTaskModeAction } from "./TaskModeToggle.tsx";

export const MORE_ATTRIBUTE = "data-stage-more";

function ActionButton({ action }: { action: StageAction }) {
  return (
    <button
      type="button"
      data-action-key={action.key}
      aria-pressed={action.pressed}
      aria-expanded={action.expanded}
      disabled={action.disabled}
      title={action.title}
      onClick={action.onSelect}
      className={cn("ui-button ui-button-md shrink-0 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-focus/70", (action.pressed || action.expanded) && "bg-ink/[0.1]")}
    >
      {action.icon}
      {action.label}
    </button>
  );
}

function menuEntry(action: StageAction): MenuEntry {
  const checked = action.pressed ?? action.expanded;
  return {
    kind: "item",
    key: action.key,
    label: action.label,
    icon: action.icon,
    ...(checked === undefined ? {} : { checked }),
    ...(action.disabled === undefined ? {} : { disabled: action.disabled }),
    ...(action.title === undefined ? {} : { title: action.title }),
    onSelect: action.onSelect,
  };
}

export interface HeaderActionsProps {
  loops: Loops;
  loopsOpen: boolean;
  onToggleLoops: () => void;
  activity: Activity;
  activityOpen: boolean;
  onToggleActivity: () => void;
}

/**
 * The conversation's actions: private-task switch, continuous tasks, collaboration, group sharing and the room roster. They sit in the
 * header while they fit; the ones that do not fit move into a "more" menu, last first.
 */
export function HeaderActions({ loops, loopsOpen, onToggleLoops, activity, activityOpen, onToggleActivity }: HeaderActionsProps) {
  const { state } = useStore();
  const agent = activeAgent(state);
  const [dialog, setDialog] = useState<"share" | "room" | "consent" | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  const task = useTaskModeAction();
  const operator = state.auth.mode === "operator";
  // Only the person who opened a group-shared Agent decides which of their own Agents it may consult.
  const consultable = agent !== null && agent !== undefined && agent.shared === true && !agent.isRoom && !operator && agent.agentId.startsWith("shared:");
  const consent = useConsentCount(consultable ? agent.agentId : null);
  const actions: StageAction[] = [];
  if (task) actions.push(task);
  if (agent && !operator) {
    actions.push({
      key: "loops",
      label: loops.loaded && loops.items.length > 0 ? t("wb.head.loopsCount", { count: loops.items.length }) : t("wb.head.loops"),
      icon: <Repeat2 size={15} aria-hidden="true" />,
      expanded: loopsOpen,
      onSelect: onToggleLoops,
    });
  }
  if (agent && !operator && activity.calls.length > 0) {
    actions.push({
      key: "activity",
      label: t("wb.head.activityCount", { count: activity.calls.length }),
      icon: <Handshake size={15} aria-hidden="true" />,
      expanded: activityOpen,
      onSelect: onToggleActivity,
    });
  }
  if (agent && !agent.shared && !operator && state.session?.sharingAvailable) {
    actions.push({ key: "share", label: t("wb.head.share"), icon: <Share2 size={15} aria-hidden="true" />, onSelect: () => setDialog("share") });
  }
  if (consultable) {
    actions.push({ key: "consent", label: consent.count === null ? t("wb.head.consent") : t("wb.head.consentCount", { count: consent.count }), icon: <Bot size={15} aria-hidden="true" />, onSelect: () => setDialog("consent") });
  }
  if (agent?.isRoom) {
    actions.push({ key: "members", label: t("wb.head.members"), icon: <Users size={15} aria-hidden="true" />, onSelect: () => setDialog("room") });
  }
  const { inline } = useActionFit(slot, actions.map((action) => action.key));
  const hidden = actions.slice(inline);
  // A panel toggled from the menu has no dialog to take the focus; the menu button does, so the keyboard keeps its place.
  const fromMenu = (action: StageAction): MenuEntry => {
    const entry = menuEntry(action);
    if (entry.kind !== "item" || action.expanded === undefined) return entry;
    return { ...entry, onSelect: () => { action.onSelect(); queueMicrotask(() => { if (!document.activeElement || document.activeElement === document.body) slot.current?.querySelector<HTMLElement>(`[${MORE_ATTRIBUTE}]`)?.focus(); }); } };
  };
  const close = () => {
    const key = dialog === "room" ? "members" : dialog === "consent" ? "consent" : "share";
    setDialog(null);
    // A dialog opened from the menu has no row to return to; the menu button takes the focus.
    queueMicrotask(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      (slot.current?.querySelector<HTMLElement>(`[data-action-key="${key}"]`) ?? slot.current?.querySelector<HTMLElement>(`[${MORE_ATTRIBUTE}]`))?.focus();
    });
  };
  return (
    <>
      <div ref={slot} role="group" aria-label={t("wb.head.actions")} className="flex w-full min-w-0 items-center justify-end gap-2">
        {actions.slice(0, inline).map((action) => <ActionButton key={action.key} action={action} />)}
        {hidden.length > 0 && (
          <PopoverMenu
            label={t("wb.head.more")}
            align="end"
            entries={hidden.map(fromMenu)}
            trigger={<Ellipsis size={18} aria-hidden="true" />}
            triggerAttributes={{ [MORE_ATTRIBUTE]: "" }}
            triggerClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 aria-expanded:bg-raised"
          />
        )}
      </div>
      {dialog === "share" && agent && <ShareDialogHost agentId={agent.agentId} name={agent.displayName} onClose={close} />}
      {dialog === "consent" && consultable && <ConsentDialogHost sharedRef={agent.agentId} name={agent.displayName} owner={agent.ownerDisplayName} load={consent.load} onSaved={consent.refresh} onClose={close} />}
      {dialog === "room" && agent?.isRoom && <RoomDialogHost room={agent} onClose={close} />}
    </>
  );
}
