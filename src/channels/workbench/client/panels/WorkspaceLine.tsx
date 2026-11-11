import { t } from "@/lib/i18n";
import { useStore } from "../state/StoreProvider.tsx";
import { activeAgent } from "../state/store.ts";
import type { SessionAgent } from "../transport/types.ts";

/** The Agent's working directories with their access and default mark, and why writing is off when it is. Shared Agents have none of their own. */
export function workspaceLine(agent: SessionAgent | null): string {
  if (!agent || agent.shared) return "";
  const workspace = agent.workspace;
  if (!workspace) return "";
  if (workspace.source === "none") return t("wb.workspace.line", { directories: t("wb.workspace.none") });
  const directories = workspace.directories.map((directory) =>
    t("wb.workspace.dir", {
      label: directory.label,
      access: t(directory.access === "read_write" ? "wb.workspace.readWrite" : "wb.workspace.readOnly"),
      default: directory.isDefault ? t("wb.workspace.default") : "",
    }),
  );
  const line = t("wb.workspace.line", { directories: directories.join(" · ") || t("wb.workspace.none") });
  return workspace.source === "agent" && !workspace.writeAllowed && workspace.reason ? `${line} · ${workspace.reason}` : line;
}

/** What a room or a shared Agent is, in one line. */
export function contextLine(agent: SessionAgent | null): string {
  if (!agent) return "";
  if (agent.isRoom) return t("wb.workspace.roomLine", { count: agent.members.length, owner: agent.ownerDisplayName });
  if (agent.shared) return t("wb.workspace.sharedLine", { owner: agent.ownerDisplayName });
  return "";
}

/** The rail foot's lines for the open conversation; nothing when there is nothing to say. */
export function WorkspaceLine() {
  const { state } = useStore();
  const agent = activeAgent(state);
  const lines = [contextLine(agent), workspaceLine(agent)].filter(Boolean);
  if (lines.length === 0) return null;
  return (
    <div data-workspace-line="" className="flex flex-col gap-0.5 px-1 pb-2 text-[12px] leading-snug text-ink-secondary [overflow-wrap:anywhere]">
      {lines.map((line) => <p key={line}>{line}</p>)}
    </div>
  );
}
