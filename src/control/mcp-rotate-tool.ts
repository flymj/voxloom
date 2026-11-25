/**
 * `rotate_mcp_server_credentials { serverId }`: replace every secret of one MCP server (bearer token, secret headers, secret env
 * variables, secret files). Nothing secret is an argument. The host reads the server's own configuration, freezes its secret slots
 * into the Change (`parts`: field name, host-written label, `kind: "file"` for a file) and the owner types or pastes each new value
 * into the approval form; the values reach the executor once as `ownerFields`. Same shape as `rotate_model_provider_key`.
 */
import { MCP_SERVER_ID_PATTERN } from "../config/settings.ts";
import { mcpRotationFields, type McpRotationField } from "../mcp/servers.ts";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlContext, ControlProposal } from "./execute.ts";

const clip = (value: string, max: number): string => { const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim()); return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join(""); };

export function checkRotateMcpArgs(args: Record<string, unknown>): { ok: true; serverId: string } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => key !== "serverId" && key !== "parts");
  if (unknown !== undefined) return { ok: false, error: toolError("invalid_arguments", `${clip(unknown, 40)} is not an argument of rotate_mcp_server_credentials.`) };
  if (typeof args.serverId !== "string" || !MCP_SERVER_ID_PATTERN.test(args.serverId)) return { ok: false, error: toolError("invalid_arguments", "serverId must be a short id (letters, digits, - and _).") };
  return { ok: true, serverId: args.serverId };
}

/**
 * The Change for a rotation, or the refusal. `args` carries the host-computed `parts` (whatever a caller sent in `parts` is replaced),
 * which is what declares the owner fields.
 */
export function rotateMcpProposal(args: Record<string, unknown>, context: ControlContext): ControlProposal | ToolOutcome {
  const checked = checkRotateMcpArgs(args);
  if (!checked.ok) return checked.error;
  const config = context.service.getMcpServer?.(context.principal.userId, checked.serverId) ?? null;
  if (config === null) return toolError("not_found", `MCP server ${checked.serverId} not found.`);
  if (config.transport === "streamable-http" && config.auth.kind === "oauth") return toolError("unsupported", "An OAuth server is re-authorized with start_mcp_oauth; there is nothing to rotate.");
  const parts = mcpRotationFields(config);
  if (parts.length === 0) return toolError("invalid_request", "This MCP server has no secret to rotate.");
  return {
    tool: "rotate_mcp_server_credentials",
    args: { serverId: checked.serverId, parts },
    summary: `更换 MCP 服务 ${clip(config.label, 60)} 的凭据`,
    items: [
      { key: "mcpServer", label: "MCP 服务", before: `${clip(config.label, 60)}（${config.serverId}）`, after: `${clip(config.label, 60)}（${config.serverId}）` },
      ...parts.map(part => ({
        key: part.name, label: part.label, before: "已有（将被替换）",
        after: part.kind === "file" ? "由你在确认时粘贴新文件内容（由应用保存，路径不对外显示）" : "由你在确认时填写新值（不会显示或保存明文）",
      })),
    ],
  };
}

/** The approved call. The host recomputes the slots from the current configuration; every one needs the owner's value. */
export function executeRotateMcpServerCredentials(
  args: Record<string, unknown>, ownerFields: Readonly<Record<string, string>>,
  context: Pick<ControlContext, "service" | "principal">,
): ToolOutcome {
  const checked = checkRotateMcpArgs(args);
  if (!checked.ok) return checked.error;
  const rotate = context.service.rotateMcpServerCredentials?.bind(context.service);
  if (rotate === undefined) return toolError("unavailable", "Rotating MCP credentials is unavailable on this deployment.");
  const config = context.service.getMcpServer?.(context.principal.userId, checked.serverId) ?? null;
  if (config === null) return toolError("not_found", `MCP server ${checked.serverId} not found.`);
  const values: Record<string, string> = {};
  const slots: McpRotationField[] = mcpRotationFields(config);
  for (const slot of slots) {
    const value = ownerFields[slot.name];
    if (typeof value !== "string" || value.trim() === "") return toolError("fields_required", `${slot.name} is required.`);
    values[slot.name] = value;
  }
  const secrets = Object.values(values);
  try {
    rotate(context.principal.userId, checked.serverId, values);
  } catch (error) {
    let message = error instanceof Error ? error.message : "The credentials could not be replaced; nothing was changed.";
    for (const secret of secrets) { message = message.split(secret).join("[redacted]"); const t = secret.trim(); if (t !== "") message = message.split(t).join("[redacted]"); }
    return toolError("invalid_arguments", message.slice(0, 300));
  }
  return ok({ serverId: checked.serverId, rotated: slots.map(slot => slot.name.replace(/^(env|file|header):/u, "")), next: "Check the server with test_mcp_server." });
}
