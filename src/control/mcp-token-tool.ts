/**
 * `add_mcp_server_with_token`: an MCP server that needs a bearer token, added from a conversation. The token is never an argument:
 * the owner types it into the approval form (Flybots' secure-input window, or the Console), and it reaches this executor once as
 * `ownerFields.bearerToken`, which goes to the same writer `voxloom mcp add --auth bearer` and the Console use
 * (`PersonalToolsService.addMcpServer`) and nowhere else. Every call is a pending Change; write access and a private address are
 * listed in it, so approving the Change is the acknowledgement the CLI asks for with `--ack`.
 */
import { MCP_SERVER_ID_PATTERN } from "../config/settings.ts";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";

export interface McpTokenArgs { serverId: string; label: string; url: string; readOnly: boolean; allowPrivate: boolean }
const ALLOWED = ["serverId", "label", "url", "readOnly", "allowPrivate"];
const clip = (value: string, max: number): string => { const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim()); return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join(""); };
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

export function checkMcpTokenArgs(args: Record<string, unknown>): { ok: true; value: McpTokenArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => !ALLOWED.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_mcp_server_with_token.`);
  const { serverId, label, url, readOnly, allowPrivate } = args;
  if (typeof serverId !== "string" || !MCP_SERVER_ID_PATTERN.test(serverId)) return bad("serverId must be a short id (letters, digits, - and _).");
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  if (typeof url !== "string" || url.trim() === "" || url.length > 2048) return bad("url must be 1-2048 characters.");
  let parsed: URL;
  try { parsed = new URL(url.trim()); } catch { return bad("url must be an http or https URL."); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return bad("url must be an http or https URL.");
  if (parsed.username !== "" || parsed.password !== "") return bad("url must not contain credentials; the token is entered when the owner approves.");
  if (readOnly !== undefined && typeof readOnly !== "boolean") return bad("readOnly must be true or false.");
  if (allowPrivate !== undefined && typeof allowPrivate !== "boolean") return bad("allowPrivate must be true or false.");
  return { ok: true, value: { serverId, label: label.trim(), url: url.trim(), readOnly: readOnly !== false, allowPrivate: allowPrivate === true } };
}

/** What the owner approves: written by the host from the checked arguments (never the token). */
export function mcpTokenProposal(value: McpTokenArgs): ControlProposal {
  const items: ControlProposal["items"] = [
    { key: "mcpServer", label: "MCP 服务", before: "无", after: `${clip(value.label, 60)}（${value.serverId}）` },
    { key: "url", label: "地址", before: "无", after: clip(value.url, 200) },
    { key: "readOnly", label: "权限", before: "—", after: value.readOnly ? "只读" : "可写（写操作调用前仍逐次确认）" },
    ...(value.allowPrivate ? [{ key: "allowPrivate", label: "内网地址", before: "不允许", after: "允许" }] : []),
    { key: "bearerToken", label: "访问令牌（Bearer）", before: "—", after: "由你在确认时填写（不会显示，也不会保存在这条记录里）" },
  ];
  return { tool: "add_mcp_server_with_token", args: { ...value }, summary: `添加需要令牌的 MCP 服务 ${clip(value.label, 60)}${value.readOnly ? "" : "（可写）"}`, items };
}

/** Runs the approved call through `add` (the service's own writer). The token is scrubbed from any error text. */
export function executeAddMcpServerWithToken(
  args: Record<string, unknown>, ownerFields: Readonly<Record<string, string>>,
  add: (input: { serverId: string; label: string; url: string; auth: "bearer"; bearerToken: string; readOnly: boolean; allowPrivate: boolean; ack: string[] }) => void,
): ToolOutcome {
  const checked = checkMcpTokenArgs(args);
  if (!checked.ok) return checked.error;
  const token = ownerFields.bearerToken?.trim();
  if (token === undefined || token === "") return toolError("fields_required", "bearerToken is required.");
  const value = checked.value;
  try {
    add({ ...value, auth: "bearer", bearerToken: token, ack: [...(!value.readOnly ? ["write"] : []), ...(value.allowPrivate ? ["private"] : [])] });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return toolError("invalid_arguments", (message || "The MCP server could not be added; nothing was changed.").split(token).join("[redacted]").slice(0, 300));
  }
  return ok({ serverId: value.serverId, label: value.label, readOnly: value.readOnly, auth: "bearer", next: "Mount it on an Agent with update_agent mcpServers (the owner approves), then check it with test_mcp_server." });
}
