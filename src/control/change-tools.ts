import { invocableTools, TENANT_AGENT_TOOLS, type ControlPrincipal, type ControlToolSpec, type ToolOutcome } from "./catalog.ts";
import { GATED_TOOLS, gateConfirmTier } from "./confirm-tier.ts";
import { executeControlTool, type ControlContext } from "./execute.ts";
import type { TenantToolClient } from "./tenant-client.ts";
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

/** Dispatch a Change, its approved replay, or its inverse through the same tenant/local boundary. */
export async function dispatchChangeTool(
  ports: { context: (principal: ControlPrincipal) => ControlContext | null; tenant: TenantToolClient | null } | null,
  principal: ControlPrincipal,
  name: string,
  args: Record<string, unknown>,
  approval?: { fields?: Record<string, string> | undefined; definitionFingerprint?: string | undefined },
): Promise<ToolOutcome | null> {
  if (ports === null) return null;
  if (TENANT_AGENT_TOOLS.has(name)) {
    if (ports.tenant === null) return null;
    if (approval === undefined && GATED_TOOLS.has(name)) {
      const context = ports.context(principal);
      if (context === null) return null;
      const held = gateConfirmTier(name, args, context);
      if (held !== null) return held;
    }
    // The tenant boundary accepts the trusted approval bit but no owner-supplied values.
    return await ports.tenant.invoke(approval === undefined ? principal : { ...principal, ownerConfirmed: true }, name, args);
  }
  const context = ports.context(principal);
  if (context === null) return null;
  return await executeControlTool(name, args, approval === undefined ? context : {
    ...context, ownerConfirmed: true, ...(approval.fields === undefined ? {} : { ownerFields: approval.fields }),
    ...(approval.definitionFingerprint === undefined ? {} : { confirmedDefinitionFingerprint: approval.definitionFingerprint }),
  });
}
