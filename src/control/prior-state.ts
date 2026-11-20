/**
 * Prior state of the simple setters that are undone by writing the previous value back (design D3, "recorded prior state").
 *
 * The host reads the setting immediately before the write and keeps what it read in the applied Change's undo data. It is host-held:
 * the model is never told it, and it holds only enumerated modes, a revision number, an Agent id, a boolean and the ids the call
 * already named (no secret, URL or path). A setting with a revision is undone with a call that expects the revision the Change
 * produced, so a setting that changed again is refused by the tool itself; a setting without one (`set_channel_task_permission`)
 * carries a `guard` that the host compares against the current value at undo time.
 */
import type { ScheduleRecord } from "../accounts/personal-tools/schedule-store.ts";
import type { McpServerConfig } from "../config/settings.ts";
import type { ToolOutcome } from "./catalog.ts";
import { checkUpdateMcpArgs, priorMcpUpdateArgs } from "./mcp-chat-tools.ts";
import type { PlatformPort } from "./operator-tools.ts";

export const PRIOR_STATE_TOOLS: ReadonlySet<string> = new Set([
  "set_conversation_mode", "set_installation_mode", "set_channel_default_agent", "set_channel_task_permission",
  "update_mcp_server", "update_schedule", "set_web_access",
]);

export type PriorState =
  | { kind: "mode"; installationId: string; revision: number; taskMode: string; replyMode: string }
  | { kind: "default_agent"; connectionId: string; revision: number; defaultAgentId: string | null }
  | { kind: "task_permission"; userId: string; allowed: boolean }
  | { kind: "mcp_server"; undoArgs: Record<string, unknown> }
  | { kind: "schedule"; scheduleId: string; revision: number; message?: string; schedule?: unknown }
  | { kind: "web_access"; enabled: boolean };

/** What an undo must find true now (the value the Change wrote) before the previous value is put back. */
export type UndoGuard =
  | { kind: "task_permission"; userId: string; allowed: boolean }
  | { kind: "web_access"; enabled: boolean };

/** `prior: null` means the target is not in the state the call expects (absent, or another revision): the tool itself will refuse it. */
export type PriorRead = { kind: "ok"; prior: PriorState | null } | { kind: "unreadable" };

export interface PriorPorts {
  platform?: PlatformPort | undefined;
  /** The account's own conversations (tenant `list_conversations`); only `set_conversation_mode` reads it. */
  listConversations?: (() => Promise<ToolOutcome>) | undefined;
  /** Reads the caller's existing non-knowloom MCP server config before `update_mcp_server`. */
  readMcpServer?: ((serverId: string) => McpServerConfig | null) | undefined;
  /** Reads the caller's existing schedule before `update_schedule`. */
  readSchedule?: ((scheduleId: string) => ScheduleRecord | null) | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;

export async function readPriorState(tool: string, args: Record<string, unknown>, ports: PriorPorts): Promise<PriorRead> {
  try {
    const expected = Number.isSafeInteger(args.expectedRevision) ? args.expectedRevision as number : null;
    switch (tool) {
      case "set_conversation_mode": {
        const installationId = str(args.installationId);
        if (ports.listConversations === undefined) return { kind: "unreadable" };
        const listed = await ports.listConversations();
        if (listed.isError || !isRecord(listed.payload) || !Array.isArray(listed.payload.conversations)) return { kind: "unreadable" };
        const found = listed.payload.conversations.find(item => isRecord(item) && item.installationId === installationId);
        if (!isRecord(found) || expected === null || found.revision !== expected) return { kind: "ok", prior: null };
        const taskMode = str(found.taskMode), replyMode = str(found.replyMode);
        return taskMode === null || replyMode === null || installationId === null ? { kind: "unreadable" } : { kind: "ok", prior: { kind: "mode", installationId, revision: expected, taskMode, replyMode } };
      }
      case "set_installation_mode": {
        const installationId = str(args.installationId);
        if (ports.platform === undefined) return { kind: "unreadable" };
        if (installationId === null) return { kind: "ok", prior: null };
        let item: { revision: number; taskMode: string; replyMode: string };
        try { item = ports.platform.admin.installation(installationId); } catch (error) { return error instanceof Error && /not found/iu.test(error.message) ? { kind: "ok", prior: null } : { kind: "unreadable" }; }
        if (expected === null || item.revision !== expected) return { kind: "ok", prior: null };
        return { kind: "ok", prior: { kind: "mode", installationId, revision: expected, taskMode: item.taskMode, replyMode: item.replyMode } };
      }
      case "set_channel_default_agent": {
        const connectionId = str(args.connectionId);
        if (ports.platform === undefined) return { kind: "unreadable" };
        const channel = ports.platform.admin.listChannels().find(item => item.connectionId === connectionId);
        if (channel === undefined || connectionId === null || expected === null || channel.revision !== expected) return { kind: "ok", prior: null };
        return { kind: "ok", prior: { kind: "default_agent", connectionId, revision: expected, defaultAgentId: channel.defaultAgentId ?? null } };
      }
      case "set_channel_task_permission": {
        const userId = str(args.userId);
        if (ports.platform === undefined) return { kind: "unreadable" };
        if (userId === null || ports.platform.accounts.getUser(userId) === null) return { kind: "ok", prior: null };
        // An unset permission reads as allowed everywhere (`?? true`), so that is what is put back.
        return { kind: "ok", prior: { kind: "task_permission", userId, allowed: ports.platform.accounts.channelTaskPermission(userId) ?? true } };
      }
      case "update_mcp_server": {
        const serverId = str(args.serverId);
        if (serverId === null) return { kind: "ok", prior: null };
        if (ports.readMcpServer === undefined) return { kind: "unreadable" };
        const existing = ports.readMcpServer(serverId);
        if (existing === null) return { kind: "ok", prior: null };
        const checked = checkUpdateMcpArgs(args);
        if (!checked.ok) return { kind: "ok", prior: null };
        return { kind: "ok", prior: { kind: "mcp_server", undoArgs: priorMcpUpdateArgs(existing, checked.value) } };
      }
      case "update_schedule": {
        const scheduleId = str(args.scheduleId);
        if (scheduleId === null || expected === null) return { kind: "ok", prior: null };
        if (ports.readSchedule === undefined) return { kind: "unreadable" };
        const existing = ports.readSchedule(scheduleId);
        if (existing === null || existing.revision !== expected) return { kind: "ok", prior: null };
        return {
          kind: "ok",
          prior: {
            kind: "schedule",
            scheduleId,
            revision: expected,
            ...(args.message !== undefined ? { message: existing.message } : {}),
            ...(args.schedule !== undefined ? { schedule: existing.schedule } : {}),
          },
        };
      }
      case "set_web_access": {
        if (ports.platform === undefined) return { kind: "unreadable" };
        return { kind: "ok", prior: { kind: "web_access", enabled: ports.platform.readSettings().webAccessEnabled } };
      }
      default: return { kind: "ok", prior: null };
    }
  } catch { return { kind: "unreadable" }; }
}

/** Whether the setting still holds the value the Change wrote: true, false (it moved: stale for good) or null (cannot be read now). */
export function undoGuardHolds(guard: UndoGuard, platform: PlatformPort | undefined): boolean | null {
  try {
    if (platform === undefined) return null;
    if (guard.kind === "web_access") return platform.readSettings().webAccessEnabled === guard.enabled;
    return (platform.accounts.channelTaskPermission(guard.userId) ?? true) === guard.allowed;
  } catch { return null; }
}

/** The refusal when the current setting cannot be read: nothing is written, because a write with no way back would break "undoable or confirmed". */
export const PRIOR_UNREADABLE_MESSAGE = "The current setting could not be read, so the change cannot be made undoable; nothing was changed. Try again.";
