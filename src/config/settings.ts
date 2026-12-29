import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { z } from "zod";

import type { VoxLoomPaths } from "./paths.ts";
import { assertSkillRoots, type SkillRootValidationOptions } from "./skill-roots.ts";

export const DEFAULT_KNOWLOOM_MCP_URL = "http://127.0.0.1:8100/mcp/";
export const DEFAULT_CODING_BRIEF_TIMEOUT_MS = 30_000;
export const DEFAULT_CODING_BRIEF_SETTLEMENT_MARGIN_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_INBOX = 4;
export const MAX_CONCURRENT_INBOX = 32;

export const KNOWLEDGE_SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const MAX_KNOWLEDGE_SOURCES = 32;
export const MAX_KNOWLEDGE_SOURCE_URL_LENGTH = 2_000;

/**
 * Normalize a user KB source MCP URL. KnowLoom endpoints speak plain http on any
 * host, loopback or remote, so http and https are both accepted. No credentials,
 * query or hash; the path must end with /mcp (normalized to /mcp/).
 */
export function normalizeKnowledgeSourceUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("knowledge source URL must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("knowledge source URL must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("knowledge source URL must not contain credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error("knowledge source URL must not contain a query or fragment");
  }
  if (!/\/mcp\/?$/u.test(url.pathname)) {
    throw new Error("knowledge source URL path must end with /mcp");
  }
  url.pathname = url.pathname.replace(/\/mcp\/?$/u, "/mcp/");
  return url.toString();
}

const knowledgeSourceSchema = z
  .object({
    sourceId: z.string().regex(KNOWLEDGE_SOURCE_ID_PATTERN),
    label: z.string().trim().min(1).max(200),
    url: z.string().max(MAX_KNOWLEDGE_SOURCE_URL_LENGTH).transform((value, context) => {
      try {
        return normalizeKnowledgeSourceUrl(value);
      } catch (error) {
        context.addIssue({ code: "custom", message: (error as Error).message });
        return z.NEVER;
      }
    }),
  })
  .strict();

export const MCP_SERVER_ID_PATTERN = KNOWLEDGE_SOURCE_ID_PATTERN;
/** Cap of generic MCP servers; `knowloom`-profile servers are capped separately at MAX_KNOWLEDGE_SOURCES. */
export const MAX_MCP_SERVERS = 32;
export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const MAX_MCP_HEADERS = 16;
const MAX_MCP_TOOL_PATTERNS = 64;
export const MAX_MCP_SECRET_HEADERS = 8;
export const FORBIDDEN_MCP_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "transfer-encoding",
  "connection",
  "upgrade",
]);

/**
 * Normalize a generic MCP server (or auth) URL. http and https are accepted;
 * no credentials, query or fragment. The path is kept as given.
 */
export function normalizeMcpServerUrl(value: string, what = "MCP server URL"): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${what} must be a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${what} must use http or https`);
  }
  if (url.username !== "" || url.password !== "") throw new Error(`${what} must not contain credentials`);
  if (url.search !== "" || url.hash !== "") throw new Error(`${what} must not contain a query or fragment`);
  return url.toString();
}

const mcpUrlSchema = (what: string) =>
  z.string().max(2_000).transform((value, context) => {
    try {
      return normalizeMcpServerUrl(value, what);
    } catch (error) {
      context.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });

const mcpToolPatternSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:*-]+$/u);
const mcpToolPatternsSchema = z.array(mcpToolPatternSchema).max(MAX_MCP_TOOL_PATTERNS);

export const MCP_TOOL_LEVELS = ["read", "write", "high"] as const;
const mcpToolLevelsSchema = z
  .record(z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/u), z.enum(MCP_TOOL_LEVELS))
  .refine((levels) => Object.keys(levels).length <= MAX_MCP_TOOL_PATTERNS, "too many tool level overrides");

const mcpAuthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("bearer") }).strict(),
  /** Secret request headers only (names in `secretHeaderNames`, values in the credential store). */
  z.object({ kind: z.literal("headers") }).strict(),
  z
    .object({
      kind: z.literal("oauth"),
      resource: mcpUrlSchema("OAuth resource").optional(),
      authorizationServer: mcpUrlSchema("OAuth authorization server").optional(),
      clientId: z.string().trim().min(1).max(256).optional(),
      scopes: z.array(z.string().regex(/^[\x21-\x7e]{1,128}$/u)).max(32).optional(),
      headless: z
        .object({
          endpoint: mcpUrlSchema("headless endpoint"),
          tool: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u).default("authenticate"),
          codeArgument: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/u).default("code"),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

const mcpHeadersSchema = z
  .record(z.string(), z.string())
  .superRefine((headers, context) => {
    const entries = Object.entries(headers);
    if (entries.length > MAX_MCP_HEADERS) context.addIssue({ code: "custom", message: "too many MCP headers" });
    for (const [name, value] of entries) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u.test(name)) {
        context.addIssue({ code: "custom", message: "MCP header name is invalid" });
      } else if (FORBIDDEN_MCP_HEADERS.has(name.toLowerCase())) {
        context.addIssue({ code: "custom", message: `MCP header ${name} is managed by VoxLoom` });
      }
      if (value.length > 256 || /[\x00-\x1f\x7f]/u.test(value)) {
        context.addIssue({ code: "custom", message: "MCP header value is invalid" });
      }
    }
  });

/** Names of the secret request headers; the values live in the credential store (`mcp:<id>`), never in settings. */
const mcpSecretHeaderNamesSchema = z
  .array(z.string())
  .superRefine((names, context) => {
    if (names.length > MAX_MCP_SECRET_HEADERS) context.addIssue({ code: "custom", message: "too many MCP secret headers" });
    const seen = new Set<string>();
    for (const name of names) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/u.test(name)) context.addIssue({ code: "custom", message: "MCP secret header name is invalid" });
      else if (FORBIDDEN_MCP_HEADERS.has(name.toLowerCase())) context.addIssue({ code: "custom", message: `MCP header ${name} is managed by VoxLoom` });
      if (seen.has(name.toLowerCase())) context.addIssue({ code: "custom", message: `duplicate MCP secret header ${name}` });
      seen.add(name.toLowerCase());
    }
  });

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const RESERVED_MCP_ENV_PREFIXES = ["VOXLOOM_", "FLYBOTS_", "EXECUTOR_", "LD_", "DYLD_"] as const;
const RESERVED_MCP_ENV_NAMES = new Set(["PATH", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"]);

export function isReservedMcpEnvName(name: string): boolean {
  const upper = name.trim().toUpperCase();
  return RESERVED_MCP_ENV_NAMES.has(upper) || RESERVED_MCP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export const mcpEnvNameSchema = z.string().trim()
  .regex(ENV_VAR_NAME_PATTERN, "env var name must match [A-Za-z_][A-Za-z0-9_]*")
  .refine((name) => !isReservedMcpEnvName(name), "reserved env var name");

const mcpServerCommonShape = {
  serverId: z.string().regex(MCP_SERVER_ID_PATTERN),
  label: z.string().trim().min(1).max(200),
  timeoutMs: z.number().int().min(1_000).max(300_000).default(DEFAULT_MCP_TIMEOUT_MS),
  readOnly: z.boolean().default(true),
  trusted: z.boolean().optional().default(false),
  tools: z
    .object({
      allow: mcpToolPatternsSchema.optional(),
      deny: mcpToolPatternsSchema.optional(),
      /** Legacy glob input: forces at least the `write` level. New writes use `levels`. */
      confirm: mcpToolPatternsSchema.optional(),
      /** Exact tool name -> user override of the annotation-derived level. */
      levels: mcpToolLevelsSchema.optional(),
    })
    .strict()
    .optional(),
  createdAt: z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), "createdAt must be a timestamp"),
} as const;

const mcpStreamableHttpServerSchema = z
  .object({
    ...mcpServerCommonShape,
    url: mcpUrlSchema("MCP server URL"),
    transport: z.literal("streamable-http").default("streamable-http"),
    auth: mcpAuthSchema.default({ kind: "none" }),
    headers: mcpHeadersSchema.optional(),
    secretHeaderNames: mcpSecretHeaderNamesSchema.optional(),
    /** The owner explicitly allowed a private/loopback endpoint; every request still refuses link-local answers. */
    allowPrivate: z.boolean().optional(),
    /**
     * `knowloom`: a KnowLoom knowledge source (bearer token, URL ending in /mcp). Reached through the knowledge scope
     * (`u:<serverId>`), never mounted into runs as a generic MCP server.
     */
    profile: z.literal("knowloom").optional(),
    /** Set on entries moved here from the legacy `knowledgeSources` list. */
    migratedFrom: z.literal("knowledgeSources").optional(),
  })
  .strict();

/** A credential FILE of a stdio MCP server: the host stores its content under the tenant root and sets `env` to that path at spawn. */
export const MCP_SECRET_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;
export const mcpSecretFileNameSchema = z.string().refine((name) => MCP_SECRET_FILE_NAME_PATTERN.test(name) && !/^\.+$/u.test(name), "invalid secret file name");
export const mcpSecretFileSchema = z.object({ name: mcpSecretFileNameSchema, env: mcpEnvNameSchema }).strict();

const mcpStdioServerSchema = z
  .object({
    ...mcpServerCommonShape,
    transport: z.literal("stdio"),
    command: z.string().trim().min(1).max(1_024).refine((v) => !/[\0\r\n]/u.test(v), "command must not contain control characters"),
    args: z.array(z.string().max(4_096).refine((v) => !v.includes("\0"))).max(64).default([]),
    cwd: z.string().trim().min(1).max(2_048).refine((v) => !/[\0\r\n]/u.test(v), "cwd must not contain control characters").optional(),
    env: z.record(mcpEnvNameSchema, z.string().max(4_096).refine((v) => !v.includes("\0"))).refine((obj) => Object.keys(obj).length <= 32, "too many MCP static env vars").optional(),
    secretEnvNames: z.array(mcpEnvNameSchema).max(8).refine((names) => new Set(names).size === names.length, "duplicate MCP secret env var").optional(),
    secretFiles: z.array(mcpSecretFileSchema).max(8).refine((files) => new Set(files.map((file) => file.name)).size === files.length && new Set(files.map((file) => file.env)).size === files.length, "duplicate MCP secret file").optional(),
    auth: z.object({ kind: z.literal("none") }).strict().default({ kind: "none" }),
  })
  .strict();

const mcpServerSchema = z
  .preprocess(
    (value) => (value !== null && typeof value === "object" && !Array.isArray(value) && (value as { transport?: unknown }).transport === undefined
      ? { ...(value as Record<string, unknown>), transport: "streamable-http" }
      : value),
    z.discriminatedUnion("transport", [mcpStreamableHttpServerSchema, mcpStdioServerSchema]),
  )
  .superRefine((server, context) => {
    if (server.trusted && server.readOnly) {
      context.addIssue({ code: "custom", message: "a trusted MCP server requires readOnly=false" });
    }
    if (server.transport === "stdio") {
      const secrets = new Set(server.secretEnvNames ?? []);
      for (const name of Object.keys(server.env ?? {})) {
        if (secrets.has(name)) context.addIssue({ code: "custom", message: `MCP env ${name} is both plain and secret` });
      }
      for (const file of server.secretFiles ?? []) {
        if (secrets.has(file.env) || (server.env ?? {})[file.env] !== undefined) context.addIssue({ code: "custom", message: `MCP env ${file.env} is both a file path and a plain or secret value` });
      }
      return;
    }
    const secrets = server.secretHeaderNames ?? [];
    if (secrets.length > 0 && server.auth.kind !== "bearer" && server.auth.kind !== "headers") {
      context.addIssue({ code: "custom", message: "secret headers need bearer or headers authentication" });
    }
    if (server.auth.kind === "headers" && secrets.length === 0) {
      context.addIssue({ code: "custom", message: "headers authentication needs at least one secret header name" });
    }
    const plain = new Set(Object.keys(server.headers ?? {}).map((name) => name.toLowerCase()));
    for (const name of secrets) {
      if (plain.has(name.toLowerCase())) context.addIssue({ code: "custom", message: `MCP header ${name} is both plain and secret` });
    }
    if (server.profile === "knowloom" && secrets.length > 0) context.addIssue({ code: "custom", message: "a knowloom MCP server takes no secret headers" });
    if (server.profile !== "knowloom") return;
    if (server.auth.kind !== "bearer") context.addIssue({ code: "custom", message: "a knowloom MCP server uses bearer authentication" });
    if (!server.readOnly) context.addIssue({ code: "custom", message: "a knowloom MCP server is read-only" });
    try {
      if (normalizeKnowledgeSourceUrl(server.url) !== server.url) throw new Error("not normalized");
    } catch (error) {
      context.addIssue({ code: "custom", message: `a knowloom MCP server URL must be a KnowLoom endpoint (${(error as Error).message})` });
    }
  });

/** Settings entry for a legacy knowledge source (`createdAt` is when the migration first saw it). */
function knowledgeSourceAsMcpServer(source: KnowledgeSourceSetting, createdAt: string): McpServerConfig {
  return {
    serverId: source.sourceId,
    label: source.label,
    url: source.url,
    transport: "streamable-http",
    auth: { kind: "bearer" },
    timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
    readOnly: true,
    trusted: false,
    profile: "knowloom",
    migratedFrom: "knowledgeSources",
    createdAt,
  };
}

/** The knowledge-source view of the `knowloom`-profile MCP servers. */
function knowledgeSourcesOf(servers: readonly McpServerConfig[]): KnowledgeSourceSetting[] {
  return servers
    .filter((server): server is Extract<McpServerConfig, { transport: "streamable-http" }> => server.transport === "streamable-http" && server.profile === "knowloom")
    .map((server) => ({ sourceId: server.serverId, label: server.label, url: server.url }));
}

const mcpServerListSchema = z
  .array(mcpServerSchema)
  .max(MAX_MCP_SERVERS + MAX_KNOWLEDGE_SOURCES)
  .default([])
  .refine(
    (items) => new Set(items.map((item) => item.serverId)).size === items.length,
    "MCP server ids must be unique",
  )
  .refine((items) => items.filter((item) => item.transport !== "streamable-http" || item.profile !== "knowloom").length <= MAX_MCP_SERVERS, "too many MCP servers")
  .refine((items) => items.filter((item) => item.transport === "streamable-http" && item.profile === "knowloom").length <= MAX_KNOWLEDGE_SOURCES, "too many knowledge sources");

export type McpHttpServerConfig = z.output<typeof mcpStreamableHttpServerSchema>;
export type McpStdioServerConfig = z.output<typeof mcpStdioServerSchema>;
export type McpHttpServerInput = Omit<z.input<typeof mcpStreamableHttpServerSchema>, "transport"> & {
  transport?: "streamable-http" | undefined;
};
export type McpStdioServerInput = z.input<typeof mcpStdioServerSchema>;

/** Validate and normalize one MCP server entry (URL rules, auth, timeout) without touching settings. Throws ZodError. */
export function parseMcpServerConfig(input: unknown): McpServerConfig { return mcpServerSchema.parse(input); }
export type McpServerConfig = McpHttpServerConfig | McpStdioServerConfig;
export type McpServerInput = McpServerConfig | McpHttpServerInput | McpStdioServerInput;

export const MAX_SKILL_ROOTS = 16;
/** Hosts a Skill link (git, archive, raw SKILL.md) may point at; operator-configured, platform scope. */
export const DEFAULT_SKILL_SOURCE_HOSTS: readonly string[] = ["github.com", "gitlab.com", "code.alibaba-inc.com", "gitlab.alibaba-inc.com", "gitlab-sp.alibaba-inc.com"];
export const MAX_SKILL_SOURCE_HOSTS = 32;
const skillSourceHostSchema = z.string().max(253).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u, "skill source hosts are lowercase hostnames");
const skillSourceHostsSchema = z.array(skillSourceHostSchema).max(MAX_SKILL_SOURCE_HOSTS)
  .refine((items) => new Set(items).size === items.length, "skill source hosts must be unique");

/** Hosts the Agent's shell may clone from / push to (R12); same shape and validation as the Skill source hosts. */
export const DEFAULT_GIT_HOSTS: readonly string[] = ["github.com", "gitlab.com", "code.alibaba-inc.com", "gitlab.alibaba-inc.com", "gitlab-sp.alibaba-inc.com"];
export const MAX_GIT_HOSTS = 32;
const gitHostsSchema = z.array(skillSourceHostSchema).max(MAX_GIT_HOSTS)
  .refine((items) => new Set(items).size === items.length, "git hosts must be unique");
/** Repository checkouts under each Agent home's `projects/` are pruned by age and total size (R12). */
export const DEFAULT_REPO_CACHE = { maxBytes: 20 * 1024 ** 3, maxAgeDays: 30 } as const;
const repoCacheSchema = z.object({
  maxBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  maxAgeDays: z.number().int().min(0).max(36_500),
}).strict();
export type RepoCacheSetting = z.output<typeof repoCacheSchema>;

const skillRootSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/u),
    label: z.string().trim().min(1).max(60),
    path: z.string().min(1).max(1_024),
  })
  .strict();

export type SkillRootSetting = z.output<typeof skillRootSchema>;

export type KnowledgeSourceSetting = z.output<typeof knowledgeSourceSchema>;

const agentCallLimitsSchema = z
  .object({
    maxChildrenPerTask: z.number().int().min(1).max(12).default(12),
    maxDepth: z.number().int().min(1).max(4).default(4),
  })
  .strict();

/** R2: a DingTalk staff identity on a trusted connection becomes an account on first contact; the cap counts auto-created accounts per corporation. */
const isolationSchema = z
  .object({
    mode: z.enum(["shared_host", "dedicated_executors"]).default("shared_host"),
    localExecution: z.enum(["allowed", "disabled"]).default("allowed"),
  })
  .strict();

const dingtalkAutoProvisionSchema = z
  .object({
    enabled: z.boolean().default(true),
    maxAccountsPerCorp: z.number().int().min(1).max(1_000_000).nullable().default(null),
  })
  .strict();

export type DingTalkAutoProvisionSetting = z.output<typeof dingtalkAutoProvisionSchema>;

export type AgentCallLimitsSetting = z.output<typeof agentCallLimitsSchema>;

const longReplySchema = z
  .object({
    groupChars: z.number().int().min(500).max(10_000).optional(),
    directChars: z.number().int().min(500).max(10_000).optional(),
  })
  .strict();

const openArtifactsSchema = z
  .object({
    enabled: z.boolean().default(true),
  })
  .strict();

const settingsSchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    knowloomMcpUrl: z
      .string()
      .trim()
      .max(2_000)
      .default(DEFAULT_KNOWLOOM_MCP_URL),
    codingBriefTimeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(300_000)
      .default(DEFAULT_CODING_BRIEF_TIMEOUT_MS),
    codingBriefSettlementMarginMs: z
      .number()
      .int()
      .min(0)
      .max(60_000)
      .default(DEFAULT_CODING_BRIEF_SETTLEMENT_MARGIN_MS),
    maxConcurrentInbox: z
      .number()
      .int()
      .min(1)
      .max(MAX_CONCURRENT_INBOX)
      .default(DEFAULT_MAX_CONCURRENT_INBOX),
    webAccessEnabled: z.boolean().default(true),
    workspaceWriteWithoutSandbox: z.boolean().default(false),
    /**
     * Legacy key. Read forever, but migrated into `mcpServers` (profile `knowloom`) as soon as it is read, and never
     * written back. In a read result it is the derived view of the `knowloom`-profile servers.
     */
    knowledgeSources: z
      .array(knowledgeSourceSchema)
      .max(MAX_KNOWLEDGE_SOURCES)
      .default([])
      .refine(
        (items) => new Set(items.map((item) => item.sourceId)).size === items.length,
        "knowledge source ids must be unique",
      ),
    /** Generic remote MCP servers (streamable HTTP); tokens live in the CredentialStore (`mcp:<serverId>`), never here. */
    mcpServers: mcpServerListSchema,
    /**
     * Shared Skill source roots offered to every Agent in this settings scope (as `cfg-<id>`). Account workers
     * permit only their own projects tree; platform settings permit external roots. Revalidated on every use.
     */
    skillRoots: z
      .array(skillRootSchema)
      .max(MAX_SKILL_ROOTS)
      .default([])
      .refine((items) => new Set(items.map((item) => item.id)).size === items.length, "skill root ids must be unique")
      .refine((items) => new Set(items.map((item) => item.path)).size === items.length, "skill root paths must be unique"),
    /** Platform whitelist of hosts Skill links may use (git, archive, raw SKILL.md, redirects). Workers receive the platform value. */
    skillSourceHosts: skillSourceHostsSchema.default([...DEFAULT_SKILL_SOURCE_HOSTS]),
    /** Platform whitelist of git hosts a run's shell may clone from or push to; local paths and `file://` are always allowed. Workers receive the platform value. */
    gitHosts: gitHostsSchema.default([...DEFAULT_GIT_HOSTS]),
    /** Repository checkout cache limits under each Agent home's `projects/` (LRU by last access). */
    repoCache: repoCacheSchema.default({ ...DEFAULT_REPO_CACHE }),
    /**
     * Operator isolation (R7, D5). `shared_host`: every admitted sender runs on this host. `dedicated_executors`: the multi-user
     * deployment shape; DingTalk private tasks are admitted only while every technical gate holds (see channel-admission.ts).
     * `localExecution: disabled` forbids every model-controlled write or command in processes under the administrator's OS
     * account. Mode is read on every decision; localExecution is read once at process start.
     */
    isolation: isolationSchema.default({ mode: "shared_host", localExecution: "allowed" }),
    /** Global agent_call limits (per task); a team policy can only tighten them. Hard ceilings live in agent-call-limits.ts. */
    agentCallLimits: agentCallLimitsSchema.default({ maxChildrenPerTask: 12, maxDepth: 4 }),
    dingtalkAutoProvision: dingtalkAutoProvisionSchema.default({ enabled: true, maxAccountsPerCorp: null }),
    /** Account ids that may use the platform-scope operator tools (`voxloom_operator`) in chat and over MCP. Platform root only; replaced as a whole. */
    operatorAccounts: z.array(z.string().min(1).max(128)).max(64).default([])
      .refine((items) => new Set(items).size === items.length, "operator accounts must be unique"),
    /** Long-reply card folding thresholds (chars) before collapsing into an unslop summary + full report link. */
    longReply: longReplySchema.optional(),
    /** The bundled Open Artifacts skill (default on). `VOXLOOM_OPEN_ARTIFACTS=0/1` overrides this per process. */
    openArtifacts: openArtifactsSchema.default({ enabled: true }),
  })
  .strict();

export type VoxLoomSettings = z.output<typeof settingsSchema>;

function settingsPath(paths: VoxLoomPaths): string {
  return join(paths.root, "settings.json");
}

function requireLoopbackHttpUrl(value: string): string {
  const normalized = value.trim();
  if (normalized === "") return "";
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error("KnowLoom MCP endpoint must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("KnowLoom MCP endpoint must use http or https");
  }
  return normalized;
}

/**
 * Fold legacy `knowledgeSources` into `mcpServers` and derive the `knowledgeSources` view. An id that already names an
 * MCP server wins over the legacy entry.
 */
function migrateKnowledgeSources(settings: VoxLoomSettings, createdAt: () => string): VoxLoomSettings {
  const known = new Set(settings.mcpServers.map((server) => server.serverId));
  const stamp = settings.knowledgeSources.length === 0 ? "" : createdAt();
  const migrated = settings.knowledgeSources
    .filter((source) => !known.has(source.sourceId))
    .map((source) => knowledgeSourceAsMcpServer(source, stamp));
  const mcpServers = [...settings.mcpServers, ...migrated];
  return { ...settings, mcpServers, knowledgeSources: knowledgeSourcesOf(mcpServers) };
}

/**
 * Keys removed by earlier slices, tolerated in existing files and dropped on the next write. R1: `personalRunEventStreaming`
 * (always on). R7: `channelTaskAccess` / `channelTaskUsers` (the account's task-permission row is the only source; the user list is
 * migrated into rows by {@link migrateLegacyChannelTaskUsers}) and the top-level `localExecution`, which moves under `isolation`.
 * A legacy `bound_users` becomes `isolation.mode = dedicated_executors`, so its technical gates are not silently lost.
 */
function foldLegacyKeys(payload: Record<string, unknown>): void {
  delete payload.personalRunEventStreaming;
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  const isolation = isObject(payload.isolation) ? { ...payload.isolation } : {};
  if (payload.localExecution !== undefined && isolation.localExecution === undefined) isolation.localExecution = payload.localExecution;
  if (payload.channelTaskAccess === "bound_users" && isolation.mode === undefined) isolation.mode = "dedicated_executors";
  if (Object.keys(isolation).length > 0) payload.isolation = isolation;
  delete payload.localExecution;
  delete payload.channelTaskAccess;
  delete payload.channelTaskUsers;
}

/** The pre-R7 `channelTaskUsers` ids still present in settings.json (empty once a write has dropped the key). */
export function readLegacyChannelTaskUsers(paths: VoxLoomPaths): string[] {
  const path = settingsPath(paths);
  if (!existsSync(path)) return [];
  try {
    const payload = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const users = payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>).channelTaskUsers : undefined;
    return Array.isArray(users) ? [...new Set(users.filter((id): id is string => typeof id === "string").map((id) => id.toLowerCase()))] : [];
  } catch { return []; }
}

/**
 * R7: fold the legacy `channelTaskUsers` list into the account store. Every listed account that has no task-permission row gets an
 * enabled one; an existing row (either value) is never touched. Then the key is dropped by rewriting settings.json. Idempotent:
 * with the key gone it reads nothing. Returns the number of rows created.
 */
export function migrateLegacyChannelTaskUsers(paths: VoxLoomPaths, accounts: {
  getUser(userId: string): unknown | null;
  channelTaskPermission(userId: string): boolean | null;
  setChannelTaskPermission(userId: string, enabled: boolean): void;
}): number {
  const legacy = readLegacyChannelTaskUsers(paths);
  if (legacy.length === 0) return 0;
  let created = 0;
  for (const userId of legacy) {
    try {
      if (accounts.getUser(userId) === null || accounts.channelTaskPermission(userId) !== null) continue;
      accounts.setChannelTaskPermission(userId, true);
      created += 1;
    } catch { /* an unknown or malformed id cannot hold a row */ }
  }
  writeSettings(paths, {});
  return created;
}

export function readSettings(paths: VoxLoomPaths): VoxLoomSettings {
  const path = settingsPath(paths);
  if (!existsSync(path)) return settingsSchema.parse({});
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("VoxLoom settings file is invalid JSON");
  }
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) foldLegacyKeys(payload as Record<string, unknown>);
  const parsed = settingsSchema.safeParse(payload);
  if (!parsed.success) throw new Error("VoxLoom settings file is invalid");
  // Legacy entries have no creation time; the settings file's own is the best stand-in and is stable across reads.
  return migrateKnowledgeSources(parsed.data, () => statSync(path).mtime.toISOString());
}

export function writeSettings(
  paths: VoxLoomPaths,
  patch: {
    knowloomMcpUrl?: string | undefined;
    codingBriefTimeoutMs?: number | undefined;
    codingBriefSettlementMarginMs?: number | undefined;
    maxConcurrentInbox?: number | undefined;
    webAccessEnabled?: boolean | undefined;
    workspaceWriteWithoutSandbox?: boolean | undefined;
    knowledgeSources?: KnowledgeSourceSetting[] | undefined;
    mcpServers?: McpServerInput[] | undefined;
    /** Partial: only the named field changes. */
    isolation?: { mode?: "shared_host" | "dedicated_executors" | undefined; localExecution?: "allowed" | "disabled" | undefined } | undefined;
    skillRoots?: SkillRootSetting[] | undefined;
    skillSourceHosts?: string[] | undefined;
    gitHosts?: string[] | undefined;
    /** Partial: only the named field changes. */
    repoCache?: { maxBytes?: number | undefined; maxAgeDays?: number | undefined } | undefined;
    /** Partial: only the named limit changes. */
    agentCallLimits?: { maxChildrenPerTask?: number | undefined; maxDepth?: number | undefined } | undefined;
    /** Partial: only the named field changes; `maxAccountsPerCorp: null` removes the cap. */
    dingtalkAutoProvision?: { enabled?: boolean | undefined; maxAccountsPerCorp?: number | null | undefined } | undefined;
    /** Replaces the whole list. */
    operatorAccounts?: string[] | undefined;
    /** Partial: only the named long-reply threshold changes. */
    longReply?: { groupChars?: number | undefined; directChars?: number | undefined } | undefined;
    /** Partial: only the named field changes. */
    openArtifacts?: { enabled?: boolean | undefined } | undefined;
  },
  options: SkillRootValidationOptions = {},
): VoxLoomSettings {
  const current = readSettings(paths);
  const next: VoxLoomSettings = { ...current };
  if (patch.knowloomMcpUrl !== undefined) {
    next.knowloomMcpUrl = requireLoopbackHttpUrl(patch.knowloomMcpUrl);
  }
  if (patch.codingBriefTimeoutMs !== undefined) {
    next.codingBriefTimeoutMs = patch.codingBriefTimeoutMs;
  }
  if (patch.codingBriefSettlementMarginMs !== undefined) {
    next.codingBriefSettlementMarginMs = patch.codingBriefSettlementMarginMs;
  }
  if (patch.maxConcurrentInbox !== undefined) {
    next.maxConcurrentInbox = patch.maxConcurrentInbox;
  }
  if (patch.webAccessEnabled !== undefined) {
    next.webAccessEnabled = patch.webAccessEnabled;
  }
  if (patch.workspaceWriteWithoutSandbox !== undefined) {
    next.workspaceWriteWithoutSandbox = patch.workspaceWriteWithoutSandbox;
  }
  if (patch.knowledgeSources !== undefined) {
    // Legacy patch: replaces the set of knowloom-profile servers; every other MCP server is untouched.
    const sources = z
      .array(knowledgeSourceSchema)
      .max(MAX_KNOWLEDGE_SOURCES)
      .refine((items) => new Set(items.map((item) => item.sourceId)).size === items.length, "knowledge source ids must be unique")
      .parse(patch.knowledgeSources);
    const existing = new Map(
      next.mcpServers
        .filter((server): server is Extract<McpServerConfig, { transport: "streamable-http" }> => server.transport === "streamable-http" && server.profile === "knowloom")
        .map((server) => [server.serverId, server]),
    );
    const createdAt = new Date().toISOString();
    next.mcpServers = [
      ...next.mcpServers.filter((server) => server.transport !== "streamable-http" || server.profile !== "knowloom"),
      ...sources.map((source) => {
        const previous = existing.get(source.sourceId);
        return previous === undefined
          ? knowledgeSourceAsMcpServer(source, createdAt)
          : { ...previous, label: source.label, url: source.url };
      }),
    ];
  }
  if (patch.mcpServers !== undefined) {
    // Parsed here so defaults and URL normalization apply before the whole document is validated.
    next.mcpServers = mcpServerListSchema.parse(patch.mcpServers);
  }
  if (patch.isolation !== undefined) {
    next.isolation = isolationSchema.parse({
      ...current.isolation,
      ...Object.fromEntries(Object.entries(patch.isolation).filter(([, value]) => value !== undefined)),
    });
  }
  if (patch.agentCallLimits !== undefined) {
    next.agentCallLimits = {
      ...current.agentCallLimits,
      ...Object.fromEntries(Object.entries(patch.agentCallLimits).filter(([, value]) => value !== undefined)),
    };
  }
  if (patch.dingtalkAutoProvision !== undefined) {
    next.dingtalkAutoProvision = dingtalkAutoProvisionSchema.parse({
      ...current.dingtalkAutoProvision,
      ...Object.fromEntries(Object.entries(patch.dingtalkAutoProvision).filter(([, value]) => value !== undefined)),
    });
  }
  if (patch.operatorAccounts !== undefined) {
    next.operatorAccounts = z.array(z.string().min(1).max(128)).max(64).parse(patch.operatorAccounts);
  }
  if (patch.skillRoots !== undefined) {
    // Replaces the whole list. Throws SkillRootError (code + row index) before anything is written.
    const roots = z.array(skillRootSchema).max(MAX_SKILL_ROOTS).parse(patch.skillRoots);
    assertSkillRoots(paths.root, roots, options);
    next.skillRoots = roots;
  }
  if (patch.skillSourceHosts !== undefined) {
    next.skillSourceHosts = skillSourceHostsSchema.parse(patch.skillSourceHosts.map((host) => host.trim().toLowerCase()));
  }
  if (patch.gitHosts !== undefined) {
    next.gitHosts = gitHostsSchema.parse(patch.gitHosts.map((host) => host.trim().toLowerCase()));
  }
  if (patch.repoCache !== undefined) {
    next.repoCache = repoCacheSchema.parse({
      ...current.repoCache,
      ...Object.fromEntries(Object.entries(patch.repoCache).filter(([, value]) => value !== undefined)),
    });
  }
  if (patch.longReply !== undefined) {
    next.longReply = longReplySchema.parse({
      ...current.longReply,
      ...Object.fromEntries(Object.entries(patch.longReply).filter(([, value]) => value !== undefined)),
    });
  }
  if (patch.openArtifacts !== undefined) {
    next.openArtifacts = openArtifactsSchema.parse({
      ...current.openArtifacts,
      ...Object.fromEntries(Object.entries(patch.openArtifacts).filter(([, value]) => value !== undefined)),
    });
  }
  next.knowledgeSources = knowledgeSourcesOf(next.mcpServers);
  const validated = settingsSchema.parse(next);
  const path = settingsPath(paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID().replaceAll("-", "")}.tmp`;
  // The legacy key is dropped: `mcpServers` holds the knowledge sources from now on.
  writeFileSync(temporary, `${JSON.stringify({ ...validated, knowledgeSources: undefined }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  return validated;
}
