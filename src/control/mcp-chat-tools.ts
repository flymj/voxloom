import {
  FORBIDDEN_MCP_HEADERS,
  MCP_SECRET_FILE_NAME_PATTERN,
  MCP_SERVER_ID_PATTERN,
  MCP_TOOL_LEVELS,
  isReservedMcpEnvName,
  type McpServerConfig,
} from "../config/settings.ts";
import { AGENT_API_CHANGES } from "../agents/api/contract.ts";
import { mcpLevelRank, type McpToolLevel, type UpdateMcpServerPatchInput } from "../mcp/servers.ts";
import { ok, toolError, type OwnerField, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";

const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const MAX_FIELDS = AGENT_API_CHANGES.fieldsMax;

const clip = (value: string, max: number): string => {
  const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function parseHttpUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: ToolOutcome } {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 2048) return bad("url must be 1-2048 characters.");
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch { return bad("url must be an http or https URL."); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return bad("url must be an http or https URL.");
  if (parsed.username !== "" || parsed.password !== "") return bad("url must not contain embedded credentials.");
  return { ok: true, url: raw.trim() };
}

function scrubAll(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const s of secrets) {
    const trimmed = s.trim();
    if (s !== "") out = out.split(s).join("[redacted]");
    if (trimmed !== "" && trimmed !== s) out = out.split(trimmed).join("[redacted]");
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. add_mcp_server_with_headers
// ---------------------------------------------------------------------------

export interface McpHeadersArgs {
  serverId: string;
  label: string;
  url: string;
  headers?: Record<string, string>;
  secretHeaderNames: string[];
  readOnly: boolean;
  allowPrivate: boolean;
  timeoutMs?: number;
}

const HEADERS_ALLOWED = new Set(["serverId", "label", "url", "headers", "secretHeaderNames", "readOnly", "allowPrivate", "timeoutMs"]);

export const headerFieldName = (headerName: string): string => `header:${headerName}`;

export function dynamicHeaderFields(args: Record<string, unknown>): readonly OwnerField[] {
  const raw = args.secretHeaderNames;
  if (!Array.isArray(raw)) return [];
  const out: OwnerField[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    const lower = trimmed.toLowerCase();
    if (!HEADER_NAME_PATTERN.test(trimmed) || FORBIDDEN_MCP_HEADERS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push({ name: headerFieldName(trimmed), label: `请求头 ${trimmed}`, secret: true });
    if (out.length >= MAX_FIELDS) break;
  }
  return out;
}

export function checkMcpHeadersArgs(args: Record<string, unknown>): { ok: true; value: McpHeadersArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find((k) => !HEADERS_ALLOWED.has(k));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_mcp_server_with_headers.`);
  const { serverId, label, url, headers, secretHeaderNames, readOnly, allowPrivate, timeoutMs } = args;
  if (typeof serverId !== "string" || !MCP_SERVER_ID_PATTERN.test(serverId)) return bad("serverId must be a short id (letters, digits, - and _).");
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  const parsedUrl = parseHttpUrl(url);
  if (!parsedUrl.ok) return parsedUrl;
  if (!Array.isArray(secretHeaderNames) || secretHeaderNames.length === 0 || secretHeaderNames.length > MAX_FIELDS) {
    return bad(`secretHeaderNames must list 1-${MAX_FIELDS} header names.`);
  }
  const secretNames: string[] = [];
  const seenSecret = new Set<string>();
  for (const rawName of secretHeaderNames) {
    if (typeof rawName !== "string" || !HEADER_NAME_PATTERN.test(rawName.trim())) return bad("Each secretHeaderNames entry must be a valid HTTP header name.");
    const name = rawName.trim();
    const lower = name.toLowerCase();
    if (FORBIDDEN_MCP_HEADERS.has(lower)) return bad(`Header ${name} is managed by VoxLoom.`);
    if (seenSecret.has(lower)) return bad(`Duplicate secret header name ${name}.`);
    seenSecret.add(lower);
    secretNames.push(name);
  }
  let plainHeaders: Record<string, string> | undefined;
  if (headers !== undefined) {
    if (!isRecord(headers) || Object.keys(headers).length > 16) return bad("headers must be an object with at most 16 entries.");
    plainHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!HEADER_NAME_PATTERN.test(k) || typeof v !== "string" || v.length > 2048 || /[\0\r\n]/u.test(v)) {
        return bad("Invalid non-secret header name or value.");
      }
      if (FORBIDDEN_MCP_HEADERS.has(k.toLowerCase())) return bad(`Header ${k} is managed by VoxLoom.`);
      if (seenSecret.has(k.toLowerCase())) return bad(`Header ${k} cannot appear in both headers and secretHeaderNames.`);
      plainHeaders[k] = v;
    }
  }
  if (readOnly !== undefined && typeof readOnly !== "boolean") return bad("readOnly must be true or false.");
  if (allowPrivate !== undefined && typeof allowPrivate !== "boolean") return bad("allowPrivate must be true or false.");
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > 300000)) {
    return bad("timeoutMs must be an integer between 1000 and 300000.");
  }
  return {
    ok: true,
    value: {
      serverId, label: label.trim(), url: parsedUrl.url,
      ...(plainHeaders === undefined || Object.keys(plainHeaders).length === 0 ? {} : { headers: plainHeaders }),
      secretHeaderNames: secretNames,
      readOnly: readOnly !== false,
      allowPrivate: allowPrivate === true,
      ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }),
    },
  };
}

export function mcpHeadersProposal(value: McpHeadersArgs): ControlProposal {
  const items: ControlProposal["items"] = [
    { key: "mcpServer", label: "MCP 服务", before: "无", after: `${clip(value.label, 60)}（${value.serverId}）` },
    { key: "url", label: "地址", before: "无", after: clip(value.url, 200) },
    { key: "readOnly", label: "权限", before: "—", after: value.readOnly ? "只读" : "可写（写操作调用前仍逐次确认）" },
    ...(value.allowPrivate ? [{ key: "allowPrivate", label: "内网地址", before: "不允许", after: "允许" }] : []),
    { key: "secretHeaders", label: "密钥请求头", before: "—", after: `${value.secretHeaderNames.join("、")}（由你在确认时填写，不会保存明文记录）` },
  ];
  return { tool: "add_mcp_server_with_headers", args: { ...value }, summary: `添加需要请求头密钥的 MCP 服务 ${clip(value.label, 60)}${value.readOnly ? "" : "（可写）"}`, items };
}

export function executeAddMcpServerWithHeaders(
  args: Record<string, unknown>,
  ownerFields: Readonly<Record<string, string>>,
  add: (input: {
    serverId: string; label: string; url: string; auth: { kind: "headers" };
    headers?: Record<string, string>; secretHeaderNames: string[]; secretHeaders: Record<string, string>;
    readOnly: boolean; allowPrivate: boolean; timeoutMs?: number; ack: string[];
  }) => void,
): ToolOutcome {
  const checked = checkMcpHeadersArgs(args);
  if (!checked.ok) return checked.error;
  const value = checked.value;
  const secretHeaders: Record<string, string> = {};
  const secrets: string[] = [];
  for (const name of value.secretHeaderNames) {
    const raw = ownerFields[headerFieldName(name)]?.trim();
    if (raw === undefined || raw === "") return toolError("fields_required", `${headerFieldName(name)} is required.`);
    secretHeaders[name] = raw;
    secrets.push(raw);
  }
  try {
    add({
      ...value,
      auth: { kind: "headers" },
      secretHeaders,
      ack: [...(!value.readOnly ? ["write"] : []), ...(value.allowPrivate ? ["private"] : [])],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return toolError("invalid_arguments", scrubAll(message || "The MCP server could not be added.", secrets).slice(0, 300));
  }
  return ok({
    serverId: value.serverId,
    label: value.label,
    readOnly: value.readOnly,
    auth: "headers",
    next: "Mount it on an Agent with update_agent mcpServers (the owner approves), then check it with test_mcp_server.",
  });
}

// ---------------------------------------------------------------------------
// 2. add_stdio_mcp_server
// ---------------------------------------------------------------------------

export interface McpStdioArgs {
  serverId: string;
  label: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  secretEnvNames: string[];
  /** Credential files: the model names each (`name`) and the variable that points to it (`env`); never a path or content. */
  secretFiles: Array<{ name: string; env: string }>;
  readOnly: boolean;
  timeoutMs?: number;
}

const STDIO_ALLOWED = new Set(["serverId", "label", "command", "args", "cwd", "env", "secretEnvNames", "secretFiles", "readOnly", "timeoutMs"]);

export const envFieldName = (envName: string): string => `env:${envName}`;

export function dynamicEnvFields(args: Record<string, unknown>): readonly OwnerField[] {
  const raw = args.secretEnvNames;
  if (!Array.isArray(raw)) return [];
  const out: OwnerField[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (!ENV_NAME_PATTERN.test(name) || isReservedMcpEnvName(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name: envFieldName(name), label: `环境变量 ${name}`, secret: true });
    if (out.length >= MAX_FIELDS) break;
  }
  return out;
}

export const fileFieldName = (name: string): string => `file:${name}`;

export function checkAddStdioMcpArgs(args: Record<string, unknown>): { ok: true; value: McpStdioArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find((k) => !STDIO_ALLOWED.has(k));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_stdio_mcp_server.`);
  const { serverId, label, command, args: cmdArgs, cwd, env, secretEnvNames, secretFiles, readOnly, timeoutMs } = args;
  if (typeof serverId !== "string" || !MCP_SERVER_ID_PATTERN.test(serverId)) return bad("serverId must be a short id (letters, digits, - and _).");
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  if (typeof command !== "string" || command.trim() === "" || command.length > 1024 || /[\0\r\n]/u.test(command)) {
    return bad("command must be a non-empty command string (1-1024 chars, no newlines).");
  }
  const parsedArgs: string[] = [];
  if (cmdArgs !== undefined) {
    if (!Array.isArray(cmdArgs) || cmdArgs.length > 64) return bad("args must be an array of at most 64 strings.");
    for (const item of cmdArgs) {
      if (typeof item !== "string" || item.length > 4096 || item.includes("\0")) return bad("Each arg must be a valid string.");
      parsedArgs.push(item);
    }
  }
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "" || cwd.length > 2048 || /[\0\r\n]/u.test(cwd))) {
    return bad("cwd must be a valid directory path.");
  }
  const parsedSecretEnv: string[] = [];
  const seenSecret = new Set<string>();
  if (secretEnvNames !== undefined) {
    if (!Array.isArray(secretEnvNames) || secretEnvNames.length > MAX_FIELDS) return bad(`secretEnvNames may list at most ${MAX_FIELDS} names.`);
    for (const rawName of secretEnvNames) {
      if (typeof rawName !== "string") return bad("secretEnvNames entries must be strings.");
      const name = rawName.trim();
      if (!ENV_NAME_PATTERN.test(name)) return bad(`Invalid env variable name: ${clip(name, 40)}.`);
      if (isReservedMcpEnvName(name)) return bad(`Env variable ${name} is reserved.`);
      if (seenSecret.has(name)) return bad(`Duplicate secret env variable ${name}.`);
      seenSecret.add(name);
      parsedSecretEnv.push(name);
    }
  }
  const parsedFiles: Array<{ name: string; env: string }> = [];
  if (secretFiles !== undefined) {
    if (!Array.isArray(secretFiles) || secretFiles.length > MAX_FIELDS) return bad(`secretFiles may list at most ${MAX_FIELDS} files.`);
    const names = new Set<string>();
    for (const item of secretFiles) {
      if (!isRecord(item) || Object.keys(item).some((key) => key !== "name" && key !== "env")) return bad("Each secretFiles entry must be { name, env }.");
      const { name, env: envName } = item;
      if (typeof name !== "string" || !MCP_SECRET_FILE_NAME_PATTERN.test(name) || /^\.+$/u.test(name)) return bad("A secret file name must be 1-64 characters from A-Z a-z 0-9 . _ - (not only dots).");
      if (typeof envName !== "string" || !ENV_NAME_PATTERN.test(envName.trim())) return bad(`Invalid env variable name for secret file ${clip(name, 40)}.`);
      const envTrim = envName.trim();
      if (isReservedMcpEnvName(envTrim)) return bad(`Env variable ${envTrim} is reserved.`);
      if (names.has(name)) return bad(`Duplicate secret file ${name}.`);
      if (seenSecret.has(envTrim) || parsedFiles.some((file) => file.env === envTrim)) return bad(`Env variable ${envTrim} is used twice.`);
      names.add(name);
      parsedFiles.push({ name, env: envTrim });
    }
    if (parsedFiles.length + parsedSecretEnv.length > MAX_FIELDS) return bad(`secretEnvNames and secretFiles together may list at most ${MAX_FIELDS} secrets.`);
  }
  let parsedEnv: Record<string, string> | undefined;
  if (env !== undefined) {
    if (!isRecord(env) || Object.keys(env).length > 32) return bad("env must be an object with at most 32 entries.");
    parsedEnv = {};
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME_PATTERN.test(k) || isReservedMcpEnvName(k) || typeof v !== "string" || v.length > 4096 || v.includes("\0")) {
        return bad(`Invalid static env variable ${clip(k, 40)}.`);
      }
      if (seenSecret.has(k) || parsedFiles.some((file) => file.env === k)) return bad(`Env variable ${k} cannot appear in both env and secretEnvNames / secretFiles.`);
      parsedEnv[k] = v;
    }
  }
  if (readOnly !== undefined && typeof readOnly !== "boolean") return bad("readOnly must be true or false.");
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > 300000)) {
    return bad("timeoutMs must be an integer between 1000 and 300000.");
  }
  return {
    ok: true,
    value: {
      serverId,
      label: label.trim(),
      command: command.trim(),
      args: parsedArgs,
      ...(cwd === undefined ? {} : { cwd: cwd.trim() }),
      ...(parsedEnv === undefined || Object.keys(parsedEnv).length === 0 ? {} : { env: parsedEnv }),
      secretEnvNames: parsedSecretEnv,
      secretFiles: parsedFiles,
      readOnly: readOnly !== false,
      ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }),
    },
  };
}

export function mcpStdioProposal(value: McpStdioArgs): ControlProposal {
  const cmdDisplay = clip([value.command, ...value.args].join(" "), 220);
  const items: ControlProposal["items"] = [
    { key: "mcpServer", label: "本地 stdio MCP 服务", before: "无", after: `${clip(value.label, 60)}（${value.serverId}）` },
    { key: "command", label: "启动命令", before: "无", after: cmdDisplay },
    ...(value.cwd === undefined ? [] : [{ key: "cwd", label: "工作目录", before: "默认", after: clip(value.cwd, 200) }]),
    ...(value.env === undefined ? [] : [{ key: "env", label: "环境变量", before: "无", after: Object.keys(value.env).join("、") }]),
    ...(value.secretEnvNames.length === 0 ? [] : [{ key: "secretEnv", label: "密钥环境变量", before: "—", after: `${value.secretEnvNames.join("、")}（由你在确认时填写）` }]),
    ...(value.secretFiles.length === 0 ? [] : [{ key: "secretFiles", label: "密钥文件", before: "—", after: `${value.secretFiles.map((file) => `${file.name}（→ ${file.env}）`).join("、")}（由你在确认时粘贴内容；由应用保存，路径不对外显示）` }]),
    { key: "readOnly", label: "权限", before: "—", after: value.readOnly ? "只读" : "可写（写操作调用前仍逐次确认）" },
  ];
  const { secretFiles, ...rest } = value;
  return { tool: "add_stdio_mcp_server", args: { ...rest, ...(secretFiles.length === 0 ? {} : { secretFiles }) }, summary: `添加本地 stdio MCP 服务 ${clip(value.label, 60)}（${clip(value.command, 60)}）`, items };
}

export function executeAddStdioMcpServer(
  args: Record<string, unknown>,
  ownerFields: Readonly<Record<string, string>> | undefined,
  addStdio: (input: McpStdioArgs & { secretEnv?: Record<string, string>; secretFileContents?: Record<string, string> }) => void,
): ToolOutcome {
  const checked = checkAddStdioMcpArgs(args);
  if (!checked.ok) return checked.error;
  const value = checked.value;
  const secretEnv: Record<string, string> = {};
  const secrets: string[] = [];
  for (const name of value.secretEnvNames) {
    const raw = ownerFields?.[envFieldName(name)];
    if (typeof raw !== "string" || raw === "") return toolError("fields_required", `${envFieldName(name)} is required.`);
    secretEnv[name] = raw;
    secrets.push(raw);
  }
  const secretFileContents: Record<string, string> = {};
  for (const file of value.secretFiles) {
    const raw = ownerFields?.[fileFieldName(file.name)];
    if (typeof raw !== "string" || raw === "") return toolError("fields_required", `${fileFieldName(file.name)} is required.`);
    secretFileContents[file.name] = raw;
    secrets.push(raw);
  }
  try {
    addStdio({
      ...value,
      ...(Object.keys(secretEnv).length === 0 ? {} : { secretEnv }),
      ...(value.secretFiles.length === 0 ? {} : { secretFileContents }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return toolError("invalid_arguments", scrubAll(message || "The stdio MCP server could not be added.", secrets).slice(0, 300));
  }
  return ok({
    serverId: value.serverId,
    label: value.label,
    transport: "stdio",
    readOnly: value.readOnly,
    next: "Mount it on an Agent with update_agent mcpServers (the owner approves), then check it with test_mcp_server.",
  });
}

// ---------------------------------------------------------------------------
// 3. add_oauth_mcp_server
// ---------------------------------------------------------------------------

export interface McpOAuthArgs {
  serverId: string;
  label: string;
  url: string;
  clientId?: string;
  scopes?: string[];
  resource?: string;
  authorizationServer?: string;
  readOnly: boolean;
  allowPrivate: boolean;
  timeoutMs?: number;
}

const OAUTH_ALLOWED = new Set(["serverId", "label", "url", "clientId", "scopes", "resource", "authorizationServer", "readOnly", "allowPrivate", "timeoutMs"]);

export function checkAddOAuthMcpArgs(args: Record<string, unknown>): { ok: true; value: McpOAuthArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find((k) => !OAUTH_ALLOWED.has(k));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of add_oauth_mcp_server.`);
  const { serverId, label, url, clientId, scopes, resource, authorizationServer, readOnly, allowPrivate, timeoutMs } = args;
  if (typeof serverId !== "string" || !MCP_SERVER_ID_PATTERN.test(serverId)) return bad("serverId must be a short id (letters, digits, - and _).");
  if (typeof label !== "string" || label.trim() === "" || label.length > 200) return bad("label must be 1-200 characters.");
  const parsedUrl = parseHttpUrl(url);
  if (!parsedUrl.ok) return parsedUrl;
  if (clientId !== undefined && (typeof clientId !== "string" || clientId.trim() === "" || clientId.length > 256)) return bad("clientId must be 1-256 characters.");
  if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 32 || scopes.some((s) => typeof s !== "string" || s.trim() === "" || s.length > 128))) {
    return bad("scopes must be an array of at most 32 strings.");
  }
  if (resource !== undefined && !parseHttpUrl(resource).ok) return bad("resource must be a valid http or https URL.");
  if (authorizationServer !== undefined && !parseHttpUrl(authorizationServer).ok) return bad("authorizationServer must be a valid http or https URL.");
  if (readOnly !== undefined && typeof readOnly !== "boolean") return bad("readOnly must be true or false.");
  if (allowPrivate !== undefined && typeof allowPrivate !== "boolean") return bad("allowPrivate must be true or false.");
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > 300000)) {
    return bad("timeoutMs must be an integer between 1000 and 300000.");
  }
  return {
    ok: true,
    value: {
      serverId, label: label.trim(), url: parsedUrl.url,
      ...(clientId === undefined ? {} : { clientId: clientId.trim() }),
      ...(scopes === undefined ? {} : { scopes: scopes.map((s) => s.trim()) }),
      ...(typeof resource === "string" ? { resource: resource.trim() } : {}),
      ...(typeof authorizationServer === "string" ? { authorizationServer: authorizationServer.trim() } : {}),
      readOnly: readOnly !== false,
      allowPrivate: allowPrivate === true,
      ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }),
    },
  };
}

export function mcpOAuthProposal(value: McpOAuthArgs): ControlProposal {
  const items: ControlProposal["items"] = [
    { key: "mcpServer", label: "OAuth MCP 服务", before: "无", after: `${clip(value.label, 60)}（${value.serverId}）` },
    { key: "url", label: "地址", before: "无", after: clip(value.url, 200) },
    { key: "readOnly", label: "权限", before: "—", after: value.readOnly ? "只读" : "可写（写操作调用前仍逐次确认）" },
    ...(value.allowPrivate ? [{ key: "allowPrivate", label: "内网地址", before: "不允许", after: "允许" }] : []),
    ...(value.scopes?.length ? [{ key: "scopes", label: "权限范围", before: "默认", after: value.scopes.join(" ") }] : []),
  ];
  return { tool: "add_oauth_mcp_server", args: { ...value }, summary: `添加 OAuth MCP 服务 ${clip(value.label, 60)}${value.readOnly ? "" : "（可写）"}`, items };
}

// ---------------------------------------------------------------------------
// 4. update_mcp_server (widening needs confirm; narrowing is direct & undoable)
// ---------------------------------------------------------------------------

export function checkUpdateMcpArgs(args: Record<string, unknown>): { ok: true; value: UpdateMcpServerPatchInput } | { ok: false; error: ToolOutcome } {
  const allowed = new Set(["serverId", "label", "readOnly", "trusted", "allowPrivate", "timeoutMs", "tools"]);
  const unknown = Object.keys(args).find((k) => !allowed.has(k));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of update_mcp_server.`);
  const { serverId, label, readOnly, trusted, allowPrivate, timeoutMs, tools } = args;
  if (typeof serverId !== "string" || !MCP_SERVER_ID_PATTERN.test(serverId)) return bad("serverId must be a short id.");
  if (label !== undefined && (typeof label !== "string" || label.trim() === "" || label.length > 200)) return bad("label must be 1-200 characters.");
  if (readOnly !== undefined && typeof readOnly !== "boolean") return bad("readOnly must be true or false.");
  if (trusted !== undefined && typeof trusted !== "boolean") return bad("trusted must be true or false.");
  if (allowPrivate !== undefined && typeof allowPrivate !== "boolean") return bad("allowPrivate must be true or false.");
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > 300000)) {
    return bad("timeoutMs must be 1000-300000.");
  }
  let parsedTools: UpdateMcpServerPatchInput["tools"];
  if (tools === null) {
    parsedTools = null;
  } else if (tools !== undefined) {
    if (!isRecord(tools)) return bad("tools must be an object or null.");
    const toolKeys = new Set(["allow", "deny", "confirm", "levels"]);
    const badKey = Object.keys(tools).find((k) => !toolKeys.has(k));
    if (badKey !== undefined) return bad(`tools.${clip(badKey, 40)} is not allowed.`);
    const checkList = (val: unknown, name: string): string[] | null | undefined => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (!Array.isArray(val) || val.length > 128 || val.some((x) => typeof x !== "string" || x.length === 0 || x.length > 128)) {
        throw new Error(`tools.${name} must be an array of up to 128 patterns or null.`);
      }
      return val;
    };
    let levels: Record<string, McpToolLevel> | null | undefined;
    if (tools.levels === null) levels = null;
    else if (tools.levels !== undefined) {
      if (!isRecord(tools.levels) || Object.keys(tools.levels).length > 128) return bad("tools.levels must be an object.");
      levels = {};
      for (const [k, v] of Object.entries(tools.levels)) {
        if (typeof k !== "string" || k === "" || k.length > 128 || typeof v !== "string" || !(MCP_TOOL_LEVELS as readonly string[]).includes(v)) {
          return bad("tools.levels values must be read, write, or high.");
        }
        levels[k] = v as McpToolLevel;
      }
    }
    try {
      const allow = checkList(tools.allow, "allow");
      const deny = checkList(tools.deny, "deny");
      const confirm = checkList(tools.confirm, "confirm");
      parsedTools = {
        ...(allow === undefined ? {} : { allow }),
        ...(deny === undefined ? {} : { deny }),
        ...(confirm === undefined ? {} : { confirm }),
        ...(levels === undefined ? {} : { levels }),
      };
    } catch (error) {
      return bad((error as Error).message);
    }
  }
  if (label === undefined && readOnly === undefined && trusted === undefined && allowPrivate === undefined && timeoutMs === undefined && tools === undefined) {
    return bad("Specify at least one field to update.");
  }
  return {
    ok: true,
    value: {
      serverId,
      ...(label === undefined ? {} : { label: label.trim() }),
      ...(readOnly === undefined ? {} : { readOnly }),
      ...(trusted === undefined ? {} : { trusted }),
      ...(allowPrivate === undefined ? {} : { allowPrivate }),
      ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }),
      ...(parsedTools === undefined ? {} : { tools: parsedTools }),
    },
  };
}

export function mcpUpdateWideningReasons(existing: McpServerConfig, patch: UpdateMcpServerPatchInput): string[] {
  const reasons: string[] = [];
  if (patch.readOnly === false && existing.readOnly) reasons.push("允许写操作（readOnly=false）");
  if (patch.trusted === true && !existing.trusted) reasons.push("整个 MCP 服务免审批（trusted=true，所有允许的工具调用不再逐次确认）");
  if (patch.allowPrivate === true && (existing.transport !== "streamable-http" || existing.allowPrivate !== true)) {
    reasons.push("允许内网/本机地址（allowPrivate=true）");
  }
  const prevTools = existing.tools;
  if (patch.tools === null) {
    if (prevTools !== undefined && (prevTools.allow?.length || prevTools.deny?.length || prevTools.confirm?.length || (prevTools.levels && Object.keys(prevTools.levels).length > 0))) {
      reasons.push("清除 MCP 工具限制与分级覆盖");
    }
    return reasons;
  }
  if (patch.tools !== undefined) {
    if ("allow" in patch.tools && prevTools?.allow !== undefined) {
      const nextAllow = patch.tools.allow;
      if (nextAllow === null) reasons.push("取消 tools.allow 白名单限制");
      else if (nextAllow !== undefined) {
        const before = new Set(prevTools.allow);
        if (nextAllow.some((p) => !before.has(p))) reasons.push("扩大 tools.allow 允许范围");
      }
    }
    if ("deny" in patch.tools && prevTools?.deny !== undefined && prevTools.deny.length > 0) {
      if (patch.tools.deny === null) reasons.push("清空 tools.deny 禁用列表");
      else {
        const next = new Set(patch.tools.deny);
        if (prevTools.deny.some((p) => !next.has(p))) reasons.push("移除 tools.deny 禁用项");
      }
    }
    if ("confirm" in patch.tools && prevTools?.confirm !== undefined && prevTools.confirm.length > 0) {
      if (patch.tools.confirm === null) reasons.push("清空 tools.confirm 强制确认规则");
      else {
        const next = new Set(patch.tools.confirm);
        if (prevTools.confirm.some((p) => !next.has(p))) reasons.push("移除 tools.confirm 强制确认项");
      }
    }
    if ("levels" in patch.tools && prevTools?.levels !== undefined) {
      const nextLevels = patch.tools.levels === null ? {} : patch.tools.levels ?? {};
      for (const [tool, oldLevel] of Object.entries(prevTools.levels)) {
        const nextLevel = nextLevels[tool];
        if (nextLevel === undefined) {
          if (oldLevel !== "read") reasons.push(`取消工具 ${tool} 的风险级别固定（原 ${oldLevel}）`);
        } else if (mcpLevelRank(nextLevel) < mcpLevelRank(oldLevel)) {
          reasons.push(`降低工具 ${tool} 的风险级别（${oldLevel} -> ${nextLevel}）`);
        }
      }
    }
  }
  return reasons;
}

export function priorMcpUpdateArgs(existing: McpServerConfig, patch: UpdateMcpServerPatchInput): Record<string, unknown> {
  const prev: Record<string, unknown> = { serverId: existing.serverId };
  if (patch.label !== undefined) prev.label = existing.label;
  if (patch.readOnly !== undefined) prev.readOnly = existing.readOnly;
  if (patch.trusted !== undefined) prev.trusted = existing.trusted;
  if (patch.allowPrivate !== undefined && existing.transport === "streamable-http") prev.allowPrivate = existing.allowPrivate === true;
  if (patch.timeoutMs !== undefined) prev.timeoutMs = existing.timeoutMs;
  if (patch.tools !== undefined) {
    if (existing.tools === undefined) prev.tools = null;
    else if (patch.tools === null) prev.tools = structuredClone(existing.tools);
    else {
      const priorTools: Record<string, unknown> = {};
      if ("allow" in patch.tools) priorTools.allow = existing.tools.allow === undefined ? null : [...existing.tools.allow];
      if ("deny" in patch.tools) priorTools.deny = existing.tools.deny === undefined ? null : [...existing.tools.deny];
      if ("confirm" in patch.tools) priorTools.confirm = existing.tools.confirm === undefined ? null : [...existing.tools.confirm];
      if ("levels" in patch.tools) priorTools.levels = existing.tools.levels === undefined ? null : { ...existing.tools.levels };
      prev.tools = priorTools;
    }
  }
  return prev;
}
