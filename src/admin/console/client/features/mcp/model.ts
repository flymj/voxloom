import { ApiError } from "../../core/errors.ts";

export interface McpAuth { kind: "none" | "bearer" | "oauth"; headless: boolean; clientId: string; resource: string; authorizationServer: string; scopes: string[]; headlessEndpoint: string; headlessTool: string; headlessCodeArgument: string }
export interface McpServer {
  serverId: string; label: string; url: string; auth: McpAuth; headerNames: string[]; timeoutMs: number | null; readOnly: boolean;
  tools: { allow: string[]; deny: string[]; confirm: string[] }; credentialConfigured: boolean;
}
export interface McpTool { name: string; readOnlyHint: boolean | null; confirm: boolean; allowed: boolean }
export interface McpTestOutcome { ok: boolean; serverName: string; tools: McpTool[]; reason: string }
export interface McpAvailable { serverId: string; label: string; readOnly: boolean; credentialConfigured: boolean }

export const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const obj = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const str = (v: unknown): string => typeof v === "string" ? v : "";
function bad(): ApiError { return new ApiError(502, "invalid_response", "MCP 数据格式异常，请重新加载。"); }

export function parseServer(value: unknown): McpServer {
  const r = obj(value), a = obj(r?.auth);
  if (!r || !a || typeof r.serverId !== "string" || !r.serverId || !["none", "bearer", "oauth"].includes(String(a.kind))) throw bad();
  const headless = obj(a.headlessConfig) ?? obj(a.headless), tools = obj(r.tools);
  return {
    serverId: r.serverId, label: str(r.label) || r.serverId, url: str(r.url),
    auth: { kind: a.kind as McpAuth["kind"], headless: a.headless === true || headless !== null, clientId: str(a.clientId), resource: str(a.resource), authorizationServer: str(a.authorizationServer), scopes: Array.isArray(a.scopes) ? strings(a.scopes) : str(a.scopes).split(/[\s,]+/).filter(Boolean),
      headlessEndpoint: str(headless?.endpoint), headlessTool: str(headless?.tool), headlessCodeArgument: str(headless?.codeArgument) },
    headerNames: strings(r.headerNames), timeoutMs: typeof r.timeoutMs === "number" ? r.timeoutMs : null, readOnly: r.readOnly !== false,
    tools: { allow: strings(tools?.allow), deny: strings(tools?.deny), confirm: strings(tools?.confirm) }, credentialConfigured: r.credentialConfigured === true,
  };
}
export function parseServers(value: unknown): McpServer[] {
  const list = obj(value)?.servers;
  if (!Array.isArray(list)) throw bad();
  return list.map(parseServer);
}
export function parseAvailable(value: unknown): McpAvailable[] {
  const list = obj(value)?.servers;
  if (!Array.isArray(list)) throw bad();
  return list.flatMap(item => { const r = obj(item); return r && typeof r.serverId === "string" ? [{ serverId: r.serverId, label: str(r.label) || r.serverId, readOnly: r.readOnly !== false, credentialConfigured: r.credentialConfigured === true }] : []; });
}
export function parseTest(value: unknown): McpTestOutcome {
  const r = obj(value);
  if (!r || typeof r.ok !== "boolean") throw bad();
  const tools = (Array.isArray(r.tools) ? r.tools : []).flatMap(item => { const t = obj(item); return t && typeof t.name === "string" ? [{ name: t.name, readOnlyHint: typeof t.readOnlyHint === "boolean" ? t.readOnlyHint : null, confirm: t.confirm === true, allowed: t.allowed !== false }] : []; });
  return { ok: r.ok, serverName: str(obj(r.serverInfo)?.name), tools, reason: str(r.reason) };
}
export const TEST_REASONS: Record<string, string> = { unauthorized: "凭证被拒绝", unreachable: "无法连接", invalid_response: "响应无效", protocol_error: "协议错误", tool_error: "工具调用出错", not_authenticated: "尚未配置凭证" };
export const hostOf = (url: string) => { try { return new URL(url).host || url; } catch { return url; } };
export const authLabel = (a: McpAuth) => a.kind === "none" ? "无认证" : a.kind === "bearer" ? "Bearer" : a.headless ? "OAuth（无头）" : "OAuth";
export function filterSummary(t: McpServer["tools"]): string {
  const parts = [t.allow.length ? "允许 " + t.allow.length : "", t.deny.length ? "屏蔽 " + t.deny.length : "", t.confirm.length ? "需确认 " + t.confirm.length : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : "无过滤";
}
export const lines = (text: string) => text.split(/[\r\n,]+/).map(x => x.trim()).filter(Boolean);
const SECRET_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$/i;
export function parseHeaders(text: string): { headers: Record<string, string>; error: string | null } {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const i = line.indexOf("=");
    const name = i > 0 ? line.slice(0, i).trim() : "", value = i > 0 ? line.slice(i + 1).trim() : "";
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name) || !value) return { headers, error: "请求头请按「名称=值」每行一个填写。" };
    if (SECRET_HEADERS.test(name)) return { headers, error: "请求头仅限非机密内容；令牌请使用 Bearer 或凭证。" };
    headers[name] = value;
  }
  return { headers, error: null };
}

/** Structural view of a rejected request: the Console's ApiError, or any error object carrying the same fields. */
export interface ErrorInfo { status: number; code: string; message: string; extra: Record<string, unknown> }
export function errorInfo(error: unknown): ErrorInfo | null {
  const r = obj(error);
  if (!r || typeof r.status !== "number") return null;
  return { status: r.status, code: str(r.code), message: str(r.message), extra: obj(r.extra) ?? {} };
}
