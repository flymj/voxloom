/**
 * Aone task connector, built on the native `a1` CLI (argv below excludes the binary name).
 *
 * NOT PROBED: none of these command shapes or output fields was exercised against a real Aone.
 * Only `project workitem get <id> -f json` is documented in this repository; every other shape is a
 * plausible guess. Therefore every capability is reported `verified: false`, and the operator can
 * replace any template through `settings.commands` without a code change.
 *
 * Settings (per instance, `host.settings`), validated with zod:
 *   projectSpaceId  string, required. The project space whose work items are polled and created in.
 *   assignee        string, optional. List filter: only items assigned to this account.
 *   labels          string[], optional. List filter, joined with ",".
 *   statuses        string[], optional. List filter (raw statuses), joined with ",".
 *   pageSize        integer 1..100, optional (default 20). Upper bound of one list page.
 *   commands        record, optional. Overrides of COMMANDS below: key -> string[] argv template.
 *   capabilities    optional, DOWNGRADE only: { claim?, activityIds?, operationMarkers?, commentEdit?,
 *                   identity?, createTask? } each may only be "none".
 *
 * Template syntax: an argv element may contain `{name}` placeholders. When an element is exactly one
 * placeholder whose value is empty and the previous element starts with `--`, both are dropped (an
 * unset optional filter). Values are never interpreted by a shell. Bodies travel in argv (the host
 * launch path takes no stdin) and are clipped to fit the per-argument limit; the marker is kept.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  TaskConnectorError,
  type ConnectorActivitiesInput, type ConnectorActivitiesResult, type ConnectorClaimInput,
  type ConnectorCliResult, type ConnectorCommentInput, type ConnectorCreateInput,
  type ConnectorFindOperationInput, type ConnectorFindOperationResult, type ConnectorListInput,
  type ConnectorListResult, type ConnectorStatusInput, type ConnectorWriteResult, type ExternalActivity,
  type ExternalActor, type ExternalTaskSnapshot, type TaskConnector, type TaskConnectorCapabilities,
  type TaskConnectorHost,
} from "../../../src/plugins/task-connector-contract.ts";

/** Every command shape of this adapter. Placeholders: project, id, limit, page, assignee, labels, statuses, body, status, title. */
export const COMMANDS = {
  whoami: ["auth", "whoami", "-f", "json"],
  list: ["project", "workitem", "list", "--project", "{project}", "--page", "{page}", "--page-size", "{limit}",
    "--assignee", "{assignee}", "--label", "{labels}", "--status", "{statuses}", "-f", "json"],
  /** The only shape documented in this repository (task-focused-console-personal-tools design, 5.4). */
  get: ["project", "workitem", "get", "{id}", "-f", "json"],
  comments: ["project", "workitem", "comment", "list", "{id}", "-f", "json"],
  addComment: ["project", "workitem", "comment", "add", "{id}", "--body", "{body}", "-f", "json"],
  setStatus: ["project", "workitem", "update", "{id}", "--status", "{status}", "-f", "json"],
  create: ["project", "workitem", "create", "--project", "{project}", "--title", "{title}",
    "--description", "{body}", "--status", "{status}", "-f", "json"],
} as const satisfies Record<string, readonly string[]>;
type CommandKey = keyof typeof COMMANDS;
const COMMAND_KEYS = Object.keys(COMMANDS) as [CommandKey, ...CommandKey[]];

const NOT_PROBED = "Not probed against real Aone; command shape and output fields are assumptions.";
const COMMAND_TIMEOUT_MS = 60_000;
const MAX_ARG_BYTES = 7000;
const MAX_SEARCH_PAGES = 10;
const CLAIM_SKEW_MS = 60_000;
const CLAIM_TEXT = "voxloom claim";

const settingsSchema = z.object({
  projectSpaceId: z.string().trim().min(1).max(256),
  assignee: z.string().trim().max(256).optional(),
  labels: z.array(z.string().max(128)).max(50).optional(),
  statuses: z.array(z.string().max(128)).max(50).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  commands: z.record(z.enum(COMMAND_KEYS), z.array(z.string().max(1024)).min(1).max(64)).optional(),
  capabilities: z.object({
    claim: z.literal("none"), activityIds: z.literal("none"), operationMarkers: z.literal("none"),
    commentEdit: z.literal("none"), identity: z.literal("none"), createTask: z.literal("none"),
  }).partial().strict().optional(),
}).passthrough();
type Settings = z.infer<typeof settingsSchema>;

const AUTH_PATTERN = /log\s?in\b|unauthori[sz]ed|expired|\b401\b|未登录|请登录|登录|过期/i;
const TRANSIENT_PATTERN = /\b(?:429|500|502|503|504)\b|rate[\s_-]?limit|too many requests|timed? ?out|temporar|unavailable|connection (?:refused|reset)|network|限流|超时/i;
const NOT_FOUND_PATTERN = /\b404\b|not[\s_-]?found|does not exist|不存在|未找到/i;
const AUTH_REASON = /account_unavailable|not_connected|login_required|auth_required|credentials_missing/i;
const UNCERTAIN_REASON = /cleanup|unconfirmed|unknown/i;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function str(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}
function timestamp(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
    if (typeof value === "string" && value.trim() !== "") {
      if (/^\d{9,}$/.test(value)) { const n = Number(value); return n < 1e12 ? n * 1000 : n; }
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}
function actor(value: unknown): ExternalActor | null {
  if (typeof value === "string" && value.trim() !== "") return { id: value, displayName: null };
  if (typeof value === "number") return { id: String(value), displayName: null };
  if (!isRecord(value)) return null;
  const id = str(value, ["id", "userId", "workNo", "empId", "account", "login", "username", "name"]);
  if (id === null) return null;
  return { id, displayName: str(value, ["displayName", "nickName", "nickname", "realName", "name"]) };
}
function statusText(record: Record<string, unknown>): string | null {
  for (const key of ["status", "statusName", "state", "workitemStatus"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (isRecord(value)) { const inner = str(value, ["name", "displayName", "identifier", "id"]); if (inner) return inner; }
  }
  return null;
}
function extractList(value: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value) || depth > 3) return null;
  for (const key of ["items", "workitems", "workItems", "list", "result", "data", "records", "comments", "activities"]) {
    if (key in value) { const found = extractList(value[key], depth + 1); if (found) return found; }
  }
  return null;
}
function unwrapObject(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  for (const key of ["workitem", "workItem", "item", "result", "data"]) {
    const inner = value[key];
    if (isRecord(inner)) return unwrapObject(inner) ?? inner;
  }
  return value;
}
function snapshotOf(raw: unknown): ExternalTaskSnapshot {
  const record = unwrapObject(raw);
  if (!record) throw new TaskConnectorError("rejected", "work item is not an object");
  const externalId = str(record, ["id", "identifier", "workitemId", "workItemId", "serialNumber"]);
  const rawStatus = statusText(record);
  if (externalId === null || rawStatus === null) throw new TaskConnectorError("rejected", "work item lacks id or status");
  return {
    externalId, url: str(record, ["url", "link", "htmlUrl", "webUrl"]),
    title: str(record, ["title", "subject", "name"]) ?? "",
    body: str(record, ["description", "content", "body", "detail"]) ?? "",
    rawStatus,
    version: str(record, ["version", "revision", "gmtModified", "updatedAt", "modifiedAt", "updated_at"]),
    creator: actor(record.creator ?? record.reporter ?? record.createdBy),
    assignee: actor(record.assignee ?? record.assignedTo ?? record.owner),
    updatedBy: actor(record.updatedBy ?? record.modifier ?? record.lastModifiedBy),
    updatedAt: timestamp(record, ["gmtModified", "updatedAt", "modifiedAt", "updated_at", "updateTime"]),
  };
}
function activityOf(raw: unknown): ExternalActivity {
  if (!isRecord(raw)) throw new TaskConnectorError("rejected", "activity is not an object");
  const record = raw;
  const author = actor(record.author ?? record.creator ?? record.user ?? record.createdBy);
  const occurredAt = timestamp(record, ["createdAt", "gmtCreate", "created", "created_at", "timestamp", "time", "createTime"]);
  const body = str(record, ["content", "body", "text", "comment", "message", "description"]) ?? "";
  const nativeId = str(record, ["id", "commentId", "activityId", "uuid"]);
  const type = (str(record, ["type", "kind", "action"]) ?? "").toLowerCase();
  const toStatus = str(record, ["toStatus", "newStatus", "to"]);
  const statusChange = /status|transition/.test(type) || (toStatus !== null && body === "");
  return {
    activityId: nativeId ?? `derived-${sha(`${author?.id ?? ""}|${occurredAt ?? ""}|${body}`).slice(0, 32)}`,
    kind: statusChange ? "status_change" : (type === "" || /comment|reply/.test(type)) ? "comment" : "other",
    author, occurredAt, body, toRawStatus: statusChange ? toStatus : null,
    rawRef: nativeId,
  };
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text.trim()); } catch { throw new TaskConnectorError("rejected", "output is not JSON"); }
}
function safeJson(text: string): unknown { try { return JSON.parse(text.trim()); } catch { return undefined; } }
function logicalFailure(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const failed = body.success === false || body.ok === false || (typeof body.error === "string" && body.error !== "") || isRecord(body.error);
  if (!failed) return null;
  const parts = [body.error, body.errorMessage, body.message, body.msg].map(item => typeof item === "string" ? item : isRecord(item) ? JSON.stringify(item).slice(0, 300) : "").filter(Boolean);
  return parts.join(" ").slice(0, 500) || "error";
}
function clip(text: string, bytes: number): string {
  const clean = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (Buffer.byteLength(clean) <= bytes) return clean;
  let out = clean;
  while (Buffer.byteLength(out) > bytes - 3) out = out.slice(0, Math.max(0, Math.floor(out.length * 0.9)));
  return `${out}...`;
}
/** The marker rides at the end of the text, after any truncation, so it is always findable. */
function markerBody(body: string, marker: string): string {
  const base = body.split(marker).join("").trim();
  return `${clip(base, MAX_ARG_BYTES - Buffer.byteLength(marker) - 2)}\n${marker}`.trim();
}
function render(template: readonly string[], values: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const element of template) {
    const whole = /^\{(\w+)\}$/.exec(element);
    if (whole && (values[whole[1]!] ?? "") === "" && out.length > 0 && out[out.length - 1]!.startsWith("--")) { out.pop(); continue; }
    out.push(element.replace(/\{(\w+)\}/g, (_m, name: string) => clip(values[name] ?? "", MAX_ARG_BYTES)));
  }
  return out;
}

type ReadOutcome = { ok: true; body: unknown } | { ok: false; error: TaskConnectorError; notFound: boolean };
type WriteClass = { kind: "applied"; body: unknown } | { kind: "failed" | "unknown"; detail: string };

export function createTaskConnector(host: TaskConnectorHost): TaskConnector {
  let parsed: { ok: true; value: Settings } | { ok: false; reason: string } | undefined;
  function settings(): Settings {
    if (!parsed) {
      const result = settingsSchema.safeParse(host.settings);
      parsed = result.success ? { ok: true, value: result.data } : { ok: false, reason: result.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300) };
    }
    if (!parsed.ok) throw new TaskConnectorError("rejected", `connector settings invalid: ${parsed.reason}`);
    return parsed.value;
  }
  const settingsOrNull = (): Settings | null => { try { return settings(); } catch { return null; } };

  function argvFor(key: CommandKey, values: Record<string, string>): string[] {
    const s = settings();
    return render(s.commands?.[key] ?? COMMANDS[key], { project: s.projectSpaceId, ...values });
  }
  function filterValues(page: number, limit: number, filtered: boolean): Record<string, string> {
    const s = settings();
    return {
      page: String(page), limit: String(limit), assignee: filtered ? s.assignee ?? "" : "",
      labels: filtered ? (s.labels ?? []).join(",") : "", statuses: filtered ? (s.statuses ?? []).join(",") : "",
    };
  }

  async function exec(argv: string[]): Promise<ConnectorCliResult> {
    try { return await host.exec(argv, { timeoutMs: COMMAND_TIMEOUT_MS }); }
    catch { return { status: "failed", returncode: null, stdout: "", stderr: "", truncated: false, reason: "exec_threw" }; }
  }
  function readFailure(result: ConnectorCliResult): TaskConnectorError | null {
    if (result.reason !== null) return new TaskConnectorError(AUTH_REASON.test(result.reason) ? "auth_required" : "unavailable", `host refused: ${result.reason}`);
    if (result.status === "timeout" || result.status === "cancelled") return new TaskConnectorError("unavailable", `command ${result.status}`);
    if (result.status === "failed" && result.returncode === null) return new TaskConnectorError("unavailable", "command did not run to completion");
    if (result.returncode !== 0) {
      const text = `${result.stderr.slice(0, 2000)}\n${logicalFailure(safeJson(result.stdout)) ?? ""}`;
      if (AUTH_PATTERN.test(text)) return new TaskConnectorError("auth_required", "credentials missing or expired");
      if (TRANSIENT_PATTERN.test(text)) return new TaskConnectorError("unavailable", "transient error");
      return new TaskConnectorError("rejected", `command exited ${result.returncode}: ${result.stderr.slice(0, 200).trim()} ${result.stdout.slice(0, 200).trim()}`.trim());
    }
    if (result.truncated) return new TaskConnectorError("rejected", "output truncated");
    const logical = logicalFailure(safeJson(result.stdout));
    if (logical !== null) {
      if (AUTH_PATTERN.test(logical)) return new TaskConnectorError("auth_required", "credentials missing or expired");
      if (TRANSIENT_PATTERN.test(logical)) return new TaskConnectorError("unavailable", "transient error");
      return new TaskConnectorError("rejected", `reported failure: ${logical.slice(0, 200)}`);
    }
    return null;
  }
  async function read(argv: string[]): Promise<ReadOutcome> {
    const result = await exec(argv);
    const failure = readFailure(result);
    if (failure) return { ok: false, error: failure, notFound: failure.code === "rejected" && NOT_FOUND_PATTERN.test(`${result.stderr} ${result.stdout.slice(0, 500)}`) };
    try { return { ok: true, body: parseJson(result.stdout) }; }
    catch (error) { return { ok: false, error: error as TaskConnectorError, notFound: false }; }
  }
  async function readOrThrow(argv: string[]): Promise<unknown> {
    const outcome = await read(argv);
    if (!outcome.ok) throw outcome.error;
    return outcome.body;
  }
  async function write(argv: string[]): Promise<WriteClass> {
    const result = await exec(argv);
    if (result.reason !== null) return UNCERTAIN_REASON.test(result.reason) ? { kind: "unknown", detail: `host: ${result.reason}` } : { kind: "failed", detail: `host refused: ${result.reason}` };
    if (result.status === "timeout" || result.status === "cancelled") return { kind: "unknown", detail: `command ${result.status}` };
    if (result.status === "failed" && result.returncode === null) return { kind: "unknown", detail: "command did not complete" };
    if (result.returncode !== 0) {
      if (result.truncated) return { kind: "unknown", detail: "failure output truncated" };
      return { kind: "failed", detail: `exit ${result.returncode}: ${result.stderr.slice(0, 200).trim()}` };
    }
    if (result.truncated) return { kind: "unknown", detail: "output truncated" };
    const body = safeJson(result.stdout);
    if (body === undefined || body === null || typeof body !== "object") return { kind: "unknown", detail: "success output unparseable" };
    const logical = logicalFailure(body);
    if (logical !== null) return { kind: "failed", detail: `reported failure: ${logical.slice(0, 200)}` };
    return { kind: "applied", body };
  }
  const written = (outcome: WriteClass, externalRef: string | null = null): ConnectorWriteResult =>
    outcome.kind === "applied" ? { outcome: "applied", externalRef } : { outcome: outcome.kind, externalRef: null, detail: outcome.detail };
  const refOf = (body: unknown): string | null => { const record = unwrapObject(body); return record ? str(record, ["id", "commentId", "identifier", "workitemId", "workItemId", "serialNumber"]) : null; };

  async function fetchTask(externalId: string): Promise<ExternalTaskSnapshot | null> {
    const outcome = await read(argvFor("get", { id: externalId }));
    if (!outcome.ok) { if (outcome.notFound) return null; throw outcome.error; }
    return snapshotOf(outcome.body);
  }
  async function fetchComments(externalId: string): Promise<ExternalActivity[]> {
    const list = extractList(await readOrThrow(argvFor("comments", { id: externalId })));
    if (!list) throw new TaskConnectorError("rejected", "comment list not recognised");
    return list.map(activityOf).map((item, index) => ({ item, index }))
      .sort((a, b) => (a.item.occurredAt ?? 0) - (b.item.occurredAt ?? 0) || a.index - b.index).map(entry => entry.item);
  }

  const connector: TaskConnector = {
    capabilities(): TaskConnectorCapabilities {
      const down = settingsOrNull()?.capabilities ?? {};
      const note = (extra: string) => `${NOT_PROBED} ${extra}`;
      return {
        claim: { support: down.claim === "none" ? "none" : "detect", verified: false, note: note("Write status, leave a marker comment, read back; not atomic.") },
        activityIds: { support: down.activityIds === "none" ? "none" : "derived", verified: false, note: note("A native id is used when the output carries one, else derived from author, time and body hash.") },
        operationMarkers: { support: down.operationMarkers === "none" ? "none" : "readable", verified: false, note: note("The marker is appended to comment and description text.") },
        commentEdit: { support: "none", verified: false, note: note("Progress comments are appended, never edited.") },
        identity: { support: down.identity === "none" ? "none" : "supported", verified: false, note: note("Via the auth whoami command.") },
        createTask: { support: down.createTask === "none" ? "none" : "supported", verified: false, note: note("Via the work item create command.") },
      };
    },
    async whoami() {
      if (connector.capabilities().identity.support === "none") return null;
      const record = unwrapObject(await readOrThrow(argvFor("whoami", {})));
      return record ? actor(record) : null;
    },
    async listTasks(input: ConnectorListInput): Promise<ConnectorListResult> {
      const s = settings();
      const limit = Math.max(1, Math.min(input.limit, s.pageSize ?? 20, 100));
      const page = input.cursor === null ? 1 : Number(input.cursor);
      if (!Number.isInteger(page) || page < 1) throw new TaskConnectorError("rejected", "invalid cursor");
      const list = extractList(await readOrThrow(argvFor("list", filterValues(page, limit, true))));
      if (!list) throw new TaskConnectorError("rejected", "work item list not recognised");
      return { items: list.map(snapshotOf), nextCursor: list.length >= limit ? String(page + 1) : null };
    },
    getTask: fetchTask,
    async listActivities(input: ConnectorActivitiesInput): Promise<ConnectorActivitiesResult> {
      const all = await fetchComments(input.externalId);
      const index = input.after === null ? -1 : all.findIndex(item => item.activityId === input.after);
      const items = all.slice(index + 1, index + 1 + input.limit);
      return { items, cursor: items.length ? items[items.length - 1]!.activityId : input.after };
    },
    async claim(input: ConnectorClaimInput): Promise<ConnectorWriteResult> {
      if (connector.capabilities().claim.support === "none") return { outcome: "failed", externalRef: null, detail: "claim_unsupported" };
      const started = host.now();
      let before: ExternalTaskSnapshot | null;
      try { before = await fetchTask(input.externalId); }
      catch (error) { return { outcome: "failed", externalRef: null, detail: `pre-read failed: ${(error as Error).message}` }; }
      if (!before) return { outcome: "failed", externalRef: null, detail: "task not found" };
      if (before.rawStatus !== input.expectedRawStatus || (input.expectedVersion !== null && before.version !== null && before.version !== input.expectedVersion)) {
        return { outcome: "conflict", externalRef: null, snapshot: before, detail: `status is ${before.rawStatus}` };
      }
      const status = await write(argvFor("setStatus", { id: input.externalId, status: input.targetRawStatus }));
      if (status.kind !== "applied") return written(status);
      const comment = await write(argvFor("addComment", { id: input.externalId, body: markerBody(CLAIM_TEXT, input.marker) }));
      if (comment.kind !== "applied") return { outcome: "unknown", externalRef: null, detail: `status written, marker comment ${comment.kind}: ${comment.detail}` };
      try {
        const [after, comments] = await Promise.all([fetchTask(input.externalId), fetchComments(input.externalId)]);
        if (!after) return { outcome: "unknown", externalRef: null, detail: "task vanished on read-back" };
        if (after.rawStatus !== input.targetRawStatus) return { outcome: "conflict", externalRef: null, snapshot: after, detail: `status is ${after.rawStatus} after write` };
        const ours = comments.find(item => item.body.includes(input.marker));
        if (!ours) return { outcome: "unknown", externalRef: null, snapshot: after, detail: "marker comment not visible on read-back" };
        const earlier = comments.find(item => item !== ours && !item.body.includes(input.marker)
          && new RegExp(`${CLAIM_TEXT}\\s+\\[voxloom-op:[A-Za-z0-9_-]{8,64}\\]`).test(item.body)
          && item.occurredAt !== null && item.occurredAt >= started - CLAIM_SKEW_MS && (ours.occurredAt === null || item.occurredAt <= ours.occurredAt));
        if (earlier) return { outcome: "conflict", externalRef: null, snapshot: after, detail: "another claim marker is older" };
        return { outcome: "applied", externalRef: ours.rawRef, snapshot: after };
      } catch (error) {
        return { outcome: "unknown", externalRef: null, detail: `read-back failed: ${(error as Error).message}` };
      }
    },
    async comment(input: ConnectorCommentInput): Promise<ConnectorWriteResult> {
      const outcome = await write(argvFor("addComment", { id: input.externalId, body: markerBody(input.body, input.marker) }));
      return written(outcome, outcome.kind === "applied" ? refOf(outcome.body) : null);
    },
    async setStatus(input: ConnectorStatusInput): Promise<ConnectorWriteResult> {
      return written(await write(argvFor("setStatus", { id: input.externalId, status: input.targetRawStatus })));
    },
    async createTask(input: ConnectorCreateInput): Promise<ConnectorWriteResult> {
      if (connector.capabilities().createTask.support === "none") return { outcome: "failed", externalRef: null, detail: "create_unsupported" };
      const outcome = await write(argvFor("create", { title: input.title, body: markerBody(input.body, input.marker), status: input.initialRawStatus ?? "" }));
      if (outcome.kind !== "applied") return written(outcome);
      const ref = refOf(outcome.body);
      // Without an id the created task cannot be addressed; the host reconciles through findOperation.
      return ref ? { outcome: "applied", externalRef: ref } : { outcome: "unknown", externalRef: null, detail: "created but no id in output" };
    },
    async findOperation(input: ConnectorFindOperationInput): Promise<ConnectorFindOperationResult> {
      const unknown: ConnectorFindOperationResult = { state: "unknown", externalRef: null };
      try {
        if (input.kind === "status") {
          if (input.externalId === null || !input.targetRawStatus) return unknown;
          const task = await fetchTask(input.externalId);
          return task === null ? unknown : { state: task.rawStatus === input.targetRawStatus ? "present" : "absent", externalRef: null };
        }
        if (connector.capabilities().operationMarkers.support === "none") return unknown;
        if (input.kind === "create") {
          const limit = Math.min(settings().pageSize ?? 20, 100);
          let sawBody = false;
          for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
            const list = extractList(await readOrThrow(argvFor("list", filterValues(page, limit, false))));
            if (!list) return unknown;
            for (const raw of list) {
              const item = snapshotOf(raw);
              if (item.body !== "") sawBody = true;
              if (item.body.includes(input.marker)) return { state: "present", externalRef: item.externalId };
            }
            if (list.length < limit) return sawBody || list.length === 0 ? { state: "absent", externalRef: null } : unknown;
          }
          return unknown;
        }
        if (input.externalId === null) return unknown;
        const found = (await fetchComments(input.externalId)).find(item => item.body.includes(input.marker));
        if (input.kind === "comment") return found ? { state: "present", externalRef: found.rawRef } : { state: "absent", externalRef: null };
        if (!found) return { state: "absent", externalRef: null };
        if (!input.targetRawStatus) return unknown;
        const task = await fetchTask(input.externalId);
        if (task === null) return unknown;
        return task.rawStatus === input.targetRawStatus ? { state: "present", externalRef: found.rawRef } : { state: "absent", externalRef: null };
      } catch { return unknown; }
    },
  };
  return connector;
}
