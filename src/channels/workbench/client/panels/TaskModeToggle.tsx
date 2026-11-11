import { ShieldCheck } from "lucide-react";
import { useCallback, useState } from "react";
import { t } from "@/lib/i18n";
import { toggleTaskMode } from "../state/actions.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent, type WorkbenchState } from "../state/store.ts";
import type { StageAction } from "./stage-action.ts";

/** The owner's private-task switch: not for shared Agents and rooms, not for the operator token (no account to run as), not before the conversation is installed. */
export function taskModeVisible(state: WorkbenchState): boolean {
  const agent = activeAgent(state);
  return agent !== null && !agent.shared && state.auth.mode !== "operator" && state.auth.user !== null && Boolean(agent.installationId);
}

/** The header action for the switch, or null where it is not offered. It stays disabled while a change is on its way. */
export function useTaskModeAction(): StageAction | null {
  const { state, context } = useStore();
  const [saving, setSaving] = useState(false);
  const select = useCallback(() => {
    setSaving(true);
    toggleTaskMode(context).catch(() => {}).finally(() => setSaving(false));
  }, [context]);
  const agent = activeAgent(state);
  if (!agent || !taskModeVisible(state)) return null;
  const on = agent.taskMode === "private_task";
  return {
    key: "task-mode",
    label: t(on ? "wb.taskMode.on" : "wb.taskMode.off"),
    icon: <ShieldCheck size={15} aria-hidden="true" />,
    pressed: on,
    disabled: saving,
    title: t("wb.taskMode.hint"),
    onSelect: select,
  };
}
