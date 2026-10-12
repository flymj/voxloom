import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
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
export const MAX_CHANNEL_TASK_USERS = 100;

export const KNOWLEDGE_SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const MAX_KNOWLEDGE_SOURCES = 32;

/**
 * Normalize a user KB source MCP URL. http is only for loopback hosts; every
 * other host must use https. No credentials, query or hash; the path must end
 * with /mcp (normalized to /mcp/).
 */
export function normalizeKnowledgeSourceUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("knowledge source URL must be a valid URL");
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (url.protocol === "http:") {
    if (!loopback) throw new Error("knowledge source URL must use https unless it is loopback");
  } else if (url.protocol !== "https:") {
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
    url: z.string().max(2_000).transform((value, context) => {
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
export const MAX_MCP_SERVERS = 32;
export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const MAX_MCP_HEADERS = 16;
const MAX_MCP_TOOL_PATTERNS = 64;
const FORBIDDEN_MCP_HEADERS = new Set([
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
 * Normalize a generic MCP server (or auth) URL. https only, except loopback hosts which may use http;
 * no credentials, query or fragment. The path is kept as given.
 */
export function normalizeMcpServerUrl(value: string, what = "MCP server URL"): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${what} must be a valid URL`);
  }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (url.protocol === "http:") {
    if (!loopback) throw new Error(`${what} must use https unless it is loopback`);
  } else if (url.protocol !== "https:") {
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

const mcpAuthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("bearer") }).strict(),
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

const mcpServerSchema = z
  .object({
    serverId: z.string().regex(MCP_SERVER_ID_PATTERN),
    label: z.string().trim().min(1).max(200),
    url: mcpUrlSchema("MCP server URL"),
    transport: z.literal("streamable-http").default("streamable-http"),
    auth: mcpAuthSchema.default({ kind: "none" }),
    headers: mcpHeadersSchema.optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).default(DEFAULT_MCP_TIMEOUT_MS),
    readOnly: z.boolean().default(true),
    tools: z
      .object({
        allow: mcpToolPatternsSchema.optional(),
        deny: mcpToolPatternsSchema.optional(),
        confirm: mcpToolPatternsSchema.optional(),
      })
      .strict()
      .optional(),
    createdAt: z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), "createdAt must be a timestamp"),
  })
  .strict();

export type McpServerConfig = z.output<typeof mcpServerSchema>;
export type McpServerInput = z.input<typeof mcpServerSchema>;

export const MAX_SKILL_ROOTS = 16;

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
    maxChildrenPerTask: z.number().int().min(1).max(12).default(6),
    maxDepth: z.number().int().min(1).max(4).default(2),
  })
  .strict();

export type AgentCallLimitsSetting = z.output<typeof agentCallLimitsSchema>;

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
    webAccessEnabled: z.boolean().default(false),
    workspaceWriteWithoutSandbox: z.boolean().default(false),
    personalRunEventStreaming: z.boolean().default(true),
    knowledgeSources: z
      .array(knowledgeSourceSchema)
      .max(MAX_KNOWLEDGE_SOURCES)
      .default([])
      .refine(
        (items) => new Set(items.map((item) => item.sourceId)).size === items.length,
        "knowledge source ids must be unique",
      ),
    /** Generic remote MCP servers (streamable HTTP); tokens live in the CredentialStore (`mcp:<serverId>`), never here. */
    mcpServers: z
      .array(mcpServerSchema)
      .max(MAX_MCP_SERVERS)
      .default([])
      .refine(
        (items) => new Set(items.map((item) => item.serverId)).size === items.length,
        "MCP server ids must be unique",
      ),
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
    /**
     * Admission policy of channel (DingTalk) private tasks: the account user ids allowed to start tasks from a chat.
     * Empty means channel tasks are closed. Lowercase UUIDs.
     */
    channelTaskUsers: z
      .array(z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u))
      .max(MAX_CHANNEL_TASK_USERS)
      .default([])
      .refine((items) => new Set(items).size === items.length, "channel task users must be unique"),
    /**
     * Multi-user mode: `disabled` forbids every model-controlled write or command in processes running under
     * the administrator's OS account (read-only conversation runs and no coding executors). Read once at start.
     */
    localExecution: z.enum(["allowed", "disabled"]).default("allowed"),
    /**
     * Who may start channel private tasks: `allowlist` (default) uses `channelTaskUsers`; `bound_users` admits any bound,
     * enabled user but only while every multi-user gate holds (see channel-admission.ts). Read on every decision.
     */
    channelTaskAccess: z.enum(["allowlist", "bound_users"]).default("allowlist"),
    /** Global agent_call limits (per task); a team policy can only tighten them. Hard ceilings live in agent-call-limits.ts. */
    agentCallLimits: agentCallLimitsSchema.default({ maxChildrenPerTask: 6, maxDepth: 2 }),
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

export function readSettings(paths: VoxLoomPaths): VoxLoomSettings {
  const path = settingsPath(paths);
  if (!existsSync(path)) return settingsSchema.parse({});
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("VoxLoom settings file is invalid JSON");
  }
  const parsed = settingsSchema.safeParse(payload);
  if (!parsed.success) throw new Error("VoxLoom settings file is invalid");
  return parsed.data;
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
    personalRunEventStreaming?: boolean | undefined;
    knowledgeSources?: KnowledgeSourceSetting[] | undefined;
    mcpServers?: McpServerInput[] | undefined;
    channelTaskUsers?: string[] | undefined;
    localExecution?: "allowed" | "disabled" | undefined;
    channelTaskAccess?: "allowlist" | "bound_users" | undefined;
    skillRoots?: SkillRootSetting[] | undefined;
    /** Partial: only the named limit changes. */
    agentCallLimits?: { maxChildrenPerTask?: number | undefined; maxDepth?: number | undefined } | undefined;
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
  if (patch.personalRunEventStreaming !== undefined) {
    next.personalRunEventStreaming = patch.personalRunEventStreaming;
  }
  if (patch.knowledgeSources !== undefined) {
    next.knowledgeSources = patch.knowledgeSources;
  }
  if (patch.mcpServers !== undefined) {
    // Parsed here so defaults and URL normalization apply before the whole document is validated.
    next.mcpServers = z.array(mcpServerSchema).max(MAX_MCP_SERVERS).parse(patch.mcpServers);
  }
  if (patch.channelTaskUsers !== undefined) {
    next.channelTaskUsers = patch.channelTaskUsers;
  }
  if (patch.localExecution !== undefined) {
    next.localExecution = patch.localExecution;
  }
  if (patch.channelTaskAccess !== undefined) {
    next.channelTaskAccess = patch.channelTaskAccess;
  }
  if (patch.agentCallLimits !== undefined) {
    next.agentCallLimits = {
      ...current.agentCallLimits,
      ...Object.fromEntries(Object.entries(patch.agentCallLimits).filter(([, value]) => value !== undefined)),
    };
  }
  if (patch.skillRoots !== undefined) {
    // Replaces the whole list. Throws SkillRootError (code + row index) before anything is written.
    const roots = z.array(skillRootSchema).max(MAX_SKILL_ROOTS).parse(patch.skillRoots);
    assertSkillRoots(paths.root, roots, options);
    next.skillRoots = roots;
  }
  const validated = settingsSchema.parse(next);
  const path = settingsPath(paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID().replaceAll("-", "")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
  return validated;
}
