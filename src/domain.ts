import type { InstallationRunPolicy } from "./conversations/run-policy.ts";
import { z } from "zod";
import { isEngineId, isPublicKey } from "./groups/identity.ts";
import { normalizeRelayCertPin, normalizeRelayUrl } from "./p2p/crypto.ts";
import { parseP2pA2aUrl } from "./p2p/a2a-card.ts";
import { BUILTIN_AGENT_INSTRUCTIONS } from "./agent-instructions.ts";
import { parseKbRef } from "./knowledge/kb-ref.ts";
import { AGENT_CALL_LIMITS } from "./accounts/personal-tools/agent-call-limits.ts";
import { AgentWorkspaceError, normalizeAgentWorkspaceDirectories } from "./workspaces/agent-workspace-directories.ts";
import { MCP_SERVER_ID_PATTERN } from "./config/settings.ts";
import type { InstallationWebAccess } from "./web/resolve-web-access.ts";

/**
 * How a conversation installation treats requests. `conversation` and `private_task` decide where an open sender's message
 * goes; `answer_only` (QA-lane design S2, 2026-10-23) answers every sender on the shared read route: no task, no account,
 * no login link, read tools only, web off unless the installation turns it on. 「仅问答」 is a property of the conversation,
 * not of the Agent: the same Agent may code in one group and only answer in another.
 */
export type InstallationTaskMode = "conversation" | "private_task" | "answer_only";
export const INSTALLATION_TASK_MODES = ["conversation", "private_task", "answer_only"] as const;
export function isInstallationTaskMode(value: unknown): value is InstallationTaskMode {
  return value === "conversation" || value === "private_task" || value === "answer_only";
}

export const idSchema = z.string().uuid();
export const providerSchema = z.enum(["dingtalk", "feishu", "workbench", "pzone", "chat", "board"]);

export { BUILTIN_AGENT_INSTRUCTIONS } from "./agent-instructions.ts";

export const thinkingEffortSchema = z.enum(["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const optionalAgentLimitSchema = z.number().int().positive().nullable().default(null);
export const agentLimitsSchema = z
  .object({
    maxConcurrentTasks: optionalAgentLimitSchema,
    maxChildAgentsPerTask: optionalAgentLimitSchema,
    maxTaskRuntimeSeconds: optionalAgentLimitSchema,
    maxChildRuntimeSeconds: optionalAgentLimitSchema,
    maxToolCallsPerTask: optionalAgentLimitSchema,
  })
  .strict()
  .default({
    maxConcurrentTasks: null,
    maxChildAgentsPerTask: null,
    maxTaskRuntimeSeconds: null,
    maxChildRuntimeSeconds: null,
    maxToolCallsPerTask: null,
  });

export const dreamTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "dream time must be HH:mm");
export const dreamTimeOverrideSchema = dreamTimeSchema
  .or(z.literal("none"))
  .nullable();

// Legacy values (names, paths) stay accepted for compatibility with stored Agents;
// the run-scope authority already ignores anything that is not a catalog kb_id or
// a source ref. Only source-prefixed values must be well-formed refs.
const knowloomKbIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => !/^[pus]:/u.test(value) || parseKbRef(value) !== null, {
    message: "Source-prefixed KnowLoom refs must be p:<knowledgeId>/<kbId>, u:<sourceId>/<kbId> or s:<shareId>/<kbId>",
  });
export const knowloomKbsSchema = z
  .array(knowloomKbIdSchema)
  .max(16)
  .refine((items) => new Set(items).size === items.length, {
    message: "KnowLoom knowledge bases must be unique",
  });

function resolveKnowloomKbs(input: {
  knowloomKbs?: string[] | undefined;
  knowloomKb?: string | null | undefined;
}): string[] {
  if (input.knowloomKbs !== undefined) return [...input.knowloomKbs];
  const single = input.knowloomKb?.trim() || "";
  return single === "" ? [] : [single];
}

export function boundKnowloomKbs(agent: {
  knowloomKbs?: readonly string[] | null;
  knowloomKb?: string | null;
}): string[] {
  if (Array.isArray(agent.knowloomKbs) && agent.knowloomKbs.length > 0) {
    return [...agent.knowloomKbs];
  }
  const single = agent.knowloomKb?.trim() || "";
  return single === "" ? [] : [single];
}

// R11: the Agent no longer has capability packs or a coding execution mode. Stored JSON and old clients may still
// carry the keys; they are ignored (dropped) on read.
export const LEGACY_AGENT_KEYS = ["capabilityPacks", "codingExecutionMode"] as const;

export function stripLegacyAgentKeys(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = { ...(value as Record<string, unknown>) };
  for (const key of LEGACY_AGENT_KEYS) delete record[key];
  return record;
}

function foldKnowloomInput(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const record = stripLegacyAgentKeys(value) as Record<string, unknown>;
  if (record.knowloomKbs === undefined) {
    record.knowloomKbs = resolveKnowloomKbs({
      knowloomKb: typeof record.knowloomKb === "string" || record.knowloomKb === null
        ? record.knowloomKb as string | null
        : undefined,
    });
  }
  delete record.knowloomKb;
  return record;
}

export const pzoneAccessSchema = z.enum(["off", "registered", "public"]);
export type PzoneAccess = z.infer<typeof pzoneAccessSchema>;

export const agentKindSchema = z.enum(["local", "qca", "a2a"]);
const QCA_AGENT_ID_PATTERN = /^agent_[A-Za-z0-9_-]{1,120}$/;
const QCA_ENVIRONMENT_ID_PATTERN = /^env_[A-Za-z0-9_-]{1,120}$/;

export interface AgentSkillRef {
  name: string;
  digest: string;
}

export const agentSkillRefSchema = z
  .object({
    name: z.string().regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "Skill name must be canonical lowercase kebab-case",
    ).max(128),
    digest: z.string().regex(/^[0-9a-f]{64}$/, "Skill digest must be a lowercase SHA-256 digest"),
  })
  .strict();

export const agentSkillsSchema = z
  .array(agentSkillRefSchema)
  .max(64)
  .refine((items) => new Set(items.map((item) => item.name)).size === items.length, {
    message: "Agent Skill names must be unique",
  })
  .default([]);

/** Plain public copy, independent of the Agent's private execution instructions. */
const isPlainProfileText = (value: string, paragraphs: boolean): boolean =>
  !(paragraphs ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u : /[\u0000-\u001f\u007f-\u009f]/u).test(value)
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
    && !/<(?:\/?[a-z]|!|\?)[^>]*>/iu.test(value);
const PLAIN_PROFILE_MESSAGE = "Service profile must contain plain text without controls, malformed Unicode or HTML";
const serviceProfileText = (max: number, paragraphs = false) => z.string().max(max).refine(
  value => isPlainProfileText(value, paragraphs), PLAIN_PROFILE_MESSAGE,
);
export const MAX_PROFILE_STRENGTHS = 8;
export const MAX_PROFILE_EXAMPLES = 3;
/** Short tags, trimmed and de-duplicated case-insensitively (first spelling wins). */
const profileStrengths = z.array(z.string().trim().min(1).max(40).refine(value => isPlainProfileText(value, false), PLAIN_PROFILE_MESSAGE))
  .max(MAX_PROFILE_STRENGTHS).transform(items => {
    const seen = new Set<string>();
    return items.filter(item => { const key = item.toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; });
  });
export const AGENT_CARD_FACTS = ["full", "profile"] as const;
// The peer-card fields are optional: profiles stored before they existed parse unchanged and keep their exact stored JSON.
export const agentServiceProfileSchema = z.object({
  portrait: z.enum(["engineering", "project", "research", "panda", "fox", "cat", "robot"]),
  specialty: serviceProfileText(60),
  tagline: serviceProfileText(100),
  intro: serviceProfileText(600, true),
  example: serviceProfileText(250),
  strengths: profileStrengths.optional(),
  whenToCall: serviceProfileText(300, true).optional(),
  notFor: serviceProfileText(300, true).optional(),
  examples: z.array(serviceProfileText(250)).max(MAX_PROFILE_EXAMPLES).optional(),
  /** What other accounts see of the derived facts (skills, knowledge, tools): absent means "full". */
  cardFacts: z.enum(AGENT_CARD_FACTS).optional(),
}).strict();
export type AgentServiceProfile = z.infer<typeof agentServiceProfileSchema>;
export const DEFAULT_AGENT_SERVICE_PROFILE: AgentServiceProfile = {
  portrait: "engineering", specialty: "", tagline: "", intro: "", example: "",
};

export const agentWorkspaceAccessSchema = z.enum(["read_write", "read_only"]);
export type AgentWorkspaceAccess = z.infer<typeof agentWorkspaceAccessSchema>;

export const agentWorkspaceDirectorySchema = z.object({
  kind: z.enum(["home", "path"]).default("path"),
  // "" for kind=home (resolved from the data root); absolute path for kind=path.
  path: z.string().trim().max(1024).default(""),
  access: agentWorkspaceAccessSchema.default("read_write"),
  isDefault: z.boolean().default(false),
}).strict();
export type AgentWorkspaceDirectory = z.infer<typeof agentWorkspaceDirectorySchema>;

export const DEFAULT_AGENT_WORKSPACE_DIRECTORIES: AgentWorkspaceDirectory[] =
  [{ kind: "home", path: "", access: "read_write", isDefault: true }];

export const agentWorkspaceDirectoriesSchema = z.array(agentWorkspaceDirectorySchema)
  .max(16).default([]).transform((list, ctx): AgentWorkspaceDirectory[] => {
    try {
      return normalizeAgentWorkspaceDirectories(list);
    } catch (error) {
      if (!(error instanceof AgentWorkspaceError)) throw error;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error.message });
      return z.NEVER;
    }
  });

export const MAX_AGENT_MCP_SERVERS = 16;
export const agentMcpServersSchema = z
  .array(z.string().regex(MCP_SERVER_ID_PATTERN))
  .max(MAX_AGENT_MCP_SERVERS)
  .refine((items) => new Set(items).size === items.length, { message: "MCP servers must be unique" })
  .default([]);

export const agentCreateObjectSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120),
    serviceProfile: agentServiceProfileSchema.default(DEFAULT_AGENT_SERVICE_PROFILE),
    pzoneAccess: pzoneAccessSchema.default("off"),
    instructions: z.string().trim().min(1).max(64_000).default(BUILTIN_AGENT_INSTRUCTIONS),
    modelId: z.string().trim().min(1).max(200),
    // Group memory M5 cost control: observer and Dream prefer this model and
    // fall back to modelId when it is null. Carried by agent_revisions.
    memoryModelId: z.string().trim().min(1).max(200).nullable().default(null),
    backupModelId: z.string().trim().min(1).max(200).nullable().default(null),
    thinkingEffort: thinkingEffortSchema.nullable().default(null),
    limits: agentLimitsSchema,
    continuousTask: z.object({ enabled: z.boolean().default(false) }).strict().default({ enabled: false }),
    // Query-time KnowLoom retrieval: every conversation bound to this Agent
    // searches the same set of KBs.
    knowloomKbs: knowloomKbsSchema.default([]),
    // Disclosure is per-Agent. Source citations and exact path literals from
    // authorized knowledge are independent capabilities.
    discloseKnowledgeSources: z.boolean().default(false),
    discloseCodePaths: z.boolean().default(false),
    dreamTime: dreamTimeSchema.nullable().default(null),
    kind: agentKindSchema.default("local"),
    qcaAgentId: z.string().trim().max(200).default(""),
    qcaEnvironmentId: z.string().trim().max(200).default(""),
    // External A2A Agent: Agent Card URL, auth mode, optional TLS pin, private LAN opt-in, and informational remote skill ids.
    a2aCardUrl: z.string().trim().max(2048).default(""),
    a2aAuth: z.enum(["none", "bearer"]).default("none"),
    a2aSkills: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
    a2aCertPin: z.string().trim().toLowerCase().refine(v => v === "" || /^[0-9a-f]{64}$/u.test(v), "a2aCertPin must be a 64-character lowercase SHA-256 hex digest").default(""),
    a2aAllowPrivate: z.boolean().default(false),
    a2aPeerPublicKey: z.string().trim().refine(v => v === "" || isPublicKey(v), "a2aPeerPublicKey must be a valid Ed25519 public key").default(""),
    a2aRelayUrl: z.string().trim().max(512).refine(v => v === "" || normalizeRelayUrl(v) !== null, "a2aRelayUrl must be a valid http(s)/ws(s) relay origin").default(""),
    a2aRelayCertPin: z.string().trim().toLowerCase().refine(v => v === "" || /^[0-9a-f]{64}$/u.test(v), "a2aRelayCertPin must be a 64-character lowercase SHA-256 hex digest").default(""),
    // Inbound A2A: publish a local Agent behind the A2A server (per-Agent Agent Card).
    a2aPublished: z.boolean().default(false),
    skills: agentSkillsSchema,
    // Agent home plus configured working directories (normalized: home first, exactly one default).
    workspaceDirectories: agentWorkspaceDirectoriesSchema,
    // Ids of settings `mcpServers` entries this Agent may mount (existence is checked where the write happens).
    mcpServers: agentMcpServersSchema,
    // Deprecated (QA-lane S4, 2026-10-23): 「仅问答」 is the conversation's task mode (`Installation.taskMode: answer_only`),
    // not an Agent role. The key is still accepted for one release and ignored; the stored definition always reads false.
    readOnly: z.boolean().optional().transform(() => false),
  })
  .strict();

export const A2A_CERT_PIN_REGEX = /^[0-9a-f]{64}$/u;

function ipv4Octets(literal: string): number[] | null {
  const parts = literal.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map(part => /^\d{1,3}$/.test(part) ? Number(part) : NaN);
  return nums.some(n => !Number.isInteger(n) || n < 0 || n > 255) ? null : nums;
}

function classifyLiteralIp(host: string): "public" | "loopback" | "private_lan" | "disallowed_special" {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  const zone = bare.indexOf("%");
  const normalized = zone === -1 ? bare : bare.slice(0, zone);
  const v4 = ipv4Octets(normalized);
  if (v4 !== null) {
    const [a, b, c] = v4 as [number, number, number, number];
    if (a === 127) return "loopback";
    if (a === 0 || (a === 169 && b === 254) || a >= 224
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
      return "disallowed_special";
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))) {
      return "private_lan";
    }
    return "public";
  }
  if (!normalized.includes(":")) return "public";
  if (normalized === "::1") return "loopback";
  if (normalized.startsWith("::ffff:")) {
    const tail = normalized.slice(7);
    if (ipv4Octets(tail) !== null) return classifyLiteralIp(tail);
    return "disallowed_special";
  }
  if (normalized === "::") return "disallowed_special";
  const head = Number.parseInt(normalized.split(":")[0] || "0", 16);
  if (Number.isNaN(head)) return "disallowed_special";
  if ((head & 0xffc0) === 0xfe80 || (head & 0xffc0) === 0xfec0 || (head & 0xff00) === 0xff00) return "disallowed_special";
  if (head === 0x2001 && (normalized.split(":")[1] || "") === "db8") return "disallowed_special";
  if ((head & 0xfe00) === 0xfc00) return "private_lan";
  return "public";
}

export function isA2aCardUrl(raw: string, options: { allowPrivate?: boolean } = {}): boolean {
  if (parseP2pA2aUrl(raw) !== null) return true;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (url.username !== "" || url.password !== "") return false;
    const ipKind = classifyLiteralIp(url.hostname);
    if (ipKind === "disallowed_special") return false;
    if (ipKind === "private_lan" && options.allowPrivate !== true) return false;
    return true;
  } catch {
    return false;
  }
}

function validateAgentKindIdentity(
  value: {
    kind: "local" | "qca" | "a2a";
    modelId: string;
    backupModelId: string | null;
    qcaAgentId: string;
    qcaEnvironmentId: string;
    a2aCardUrl: string;
    a2aAuth: "none" | "bearer";
    a2aSkills: string[];
    a2aCertPin: string;
    a2aAllowPrivate: boolean;
    a2aPeerPublicKey: string;
    a2aRelayUrl: string;
    a2aRelayCertPin: string;
    a2aPublished: boolean;
    skills: AgentSkillRef[];
    thinkingEffort: z.infer<typeof thinkingEffortSchema> | null;
    readOnly: boolean;
    workspaceDirectories: AgentWorkspaceDirectory[];
    continuousTask: { enabled: boolean };
  },
  ctx: z.RefinementCtx,
): void {
  if (value.backupModelId !== null && (value.kind !== "local" || value.backupModelId === value.modelId)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["backupModelId"], message: "backup requires a different model on a local Agent" });
  }
  if (value.continuousTask.enabled && value.kind !== "local") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["continuousTask"], message: "continuous tasks require a local Agent" });
  }
  if (value.a2aPublished && value.kind !== "local") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["a2aPublished"], message: "only a local Agent may be published over A2A" });
  }
  if (value.kind === "a2a") {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (value.modelId !== "a2a:remote") issue("modelId", "an a2a Agent must use modelId a2a:remote");
    if (value.thinkingEffort !== null) issue("thinkingEffort", "an a2a Agent must not set thinking effort");
    const p2p = parseP2pA2aUrl(value.a2aCardUrl);
    if (p2p !== null) {
      if (!isEngineId(p2p.engineId)) issue("a2aCardUrl", "invalid P2P engine id in Agent Card URL");
      if (!isPublicKey(value.a2aPeerPublicKey)) issue("a2aPeerPublicKey", "a P2P a2a Agent requires a valid a2aPeerPublicKey");
      if (normalizeRelayUrl(value.a2aRelayUrl) === null) issue("a2aRelayUrl", "a P2P a2a Agent requires a valid a2aRelayUrl");
      if (value.a2aCertPin !== "") issue("a2aCertPin", "a P2P a2a Agent must not set a2aCertPin");
      if (value.a2aRelayCertPin !== "" && normalizeRelayCertPin(value.a2aRelayCertPin) === undefined) {
        issue("a2aRelayCertPin", "invalid a2aRelayCertPin");
      }
    } else if (!isA2aCardUrl(value.a2aCardUrl, { allowPrivate: value.a2aAllowPrivate })) {
      issue("a2aCardUrl", "an a2a Agent requires an https or permitted http Agent Card URL");
    } else if (value.a2aCertPin !== "") {
      try {
        if (new URL(value.a2aCardUrl).protocol !== "https:") {
          issue("a2aCertPin", "a2aCertPin requires an https Agent Card URL");
        }
      } catch {
        issue("a2aCertPin", "a2aCertPin requires a valid https Agent Card URL");
      }
    }
    if (value.qcaAgentId !== "") issue("qcaAgentId", "an a2a Agent must not carry a qcaAgentId");
    if (value.qcaEnvironmentId !== "") issue("qcaEnvironmentId", "an a2a Agent must not carry a qcaEnvironmentId");
    if (value.skills.length > 0) issue("skills", "an a2a Agent does not support local Skills");
    return;
  }
  if (value.a2aCardUrl !== "" || value.a2aSkills.length > 0 || value.a2aAuth !== "none" || value.a2aCertPin !== "" || value.a2aAllowPrivate || value.a2aPeerPublicKey !== "" || value.a2aRelayUrl !== "" || value.a2aRelayCertPin !== "") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["a2aCardUrl"],
      message: "only an a2a Agent may carry A2A settings",
    });
  }
  if (value.kind === "qca") {
    if (value.thinkingEffort !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["thinkingEffort"],
        message: "a qca Agent must not set thinking effort",
      });
    }
    if (!QCA_AGENT_ID_PATTERN.test(value.qcaAgentId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["qcaAgentId"],
        message: "a qca Agent requires a qcaAgentId matching agent_*",
      });
    }
    if (!QCA_ENVIRONMENT_ID_PATTERN.test(value.qcaEnvironmentId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["qcaEnvironmentId"],
        message: "a qca Agent requires a qcaEnvironmentId matching env_*",
      });
    }
    if (value.skills.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["skills"],
        message: "a qca Agent does not support local Skills",
      });
    }
    return;
  }
  if (value.qcaAgentId !== "") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["qcaAgentId"],
      message: "a local Agent must not carry a qcaAgentId",
    });
  }
  if (value.qcaEnvironmentId !== "") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["qcaEnvironmentId"],
      message: "a local Agent must not carry a qcaEnvironmentId",
    });
  }
}

export const READ_ONLY_AGENT_CODE = "read_only_agent";

/** R13 preset 「知识库问答」: the instruction template (the Console keeps an equal copy). */
export const KB_QA_INSTRUCTIONS = "只根据已绑定的知识库回答；知识库里没有的内容请直接说明没有，不要猜测，也不要使用外部信息。";

export const agentCreateSchema = z.preprocess(
  foldKnowloomInput,
  agentCreateObjectSchema.superRefine(validateAgentKindIdentity),
);

export const channelAttachmentSchema = z
  .object({
    kind: z.enum(["image", "file"]),
    // Provider-side download credential resolved through the channel's
    // media port at dispatch time; never the attachment bytes themselves.
    downloadCode: z.string().min(1).max(2048),
    filename: z.string().max(200).default(""),
  })
  .strict();

export function inboundAttachmentMarkers(
  attachments: readonly { kind: "image" | "file"; filename: string }[],
): string {
  let images = 0;
  let files = 0;
  return attachments
    .map((attachment) => {
      if (attachment.kind === "image") {
        images += 1;
        return `[图片 ${images}]`;
      }
      files += 1;
      const name = attachment.filename
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return name === "" ? `[文件 ${files}]` : `[文件 ${files}] ${name}`;
    })
    .join("\n");
}

export const channelEventSchema = z
  .object({
    provider: providerSchema,
    connectionId: z.string().min(1).max(512),
    transportEventId: z.string().min(1).max(512),
    conversationId: z.string().min(1).max(512),
    conversationKind: z.enum(["group", "direct", "unknown"]),
    conversationTitle: z.string().max(500).default(""),
    senderId: z.string().min(1).max(512),
    senderDisplayName: z.string().max(500).default(""),
    // DingTalk only: full sender identity for account-binding lookup. The empty
    // corp is a real namespace, so "" is valid and absent means "unusable".
    senderCorpId: z.string().max(256).refine(value => !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value)).optional(),
    senderSubjectKind: z.enum(["staff", "open"]).optional(),
    // DingTalk Stream adapter only: authenticated receiving bot, never raw
    // callback fields. Retained with the inbox to fence delayed private sends.
    recipientClientId: z.string().min(1).max(512).optional(),
    recipientRobotCode: z.string().min(1).max(512).optional(),
    // PZone actors carry their kind; IM providers omit it and stay human.
    senderKind: z.enum(["human", "bot", "unknown"]).optional(),
    mentioned: z.boolean(),
    messageType: z.enum(["text", "rich_text", "image", "file", "unsupported"]),
    text: z.string().max(64_000),
    attachments: z.array(channelAttachmentSchema).max(8).optional(),
    occurredAt: z.number().int().nonnegative(),
    receivedAt: z.number().int().nonnegative(),
    // Accepted so stored inbox rows that carry it still parse; nothing reads it.
    replyToConversationId: z.string().min(1).max(512).optional(),
    // DingTalk topic-group thread mount id, normalized from openRepliedMsgId /
    // originalMsgId / parentMsgId. Optional so older inbox rows still parse.
    openRepliedMsgId: z.string().min(1).max(512).optional(),
    // Chat only: a push-intent envelope the platform verified at ingest
    // (design 2026-09-28-aerie-robot-push-via-chat). Set by ChatAdapter alone;
    // every other adapter omits it.
    pushIntent: z.object({
      schema: z.literal("voxloom.push_intent.v3"),
      requestedBy: z.string().min(1).max(264),
      sourceText: z.string().min(2).max(2_000),
      sourceKind: z.enum(["typed", "ui_action"]),
      destinationRobotId: z.string().min(1).max(128).nullable(),
      client: z.object({ name: z.string().min(1).max(64), version: z.string().max(64), deviceLabel: z.string().max(120) }).strict(),
      verifiedBy: z.literal("chat_ingest"),
    }).strict().optional(),
  })
  .strict();

export type AgentKind = z.infer<typeof agentKindSchema>;
export type ThinkingEffort = z.infer<typeof thinkingEffortSchema>;
export type AgentLimits = z.infer<typeof agentLimitsSchema>;
export type AgentCreate = z.output<typeof agentCreateObjectSchema>;
export type AgentCreateInput = z.input<typeof agentCreateObjectSchema> & {
  knowloomKb?: string | null;
};
export type ChannelEvent = z.infer<typeof channelEventSchema>;
export type ChannelAttachment = z.infer<typeof channelAttachmentSchema>;
export type Provider = z.infer<typeof providerSchema>;

export interface FeedbackEvent {
  provider: Provider;
  connectionId: string;
  providerEventId: string;
  responseId: string;
  actorId: string;
  sentiment: "positive" | "negative";
  comment?: string | null;
  occurredAt: number;
}

export interface AgentDefinition extends AgentCreate {
  agentId: string;
  enabled: boolean;
  revision: number;
}

export interface ChannelConnection {
  connectionId: string;
  provider: Provider;
  displayName: string;
  clientId: string;
  robotCode: string;
  secretRef: string;
  secretGeneration: number;
  enabled: boolean;
  revision: number;
  healthState: "stopped" | "connecting" | "ready" | "degraded";
  healthDetail: string;
  healthCheckedAt: number;
  defaultAgentId: string | null;
  streamingCardTemplateId: string | null;
  codingCardTemplateId: string | null;
  streamingCardContentKey: string;
  // The user-facing "received" emoji; the tenant emotion/background IDs are
  // fixed DingTalk constants applied at the OpenAPI layer. Null disables
  // reactions; new channels default to "👀".
  reactionEmoji: string | null;
}

// Built-in DingTalk card templates used when a connection leaves the
// tenant-configured template fields empty. Tenants can still override both
// ids per connection; null or whitespace-only means "use the built-in
// default" for DingTalk and "no template" for every other provider.
export const DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID =
  "e452bd97-26bb-4392-8dd0-deccdecae5ab.schema";
export const DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID =
  "9a78ab2b-c50c-4462-a823-058f257dfc18.schema";

export function effectiveStreamingCardTemplateId(
  connection: Pick<ChannelConnection, "provider" | "streamingCardTemplateId">,
): string | null {
  const configured = connection.streamingCardTemplateId?.trim() || null;
  if (connection.provider !== "dingtalk") return configured;
  return configured || DINGTALK_BUILTIN_QA_CARD_TEMPLATE_ID;
}

export function effectiveCodingCardTemplateId(
  connection: Pick<
    ChannelConnection,
    "provider" | "streamingCardTemplateId" | "codingCardTemplateId"
  >,
): string | null {
  const configured = connection.codingCardTemplateId?.trim() || null;
  const streaming = connection.streamingCardTemplateId?.trim() || null;
  if (connection.provider !== "dingtalk") return configured ?? streaming;
  return configured || streaming || DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID;
}

export function normalizePzoneBaseUrl(value: string): string {
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("PZone base URL must be an HTTP(S) URL without userinfo, query, or fragment");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" || url.password !== "" ||
    /^https?:\/\/[^/?#]*@/i.test(trimmed) ||
    trimmed.includes("?") || trimmed.includes("#")
  ) {
    throw new Error("PZone base URL must be an HTTP(S) URL without userinfo, query, or fragment");
  }
  return url.href.replace(/\/+$/, "");
}

export function channelConnectionIdentity(
  input: Pick<ChannelConnection, "provider" | "clientId" | "robotCode">,
): string {
  return input.provider === "pzone"
    ? JSON.stringify(["pzone", normalizePzoneBaseUrl(input.clientId), input.robotCode.trim()])
    : JSON.stringify(["clientId", input.clientId]);
}

export function pzoneCursorScope(
  baseUrl: string,
  botHandle: string,
  scope: "events" | "feed" | "rooms",
): string {
  // Credentials may rotate without changing the logical event stream.
  return JSON.stringify(["pzone", normalizePzoneBaseUrl(baseUrl), botHandle.trim(), scope]);
}

export interface DiscoveredConversation {
  provider: Provider;
  connectionId: string;
  conversationId: string;
  conversationKind: ChannelEvent["conversationKind"];
  displayName: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export type SharedMcpAccess = "read" | "write" | "high";
export interface InstallationSharedMcpTool { name: string; access: SharedMcpAccess }

/** One MCP server whose tools (read, or write with the initiator's confirmation) the operator shared with a group conversation. */
export interface InstallationSharedMcpServer {
  serverId: string;
  tools: InstallationSharedMcpTool[];
  /** `sharedMcpFingerprint` of the server config when the share was confirmed. */
  fingerprint: string;
  confirmedAt: number;
}

export type GroupShareMode = "none" | "mcp" | "mcp_shared_only" | "account";

/** How far a shared item may act under the source account's identity. Skill sharing keeps its level in the grant store (`policy.maxLevel` IS the confirmed level). */
export type ShareLevel = "read" | "write" | "high";

/** One confirmation of a shared item by the person whose identity it uses (or the operator on their own scope); the audit trail of `confirmedLevel`. */
export interface ShareConfirmation {
  /** `mcp:<serverId>/<tool>` or `plugin:<pluginId>`. */
  item: string;
  level: ShareLevel;
  confirmedBy: { kind: "account" | "operator"; id?: string };
  confirmedAt: number;
  /** The server fingerprint when the item was confirmed; a different fingerprint now voids the confirmation. */
  fingerprint: string;
}

/**
 * What a group installation borrows from one source account (R6-1, spec 9.1). `confirmedLevel` is `read` until the identity owner
 * confirmed more; `requestedLevel > confirmedLevel` means a pending confirmation. `groupShareMode`, `shareSourceAccountId`,
 * `sharedPluginIds` and `sharedMcp` on the installation are read-only views derived from this.
 */
export interface InstallationShareSource {
  /** Opt-in MCP-only group routing: no member personal task or identity fallback. */
  sharedOnly?: true;
  /** null = the host's own scope. */
  accountId: string | null;
  plugins: Array<{ pluginId: string; confirmedLevel: ShareLevel; requestedLevel?: ShareLevel }>;
  mcp: Array<{
    serverId: string;
    fingerprint: string;
    /** When the server entry was last (re)configured; keeps the legacy `sharedMcp[].confirmedAt`. */
    confirmedAt?: number;
    tools: Array<{ name: string; level: ShareLevel; requestedLevel: ShareLevel; confirmedLevel: ShareLevel }>;
  }>;
  confirmations: ShareConfirmation[];
  /**
   * K2: knowledge bases this group may read, one entry per installation-audience KnowledgeShare. The operator grants them (no second
   * confirmation by the KB owner), so every stored entry is already effective and names the share that carries the read token. Entries
   * may come from different accounts, so the owner lives on the entry, not on the share source. Absent means none (legacy rows, and an
   * empty list is never stored); read it through `shareKnowledgeOf`.
   */
  knowledge?: InstallationSharedKnowledge[];
}

/** One granted set of an account's own KBs (bare ids) to a group: read/search only, immediately effective. */
export interface InstallationSharedKnowledge {
  /** The account that owns these KBs; a group may read KBs of several accounts. */
  accountId: string;
  kbIds: string[];
  /** The active installation-audience KnowledgeShare carrying the read token for exactly these KBs. */
  shareId: string;
  confirmedAt: number;
}

/** Per-installation opt-in for Runtime text-wording guards (all off by default). Host-set from the trusted record only. */
export interface InstallationTextGuards {
  incompleteTurn: boolean;
  language: boolean;
  fragmentary: boolean;
  emptyDeliveryWording: boolean;
  conversationCollapse: boolean;
}

export const DEFAULT_TEXT_GUARDS: InstallationTextGuards = Object.freeze({
  incompleteTurn: false,
  language: false,
  fragmentary: false,
  emptyDeliveryWording: false,
  conversationCollapse: false,
});

export const TEXT_GUARD_KEYS = [
  "incompleteTurn", "language", "fragmentary", "emptyDeliveryWording", "conversationCollapse",
] as const satisfies ReadonlyArray<keyof InstallationTextGuards>;

export function parseTextGuards(raw: unknown): InstallationTextGuards {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return { ...DEFAULT_TEXT_GUARDS }; }
  }
  const record = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    incompleteTurn: record.incompleteTurn === true,
    language: record.language === true,
    fragmentary: record.fragmentary === true,
    emptyDeliveryWording: record.emptyDeliveryWording === true,
    conversationCollapse: record.conversationCollapse === true,
  };
}

export type InstructionStability = "prefix" | "suffix";

/** A named instruction block; `instructions` sent to the Runtime is the prefix texts followed by the suffix texts. */
export interface InstructionBlock { name: string; text: string; stability: InstructionStability }

/** Canonical send order of the named blocks: stable prefix first (cache friendly), then the per-Run suffix. */
const PREFIX_BLOCK_ORDER = [
  "agent_instructions", "ingress_web_off", "ingress_run_policy", "awareness", "agent_workspace", "workbench", "public_read_notice", "public_read_scope",
  "shared_mcp", "shared_mcp_unavailable", "skill_layers", "knowledge", "knowloom", "web_access", "routine", "robot_push",
  "group_memory", "authorized_coding_autonomy", "room_prompt", "conversation_identity",
  "plugin_aliases", "mcp_mount", "machines", "agent_self", "voxloom_admin", "agent_call", "agent_artifacts", "imagegen", "native_cli_guidance",
] as const;
const SUFFIX_BLOCK_ORDER = [
  "sender_identity", "recent_conversation", "coding_context", "unanswered_requests", "memory_sections_slot", "memory_profile", "memory_retrieval", "memory_outcomes", "memory_person", "memory_skill_drafts",
  "member_settings", "foreground_attachments_note", "inbound_files", "better_candidate",
] as const;

/** Stability of a block by name; unknown names (a caller's `instruction_<i>`) are stable prefix. */
export function blockStability(name: string): InstructionStability {
  return (SUFFIX_BLOCK_ORDER as readonly string[]).includes(name) ? "suffix" : "prefix";
}

export function instructionBlock(name: string, text: string): InstructionBlock {
  return { name, text, stability: blockStability(name) };
}

/** Stable-sorts blocks into prefix then suffix, each in canonical name order; unknown names keep their relative place first. */
export function orderInstructionBlocks<T extends { name: string; stability: InstructionStability }>(blocks: readonly T[]): T[] {
  const rank = (block: T): number => {
    const order: readonly string[] = block.stability === "prefix" ? PREFIX_BLOCK_ORDER : SUFFIX_BLOCK_ORDER;
    const index = order.indexOf(block.name);
    return (block.stability === "prefix" ? 0 : 1000) + (index < 0 ? -1 : index);
  };
  return blocks.map((block, position) => ({ block, position })).sort((a, b) => rank(a.block) - rank(b.block) || a.position - b.position).map(item => item.block);
}

/**
 * Per-Run record of the context a Runtime run was given (correlation plane; observation only). Block bodies are never
 * stored: only name, sha256 digest and byte size.
 */
export interface ContextManifest {
  schema: "voxloom.context-manifest.v1";
  correlationId: string;
  runtimeSessionId: string;
  sessionGeneration: number;
  /** Filled once the submit result is known; null while the manifest is observed before submission. */
  runtimeRunId: string | null;
  requestedMode: string;
  accessMode: string;
  capabilitiesDigest: string;
  textGuards: string[];
  blocks: Array<{ name: string; digest: string; bytes: number; stability: InstructionStability }>;
  /** sha256 over the concatenated digests of the stable (prefix) blocks, in send order. */
  prefixDigest: string;
  /** sha256 over the concatenated digests of the per-Run (suffix) blocks, in send order. */
  suffixDigest: string;
  sessionWindow: { count: number; bytes: number; messageIds: string[]; sameRuntimeSession: number; dedupedMessageIds: string[] };
  memory: { profile: number; retrieval: number };
  skills: number;
  mcpServers: number;
  attachments: number;
  files: number;
  model: string;
}

export function enabledTextGuards(guards: InstallationTextGuards): string[] {
  return TEXT_GUARD_KEYS.filter((key) => guards[key]);
}

export interface ConversationInstallation {
  bindingEpoch: number;
  installationId: string;
  workspaceId: string;
  provider: Provider;
  connectionId: string;
  conversationId: string;
  agentId: string;
  state: "active" | "paused" | "unbound_retained";
  agentRevisionPolicy: "follow_latest" | "pinned";
  pinnedAgentRevision: number | null;
  replyMode: "mention_only" | "adaptive";
  taskMode: InstallationTaskMode;
  textGuards: InstallationTextGuards;
  /** `inherit` follows the operator setting; `on`/`off` override it for this conversation. */
  webAccess: InstallationWebAccess;
  /** Per-ingress behavior; omitted old snapshots inherit all existing defaults. */
  runPolicy?: InstallationRunPolicy;
  /** The single sharing configuration; null = nothing shared. Everything below up to `sharedPluginIds` is derived from it (read-only). */
  shareSource: InstallationShareSource | null;
  /** Derived: tools' `access` is the confirmed level. */
  sharedMcp: InstallationSharedMcpServer[];
  /** Derived: none / account (plugins shared) / mcp. */
  groupShareMode: GroupShareMode;
  /** Derived: account whose MCP scope / plugins the group shares; null = the host's own scope. */
  shareSourceAccountId: string | null;
  /** Derived. */
  sharedPluginIds: string[];
  dreamTimeOverride: string | null;
  enabled: boolean;
  revision: number;
}

export type GroupInstallation = ConversationInstallation;

export interface CodingWorkspaceDefinition {
  codingWorkspaceId: string;
  displayName: string;
  rootPath: string;
  enabled: boolean;
  revision: number;
}

interface RuntimeOutputEventBase {
  sequence: number;
  outputId: string;
  occurredAt: number;
}

export type RuntimeOutputEvent =
  | (RuntimeOutputEventBase & { kind: "started" })
  | (RuntimeOutputEventBase & { kind: "delta"; delta: string })
  // agent-core 0.1.9 settles tool-turn prose without claiming final
  // acceptance: the stream's content stays visible as intermediate
  // progress and a later "started" reopens a new candidate stream. The
  // optional delta carries the tail of the filtered stream that was still
  // buffered waiting for path context when the settle arrived; the delivery
  // layer synthesizes it so the persisted content keeps the full prose.
  | (RuntimeOutputEventBase & { kind: "progress"; delta?: string })
  | (RuntimeOutputEventBase & {
      kind: "discarded";
      reasonCode: string;
    })
  | (RuntimeOutputEventBase & { kind: "accepted" });

export type ReactionState =
  | "not_requested"
  | "requested"
  | "applied"
  | "apply_failed"
  | "removal_requested"
  | "removed"
  | "removal_failed"
  // Conservative compatibility for an interrupted pre-Slice-1.1 database.
  | "failed";

export type OutputDisposition =
  | "none"
  | "started"
  // A settled intermediate stream: content is kept as tool-turn progress,
  // and a later "started" event may open a replacement candidate.
  | "progressed"
  | "discarded"
  | "accepted";

export type CardState =
  | "not_created"
  | "creating"
  | "delivered"
  | "streaming"
  | "finalized"
  | "failed";

export interface MessageEffectRecord {
  inboxId: string;
  reactionState: ReactionState;
  reactionReceipt: string;
  runtimeCursor: number;
  outputId: string;
  outputDisposition: OutputDisposition;
  outTrackId: string;
  cardState: CardState;
  providerSequence: number;
  content: string;
  contentDigest: string;
  allowedPathLiterals: string[] | null;
  lastError: string;
}

export interface RunReceipt {
  inboxId: string;
  installationId: string;
  runtimeSessionId: string;
  runtimeRunId: string;
  // "partial" is a generic Runtime observation only. CodingTask reduces it to
  // completed/with_gaps or failed before writing task lifecycle state.
  status: "running" | "completed" | "partial" | "failed";
  resultText: string;
  errorText: string;
}

export interface OutboundMessage {
  text: string;
  format: "text" | "markdown";
  /**
   * `requester_notice`: host text for the requester only (a robot push
   * confirmation prompt). Chat keeps it out of the room transcript; other
   * channels have no such audience and are never given one.
   */
  audience?: "requester_notice";
}

export function externalConversationKey(
  provider: Provider,
  connectionId: string,
  conversationId: string,
): string {
  return `${provider}\u0000${connectionId}\u0000${conversationId}`;
}

/* ---- Agent teams (design 2026-10-08 §2.1): one coordinator Agent plus role members, owned by one account. ---- */
export const agentGrantRefSchema = z.object({ ownerAccountId: z.string().uuid(), agentId: z.string().min(1).max(200) }).strict();
export const agentTeamMemberSchema = z.object({
  ref: agentGrantRefSchema,
  role: z.string().trim().min(1).max(60),
  brief: z.string().max(1000).default(""),
  whenToCall: z.string().max(1000).default(""),
  expectedOutputs: z.string().max(1000).default(""),
  suggestedWaitSeconds: z.number().int().min(1).max(600).nullable().default(null),
}).strict();
/** Limits may only tighten the global call-graph defaults, never exceed them. */
const teamPolicyFields = {
  restrictCalls: z.boolean(),
  maxChildrenPerTask: z.number().int().min(1).max(AGENT_CALL_LIMITS.maxChildrenPerTask).nullable(),
  maxDepth: z.number().int().min(1).max(AGENT_CALL_LIMITS.maxDepth).nullable(),
  allowMemberToMember: z.boolean(),
};
export const agentTeamPolicySchema = z.object({
  restrictCalls: teamPolicyFields.restrictCalls.default(true),
  maxChildrenPerTask: teamPolicyFields.maxChildrenPerTask.default(null),
  maxDepth: teamPolicyFields.maxDepth.default(null),
  allowMemberToMember: teamPolicyFields.allowMemberToMember.default(false),
}).strict();
/**
 * Policy of a team being CREATED: unrestricted by default (the coordinator prefers the team's members but may call any Agent
 * it can use; members may call each other). `agentTeamPolicySchema` above keeps the original defaults on purpose: it is the
 * READ shape of stored rows and frozen task snapshots, and a field missing there must keep its pre-2026-11-12 meaning.
 * (Registry always wrote all four fields, so in practice nothing relies on it; the split is a guard.)
 */
export const agentTeamCreatePolicySchema = z.object({
  restrictCalls: teamPolicyFields.restrictCalls.default(false),
  maxChildrenPerTask: teamPolicyFields.maxChildrenPerTask.default(null),
  maxDepth: teamPolicyFields.maxDepth.default(null),
  allowMemberToMember: teamPolicyFields.allowMemberToMember.default(true),
}).strict();
/** PATCH shape: only named fields change (no defaults, so an omitted field keeps its stored value). */
export const agentTeamPolicyPatchSchema = z.object(teamPolicyFields).partial().strict();
const refKey = (ref: { ownerAccountId: string; agentId: string }): string => `${ref.ownerAccountId}\u0000${ref.agentId}`;
/** Shared by create and update: a coordinator is never also a member, and members/roles are unique. */
function validateTeamShape(team: { coordinator: { ownerAccountId: string; agentId: string }; members: Array<{ ref: { ownerAccountId: string; agentId: string }; role: string }> }, ctx: z.RefinementCtx): void {
  const refs = new Set<string>();
  const roles = new Set<string>();
  team.members.forEach((member, index) => {
    const key = refKey(member.ref);
    if (key === refKey(team.coordinator)) ctx.addIssue({ code: "custom", path: ["members", index, "ref"], message: "the coordinator cannot also be a member" });
    else if (refs.has(key)) ctx.addIssue({ code: "custom", path: ["members", index, "ref"], message: "team members must be unique" });
    refs.add(key);
    const role = member.role.toLowerCase();
    if (roles.has(role)) ctx.addIssue({ code: "custom", path: ["members", index, "role"], message: "team role names must be unique" });
    roles.add(role);
  });
}
const agentTeamFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(""),
  enabled: z.boolean().default(true),
  coordinator: agentGrantRefSchema,
  members: z.array(agentTeamMemberSchema).max(12).default([]),
  instructionsAddendum: z.string().max(8000).default(""),
};
export const agentTeamCreateObjectSchema = z.object({
  ...agentTeamFields,
  policy: agentTeamCreatePolicySchema.default({ restrictCalls: false, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: true }),
}).strict();
export const agentTeamCreateSchema = agentTeamCreateObjectSchema.superRefine(validateTeamShape);
export const agentTeamSchema = z.object({
  teamId: z.string().uuid(), ...agentTeamFields,
  /** Read shape: a missing field keeps its original (restricted) meaning; see agentTeamCreatePolicySchema. */
  policy: agentTeamPolicySchema.default({ restrictCalls: true, maxChildrenPerTask: null, maxDepth: null, allowMemberToMember: false }),
  revision: z.number().int().min(1), createdAt: z.number().int(), updatedAt: z.number().int(),
}).strict().superRefine(validateTeamShape);
export type AgentTeamMember = z.output<typeof agentTeamMemberSchema>;
export type AgentTeamPolicy = z.output<typeof agentTeamPolicySchema>;
export type AgentTeamCreate = z.output<typeof agentTeamCreateSchema>;
export type AgentTeamCreateInput = z.input<typeof agentTeamCreateSchema>;
export type AgentTeam = z.output<typeof agentTeamSchema>;
