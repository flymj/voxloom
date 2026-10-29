import { ApiError } from "../../core/errors.ts";

export type Level = "read" | "write" | "high";
export type Reason = "destructive" | "external_send";
export type LevelSource = "annotation" | "undeclared" | "override" | "legacy_confirm";
export type AuthKind = "none" | "bearer" | "headers" | "oauth";
export type StatusState = "connected" | "missing_credential" | "unauthorized" | "unreachable" | "invalid" | "no_tools" | "unchecked";
export interface Counts { read: number; write: number; high: number; denied: number }
export interface McpAuth { kind: AuthKind; headless: boolean; clientId: string; resource: string; authorizationServer: string; scopes: string[]; headlessEndpoint: string; headlessTool: string; headlessCodeArgument: string }
export interface CredentialPart { configured: boolean; last4: string | null; updatedAt: number | null }
export interface McpCredential { state: "not_needed" | "configured" | "missing" | "partial"; bearer: CredentialPart | null; headers: Array<CredentialPart & { name: string }>; oauth: { configured: boolean; updatedAt: number | null } | null }
export interface McpToolPolicy { allow: string[]; deny: string[]; confirm: string[]; levels: Record<string, Level> }
export interface McpServer {
  serverId: string; label: string; url: string; auth: McpAuth; headerNames: string[]; secretHeaderNames: string[]; timeoutMs: number | null; readOnly: boolean;
  tools: McpToolPolicy; credential: McpCredential; status: { state: StatusState; checkedAt: number | null; counts: Counts | null };
  usedBy: { agents: Array<{ id: string; name: string }>; installations: Array<{ id: string; label: string }> };
}
export interface McpTool {
  name: string; description: string; tier: string; share: string; level: Level; levelSource: LevelSource; reason: Reason | undefined; declaredLevel: Level; declarationChanged: boolean;
}
export interface DraftResult { ok: boolean; suggestedId: string; serverName: string; tools: McpTool[]; reason: string }

export const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LEVELS: ReadonlyArray<readonly [Level, string]> = [["read", "读"], ["write", "写"], ["high", "高"]];
const RANK: Record<Level, number> = { read: 0, write: 1, high: 2 };
export const levelRank = (level: Level): number => RANK[level];
const obj = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const str = (v: unknown): string => typeof v === "string" ? v : "";
const num = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
const level = (v: unknown, fallback: Level = "write"): Level => v === "read" || v === "write" || v === "high" ? v : fallback;
const bad = (): ApiError => new ApiError(502, "invalid_response", "MCP 数据格式异常，请重新加载。");
const STATES: StatusState[] = ["connected", "missing_credential", "unauthorized", "unreachable", "invalid", "no_tools", "unchecked"];

function parseCounts(v: unknown): Counts | null {
  const r = obj(v);
  return r ? { read: num(r.read) ?? 0, write: num(r.write) ?? 0, high: num(r.high) ?? 0, denied: num(r.denied) ?? 0 } : null;
}
function parsePart(v: unknown): CredentialPart | null {
  const r = obj(v);
  return r ? { configured: r.configured === true, last4: str(r.last4) || null, updatedAt: num(r.updatedAt) } : null;
}
function parseCredential(v: unknown, auth: AuthKind): McpCredential {
  const r = obj(v);
  const state = r && ["not_needed", "configured", "missing", "partial"].includes(String(r.state)) ? r.state as McpCredential["state"] : auth === "none" ? "not_needed" : "missing";
  const oauth = obj(r?.oauth);
  return {
    state, bearer: parsePart(r?.bearer),
    headers: (Array.isArray(r?.headers) ? r!.headers as unknown[] : []).flatMap(item => { const h = obj(item), p = parsePart(item); return h && p && typeof h.name === "string" ? [{ name: h.name, ...p }] : []; }),
    oauth: oauth ? { configured: oauth.configured === true, updatedAt: num(oauth.updatedAt) } : null,
  };
}
export function parseServer(value: unknown): McpServer {
  const r = obj(value), a = obj(r?.auth);
  if (!r || !a || typeof r.serverId !== "string" || !r.serverId || !["none", "bearer", "headers", "oauth"].includes(String(a.kind))) throw bad();
  const headless = obj(a.headlessConfig), tools = obj(r.tools), levels = obj(tools?.levels), status = obj(r.status), usedBy = obj(r.usedBy);
  const kind = a.kind as AuthKind;
  const credential = parseCredential(r.credential, kind);
  const overrides: Record<string, Level> = {};
  for (const [name, v] of Object.entries(levels ?? {})) if (v === "read" || v === "write" || v === "high") overrides[name] = v;
  return {
    serverId: r.serverId, label: str(r.label) || r.serverId, url: str(r.url),
    auth: { kind, headless: a.headless === true || headless !== null, clientId: str(a.clientId), resource: str(a.resource), authorizationServer: str(a.authorizationServer), scopes: strings(a.scopes),
      headlessEndpoint: str(headless?.endpoint), headlessTool: str(headless?.tool), headlessCodeArgument: str(headless?.codeArgument) },
    headerNames: strings(r.headerNames), secretHeaderNames: strings(r.secretHeaderNames), timeoutMs: num(r.timeoutMs), readOnly: r.readOnly !== false,
    tools: { allow: strings(tools?.allow), deny: strings(tools?.deny), confirm: strings(tools?.confirm), levels: overrides },
    credential,
    status: { state: STATES.includes(status?.state as StatusState) ? status!.state as StatusState : "unchecked", checkedAt: num(status?.checkedAt), counts: parseCounts(status?.counts) },
    usedBy: {
      agents: (Array.isArray(usedBy?.agents) ? usedBy!.agents as unknown[] : []).flatMap(item => { const x = obj(item); return x && typeof x.agentId === "string" ? [{ id: x.agentId, name: str(x.displayName) || x.agentId }] : []; }),
      installations: (Array.isArray(usedBy?.installations) ? usedBy!.installations as unknown[] : []).flatMap(item => { const x = obj(item); return x && typeof x.installationId === "string" ? [{ id: x.installationId, label: str(x.label) || x.installationId }] : []; }),
    },
  };
}
export function parseServers(value: unknown): McpServer[] {
  const list = obj(value)?.servers;
  if (!Array.isArray(list)) throw bad();
  return list.map(parseServer);
}
function parseTool(item: unknown): McpTool[] {
  const t = obj(item);
  if (!t || typeof t.name !== "string") return [];
  const lv = level(t.level), declared = obj(t.declared);
  const reason = t.reason === "destructive" || t.reason === "external_send" ? t.reason : undefined;
  const source = ["annotation", "undeclared", "override", "legacy_confirm"].includes(String(t.levelSource)) ? t.levelSource as LevelSource : "annotation";
  return [{ name: t.name, description: str(t.description), tier: str(t.tier), share: str(t.share) || str(t.tier), level: lv, levelSource: source, reason,
    declaredLevel: declared ? level(declared.level, lv) : lv, declarationChanged: t.declarationChanged === true }];
}
export function parseTools(value: unknown): McpTool[] {
  const list = obj(value)?.tools;
  if (!Array.isArray(list)) throw bad();
  return list.flatMap(parseTool);
}
export function parseDraft(value: unknown): DraftResult {
  const r = obj(value);
  if (!r || typeof r.ok !== "boolean") throw bad();
  return { ok: r.ok, suggestedId: str(r.suggestedId), serverName: str(obj(r.serverInfo)?.name), tools: (Array.isArray(r.tools) ? r.tools : []).flatMap(parseTool), reason: str(r.reason) };
}
export function parseTested(value: unknown): { ok: boolean; reason: string; toolCount: number } {
  const r = obj(value);
  if (!r || typeof r.ok !== "boolean") throw bad();
  return { ok: r.ok, reason: str(r.reason), toolCount: Array.isArray(r.tools) ? r.tools.length : 0 };
}

// --- derived display ---------------------------------------------------------------------------------------------
export const isBlocked = (s: McpServer, tool: McpTool): boolean => tool.share === "denied" || s.tools.deny.includes(tool.name);
export const hostOf = (url: string): string => { try { const u = new URL(url); return u.host + (u.pathname === "/" ? "" : u.pathname); } catch { return url; } };
export function countsText(counts: Counts | null): string {
  if (!counts) return "—";
  const parts = [counts.read ? `${counts.read}读` : "", counts.write ? `${counts.write}写` : "", counts.high ? `${counts.high}高` : ""].filter(Boolean);
  return parts.length ? parts.join("·") : "—";
}
export const needsAttention = (s: McpServer): boolean => ["missing_credential", "unauthorized", "unreachable", "invalid", "no_tools"].includes(s.status.state);
export function fmtDate(ms: number): string {
  const d = new Date(ms), pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export const usedCount = (s: McpServer): number => s.usedBy.agents.length + s.usedBy.installations.length;
export const usedNames = (s: McpServer): string[] => [...s.usedBy.agents.map(a => a.name), ...s.usedBy.installations.map(i => i.label)];

// --- input checks ------------------------------------------------------------------------------------------------
export function urlError(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return "请填写完整的服务地址，例如 https://example.com/mcp"; }
  if (u.protocol === "https:" || u.protocol === "http:") return null;
  return "地址须为 http 或 https";
}
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export function knowledgeSourceUrlError(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return "请填写完整的服务地址，例如 https://example.com/mcp"; }
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return null;
  return "地址须为 https（回环地址除外）";
}
export const hostLabel = (raw: string): string => { try { return new URL(raw.trim()).hostname.replace(/^\[|\]$/g, ""); } catch { return ""; } };
export function kebab(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
}
export function suggestId(label: string, url: string): string {
  const base = kebab(label) || kebab(hostLabel(url)) || "mcp";
  return /^[a-z0-9]/.test(base) ? base : `mcp-${base}`;
}
export const lines = (text: string): string[] => text.split(/[\r\n,]+/).map(x => x.trim()).filter(Boolean);
const SECRET_LIKE = /^(authorization|proxy-authorization|cookie|set-cookie)$/i;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
export const validHeaderName = (name: string): boolean => HEADER_NAME.test(name);
export function parseHeaders(text: string): { headers: Record<string, string>; error: string | null } {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const i = line.indexOf("=");
    const name = i > 0 ? line.slice(0, i).trim() : "", value = i > 0 ? line.slice(i + 1).trim() : "";
    if (!HEADER_NAME.test(name) || !value) return { headers, error: "请求头请按「名称=值」每行一个填写。" };
    if (SECRET_LIKE.test(name)) return { headers, error: "静态请求头仅限非机密内容；令牌请使用 Bearer 或密钥请求头。" };
    headers[name] = value;
  }
  return { headers, error: null };
}

// --- request bodies ----------------------------------------------------------------------------------------------
export function authBody(a: McpAuth): Record<string, unknown> {
  if (a.kind !== "oauth") return { kind: a.kind };
  const body: Record<string, unknown> = { kind: "oauth" };
  if (a.clientId) body.clientId = a.clientId;
  if (a.resource) body.resource = a.resource;
  if (a.authorizationServer) body.authorizationServer = a.authorizationServer;
  if (a.scopes.length) body.scopes = a.scopes;
  if (a.headlessEndpoint) body.headless = { endpoint: a.headlessEndpoint, ...(a.headlessTool ? { tool: a.headlessTool } : {}), ...(a.headlessCodeArgument ? { codeArgument: a.headlessCodeArgument } : {}) };
  return body;
}
export function toolsBody(t: McpToolPolicy): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {};
  if (t.allow.length) body.allow = t.allow;
  if (t.deny.length) body.deny = t.deny;
  if (t.confirm.length) body.confirm = t.confirm;
  if (Object.keys(t.levels).length) body.levels = t.levels;
  return Object.keys(body).length ? body : undefined;
}
/** The full PUT body of a saved server with `patch` applied. Headers, timeout, secrets are omitted: the server keeps them. */
export function putBody(s: McpServer, patch: { readOnly?: boolean; levels?: Record<string, Level>; deny?: string[] } = {}): Record<string, unknown> {
  const tools = toolsBody({ ...s.tools, deny: patch.deny ?? s.tools.deny, levels: patch.levels ?? s.tools.levels });
  return { label: s.label, url: s.url, auth: authBody(s.auth), readOnly: patch.readOnly ?? s.readOnly, ...(tools ? { tools } : {}) };
}

// --- compact list for the Agent editor (GET /mcp/available shape) -----------------------------------------------------
export interface McpAvailable { serverId: string; label: string; readOnly: boolean; credentialConfigured: boolean; credentialState?: string }
export function parseAvailable(value: unknown): McpAvailable[] {
  const list = obj(value)?.servers;
  if (!Array.isArray(list)) throw bad();
  return list.flatMap(item => { const r = obj(item); return r && typeof r.serverId === "string" ? [{ serverId: r.serverId, label: str(r.label) || r.serverId, readOnly: r.readOnly !== false, credentialConfigured: r.credentialConfigured === true, ...(typeof r.credentialState === "string" ? { credentialState: r.credentialState } : {}) }] : []; });
}
