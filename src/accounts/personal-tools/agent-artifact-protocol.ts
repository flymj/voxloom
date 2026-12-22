/**
 * agent_artifacts: the host capability through which a running personal Agent publishes, lists, describes and reads
 * collaboration artifacts (evidence, reports, structured results). Bytes live in the parent's managed store; the model
 * only ever sees metadata, bounded inline text/JSON, or a file materialized into its own run workspace.
 *
 * Single wire contract shared by the executor-side provider, the link schema and the parent-side artifact service.
 * Fixed codes only: no paths, ids beyond the artifact's own, or causes travel in an error.
 */
import { z } from "zod";

export const AGENT_ARTIFACT_OPERATIONS = ["publish", "list", "describe", "read", "handoff"] as const;
export type AgentArtifactOperation = (typeof AGENT_ARTIFACT_OPERATIONS)[number];

export const AGENT_ARTIFACT_KINDS = ["text", "json", "file"] as const;
export type AgentArtifactKind = (typeof AGENT_ARTIFACT_KINDS)[number];

export const AGENT_ARTIFACT_ERROR_CODES = [
  "agent_artifact_invalid_input", "agent_artifact_unavailable", "agent_artifact_not_found", "agent_artifact_not_permitted",
  "agent_artifact_too_large", "agent_artifact_quota_exceeded", "agent_artifact_path_invalid", "agent_artifact_cancelled",
  "agent_artifact_timed_out", "agent_artifact_failed",
] as const;
export type AgentArtifactErrorCode = (typeof AGENT_ARTIFACT_ERROR_CODES)[number];

/** Fixed codes only: never attach causes, paths or identifiers. */
export class AgentArtifactError extends Error {
  constructor(readonly code: AgentArtifactErrorCode) { super(code); this.name = "AgentArtifactError"; }
}

/** Default bounds (design §6.2). Files cross the executor link inline in this slice, so they stay well under one frame. */
export const AGENT_ARTIFACT_LIMITS = Object.freeze({
  /** Inline text or JSON per artifact revision, in UTF-8 bytes. */
  inlineMaxBytes: 64 * 1024,
  /** One file revision (bytes) crossing the link inline, base64-encoded on the wire. */
  fileMaxBytes: 16 * 1024 * 1024,
  /** Every revision a root task chain may hold together. */
  chainMaxBytes: 256 * 1024 * 1024,
  /** Revisions one task may publish. */
  perTaskMaxRevisions: 64,
  nameMaxChars: 200,
  descriptionMaxChars: 1_000,
  /** Default retention of a revision after it stops being referenced by a live chain. */
  retentionDays: 30,
} as const);

export const AGENT_ARTIFACT_PROVIDER_ID = "voxloom.agent-artifacts";
export const AGENT_ARTIFACT_NAMESPACE = "agent_artifacts";

const uuid = z.string().uuid();
const name = z.string().min(1).max(AGENT_ARTIFACT_LIMITS.nameMaxChars)
  .refine(value => value.isWellFormed() && !/[\/\\\u0000-\u001f\u007f-\u009f]/u.test(value) && value.trim() !== "", "agent_artifact_invalid_input");
const mediaType = z.string().min(3).max(120).regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i);
const description = z.string().max(AGENT_ARTIFACT_LIMITS.descriptionMaxChars).optional();
/** Where the content came from (machine, process, sampling time): kept verbatim as bounded JSON, never interpreted. */
const source = z.record(z.string().max(64), z.unknown()).optional();
/** A relative path inside the run's own workspace; the executor resolves and checks it, the parent never sees it. */
const workspacePath = z.string().min(1).max(1_024).refine(value => !value.startsWith("/") && !value.split(/[\\/]/).includes(".."), "agent_artifact_path_invalid");

const publishBase = { name, description, source, supersedes_revision_id: uuid.optional(), derived_from_revision_id: uuid.optional() };
export const agentArtifactPublishArgsSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), ...publishBase, media_type: mediaType.default("text/plain"), text: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("json"), ...publishBase, media_type: mediaType.default("application/json"), data: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ kind: z.literal("file"), ...publishBase, media_type: mediaType.default("application/octet-stream"), path: workspacePath }).strict(),
]);

export const agentArtifactArgsSchemas = {
  publish: agentArtifactPublishArgsSchema,
  /** Without a filter: everything this task may read (its own, what it was handed, what its children returned). */
  list: z.object({ call_id: uuid.optional(), artifact_id: uuid.optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
  describe: z.object({ revision_id: uuid }).strict(),
  /** `materialize` writes a file revision into the run workspace and returns its relative path; text/json come back inline. */
  read: z.object({ revision_id: uuid, materialize: z.boolean().optional() }).strict(),
  /** Hands revisions this task can read to the task that called it (its caller); idempotent. */
  handoff: z.object({ revision_ids: z.array(uuid).min(1).max(32) }).strict(),
} as const;

export const agentArtifactInvocationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("publish"), args: agentArtifactArgsSchemas.publish }).strict(),
  z.object({ operation: z.literal("list"), args: agentArtifactArgsSchemas.list }).strict(),
  z.object({ operation: z.literal("describe"), args: agentArtifactArgsSchemas.describe }).strict(),
  z.object({ operation: z.literal("read"), args: agentArtifactArgsSchemas.read }).strict(),
  z.object({ operation: z.literal("handoff"), args: agentArtifactArgsSchemas.handoff }).strict(),
]);
export type AgentArtifactInvocation = z.infer<typeof agentArtifactInvocationSchema>;

/** Metadata the model may see: identity, versioning, provenance, availability. Never a storage path or a user id. */
export const agentArtifactViewSchema = z.object({
  artifact_id: uuid,
  revision_id: uuid,
  kind: z.enum(AGENT_ARTIFACT_KINDS),
  name,
  description: z.string().max(AGENT_ARTIFACT_LIMITS.descriptionMaxChars).optional(),
  media_type: mediaType,
  size_bytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Which task in the chain produced it: "self", "child" (a call this task made, with its call_id) or "parent" (handed in). */
  origin: z.enum(["self", "child", "parent", "external"]),
  call_id: uuid.optional(),
  source: z.record(z.string(), z.unknown()).optional(),
  supersedes_revision_id: uuid.optional(),
  derived_from_revision_id: uuid.optional(),
  state: z.enum(["available", "expired", "revoked"]),
  created_at: z.number().int().min(0),
}).strict();
export type AgentArtifactView = z.infer<typeof agentArtifactViewSchema>;

export const agentArtifactListResultSchema = z.object({ artifacts: z.array(agentArtifactViewSchema).max(200) }).strict();
export const agentArtifactPublishResultSchema = z.object({ artifact: agentArtifactViewSchema }).strict();
export const agentArtifactDescribeResultSchema = agentArtifactPublishResultSchema;
/** Exactly one of text / data / path is present, by kind (path only when materialized). */
export const agentArtifactReadResultSchema = z.object({
  artifact: agentArtifactViewSchema,
  text: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  path: workspacePath.optional(),
}).strict();
/** The views are what the receiving caller will see (origin "child"). */
export const agentArtifactHandoffResultSchema = z.object({ handed: z.array(agentArtifactViewSchema).min(1).max(32) }).strict();
export const agentArtifactResultSchema = z.union([agentArtifactListResultSchema, agentArtifactPublishResultSchema, agentArtifactReadResultSchema, agentArtifactHandoffResultSchema]);

export function agentArtifactResultSchemaFor(operation: AgentArtifactOperation): z.ZodTypeAny {
  switch (operation) {
    case "publish": return agentArtifactPublishResultSchema;
    case "describe": return agentArtifactDescribeResultSchema;
    case "list": return agentArtifactListResultSchema;
    case "read": return agentArtifactReadResultSchema;
    case "handoff": return agentArtifactHandoffResultSchema;
  }
}

/**
 * Link-level shapes. A file's bytes travel base64-encoded (`bytes_base64`) inside one frame in this slice; the parent
 * verifies the size and hash before anything is stored, and the executor writes a materialized file only inside the
 * run workspace.
 */
export const agentArtifactLinkPublishSchema = z.object({
  operation: z.literal("publish"),
  args: z.union([
    agentArtifactPublishArgsSchema.options[0], agentArtifactPublishArgsSchema.options[1],
    z.object({ kind: z.literal("file"), ...publishBase, media_type: mediaType, path: workspacePath,
      bytes_base64: z.string().max(Math.ceil(AGENT_ARTIFACT_LIMITS.fileMaxBytes / 3) * 4 + 4), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  ]),
}).strict();
export const agentArtifactLinkReadResultSchema = z.object({
  artifact: agentArtifactViewSchema,
  text: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  /** Present for a file revision the executor must materialize; absent otherwise. */
  bytes_base64: z.string().max(Math.ceil(AGENT_ARTIFACT_LIMITS.fileMaxBytes / 3) * 4 + 4).optional(),
}).strict();

/** The parent-side port the link server forwards executor invocations to. */
export interface AgentArtifactExecutionPort {
  invoke(operation: AgentArtifactOperation, args: Record<string, unknown>, context: {
    toolCallId: string; signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}

export const AGENT_ARTIFACT_INSTRUCTION = [
  "你可以用 agent_artifacts.* 管理证据与交付物：",
  "agent_artifacts.publish 把文本、结构化 JSON 或本任务工作目录里的文件登记为不可变版本（每次发布得到新的 revision_id；修订请用 supersedes_revision_id，派生请用 derived_from_revision_id，并在 source 里写明机器/进程/采集时间等来源）；",
  "agent_artifacts.list 查看本任务可读的产物（自己发布的、调用方交给你的、你调用的 Agent 返回的）；agent_artifacts.describe 看元信息；agent_artifacts.read 读取文本/JSON，或用 materialize 把文件放进工作目录后再处理。",
  "agent_artifacts.handoff 把你可读的版本（含你调用的 Agent 返回给你的）交给调用你的任务，让它直接读到原始证据，而不是只能看到你重新整理的摘要；",
  "当你在工作目录生成了要直接展示或交付给用户的图片（PNG/JPEG/WebP/GIF）、SVG 矢量图、图表或 PDF/文档时，请调用 agent_artifacts.publish（kind: \"file\" 并填准确的 media_type 如 image/png、image/svg+xml、application/pdf）发布；发布后，你可以在最终 Markdown 回复中用 ![说明](artifact:<name>) 直接内联展示该图片或 SVG（外部图片链接会被桌面客户端安全策略拦截）；",
  "回复默认就是完整答案。只有当对方需要单独查阅的长证据、大表格或报告时，才发布一份详情页（text/markdown 或 text/html），并在回复里写上发布结果给出的 link，例如 [查看详情](artifact://<revision_id>)；没写进回复的产物对方看不到，简短的回答不需要页面。",
  "引用证据时务必写具体的 revision_id，不要只写名字；报告正文旁要给出结构化的引用清单。",
].join("");
