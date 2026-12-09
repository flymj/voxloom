import type { VoxLoomPaths } from "../config/paths.ts";
import {
  MAX_KNOWLEDGE_SOURCES,
  MAX_MCP_SERVERS,
  MCP_SERVER_ID_PATTERN,
  normalizeKnowledgeSourceUrl,
  readSettings,
  writeSettings,
  type McpHttpServerConfig,
  type McpHttpServerInput,
  type McpServerConfig,
  type McpServerInput,
} from "../config/settings.ts";
import type { CredentialStore, McpCredential, McpCredentialInput } from "../secrets/credential-store.ts";
import { mcpCredentialComplete, mcpCredentialView, mcpSecretEnvOf, mcpSecretHeadersOf, type McpCredentialView } from "./credential-view.ts";
import { McpClient, McpError, type McpFetch, type McpTool, type McpTransportClient, type TokenProvider } from "./client.ts";
import { StdioMcpClient } from "./stdio-client.ts";
import { McpSecretFileError, mcpSecretFileEnv, mcpSecretFileExists, removeMcpSecretDir, writeMcpSecretFile } from "./secret-files.ts";
import { mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { checkMcpEndpoint, mcpHostClass } from "./endpoint-policy.ts";
import {
  buildAuthorizationUrl,
  credentialTokenProvider,
  discoverOAuthEndpoints,
  exchangeAuthorizationCode,
  headlessCodeExchange,
  parseAuthorizationInput,
  refreshStoredCredential,
  type OAuthHttpOptions,
} from "./oauth.ts";

export class McpServerError extends Error {
  constructor(readonly code: "invalid_request" | "not_found" | "already_exists" | "limit_reached" | "unsupported", message: string) {
    super(message);
    this.name = "McpServerError";
  }
}

export interface McpListedServer {
  serverId: string;
  label: string;
  url: string;
  transport: "streamable-http" | "stdio";
  command?: string;
  args?: string[];
  cwd?: string;
  envNames?: string[];
  secretEnvNames?: string[];
  /** Credential files the host holds for this server: names and the env variable that points to each, never a path or content. */
  secretFiles?: Array<{ name: string; env: string; configured: boolean }>;
  auth: {
    kind: "none" | "bearer" | "headers" | "oauth";
    headless: boolean;
    clientId?: string;
    /** Non-secret OAuth settings, listed so an edit can round-trip the whole `auth` object. */
    resource?: string;
    authorizationServer?: string;
    scopes?: string[];
    headlessConfig?: { endpoint: string; tool: string; codeArgument: string };
  };
  headerNames: string[];
  /** Names of the secret request headers (values are write-only, in the credential store). */
  secretHeaderNames: string[];
  /** Secret-free state of the stored credential: per bearer / header / oauth part, last4 and update time. */
  credential: McpCredentialView;
  timeoutMs: number;
  readOnly: boolean;
  /** Owner-trusted: allowed tools run without per-call confirmation (requires readOnly=false). */
  trusted: boolean;
  /** `knowloom`: a KnowLoom knowledge source, reached through the knowledge scope rather than mounted into runs. */
  profile?: "knowloom";
  migratedFrom?: "knowledgeSources";
  tools?: McpServerConfig["tools"];
  credentialConfigured: boolean;
  createdAt: string;
}

export interface McpTestedTool {
  name: string;
  readOnlyHint?: boolean;
  /** The tool needs user confirmation at run time (matches `tools.confirm`, or write-tier on a read-only server). */
  confirm: boolean;
  /** False when `tools.deny` / `tools.allow` exclude it. */
  allowed: boolean;
  /** Effective risk level (read / write / high). */
  level: McpToolLevel;
}

export type McpTestResult =
  | { ok: true; serverInfo: { name: string; version: string } | null; tools: McpTestedTool[] }
  | {
    ok: false;
    serverInfo: null;
    tools: [];
    reason: "unauthorized" | "unreachable" | "invalid_response" | "protocol_error" | "tool_error" | "not_authenticated";
    detail?: string;
    resourceMetadataUrl?: string;
  };

export interface McpServiceOptions extends OAuthHttpOptions {}

function assertServerId(serverId: string): void {
  if (!MCP_SERVER_ID_PATTERN.test(serverId)) throw new McpServerError("invalid_request", "MCP server id is invalid.");
}

function find(paths: VoxLoomPaths, serverId: string): McpServerConfig {
  assertServerId(serverId);
  const config = readSettings(paths).mcpServers.find((item) => item.serverId === serverId);
  if (config === undefined) throw new McpServerError("not_found", "MCP server not found.");
  return config;
}

export function getMcpServer(paths: VoxLoomPaths, serverId: string): McpServerConfig {
  return find(paths, serverId);
}

function describe(config: McpServerConfig, store: CredentialStore): McpListedServer {
  const credential = mcpCredentialView(config, store.getMcpCredential(config.serverId));
  if (config.transport === "stdio") {
    return {
      serverId: config.serverId,
      label: config.label,
      url: "",
      transport: "stdio",
      command: config.command,
      args: [...config.args],
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      envNames: Object.keys(config.env ?? {}),
      secretEnvNames: [...(config.secretEnvNames ?? [])],
      ...((config.secretFiles?.length ?? 0) === 0 ? {} : {
        secretFiles: (config.secretFiles ?? []).map((file) => ({ name: file.name, env: file.env, configured: mcpSecretFileExists(store.directory(), config.serverId, file.name) })),
      }),
      auth: { kind: "none", headless: false },
      headerNames: [],
      secretHeaderNames: [],
      credential,
      timeoutMs: config.timeoutMs,
      readOnly: config.readOnly,
      trusted: config.trusted,
      ...(config.tools === undefined ? {} : { tools: config.tools }),
      credentialConfigured: credential.state === "configured",
      createdAt: config.createdAt,
    };
  }
  return {
    serverId: config.serverId,
    label: config.label,
    url: config.url,
    transport: config.transport,
    auth: {
      kind: config.auth.kind,
      headless: config.auth.kind === "oauth" && config.auth.headless !== undefined,
      ...(config.auth.kind === "oauth" && config.auth.clientId !== undefined ? { clientId: config.auth.clientId } : {}),
      ...(config.auth.kind === "oauth" && config.auth.resource !== undefined ? { resource: config.auth.resource } : {}),
      ...(config.auth.kind === "oauth" && config.auth.authorizationServer !== undefined ? { authorizationServer: config.auth.authorizationServer } : {}),
      ...(config.auth.kind === "oauth" && config.auth.scopes !== undefined ? { scopes: [...config.auth.scopes] } : {}),
      ...(config.auth.kind === "oauth" && config.auth.headless !== undefined
        ? { headlessConfig: { endpoint: config.auth.headless.endpoint, tool: config.auth.headless.tool, codeArgument: config.auth.headless.codeArgument } }
        : {}),
    },
    headerNames: Object.keys(config.headers ?? {}),
    secretHeaderNames: [...(config.secretHeaderNames ?? [])],
    credential,
    timeoutMs: config.timeoutMs,
    readOnly: config.readOnly,
    trusted: config.trusted,
    ...(config.profile === undefined ? {} : { profile: config.profile }),
    ...(config.migratedFrom === undefined ? {} : { migratedFrom: config.migratedFrom }),
    ...(config.tools === undefined ? {} : { tools: config.tools }),
    credentialConfigured: credential.state === "configured",
    createdAt: config.createdAt,
  };
}

/** Never returns tokens: only `credentialConfigured`. */
export function listMcpServers(paths: VoxLoomPaths, store: CredentialStore): McpListedServer[] {
  return readSettings(paths).mcpServers.map((config) => describe(config, store));
}

export interface AddMcpServerInput {
  serverId: string;
  label: string;
  url: string;
  auth?: McpHttpServerInput["auth"] | undefined;
  headers?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  readOnly?: boolean | undefined;
  tools?: McpHttpServerInput["tools"] | undefined;
  /** The owner explicitly allowed a private/loopback endpoint; link-local is still refused. */
  allowPrivate?: boolean | undefined;
  /** `knowloom` registers a KnowLoom knowledge source: bearer auth, read-only, URL ending in /mcp. */
  profile?: "knowloom" | undefined;
  /** Bearer token to store with the server (kind `bearer` only). */
  bearerToken?: string | undefined;
  /** Secret request headers (name -> value), stored in the credential store; their names are recorded in settings. */
  secretHeaders?: Record<string, string> | undefined;
  /** Secret header names to declare (values may be set later); a name set here without a value stays unconfigured. */
  secretHeaderNames?: string[] | undefined;
}

/** One credential document from a bearer token and/or secret headers; null when there is nothing to store. */
function composeCredential(bearer: string | undefined, headers: Record<string, string> | undefined): McpCredentialInput | null {
  const secret = headers !== undefined && Object.keys(headers).length > 0 ? { headers } : {};
  if (bearer !== undefined) return { kind: "bearer", accessToken: bearer, ...secret };
  return "headers" in secret ? { kind: "headers", headers: headers! } : null;
}

function mergedNames(declared: readonly string[] | undefined, secretHeaders: Record<string, string> | undefined): string[] {
  const names = [...(declared ?? [])];
  for (const name of Object.keys(secretHeaders ?? {})) if (!names.some((item) => item.toLowerCase() === name.toLowerCase())) names.push(name);
  return names;
}

export function addMcpServer(paths: VoxLoomPaths, store: CredentialStore, input: AddMcpServerInput): McpListedServer {
  assertServerId(input.serverId);
  const servers = readSettings(paths).mcpServers;
  if (servers.some((item) => item.serverId === input.serverId)) {
    throw new McpServerError("already_exists", "MCP server id already exists; remove it first to change its configuration.");
  }
  const sameKind = servers.filter((item) => (item.transport === "streamable-http" && item.profile === "knowloom") === (input.profile === "knowloom")).length;
  if (sameKind >= (input.profile === "knowloom" ? MAX_KNOWLEDGE_SOURCES : MAX_MCP_SERVERS)) {
    throw new McpServerError("limit_reached", input.profile === "knowloom" ? "Too many knowledge sources." : "Too many MCP servers.");
  }
  if (input.profile === "knowloom") {
    if (input.auth !== undefined && input.auth.kind !== "bearer") {
      throw new McpServerError("invalid_request", "A knowloom MCP server uses bearer authentication.");
    }
    if (input.readOnly === false || input.tools !== undefined || (input.headers !== undefined && Object.keys(input.headers).length > 0)) {
      throw new McpServerError("invalid_request", "A knowloom MCP server is read-only and takes no tool policy or extra headers.");
    }
  }
  const auth = input.auth ?? (input.profile === "knowloom" ? { kind: "bearer" as const } : { kind: "none" as const });
  if (input.bearerToken !== undefined && auth.kind !== "bearer") {
    throw new McpServerError("invalid_request", "A bearer token only applies to --auth bearer.");
  }
  const secretNames = mergedNames(input.secretHeaderNames, input.secretHeaders);
  const candidate: McpServerInput = {
    serverId: input.serverId,
    label: input.label,
    url: input.url,
    transport: "streamable-http",
    auth,
    ...(secretNames.length === 0 ? {} : { secretHeaderNames: secretNames }),
    ...(input.headers === undefined || Object.keys(input.headers).length === 0 ? {} : { headers: input.headers }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.allowPrivate === true ? { allowPrivate: true } : {}),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    createdAt: new Date().toISOString(),
  };
  if (input.profile === "knowloom") {
    try {
      candidate.url = normalizeKnowledgeSourceUrl(input.url);
    } catch (error) {
      throw new McpServerError("invalid_request", (error as Error).message);
    }
  }
  const credential = composeCredential(input.bearerToken, input.secretHeaders);
  if (credential !== null) {
    try {
      store.putMcpCredential(input.serverId, credential); // validates the token shape too
    } catch (error) {
      throw new McpServerError("invalid_request", (error as Error).message);
    }
  }
  try {
    writeSettings(paths, { mcpServers: [...servers, candidate] });
  } catch (error) {
    if (credential !== null) store.deleteMcpCredential(input.serverId);
    throw error;
  }
  return describe(find(paths, input.serverId), store);
}

export interface AddMcpStdioServerInput {
  serverId: string;
  label: string;
  command: string;
  args?: string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  secretEnvNames?: string[] | undefined;
  secretEnv?: Record<string, string> | undefined;
  /** Credential files: `secretFiles` declares them, `secretFileContents` (by `name`) is what the owner typed; the host stores each. */
  secretFiles?: Array<{ name: string; env: string }> | undefined;
  secretFileContents?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  readOnly?: boolean | undefined;
  tools?: McpServerInput["tools"] | undefined;
}

export function addStdioMcpServer(paths: VoxLoomPaths, store: CredentialStore, input: AddMcpStdioServerInput): McpListedServer {
  assertServerId(input.serverId);
  const servers = readSettings(paths).mcpServers;
  if (servers.some((item) => item.serverId === input.serverId)) {
    throw new McpServerError("already_exists", "MCP server id already exists; remove it first to change its configuration.");
  }
  const count = servers.filter((item) => item.transport !== "streamable-http" || item.profile !== "knowloom").length;
  if (count >= MAX_MCP_SERVERS) {
    throw new McpServerError("limit_reached", "Too many MCP servers.");
  }
  const secretNames = [...(input.secretEnvNames ?? [])];
  for (const name of Object.keys(input.secretEnv ?? {})) {
    if (!secretNames.includes(name)) secretNames.push(name);
  }
  const candidate: McpServerInput = {
    serverId: input.serverId,
    label: input.label,
    transport: "stdio",
    command: input.command,
    args: input.args ?? [],
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined || Object.keys(input.env).length === 0 ? {} : { env: input.env }),
    ...(secretNames.length === 0 ? {} : { secretEnvNames: secretNames }),
    ...((input.secretFiles?.length ?? 0) === 0 ? {} : { secretFiles: input.secretFiles!.map((file) => ({ name: file.name, env: file.env })) }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    createdAt: new Date().toISOString(),
  };
  const hasSecretEnv = input.secretEnv !== undefined && Object.keys(input.secretEnv).length > 0;
  const files = input.secretFiles ?? [];
  if (files.length > 0) {
    const root = store.directory();
    try {
      for (const file of files) {
        const content = input.secretFileContents?.[file.name];
        if (typeof content !== "string") throw new McpSecretFileError(`Secret file ${file.name} has no content.`);
        writeMcpSecretFile(root, input.serverId, file.name, content);
      }
    } catch (error) {
      try { removeMcpSecretDir(root, input.serverId); } catch { /* best effort */ }
      throw new McpServerError("invalid_request", (error as Error).message);
    }
  }
  if (hasSecretEnv) {
    try {
      store.putMcpCredential(input.serverId, { kind: "env", env: input.secretEnv! });
    } catch (error) {
      throw new McpServerError("invalid_request", (error as Error).message);
    }
  }
  try {
    writeSettings(paths, { mcpServers: [...servers, candidate] });
  } catch (error) {
    if (hasSecretEnv) store.deleteMcpCredential(input.serverId);
    if (files.length > 0) { try { removeMcpSecretDir(store.directory(), input.serverId); } catch { /* best effort */ } }
    throw error;
  }
  return describe(find(paths, input.serverId), store);
}

export interface UpdateMcpServerPatchInput {
  serverId: string;
  label?: string | undefined;
  readOnly?: boolean | undefined;
  trusted?: boolean | undefined;
  allowPrivate?: boolean | undefined;
  timeoutMs?: number | undefined;
  tools?: {
    allow?: string[] | null | undefined;
    deny?: string[] | null | undefined;
    confirm?: string[] | null | undefined;
    levels?: Record<string, McpToolLevel> | null | undefined;
  } | null | undefined;
}

/** Partial update of policy/label/timeout for any configured non-knowloom MCP server (HTTP or stdio). */
export function updateMcpServerSettings(
  paths: VoxLoomPaths,
  store: CredentialStore,
  input: UpdateMcpServerPatchInput,
): McpListedServer {
  assertServerId(input.serverId);
  const servers = readSettings(paths).mcpServers;
  const existing = servers.find((item) => item.serverId === input.serverId);
  if (existing === undefined || (existing.transport === "streamable-http" && existing.profile === "knowloom")) {
    throw new McpServerError("not_found", "MCP server not found.");
  }
  if (existing.transport === "stdio" && input.allowPrivate !== undefined) {
    throw new McpServerError("invalid_request", "allowPrivate only applies to streamable-http MCP servers.");
  }
  let nextTools = existing.tools;
  if (input.tools === null) {
    nextTools = undefined;
  } else if (input.tools !== undefined) {
    const merged: NonNullable<McpServerConfig["tools"]> = { ...(existing.tools ?? {}) };
    if ("allow" in input.tools) {
      if (input.tools.allow === null) delete merged.allow;
      else if (input.tools.allow !== undefined) merged.allow = input.tools.allow;
    }
    if ("deny" in input.tools) {
      if (input.tools.deny === null) delete merged.deny;
      else if (input.tools.deny !== undefined) merged.deny = input.tools.deny;
    }
    if ("confirm" in input.tools) {
      if (input.tools.confirm === null) delete merged.confirm;
      else if (input.tools.confirm !== undefined) merged.confirm = input.tools.confirm;
    }
    if ("levels" in input.tools) {
      if (input.tools.levels === null) delete merged.levels;
      else if (input.tools.levels !== undefined) merged.levels = input.tools.levels;
    }
    nextTools = Object.keys(merged).length === 0 ? undefined : merged;
  }
  const baseUpdated: McpServerInput = {
    ...existing,
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  };
  if (input.trusted !== undefined) {
    if (input.trusted) baseUpdated.trusted = true;
    else delete (baseUpdated as { trusted?: boolean }).trusted;
  }
  if (nextTools === undefined) delete (baseUpdated as { tools?: McpServerConfig["tools"] }).tools;
  else (baseUpdated as { tools?: McpServerConfig["tools"] }).tools = nextTools;
  if (baseUpdated.transport !== "stdio") {
    if (input.allowPrivate === true) baseUpdated.allowPrivate = true;
    else if (input.allowPrivate === false) delete baseUpdated.allowPrivate;
  }
  try {
    writeSettings(paths, { mcpServers: servers.map((item) => (item.serverId === input.serverId ? (baseUpdated as McpServerInput) : item)) });
  } catch (error) {
    throw new McpServerError("invalid_request", (error as Error).message);
  }
  return describe(find(paths, input.serverId), store);
}

export interface UpdateMcpServerInput extends Omit<AddMcpServerInput, "profile"> {
  /** Replace the stored header map (undefined keeps it; secrets in headers cannot be read back, so they are kept by default). */
  keepHeaders?: boolean | undefined;
  /** Keep the stored timeout when `timeoutMs` is undefined. */
  keepTimeout?: boolean | undefined;
}

/**
 * Change a generic server in place. `createdAt` is preserved. A stored credential survives unless the auth kind changed
 * (then it is dropped, since it no longer fits); a new `bearerToken` replaces it. Rolls back credential and settings on failure.
 */
export function updateMcpServer(paths: VoxLoomPaths, store: CredentialStore, input: UpdateMcpServerInput): McpListedServer {
  assertServerId(input.serverId);
  const servers = readSettings(paths).mcpServers;
  const existing = servers.find((item) => item.serverId === input.serverId);
  if (existing === undefined || existing.transport !== "streamable-http" || existing.profile === "knowloom") {
    throw new McpServerError("not_found", "MCP server not found.");
  }
  const auth = input.auth ?? { kind: "none" as const };
  if (input.bearerToken !== undefined && auth.kind !== "bearer") {
    throw new McpServerError("invalid_request", "A bearer token only applies to bearer authentication.");
  }
  const headers = input.keepHeaders === true && input.headers === undefined ? existing.headers : input.headers;
  const secretNames = mergedNames(
    input.secretHeaderNames ?? (auth.kind === "bearer" || auth.kind === "headers" ? existing.secretHeaderNames : []),
    input.secretHeaders,
  );
  const candidate: McpServerInput = {
    serverId: existing.serverId,
    label: input.label,
    url: input.url,
    transport: "streamable-http",
    auth,
    ...(secretNames.length === 0 ? {} : { secretHeaderNames: secretNames }),
    ...(headers === undefined || Object.keys(headers).length === 0 ? {} : { headers }),
    timeoutMs: input.timeoutMs ?? (input.keepTimeout === true ? existing.timeoutMs : undefined),
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...((input.allowPrivate ?? existing.allowPrivate) === true ? { allowPrivate: true } : {}),
    ...(existing.migratedFrom === undefined ? {} : { migratedFrom: existing.migratedFrom }),
    createdAt: existing.createdAt,
  } as McpServerInput;
  if (candidate.timeoutMs === undefined) delete (candidate as { timeoutMs?: number }).timeoutMs;
  const previous = store.getMcpCredential(input.serverId);
  try {
    if (auth.kind === "oauth") {
      if (previous !== null && previous.kind !== "oauth") store.deleteMcpCredential(input.serverId);
    } else {
      // Keep what still fits the new auth kind and header-name set; a new token / header value replaces its part.
      const keptBearer = previous?.kind === "bearer" && auth.kind === "bearer" ? previous.accessToken : undefined;
      const keptHeaders = Object.fromEntries(Object.entries(previous?.headers ?? {})
        .filter(([name]) => secretNames.some((item) => item.toLowerCase() === name.toLowerCase())));
      const merged = { ...keptHeaders, ...input.secretHeaders };
      const target = composeCredential(input.bearerToken ?? keptBearer, merged);
      const dropped = previous !== null && (previous.kind === "oauth" || (previous.kind === "bearer" && keptBearer === undefined)
        || Object.keys(previous.headers ?? {}).length !== Object.keys(keptHeaders).length);
      if (target === null) {
        if (previous !== null) store.deleteMcpCredential(input.serverId);
      } else if (input.bearerToken !== undefined || input.secretHeaders !== undefined || dropped) {
        store.putMcpCredential(input.serverId, target);
      }
    }
  } catch (error) {
    throw new McpServerError("invalid_request", (error as Error).message);
  }
  try {
    writeSettings(paths, { mcpServers: servers.map((item) => (item.serverId === input.serverId ? candidate : item)) });
  } catch (error) {
    if (previous !== null) store.putMcpCredential(input.serverId, previous);
    else store.deleteMcpCredential(input.serverId);
    throw error;
  }
  return describe(find(paths, input.serverId), store);
}

/** Forget the stored credential (the server stays configured). */
export function clearMcpCredential(paths: VoxLoomPaths, store: CredentialStore, serverId: string): McpListedServer {
  const config = find(paths, serverId);
  store.deleteMcpCredential(serverId);
  return describe(config, store);
}

export function removeMcpServer(paths: VoxLoomPaths, store: CredentialStore, serverId: string): void {
  find(paths, serverId);
  const servers = readSettings(paths).mcpServers;
  const previous = store.getMcpCredential(serverId);
  store.deleteMcpCredential(serverId);
  try {
    writeSettings(paths, { mcpServers: servers.filter((item) => item.serverId !== serverId) });
  } catch (error) {
    if (previous !== null) store.putMcpCredential(serverId, previous);
    throw error;
  }
  // The server is gone: so are the credential files the host held for it (and its host-chosen working directory).
  try { removeMcpSecretDir(store.directory(), serverId); } catch { /* best effort */ }
  try { rmSync(join(store.directory(), MCP_WORK_DIRNAME, serverId), { recursive: true, force: true }); } catch { /* best effort */ }
}

export const MCP_WORK_DIRNAME = "mcp-work";

/** The working directory a stdio server runs in: the host's per-server directory, a relative `cwd` resolved against it, an absolute one as given. */
export function mcpWorkingDirectory(root: string, config: Pick<McpServerConfig, "serverId"> & { cwd?: string | undefined }): string {
  const home = join(root, MCP_WORK_DIRNAME, config.serverId);
  return config.cwd === undefined ? home : isAbsolute(config.cwd) ? config.cwd : resolve(home, config.cwd);
}

/** One owner-typed input that rotating a server's credentials asks for. `file` marks content the host stores as a file. */
export interface McpRotationField { name: string; label: string; kind?: "file" }

/** What `rotate_mcp_server_credentials` asks the owner for, from the server's own configuration (field names as in the add tools). */
export function mcpRotationFields(config: McpServerConfig): McpRotationField[] {
  if (config.transport === "stdio") {
    return [
      ...(config.secretEnvNames ?? []).map((name) => ({ name: `env:${name}`, label: `环境变量 ${name}` })),
      ...(config.secretFiles ?? []).map((file) => ({ name: `file:${file.name}`, label: `密钥文件 ${file.name}`, kind: "file" as const })),
    ];
  }
  return [
    ...(config.auth.kind === "bearer" ? [{ name: "bearerToken", label: "访问令牌（Bearer）" }] : []),
    ...(config.secretHeaderNames ?? []).map((name) => ({ name: `header:${name}`, label: `请求头 ${name}` })),
  ];
}

/** Replaces every secret of a server at once: `values` holds each field of {@link mcpRotationFields} by name. Restores the credential if a file cannot be stored. */
export function rotateMcpServerCredentials(paths: VoxLoomPaths, store: CredentialStore, serverId: string, values: Readonly<Record<string, string>>): McpListedServer {
  const config = find(paths, serverId);
  if (config.transport === "streamable-http" && config.auth.kind === "oauth") throw new McpServerError("unsupported", "An OAuth server is re-authorized with start_mcp_oauth, not rotated.");
  const fields = mcpRotationFields(config);
  if (fields.length === 0) throw new McpServerError("invalid_request", "This MCP server has no secret to rotate.");
  for (const field of fields) if (typeof values[field.name] !== "string" || values[field.name]!.trim() === "") throw new McpServerError("invalid_request", `${field.name} is required.`);
  const previous = store.getMcpCredential(serverId);
  const value = (name: string): string => values[name]!;
  try {
    if (config.transport === "stdio") {
      const env = { ...(previous?.kind === "env" ? previous.env : {}) };
      for (const name of config.secretEnvNames ?? []) env[name] = value(`env:${name}`);
      if (Object.keys(env).length > 0) store.putMcpCredential(serverId, { kind: "env", env });
    } else {
      const headers: Record<string, string> = { ...(previous === null || previous.kind === "env" ? {} : previous.headers ?? {}) };
      for (const name of config.secretHeaderNames ?? []) headers[name] = value(`header:${name}`);
      const hasHeaders = Object.keys(headers).length > 0;
      if (config.auth.kind === "bearer") store.putMcpCredential(serverId, { kind: "bearer", accessToken: value("bearerToken"), ...(hasHeaders ? { headers } : {}) });
      else if (hasHeaders) store.putMcpCredential(serverId, { kind: "headers", headers });
    }
  } catch (error) {
    throw new McpServerError("invalid_request", (error as Error).message);
  }
  if (config.transport === "stdio") {
    try {
      for (const file of config.secretFiles ?? []) writeMcpSecretFile(store.directory(), serverId, file.name, value(`file:${file.name}`));
    } catch (error) {
      try { if (previous === null) store.deleteMcpCredential(serverId); else store.putMcpCredential(serverId, previous); } catch { /* best effort */ }
      throw new McpServerError("invalid_request", (error as Error).message);
    }
  }
  return describe(config, store);
}

/** Store a credential for a configured server; its kind must match the server's `auth.kind`. */
export function setMcpCredential(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  credential: McpCredentialInput,
): McpListedServer {
  const config = find(paths, serverId);
  if (config.auth.kind === "none") throw new McpServerError("invalid_request", "This MCP server is configured without authentication.");
  if (config.auth.kind !== credential.kind) {
    throw new McpServerError("invalid_request", `This MCP server uses ${config.auth.kind} authentication.`);
  }
  try {
    // Rotating the bearer token keeps the secret headers stored with it.
    const previous = store.getMcpCredential(serverId);
    const keep = credential.kind === "bearer" && credential.headers === undefined && previous?.headers !== undefined
      ? { headers: previous.headers } : {};
    store.putMcpCredential(serverId, { ...credential, ...keep } as McpCredentialInput);
  } catch (error) {
    throw new McpServerError("invalid_request", (error as Error).message);
  }
  return describe(config, store);
}

const sameName = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase();

/** Set or rotate some secret headers; every name must already be declared in `secretHeaderNames`. */
export function setMcpSecretHeaders(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  values: Record<string, string>,
): McpListedServer {
  const config = find(paths, serverId);
  if (config.transport !== "streamable-http") throw new McpServerError("unsupported", "Only streamable-http MCP servers support secret headers.");
  const declared = config.secretHeaderNames ?? [];
  const entries = Object.entries(values);
  if (entries.length === 0) throw new McpServerError("invalid_request", "No secret header was supplied.");
  const canonical: Record<string, string> = {};
  for (const [name, value] of entries) {
    const match = declared.find((item) => sameName(item, name));
    if (match === undefined) throw new McpServerError("invalid_request", `Secret header ${name} is not declared on this MCP server.`);
    canonical[match] = value;
  }
  const previous = store.getMcpCredential(serverId);
  try {
    const headers = { ...(previous?.headers ?? {}), ...canonical };
    if (previous?.kind === "bearer") store.putMcpCredential(serverId, { kind: "bearer", accessToken: previous.accessToken, headers });
    else if (previous === null || previous.kind === "headers") store.putMcpCredential(serverId, { kind: "headers", headers });
    else throw new Error("This MCP server uses oauth authentication.");
  } catch (error) {
    throw new McpServerError("invalid_request", (error as Error).message);
  }
  return describe(config, store);
}

/** Remove some secret headers (unknown names are ignored); the bearer token, if any, stays. */
export function clearMcpSecretHeaders(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  names: readonly string[],
): McpListedServer {
  const config = find(paths, serverId);
  const previous = store.getMcpCredential(serverId);
  if (previous?.headers !== undefined) {
    const headers = Object.fromEntries(Object.entries(previous.headers).filter(([name]) => !names.some((item) => sameName(item, name))));
    if (Object.keys(headers).length !== Object.keys(previous.headers).length) {
      if (previous.kind === "bearer") {
        store.putMcpCredential(serverId, { kind: "bearer", accessToken: previous.accessToken, ...(Object.keys(headers).length === 0 ? {} : { headers }) });
      } else if (Object.keys(headers).length === 0) store.deleteMcpCredential(serverId);
      else store.putMcpCredential(serverId, { kind: "headers", headers });
    }
  }
  return describe(config, store);
}

/** Level of an MCP tool ref `<serverId>__<tool>` from this scope's settings (overrides, legacy confirm); null when the server is unknown. */
export function mcpToolRefLevel(servers: readonly McpServerConfig[], ref: string): McpToolLevel | null {
  const at = ref.indexOf("__");
  if (at <= 0) return null;
  const config = servers.find((item) => item.serverId === ref.slice(0, at) && (item.transport !== "streamable-http" || item.profile !== "knowloom"));
  return config === undefined ? null : resolveToolLevel(config, { name: ref.slice(at + 2) }).level;
}

function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u");
}

function matchesAny(patterns: readonly string[] | undefined, name: string): boolean {
  return patterns?.some((pattern) => globToRegExp(pattern).test(name)) ?? false;
}

/** Three risk levels. `high` carries a reason: `destructive` (delete / overwrite / irreversible) or `external_send`. */
export type McpToolLevel = "read" | "write" | "high";
export type McpHighReason = "destructive" | "external_send";
export type McpLevelSource = "annotation" | "undeclared" | "override" | "legacy_confirm";

const LEVEL_RANK: Record<McpToolLevel, number> = { read: 0, write: 1, high: 2 };
export const mcpLevelRank = (level: McpToolLevel): number => LEVEL_RANK[level];

export interface McpToolLevelVerdict {
  level: McpToolLevel;
  source: McpLevelSource;
  reason?: McpHighReason;
  /** What the upstream annotations alone say (ignores overrides and legacy confirm). */
  declared: { level: McpToolLevel; reason?: McpHighReason; undeclared: boolean };
}

type ToolLike = { name: string; annotations?: Record<string, unknown> | undefined };

/** Annotation default: readOnlyHint true -> read; destructiveHint true -> high(destructive); openWorldHint true -> high(external_send); else write. */
export function declaredToolLevel(tool: ToolLike): McpToolLevelVerdict["declared"] {
  const flag = (key: string): boolean | undefined => {
    const value = tool.annotations?.[key];
    return typeof value === "boolean" ? value : undefined;
  };
  if (flag("readOnlyHint") === true) return { level: "read", undeclared: false };
  if (flag("destructiveHint") === true) return { level: "high", reason: "destructive", undeclared: false };
  if (flag("openWorldHint") === true) return { level: "high", reason: "external_send", undeclared: false };
  return { level: "write", undeclared: flag("readOnlyHint") === undefined };
}

/**
 * The effective level of one tool: the user's `tools.levels` override wins; otherwise the annotation default, raised to at
 * least `write` when the name matches the legacy `tools.confirm` globs.
 */
export function resolveToolLevel(config: Pick<McpServerConfig, "tools">, tool: ToolLike): McpToolLevelVerdict {
  const declared = declaredToolLevel(tool);
  const override = config.tools?.levels?.[tool.name];
  if (override !== undefined) {
    const reason = override === "high" ? (declared.level === "high" ? declared.reason : undefined) : undefined;
    return { level: override, source: "override", ...(reason === undefined ? {} : { reason }), declared };
  }
  if (declared.level === "read" && matchesAny(config.tools?.confirm, tool.name)) {
    return { level: "write", source: "legacy_confirm", declared };
  }
  return {
    level: declared.level,
    source: declared.undeclared && declared.level === "write" ? "undeclared" : "annotation",
    ...(declared.reason === undefined ? {} : { reason: declared.reason }),
    declared,
  };
}

export interface McpToolClassification {
  /** False when `deny` matches, or an `allow` list exists and nothing in it matches. */
  allowed: boolean;
  /**
   * Write tier (level write or high). A read-only mount hides and refuses these; a writable mount holds every call
   * for user confirmation.
   */
  confirm: boolean;
  readOnlyHint?: boolean;
  level: McpToolLevel;
  levelSource: McpLevelSource;
  reason?: McpHighReason;
}

/**
 * Pure policy for one tool. `confirm` (write tier) when the effective level is not `read`; independent of the server's
 * `readOnly` switch, which only decides whether write-tier tools are hidden (`readOnly`) or confirmed per call.
 */
export function classifyTool(
  config: Pick<McpServerConfig, "readOnly" | "tools"> & { trusted?: boolean },
  tool: ToolLike,
): McpToolClassification {
  const hint = tool.annotations?.readOnlyHint;
  const readOnlyHint = typeof hint === "boolean" ? hint : undefined;
  const tools = config.tools;
  const allowed = !matchesAny(tools?.deny, tool.name)
    && (tools?.allow === undefined || tools.allow.length === 0 || matchesAny(tools.allow, tool.name));
  const verdict = resolveToolLevel(config, tool);
  return {
    allowed, confirm: verdict.level !== "read" && !(config.trusted === true && !config.readOnly), level: verdict.level, levelSource: verdict.source,
    ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
  };
}

/** read: runs freely; write: held for the user's confirmation on a writable server (also for `high`); denied: hidden and refused. */
export type McpToolTier = "read" | "write" | "denied";

/**
 * The run-time tier of one tool, matching what the mount proxy shows: excluded by allow/deny, or write-tier on a read-only
 * server, is `denied` (not listed, not callable); write-tier (level write or high) on a writable server is `write`;
 * everything else `read`. The risk level is exposed separately by `classifyTool` / `resolveToolLevel`.
 */
export function mcpToolTier(
  config: Pick<McpServerConfig, "readOnly" | "tools"> & { trusted?: boolean },
  tool: ToolLike,
): McpToolTier {
  const verdict = classifyTool(config, tool);
  if (!verdict.allowed || (config.readOnly && verdict.confirm)) return "denied";
  return verdict.confirm ? "write" : "read";
}

/** Resolve (and cache) the token endpoint from the configured hints / discovery. */
function tokenEndpointResolver(config: McpServerConfig, options: McpServiceOptions): () => Promise<string | undefined> {
  let cached: Promise<string | undefined> | null = null;
  return () => {
    cached ??= config.transport !== "streamable-http" || config.auth.kind !== "oauth"
      ? Promise.resolve(undefined)
      : discoverOAuthEndpoints(config.url, {
        resource: config.auth.resource,
        authorizationServer: config.auth.authorizationServer,
      }, { ...options, beforeRequest: endpointGuard(config, "OAuth") }).then((found) => found.tokenEndpoint);
    return cached;
  };
}

export function mcpTokenProvider(
  store: CredentialStore,
  config: McpServerConfig,
  options: McpServiceOptions = {},
): TokenProvider | undefined {
  if (config.transport !== "streamable-http" || config.auth.kind === "none" || config.auth.kind === "headers") return undefined;
  return credentialTokenProvider(store, config.serverId, {
    ...options,
    ...(config.auth.kind === "oauth" ? { beforeRequest: endpointGuard(config, "OAuth") } : {}),
    ...(config.auth.kind === "oauth"
      ? { tokenEndpoint: tokenEndpointResolver(config, options), clientId: config.auth.clientId, resource: config.auth.resource }
      : {}),
  });
}

/** One outbound guard for the MCP endpoint and every OAuth metadata/token exchange it advertises. */
export function endpointGuard(config: McpServerConfig, kind: "MCP" | "OAuth"): (url: string) => Promise<void> {
  return async url => {
    if (config.transport !== "streamable-http") throw new McpError("unreachable", "stdio MCP servers have no HTTP endpoint.");
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new McpError("unreachable", `The ${kind} endpoint URL is invalid.`); }
    const hostClass = mcpHostClass(parsed.hostname);
    const legacyPrivate = config.allowPrivate === undefined && (hostClass === "loopback" || hostClass === "private");
    const decision = await checkMcpEndpoint(parsed, { allowPrivate: config.allowPrivate === true || legacyPrivate });
    if (decision !== "ok") throw new McpError("unreachable", `The ${kind} endpoint is not allowed by the outbound policy.`);
  };
}

export function createMcpClient(
  store: CredentialStore,
  config: McpHttpServerConfig,
  options?: McpServiceOptions & { handshake?: "lazy" | "none"; allowStdio?: boolean },
): McpClient;
export function createMcpClient(
  store: CredentialStore,
  config: McpServerConfig,
  options?: McpServiceOptions & { handshake?: "lazy" | "none"; allowStdio?: boolean },
): McpTransportClient;
export function createMcpClient(
  store: CredentialStore,
  config: McpServerConfig,
  options: McpServiceOptions & { handshake?: "lazy" | "none"; allowStdio?: boolean } = {},
): McpTransportClient {
  if (config.transport === "stdio") {
    if (options.allowStdio !== true) {
      throw new McpServerError("unsupported", "stdio MCP servers are only available in personal host-env mode.");
    }
    // Credential files: the env variable is set to the host-held path at spawn (a missing file is refused, naming only the secret name).
    // The path rides in `secretEnv`, so the client's scrub removes it from anything it reports.
    const root = typeof store.directory === "function" ? store.directory() : null;
    let fileEnv: Record<string, string> = {};
    if ((config.secretFiles?.length ?? 0) > 0) {
      if (root === null) throw new McpServerError("unsupported", "This credential store cannot hold secret files.");
      try { fileEnv = mcpSecretFileEnv(root, config.serverId, config.secretFiles!); }
      catch (error) { throw new McpError("unauthorized", error instanceof Error ? error.message : "A secret file is missing."); }
    }
    let cwd = config.cwd;
    if (root !== null) {
      cwd = mcpWorkingDirectory(root, config);
      // Only a directory the host chose (the default, or a relative path under it) is created; an absolute `cwd` is the owner's and must exist.
      if (config.cwd === undefined || !isAbsolute(config.cwd)) { try { mkdirSync(cwd, { recursive: true, mode: 0o700 }); } catch { /* the spawn reports an unusable directory */ } }
    }
    return new StdioMcpClient({
      serverId: config.serverId,
      command: config.command,
      args: config.args,
      cwd,
      env: config.env,
      secretEnv: { ...mcpSecretEnvOf(config, store.getMcpCredential(config.serverId)), ...fileEnv },
      timeoutMs: config.timeoutMs,
    });
  }
  return new McpClient({
    url: config.url,
    tokenProvider: mcpTokenProvider(store, config, options),
    headers: config.headers,
    // Read from the store on every request, so a rotation applies to the next call of a long-lived client.
    ...((config.secretHeaderNames?.length ?? 0) === 0 ? {} : {
      secretHeaders: () => mcpSecretHeadersOf(config, store.getMcpCredential(config.serverId)),
    }),
    timeoutMs: config.timeoutMs,
    handshake: options.handshake ?? "lazy",
    fetchImpl: options.fetchImpl as McpFetch | undefined,
    // Re-check immediately before every request: a public name that later resolves inward cannot keep a cached
    // save-time decision. Legacy private literals stay usable; link-local/metadata answers are always refused.
    beforeRequest: endpointGuard(config, "MCP"),
  });
}

function failure(error: unknown): Extract<McpTestResult, { ok: false }> {
  if (error instanceof McpError) {
    return {
      ok: false,
      serverInfo: null,
      tools: [],
      reason: error.code,
      detail: error.message,
      ...(error.resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl: error.resourceMetadataUrl }),
    };
  }
  return { ok: false, serverInfo: null, tools: [], reason: "invalid_response", detail: "unexpected failure" };
}

/** initialize + tools/list against a configured server. */
export async function testMcpServer(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  options: McpServiceOptions & { allowStdio?: boolean } = {},
): Promise<McpTestResult> {
  return testMcpConfig(find(paths, serverId), store, options);
}

/** The same probe for any config (saved or transient); `store` supplies the credential for `config.serverId`. */
export async function testMcpConfig(
  config: McpServerConfig,
  store: CredentialStore,
  options: McpServiceOptions & { allowStdio?: boolean } = {},
): Promise<McpTestResult> {
  const serverId = config.serverId;
  if (!mcpCredentialComplete(config, store.getMcpCredential(serverId))) {
    return { ok: false, serverInfo: null, tools: [], reason: "not_authenticated", detail: "No credential stored; run `voxloom mcp auth`." };
  }
  const client = createMcpClient(store, config, options);
  try {
    const info = await client.initialize();
    const tools = await client.listTools();
    return {
      ok: true,
      serverInfo: info?.serverInfo ?? null,
      tools: tools.map((tool) => describeTool(config, tool)),
    };
  } catch (error) {
    return failure(error);
  } finally {
    await client.close();
  }
}

/** Draft probe: a probe result plus the raw tool facts the add flow shows (hints, descriptions, tiers). Nothing is stored. */
export async function probeMcpDraft(
  config: McpServerConfig,
  bearer: string | undefined,
  options: McpServiceOptions = {},
  secretHeaders?: Record<string, string> | undefined,
): Promise<
  | { ok: true; serverInfo: { name: string; version: string } | null; tools: Array<{ name: string; description: string; readOnlyHint: boolean | null; destructiveHint: boolean | null; openWorldHint: boolean | null; tier: McpToolTier; share: McpToolTier; level: McpToolLevel; levelSource: McpLevelSource; reason?: McpHighReason }> }
  | { ok: false; reason: Extract<McpTestResult, { ok: false }>["reason"]; detail?: string }
> {
  const composed = composeCredential(bearer, secretHeaders);
  const credential = composed === null ? null : { ...composed, updatedAt: null } as McpCredential;
  if (!mcpCredentialComplete(config, credential)) return { ok: false, reason: "not_authenticated", detail: "No credential supplied." };
  const transient = {
    getMcpCredential: () => credential,
    putMcpCredential: () => 0,
    deleteMcpCredential: () => undefined,
  } as unknown as CredentialStore;
  const client = createMcpClient(transient, config, options);
  const hint = (tool: McpTool, key: string): boolean | null => {
    const value = tool.annotations?.[key];
    return typeof value === "boolean" ? value : null;
  };
  try {
    const info = await client.initialize();
    const tools = await client.listTools();
    return {
      ok: true,
      serverInfo: info?.serverInfo ?? null,
      tools: tools.map((tool) => {
        const verdict = resolveToolLevel(config, tool);
        return {
        name: tool.name,
        description: tool.description.replace(/\s+/gu, " ").trim().slice(0, 160),
        readOnlyHint: hint(tool, "readOnlyHint"),
        destructiveHint: hint(tool, "destructiveHint"),
        openWorldHint: hint(tool, "openWorldHint"),
        tier: mcpToolTier(config, tool),
        share: mcpToolTier({ ...config, readOnly: false }, tool),
        level: verdict.level,
        levelSource: verdict.source,
        ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
        };
      }),
    };
  } catch (error) {
    const failed = failure(error);
    return { ok: false, reason: failed.reason, ...(failed.detail === undefined ? {} : { detail: failed.detail }) };
  } finally {
    await client.close().catch(() => undefined);
  }
}

function describeTool(config: McpServerConfig, tool: McpTool): McpTestedTool {
  const verdict = classifyTool(config, tool);
  return {
    name: tool.name,
    ...(verdict.readOnlyHint === undefined ? {} : { readOnlyHint: verdict.readOnlyHint }),
    confirm: verdict.confirm,
    allowed: verdict.allowed,
    level: verdict.level,
  };
}

/** Redeem a one-time code on the configured headless endpoint and store the resulting credential. */
export async function authenticateMcpHeadless(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  code: string,
  options: McpServiceOptions = {},
): Promise<McpListedServer> {
  const config = find(paths, serverId);
  if (config.transport !== "streamable-http" || config.auth.kind !== "oauth" || config.auth.headless === undefined) {
    throw new McpServerError("unsupported", "This MCP server has no headless authentication endpoint (--headless-endpoint).");
  }
  const credential = await headlessCodeExchange({
    endpoint: config.auth.headless.endpoint,
    tool: config.auth.headless.tool,
    codeArgument: config.auth.headless.codeArgument,
    code,
    headers: config.headers,
    timeoutMs: config.timeoutMs,
  }, { ...options, beforeRequest: endpointGuard(config, "OAuth") });
  store.putMcpCredential(serverId, credential);
  return describe(config, store);
}

/** Force a refresh-token grant now. */
export async function refreshMcpCredential(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  options: McpServiceOptions = {},
): Promise<McpListedServer> {
  const config = find(paths, serverId);
  if (config.auth.kind !== "oauth") throw new McpServerError("unsupported", "Only OAuth servers have refresh tokens.");
  const rotated = await refreshStoredCredential(store, serverId, {
    ...options,
    beforeRequest: endpointGuard(config, "OAuth"),
    tokenEndpoint: tokenEndpointResolver(config, options),
    clientId: config.auth.clientId,
    resource: config.auth.resource,
  });
  if (rotated === null) throw new McpServerError("invalid_request", "No refresh token is stored; authenticate first.");
  return describe(config, store);
}

/** Browser-capable flow: print `url`, then pass the pasted code (or redirect URL) to `finish`. */
export async function beginMcpBrowserAuth(
  paths: VoxLoomPaths,
  store: CredentialStore,
  serverId: string,
  options: McpServiceOptions = {},
): Promise<{ url: string; finish(pasted: string): Promise<McpListedServer> }> {
  const config = find(paths, serverId);
  if (config.transport !== "streamable-http" || config.auth.kind !== "oauth") {
    throw new McpServerError("unsupported", "Only OAuth servers support browser authentication.");
  }
  const clientId = config.auth.clientId;
  if (clientId === undefined) {
    throw new McpServerError("invalid_request", "Browser authentication needs a client id (--oauth-client-id when adding the server).");
  }
  const endpoints = await discoverOAuthEndpoints(config.url, {
    resource: config.auth.resource,
    authorizationServer: config.auth.authorizationServer,
  }, { ...options, beforeRequest: endpointGuard(config, "OAuth") });
  if (endpoints.authorizationEndpoint === undefined) {
    throw new McpServerError("unsupported", "The authorization server publishes no authorization endpoint.");
  }
  const scopes = config.auth.scopes ?? endpoints.scopesSupported;
  const request = buildAuthorizationUrl({
    authorizationEndpoint: endpoints.authorizationEndpoint,
    clientId,
    scopes,
    resource: endpoints.resource,
  });
  return {
    url: request.url,
    async finish(pasted: string) {
      const code = parseAuthorizationInput(pasted, request.state);
      const credential = await exchangeAuthorizationCode({
        tokenEndpoint: endpoints.tokenEndpoint,
        clientId,
        code,
        codeVerifier: request.codeVerifier,
        resource: endpoints.resource,
      }, { ...options, beforeRequest: endpointGuard(config, "OAuth") });
      store.putMcpCredential(serverId, credential);
      return describe(config, store);
    },
  };
}
