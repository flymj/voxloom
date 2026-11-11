import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  TaskConnectorError,
  type ConnectorActivitiesInput,
  type ConnectorActivitiesResult,
  type ConnectorClaimInput,
  type ConnectorCommentInput,
  type ConnectorCreateInput,
  type ConnectorFindOperationInput,
  type ConnectorFindOperationResult,
  type ConnectorListInput,
  type ConnectorListResult,
  type ConnectorStatusInput,
  type ConnectorWriteResult,
  type ExternalActivity,
  type ExternalActor,
  type ExternalTaskSnapshot,
  type TaskConnector,
  type TaskConnectorCapabilities,
  type TaskConnectorHost,
} from "../../plugins/task-connector-contract.ts";

/**
 * Reference connector: a task board kept in memory, optionally mirrored to one
 * JSON file. It knows nothing about any real task system. It exists to test
 * Task Core and the router end to end, and to let an operator rehearse an
 * instance (edit the JSON file by hand, watch the router take the task).
 *
 * Because it is its own "external system", its capabilities are exact: the
 * claim is a real compare-and-set on status and version.
 */

const actorSchema = z.object({ id: z.string().min(1), displayName: z.string().nullable().default(null) }).strict();
const activitySchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["comment", "status_change", "other"]),
  author: actorSchema.nullable().default(null),
  at: z.number().int().nullable().default(null),
  body: z.string().default(""),
  toStatus: z.string().nullable().default(null),
}).strict();
const taskSchema = z.object({
  id: z.string().min(1),
  title: z.string().default(""),
  body: z.string().default(""),
  status: z.string().min(1),
  version: z.number().int().min(0).default(0),
  url: z.string().nullable().default(null),
  creator: actorSchema.nullable().default(null),
  assignee: actorSchema.nullable().default(null),
  updatedBy: actorSchema.nullable().default(null),
  updatedAt: z.number().int().nullable().default(null),
  activities: z.array(activitySchema).default([]),
}).strict();
const boardSchema = z.object({ tasks: z.array(taskSchema).default([]) }).strict();

export type ReferenceTask = z.infer<typeof taskSchema>;
export type ReferenceActivity = z.infer<typeof activitySchema>;

const settingsSchema = z.object({
  /** JSON file holding the board. Omitted: memory only. */
  file: z.string().min(1).optional(),
  /** The account this connector writes as. */
  actor: actorSchema.default({ id: "reference-router", displayName: "Reference Router" }),
  /** Only tasks whose status is listed are returned by `listTasks`; omitted: all. */
  statuses: z.array(z.string().min(1)).optional(),
}).passthrough();

export class ReferenceTaskBoard {
  #tasks: ReferenceTask[] = [];
  readonly #file: string | null;

  constructor(file: string | null = null) {
    this.#file = file;
    this.#load();
  }

  #load(): void {
    if (this.#file === null || !existsSync(this.#file)) return;
    let payload: unknown;
    try { payload = JSON.parse(readFileSync(this.#file, "utf8")); }
    catch { throw new TaskConnectorError("rejected", "reference board file is not valid JSON"); }
    const parsed = boardSchema.safeParse(payload);
    if (!parsed.success) throw new TaskConnectorError("rejected", "reference board file is invalid");
    this.#tasks = parsed.data.tasks;
  }

  #save(): void {
    if (this.#file === null) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.${randomUUID().replaceAll("-", "")}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ tasks: this.#tasks }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.#file);
  }

  /** Every read reloads the file so hand edits are seen; every write goes through here. */
  #mutate<T>(fn: (tasks: ReferenceTask[]) => T): T {
    this.#load();
    const result = fn(this.#tasks);
    this.#save();
    return result;
  }

  tasks(): ReferenceTask[] {
    this.#load();
    return structuredClone(this.#tasks);
  }

  task(id: string): ReferenceTask | null {
    return this.tasks().find(item => item.id === id) ?? null;
  }

  /** Acts as a person (or the connector) in the external system. */
  add(input: { id?: string; title: string; body?: string; status: string; creator?: ExternalActor | null; assignee?: ExternalActor | null; url?: string | null; at?: number }): ReferenceTask {
    return this.#mutate(tasks => {
      const task = taskSchema.parse({ id: input.id ?? `REF-${tasks.length + 1}`, title: input.title, body: input.body ?? "", status: input.status, url: input.url ?? null, creator: input.creator ?? null, assignee: input.assignee ?? null, updatedBy: input.creator ?? null, updatedAt: input.at ?? null });
      if (tasks.some(item => item.id === task.id)) throw new TaskConnectorError("rejected", "duplicate task id");
      tasks.push(task);
      return structuredClone(task);
    });
  }

  comment(taskId: string, author: ExternalActor | null, body: string, at: number | null = null): ReferenceActivity {
    return this.#mutate(tasks => {
      const task = tasks.find(item => item.id === taskId);
      if (!task) throw new TaskConnectorError("rejected", "task not found");
      const activity: ReferenceActivity = { id: `a${task.activities.length + 1}`, kind: "comment", author, at, body, toStatus: null };
      task.activities.push(activity);
      task.version += 1;
      return structuredClone(activity);
    });
  }

  editComment(taskId: string, activityId: string, body: string): boolean {
    return this.#mutate(tasks => {
      const activity = tasks.find(item => item.id === taskId)?.activities.find(item => item.id === activityId && item.kind === "comment");
      if (!activity) return false;
      activity.body = body;
      return true;
    });
  }

  /** `expected` makes it a compare-and-set; returns false when the task moved. */
  setStatus(taskId: string, status: string, author: ExternalActor | null, at: number | null = null, expected?: { status: string; version: number | null }): boolean {
    return this.#mutate(tasks => {
      const task = tasks.find(item => item.id === taskId);
      if (!task) throw new TaskConnectorError("rejected", "task not found");
      if (expected && (task.status !== expected.status || (expected.version !== null && task.version !== expected.version))) return false;
      if (task.status === status) return true;
      task.status = status;
      task.version += 1;
      task.updatedBy = author;
      task.updatedAt = at;
      task.activities.push({ id: `a${task.activities.length + 1}`, kind: "status_change", author, at, body: `status → ${status}`, toStatus: status });
      return true;
    });
  }
}

function snapshot(task: ReferenceTask): ExternalTaskSnapshot {
  return { externalId: task.id, url: task.url, title: task.title, body: task.body, rawStatus: task.status, version: String(task.version), creator: task.creator, assignee: task.assignee, updatedBy: task.updatedBy, updatedAt: task.updatedAt };
}

function activity(item: ReferenceActivity): ExternalActivity {
  return { activityId: item.id, kind: item.kind, author: item.author, occurredAt: item.at, body: item.body, toRawStatus: item.toStatus, rawRef: item.id };
}

const exact = <S extends string>(support: S) => ({ support, verified: true });

export function createReferenceConnectorOn(board: ReferenceTaskBoard, options: { actor: ExternalActor; statuses?: readonly string[]; now: () => number }): TaskConnector {
  const { actor, now } = options;
  const applied = (externalRef: string | null, task: ReferenceTask | null): ConnectorWriteResult => ({ outcome: "applied", externalRef, snapshot: task ? snapshot(task) : null });
  return {
    capabilities(): TaskConnectorCapabilities {
      return { claim: exact("atomic"), activityIds: exact("stable"), operationMarkers: exact("readable"), commentEdit: exact("supported"), identity: exact("supported"), createTask: exact("supported") };
    },
    async whoami() { return actor; },
    async listTasks(input: ConnectorListInput): Promise<ConnectorListResult> {
      const all = board.tasks().filter(task => !options.statuses || options.statuses.includes(task.status));
      const start = input.cursor === null ? 0 : Number(input.cursor);
      if (!Number.isInteger(start) || start < 0) throw new TaskConnectorError("rejected", "invalid cursor");
      const items = all.slice(start, start + input.limit).map(snapshot);
      return { items, nextCursor: start + input.limit < all.length ? String(start + input.limit) : null };
    },
    async getTask(externalId) {
      const task = board.task(externalId);
      return task ? snapshot(task) : null;
    },
    async listActivities(input: ConnectorActivitiesInput): Promise<ConnectorActivitiesResult> {
      const task = board.task(input.externalId);
      if (!task) throw new TaskConnectorError("rejected", "task not found");
      const start = input.after === null ? 0 : Number(input.after);
      if (!Number.isInteger(start) || start < 0) throw new TaskConnectorError("rejected", "invalid cursor");
      const items = task.activities.slice(start, start + input.limit);
      return { items: items.map(activity), cursor: String(start + items.length) };
    },
    async claim(input: ConnectorClaimInput): Promise<ConnectorWriteResult> {
      const expectedVersion = input.expectedVersion === null ? null : Number(input.expectedVersion);
      // One compare-and-set: the status change and the marker land together or not at all.
      const moved = board.setStatus(input.externalId, input.targetRawStatus, actor, now(), { status: input.expectedRawStatus, version: expectedVersion });
      if (!moved) return { outcome: "conflict", externalRef: null, snapshot: (() => { const task = board.task(input.externalId); return task ? snapshot(task) : null; })() };
      const marker = board.comment(input.externalId, actor, input.marker, now());
      return applied(marker.id, board.task(input.externalId));
    },
    async comment(input: ConnectorCommentInput): Promise<ConnectorWriteResult> {
      const body = `${input.body}\n${input.marker}`;
      if (input.updateRef && board.editComment(input.externalId, input.updateRef, body)) return applied(input.updateRef, board.task(input.externalId));
      return applied(board.comment(input.externalId, actor, body, now()).id, board.task(input.externalId));
    },
    async setStatus(input: ConnectorStatusInput): Promise<ConnectorWriteResult> {
      board.setStatus(input.externalId, input.targetRawStatus, actor, now());
      return applied(null, board.task(input.externalId));
    },
    async createTask(input: ConnectorCreateInput): Promise<ConnectorWriteResult> {
      const task = board.add({ title: input.title, body: `${input.body}\n${input.marker}`, status: input.initialRawStatus ?? "open", creator: actor, at: now() });
      return applied(task.id, task);
    },
    async findOperation(input: ConnectorFindOperationInput): Promise<ConnectorFindOperationResult> {
      if (input.kind === "create") {
        const found = board.tasks().find(task => task.body.includes(input.marker));
        return found ? { state: "present", externalRef: found.id } : { state: "absent", externalRef: null };
      }
      const task = input.externalId === null ? null : board.task(input.externalId);
      if (!task) return { state: "absent", externalRef: null };
      if (input.kind === "status") return { state: task.status === input.targetRawStatus ? "present" : "absent", externalRef: null };
      const marked = task.activities.find(item => item.kind === "comment" && item.body.includes(input.marker));
      if (input.kind === "claim") return marked && task.status === input.targetRawStatus ? { state: "present", externalRef: marked.id } : { state: "absent", externalRef: null };
      return marked ? { state: "present", externalRef: marked.id } : { state: "absent", externalRef: null };
    },
  };
}

/** Plugin-style factory: the board comes from the instance settings. */
export function createReferenceConnector(host: TaskConnectorHost): TaskConnector {
  const settings = settingsSchema.parse(host.settings);
  return createReferenceConnectorOn(new ReferenceTaskBoard(settings.file ?? null), { actor: settings.actor, ...(settings.statuses ? { statuses: settings.statuses } : {}), now: () => host.now() });
}
