import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { TASK_EXECUTION_STATES, type TaskExecutionState } from "../plugins/task-connector-contract.ts";

/**
 * Operator-edited connector instances: `<data root>/task-connector.json`.
 *
 * Decisions the review left open are configuration here, never constants:
 * which account the router writes as, who may dispatch, what may be written
 * back to the external system, whether a Task may exist without a Link, and
 * what happens when the external task is closed.
 */
export const TASK_CONNECTOR_CONFIG_FILE = "task-connector.json";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const text = z.string().trim().min(1).max(512);
const executionState = z.enum(TASK_EXECUTION_STATES);

const writebackSchema = z.object({
  /** `none`: no progress is written. `summary`: throttled one-line summaries. */
  progress: z.enum(["none", "summary"]),
  /**
   * What the result/question/failure comment may contain.
   * `notice`: a fixed sentence only (no Agent text leaves the network).
   * `truncated`: Agent text up to `maxChars`. `full`: Agent text up to the hard cap.
   */
  content: z.enum(["notice", "truncated", "full"]),
  maxChars: z.number().int().min(100).max(20_000).default(2_000),
  /** Regular expressions whose matches are replaced before anything is written out. */
  redact: z.array(z.string().min(1).max(512)).max(64).default([]),
  /** Minimum gap between two progress writes for one task. */
  progressIntervalSeconds: z.number().int().min(30).max(86_400).default(600),
}).strict();

const instanceSchema = z.object({
  id,
  /** Connector implementation: a plugin ID that declares `taskConnector`, or `reference` (file-backed, built in). */
  connector: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  enabled: z.boolean().default(true),
  /** Report what would be taken without taking anything. New instances should start here. */
  observeOnly: z.boolean().default(true),
  /** Opaque to the host: project space, filters and anything else the adapter needs. */
  settings: z.record(z.string(), z.unknown()).default({}),
  /** The VoxLoom account whose connected external account the router reads and writes with. */
  router: z.object({
    userId: z.string().uuid(),
    /**
     * True only when that external account is used by nothing but the router.
     * Then "written by this account" means "written by the router"; otherwise
     * a person and the router share an author and only operation markers and
     * recorded references identify the router's own writes.
     */
    dedicatedAccount: z.boolean().default(false),
  }).strict(),
  /** Who executes: one VoxLoom account and one of its Agents. */
  run: z.object({
    userId: z.string().uuid(),
    agentId: text,
  }).strict(),
  /** Raw external status → execution state. A status missing here is `unknown` and never executes. */
  statusMap: z.record(z.string().min(1).max(128), executionState),
  /** Raw statuses the router writes. */
  statuses: z.object({
    inProgress: text,
    waitingInput: text.nullable().default(null),
    done: text.nullable().default(null),
    /** Where a task goes back to when a Run cannot start after the claim. */
    released: text.nullable().default(null),
  }).strict(),
  /** Who may dispatch work and whose replies count. */
  dispatchers: z.object({
    /** `allowlist` (default) or `any`. `any` trusts everyone who can write in the project space. */
    mode: z.enum(["allowlist", "any"]).default("allowlist"),
    actors: z.array(text).max(256).default([]),
    /** Which person on the task must be allowed for it to be taken. */
    role: z.enum(["creator", "assignee", "updatedBy"]).default("creator"),
  }).strict().default({ mode: "allowlist", actors: [], role: "creator" }),
  /** Explicit text an allowed person writes to ask for more work on a settled or running task. */
  continueMarker: text.nullable().default(null),
  /** Cancel the Run when the external task moves to a closed status. */
  cancelOnExternalClose: z.boolean().default(true),
  maxConcurrent: z.number().int().min(1).max(64).default(1),
  pollIntervalSeconds: z.number().int().min(10).max(3_600).default(60),
  writeback: writebackSchema,
  /** Where results and alerts go inside the network. Opaque to the core; the host delivery port interprets it. */
  feedback: z.object({
    channel: z.enum(["none", "dingtalk", "workbench"]),
    userId: z.string().uuid().optional(),
    agentId: text.optional(),
  }).strict().default({ channel: "none" }),
  /** Let ordinary Agent runs create external tasks through this instance. */
  create: z.object({
    enabled: z.boolean().default(false),
    initialStatus: text.nullable().default(null),
    /** Whether this router may take tasks its own Agents created. */
    claimOwn: z.boolean().default(false),
    /** VoxLoom accounts whose Agent runs may create tasks, in addition to `router.userId` and `run.userId`. */
    users: z.array(z.string().uuid()).max(256).default([]),
  }).strict().default({ enabled: false, initialStatus: null, claimOwn: false, users: [] }),
}).strict();

const configSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  /**
   * Whether a Task may run with no Link to an external system. Off by default:
   * with it off, every Run requires a Link. This is policy, not table structure.
   */
  allowLocalTasks: z.boolean().default(false),
  instances: z.array(instanceSchema).max(16).default([]),
}).strict().superRefine((config, context) => {
  const ids = config.instances.map(instance => instance.id);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: z.ZodIssueCode.custom, message: "Duplicate connector instance ID" });
  for (const instance of config.instances) {
    for (const pattern of instance.writeback.redact) {
      try { new RegExp(pattern, "gu"); }
      catch { context.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid redact pattern in instance ${instance.id}` }); }
    }
    const mapped = (status: string | null) => status === null ? null : instance.statusMap[status] ?? "unknown";
    if (mapped(instance.statuses.inProgress) !== "in_progress") context.addIssue({ code: z.ZodIssueCode.custom, message: `statuses.inProgress of ${instance.id} must map to in_progress` });
    if (instance.statuses.waitingInput !== null && mapped(instance.statuses.waitingInput) !== "waiting_input") context.addIssue({ code: z.ZodIssueCode.custom, message: `statuses.waitingInput of ${instance.id} must map to waiting_input` });
    if (instance.statuses.released !== null && mapped(instance.statuses.released) !== "claimable") context.addIssue({ code: z.ZodIssueCode.custom, message: `statuses.released of ${instance.id} must map to claimable` });
    if (instance.statuses.done !== null && mapped(instance.statuses.done) === "claimable") context.addIssue({ code: z.ZodIssueCode.custom, message: `statuses.done of ${instance.id} must not map to claimable` });
  }
});

export type TaskConnectorConfig = z.infer<typeof configSchema>;
export type TaskConnectorInstanceConfig = z.infer<typeof instanceSchema>;

export function parseTaskConnectorConfig(value: unknown): TaskConnectorConfig {
  return configSchema.parse(value);
}

export function emptyTaskConnectorConfig(): TaskConnectorConfig {
  return configSchema.parse({});
}

/** Missing file means no instances. An invalid file throws: a typo must not silently change what gets taken. */
export function readTaskConnectorConfig(root: string): TaskConnectorConfig {
  const path = join(root, TASK_CONNECTOR_CONFIG_FILE);
  if (!existsSync(path)) return emptyTaskConnectorConfig();
  let payload: unknown;
  try { payload = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error(`${TASK_CONNECTOR_CONFIG_FILE} is not valid JSON`); }
  const parsed = configSchema.safeParse(payload);
  if (!parsed.success) throw new Error(`${TASK_CONNECTOR_CONFIG_FILE} is invalid: ${parsed.error.issues.map(issue => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
  return parsed.data;
}

export function executionStateOf(instance: Pick<TaskConnectorInstanceConfig, "statusMap">, rawStatus: string): TaskExecutionState {
  return instance.statusMap[rawStatus] ?? "unknown";
}

export function actorAllowed(instance: Pick<TaskConnectorInstanceConfig, "dispatchers">, actorId: string | null | undefined): boolean {
  if (instance.dispatchers.mode === "any") return true;
  return typeof actorId === "string" && instance.dispatchers.actors.includes(actorId);
}

const NOTICE: Record<string, string> = {
  accepted: "已接单，开始处理。",
  progress: "处理中。",
  question: "需要补充信息才能继续，请在内网查看具体问题后回复。",
  result: "已处理完成，结果请在内网查看。",
  failure: "处理失败，详情请在内网查看。",
  interrupted: "执行中断，需人工核对后重新派单。",
  release: "未能开始处理，已退回。",
};

/**
 * The host-enforced boundary for text leaving the network. Every external
 * comment body passes through here; prompts are not the control.
 */
export function writebackBody(instance: Pick<TaskConnectorInstanceConfig, "writeback">, kind: keyof typeof NOTICE, agentText: string | null): string {
  const notice = NOTICE[kind]!;
  const policy = instance.writeback;
  // Interruption and release wording is the host's own; it never carries Agent text.
  if (policy.content === "notice" || agentText === null || kind === "interrupted" || kind === "release" || kind === "accepted") return notice;
  let body = agentText;
  for (const pattern of policy.redact) body = body.replace(new RegExp(pattern, "gu"), "[已隐去]");
  const cap = policy.content === "full" ? 20_000 : policy.maxChars;
  if (body.length > cap) body = `${body.slice(0, cap)}\n…（已截断，完整内容在内网）`;
  body = body.trim();
  if (body === "") return notice;
  const heading = kind === "question" ? "需要补充信息：" : kind === "result" ? "处理结果：" : kind === "failure" ? "处理失败：" : "进展：";
  return `${heading}\n${body}`;
}
