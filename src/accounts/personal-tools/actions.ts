import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";
import type { PersonalActionId, PersonalProvider } from "./model.ts";

export type PersonalExecutable = "a1" | "acode" | "dws";
export type PersonalActionEffect = "read" | "write";

export interface PersonalActionArgumentSchema {
  type: "string" | "integer";
  description?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: "date-time";
  minimum?: number;
  maximum?: number;
  default?: number;
}
export interface PersonalActionInputSchema {
  type: "object";
  properties: Record<string, PersonalActionArgumentSchema>;
  required: string[];
  additionalProperties: false;
}
export interface PersonalActionDescriptor {
  actionId: PersonalActionId;
  title: string;
  provider: PersonalProvider;
  effect: PersonalActionEffect;
  requiredCapability: PersonalExecutable;
  inputSchema: PersonalActionInputSchema;
}
export interface PreparedPersonalAction {
  actionId: PersonalActionId;
  provider: PersonalProvider;
  executable: PersonalExecutable;
  argv: string[];
  effect: PersonalActionEffect;
  normalizedArguments: Record<string, unknown>;
  argumentsDigest: string;
  /** Caller-private review text, not log-safe text or evidence of provider success. */
  targetSummary: string;
  effectSummary: string;
}

const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
const IDENTIFIER = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const REPOSITORY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/;
const TEXT = /^(?!\s*$)[^\u0000-\u001f\u007f-\u009f]+$/;
// Do not run URL normalization before validating: it can hide traversal, escaped separators or credentials.
// Only the known node permalink form is supported; other provider URL forms need separate conformance.
const NODE = /^(?:[A-Za-z0-9_][A-Za-z0-9_-]*|https:\/\/alidocs\.dingtalk\.com(?::443)?\/i\/nodes\/[A-Za-z0-9_][A-Za-z0-9_-]*)$/;
const DEADLINE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
// DingTalk openConversationId: an opaque base64-like identifier, never a group name, path or URL.
const CONVERSATION = /^[A-Za-z0-9_+\/=-]{1,256}$/;

function stringSchema(maxLength: number, pattern: RegExp, description: string): PersonalActionArgumentSchema {
  return { type: "string", minLength: 1, maxLength, pattern: pattern.source, description };
}
function inputSchema(properties: PersonalActionInputSchema["properties"], required: string[]): PersonalActionInputSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

const DESCRIPTORS: PersonalActionDescriptor[] = [
  {
    actionId: "a1.workitem.get", title: "Read an Aone work item", provider: "a1", effect: "read", requiredCapability: "a1",
    inputSchema: inputSchema({ id: stringSchema(256, IDENTIFIER, "Explicit work item ID; letters, digits, underscores and hyphens, not starting with a hyphen.") }, ["id"]),
  },
  {
    actionId: "a1.ci.run.get", title: "Read an Aone CI run", provider: "a1", effect: "read", requiredCapability: "a1",
    inputSchema: inputSchema({
      runId: stringSchema(256, IDENTIFIER, "Explicit CI run ID; never the current branch's latest run."),
      repository: stringSchema(512, REPOSITORY, "Explicit group/project path, with optional subgroups; segments start with a letter, digit or underscore."),
    }, ["runId", "repository"]),
  },
  {
    actionId: "acode.project.get", title: "Read a Code project", provider: "a1", effect: "read", requiredCapability: "acode",
    inputSchema: inputSchema({
      repository: stringSchema(512, REPOSITORY, "Explicit group/project path, with optional subgroups; never a local path or URL."),
    }, ["repository"]),
  },
  {
    actionId: "dws.doc.search", title: "Search DingTalk documents", provider: "dws", effect: "read", requiredCapability: "dws",
    inputSchema: inputSchema({
      query: stringSchema(1000, TEXT, "Nonblank search text, without control characters; preserved literally."),
      limit: { type: "integer", minimum: 1, maximum: 30, default: 10 },
    }, ["query"]),
  },
  {
    actionId: "dws.doc.fetch", title: "Read a DingTalk document", provider: "dws", effect: "read", requiredCapability: "dws",
    inputSchema: inputSchema({
      node: stringSchema(2048, NODE, "Opaque node ID or https://alidocs.dingtalk.com[:443]/i/nodes/<id>; no query, fragment or other URL form."),
    }, ["node"]),
  },
  {
    actionId: "dws.chat.messages", title: "Read DingTalk group messages", provider: "dws", effect: "read", requiredCapability: "dws",
    inputSchema: inputSchema({
      group: stringSchema(256, CONVERSATION, "Explicit openConversationId of the group (opaque base64-like ID); never a group name, path or URL."),
      start: { ...stringSchema(35, DEADLINE, "Range start: ISO 8601 calendar timestamp with seconds, explicit Z or ±HH:MM zone, optional 1..3 fractional digits."), format: "date-time" },
      end: { ...stringSchema(35, DEADLINE, "Range end (exclusive), strictly after start; same ISO 8601 form."), format: "date-time" },
      limit: { type: "integer", minimum: 1, maximum: 300, default: 300 },
    }, ["group", "start", "end"]),
  },
  {
    actionId: "dws.todo.self.create", title: "Create a task for yourself", provider: "dws", effect: "write", requiredCapability: "dws",
    inputSchema: inputSchema({
      title: stringSchema(500, TEXT, "Nonblank task title, without control characters; preserved literally."),
      dueAt: {
        ...stringSchema(35, DEADLINE, "Task deadline, not a reminder rule: valid ISO 8601 calendar timestamp with seconds, explicit Z or ±HH:MM zone, and optional 1..3 fractional digits."),
        format: "date-time",
      },
    }, ["title"]),
  },
];

function invalidArguments(): never {
  throw new TypeError("Invalid personal action arguments");
}

function validDeadline(value: string): boolean {
  const match = DEADLINE.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]!;
}

/** Read only enumerable own data properties; never invoke getters, toJSON or coercion hooks. */
function normalizeArguments(value: unknown, schema: PersonalActionInputSchema): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || isProxy(value)) invalidArguments();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalidArguments();
  const keys = Reflect.ownKeys(value);
  if (keys.length > Object.keys(schema.properties).length) invalidArguments();
  const data: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== "string" || !Object.hasOwn(schema.properties, key)) invalidArguments();
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !("value" in property) || property.value === undefined) invalidArguments();
    data[key] = property.value;
  }
  for (const key of schema.required) if (!Object.hasOwn(data, key)) invalidArguments();

  const normalized: Record<string, unknown> = {};
  // These flat business shapes contain only strings and integers. Sorted keys give the store's canonical JSON.
  for (const key of Object.keys(schema.properties).sort()) {
    const rule = schema.properties[key]!;
    if (!Object.hasOwn(data, key)) {
      if (rule.default !== undefined) normalized[key] = rule.default;
      continue;
    }
    const item = data[key];
    if (rule.type === "integer") {
      if (typeof item !== "number" || !Number.isSafeInteger(item)
        || item < rule.minimum! || item > rule.maximum!) invalidArguments();
    } else {
      if (typeof item !== "string" || item.length < rule.minLength! || item.length > rule.maxLength!
        || CONTROLS.test(item) || !item.isWellFormed()) invalidArguments();
      if (rule.pattern && !new RegExp(rule.pattern).test(item)) {
        if (key === "node") throw new TypeError("Unsupported document node identifier or URL form");
        invalidArguments();
      }
      if (rule.format === "date-time" && !validDeadline(item)) invalidArguments();
    }
    normalized[key] = item;
  }
  return normalized;
}

/** Fresh JSON-only descriptors; mutation cannot change the private catalog or its validation rules. */
export function listPersonalActions(): PersonalActionDescriptor[] {
  return structuredClone(DESCRIPTORS);
}
/** Legacy fixed-action wrappers the native CLI path replaces: every a1/acode catalog wrapper, listed explicitly so catalog growth stays a conscious decision. */
export const LEGACY_WRAPPER_ACTION_PREFIXES: readonly string[] = ["a1.", "acode."];
/** With the native bridge live the legacy wrappers leave the policy; without it they stay the only route. */
export function applyLegacyWrapperPolicy(actionIds: readonly string[], nativeBridgeActive: boolean): string[] {
  if (!nativeBridgeActive) return [...actionIds];
  return actionIds.filter(id => !LEGACY_WRAPPER_ACTION_PREFIXES.some(prefix => id.startsWith(prefix)));
}

/** Preparation only: no provider I/O, credentials, execution, approval, output parsing or success claims. */
export function preparePersonalAction(actionId: unknown, args: unknown): PreparedPersonalAction {
  const descriptor = typeof actionId === "string" ? DESCRIPTORS.find((item) => item.actionId === actionId) : undefined;
  if (!descriptor) throw new TypeError("Unknown personal action");
  const normalizedArguments = normalizeArguments(args, descriptor.inputSchema);
  const argumentsDigest = createHash("sha256").update(JSON.stringify(normalizedArguments)).digest("hex");
  const prepare = (argv: string[], targetSummary: string, effectSummary: string): PreparedPersonalAction => ({
    actionId: descriptor.actionId, provider: descriptor.provider, executable: descriptor.requiredCapability,
    argv, effect: descriptor.effect, normalizedArguments, argumentsDigest,
    // Store approval summaries are bounded to 1024 units. Long read-only node targets are visibly abbreviated.
    targetSummary: targetSummary.length > 1024 ? `${targetSummary.slice(0, 1021)}...` : targetSummary,
    effectSummary,
  });

  switch (descriptor.actionId) {
    case "a1.workitem.get": {
      const id = normalizedArguments.id as string;
      return prepare(["project", "workitem", "get", id, "-f", "json"], `Work item ${id}`, "Read work item details.");
    }
    case "a1.ci.run.get": {
      const runId = normalizedArguments.runId as string;
      const repository = normalizedArguments.repository as string;
      return prepare(["ci", "run", "get", runId, "--repo", repository, "-f", "json"],
        `CI run ${runId} in ${repository}`, "Read CI run details.");
    }
    case "acode.project.get": {
      const repository = normalizedArguments.repository as string;
      return prepare(["--json", "project", "get", repository], `Repository ${repository}`, "Read project metadata.");
    }
    case "dws.doc.search": {
      const query = normalizedArguments.query as string;
      const limit = normalizedArguments.limit as number;
      return prepare(["doc", "+search", `--query=${query}`, "--limit", String(limit), "-f", "json"],
        `Documents matching: ${query}`, `Search documents (up to ${limit} results).`);
    }
    case "dws.doc.fetch": {
      const node = normalizedArguments.node as string;
      return prepare(["doc", "+fetch", `--node=${node}`, "-f", "json"], `Document ${node}`, "Read document content.");
    }
    case "dws.chat.messages": {
      const group = normalizedArguments.group as string;
      const start = normalizedArguments.start as string;
      const end = normalizedArguments.end as string;
      const limit = normalizedArguments.limit as number;
      if (Date.parse(end) <= Date.parse(start)) invalidArguments();
      // Mirrors the proven twin history ledger read (digital-twin/history-parser.ts historyArgv):
      // asc order, at most 3 pages, bounded items, JSON output. Read-only; never --yes.
      return prepare(["chat", "+chat-messages", "--group", group, "--start", start, "--end", end,
        "--order", "asc", "--page-all", "--page-limit", "3", "--max-items", String(limit), "--format", "json"],
      `Group ${group}`, `Read group messages in [${start}, ${end}) (up to ${limit}).`);
    }
    case "dws.todo.self.create": {
      const title = normalizedArguments.title as string;
      const dueAt = normalizedArguments.dueAt as string | undefined;
      const argv = ["todo", "+remind", `--task=${title}`];
      if (dueAt !== undefined) argv.push(`--at=${dueAt}`);
      argv.push("-f", "json");
      // The pinned CLI resolves self. Only the parent executor may add --yes after exact caller approval.
      return prepare(argv, "Authenticated CLI user (self)",
        `Create one task: ${title}; ${dueAt === undefined ? "no deadline" : `deadline ${dueAt}`}.`);
    }
  }
}
