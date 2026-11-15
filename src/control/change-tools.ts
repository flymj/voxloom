import { invocableTools, type ControlToolSpec } from "./catalog.ts";
import { CHAT_UPDATE_AGENT_KEYS } from "../accounts/personal-tools/admin-protocol.ts";

/**
 * The tools an app may call as a Change (`POST /api/agent/v1/changes`): the account and operator tools the catalog offers to
 * management (chat-surfaced, including the ones a chat reaches only through `invoke`) that write. MCP-only tools (task submit / approve / reply, server_info, ...) and reads are not
 * Changes, so they are not here; nothing is derived from the caller's text.
 */
export function changeTool(name: string): ControlToolSpec | null {
  return invocableTools().find(spec => spec.name === name && spec.effect !== "read") ?? null;
}

/** `update_agent` through a Change takes what the chat surface takes (its widening approval re-applies a frozen patch): not `dryRun`. */
export const CHANGE_UPDATE_AGENT_KEYS: ReadonlySet<string> = new Set([...CHAT_UPDATE_AGENT_KEYS].filter(key => key !== "dryRun"));
