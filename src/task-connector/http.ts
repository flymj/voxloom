import { featureEnabled, FEATURE_DISABLED_MESSAGE } from "../config/features.ts";
import type { PersonalHttpAuth } from "../accounts/personal-tools/http-contract.ts";
import type { TaskConnectorConfig, TaskConnectorInstanceConfig } from "./config.ts";
import { TASK_STATES, type TaskConnectorStore, type TaskRecord, type TaskState } from "./store.ts";

/**
 * Read-only views of connector tasks for signed-in accounts. A task is visible to the accounts its instance names
 * (router, run or feedback account); everything else answers 404 as if it did not exist.
 */
export const CONNECTOR_TASKS_PATH = "/api/auth/v1/connector-tasks";
export const CONNECTOR_INSTANCES_PATH = "/api/auth/v1/connector-instances";

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const BODY_MAX = 500;
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/u;

export interface ConnectorHttpOptions {
  auth: PersonalHttpAuth;
  store: TaskConnectorStore;
  /** Read per request so a runtime that reloads its config stays current. */
  config: () => TaskConnectorConfig;
  /** What the connector of an instance can do, when the runtime knows. Optional. */
  capabilities?: (instanceId: string) => unknown;
}

class Reject extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }

function json(status: number, body: unknown): Response { return Response.json(body, { status, headers: HEADERS }); }
function reject(error: Reject): Response { return json(error.status, { code: error.code, message: error.message }); }

export function connectorInstanceVisible(instance: TaskConnectorInstanceConfig, userId: string): boolean {
  return instance.router.userId === userId || instance.run.userId === userId || instance.feedback.userId === userId;
}

function integer(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value === "") return fallback;
  if (!/^\d{1,15}$/u.test(value)) throw new Reject(400, "invalid_request", "One or more fields are invalid.");
  const parsed = Number(value);
  if (parsed < min || parsed > max) throw new Reject(400, "invalid_request", "One or more fields are invalid.");
  return parsed;
}

export class ConnectorHttp {
  readonly #o: ConnectorHttpOptions;
  constructor(options: ConnectorHttpOptions) { this.#o = options; }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const path = url.pathname;
    const inTasks = path === CONNECTOR_TASKS_PATH || path.startsWith(`${CONNECTOR_TASKS_PATH}/`);
    if (!inTasks && path !== CONNECTOR_INSTANCES_PATH) return null;
    if (!featureEnabled("task-connector")) return json(404, { code: "feature_disabled", feature: "task-connector", message: FEATURE_DISABLED_MESSAGE });
    try {
      if (request.method !== "GET") throw new Reject(405, "method_not_allowed", "Only GET is supported.");
      // Cookie auth only: an Authorization header, even an empty one, forbids the cookie fallback.
      if (request.headers.has("authorization")) throw new Reject(401, "unauthorized", "Sign in to continue.");
      const user = this.#o.auth.user(request);
      if (user === null) throw new Reject(401, "unauthorized", "Sign in to continue.");
      const marker = request.headers.get("x-voxloom-account-id");
      if (marker !== null && marker !== user.userId) throw new Reject(409, "account_changed", "The active account changed. Reload before continuing.");
      const userId = user.userId;
      if (path === CONNECTOR_INSTANCES_PATH) return json(200, { instances: this.#instances(userId) });
      const parts = path.slice(CONNECTOR_TASKS_PATH.length).split("/").filter(part => part !== "");
      if (parts.length === 0) return json(200, { tasks: this.#list(userId, url) });
      const taskId = parts[0]!;
      if (parts.length > 2 || !TASK_ID.test(taskId) || (parts.length === 2 && parts[1] !== "events")) throw new Reject(404, "not_found", "Not found.");
      const task = this.#visibleTask(userId, taskId);
      if (parts.length === 2) {
        const after = integer(url.searchParams.get("after"), 0, 0, Number.MAX_SAFE_INTEGER);
        const limit = integer(url.searchParams.get("limit"), 100, 1, 500);
        return json(200, this.#o.store.eventsOf(task.taskId, after, limit));
      }
      return json(200, { task: this.#detail(task) });
    } catch (error) {
      if (error instanceof Reject) return reject(error);
      return json(503, { code: "unavailable", message: "Connector task read unavailable." });
    }
  }

  #visibleInstances(userId: string): Map<string, TaskConnectorInstanceConfig> {
    return new Map(this.#o.config().instances.filter(instance => connectorInstanceVisible(instance, userId)).map(instance => [instance.id, instance]));
  }

  #visibleTask(userId: string, taskId: string): TaskRecord {
    const task = this.#o.store.getTask(taskId);
    if (task === null || !this.#visibleInstances(userId).has(task.instanceId)) throw new Reject(404, "not_found", "Not found.");
    return task;
  }

  #item(task: TaskRecord) {
    const store = this.#o.store;
    const run = store.latestRun(task.taskId);
    return {
      taskId: task.taskId, instanceId: task.instanceId, origin: task.origin, state: task.state, title: task.title, summary: task.summary, note: task.note,
      runCount: task.runCount, createdAt: task.createdAt, updatedAt: task.updatedAt,
      links: store.linksOf(task.taskId).map(link => ({ externalId: link.externalId, url: link.url, rawStatus: link.rawStatus, executionState: link.executionState })),
      run: run === null ? null : { seq: run.seq, status: run.status, requestId: run.requestId },
    };
  }

  #list(userId: string, url: URL) {
    const visible = this.#visibleInstances(userId);
    const instance = url.searchParams.get("instance");
    if (instance !== null && instance !== "" && !visible.has(instance)) return [];
    const stateParam = url.searchParams.get("state");
    const states = stateParam === null || stateParam === "" ? [] : stateParam.split(",");
    if (states.some(state => !(TASK_STATES as readonly string[]).includes(state))) throw new Reject(400, "invalid_request", "One or more fields are invalid.");
    const limit = integer(url.searchParams.get("limit"), 50, 1, 200);
    const before = url.searchParams.get("before");
    const beforeAt = before === null || before === "" ? undefined : integer(before, 0, 0, Number.MAX_SAFE_INTEGER);
    const wanted = instance !== null && instance !== "" ? [instance] : [...visible.keys()];
    const rows: TaskRecord[] = [];
    for (const id of wanted) {
      rows.push(...this.#o.store.listTasks({ instanceId: id, states: states as TaskState[], limit, ...(beforeAt === undefined ? {} : { before: beforeAt }) }));
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt || a.taskId.localeCompare(b.taskId));
    return rows.slice(0, limit).map(task => this.#item(task));
  }

  #detail(task: TaskRecord) {
    const store = this.#o.store;
    return {
      ...this.#item(task),
      runs: store.runsOf(task.taskId).map(run => ({ seq: run.seq, status: run.status, requestId: run.requestId, agentId: run.agentId, pendingQuestion: run.pendingQuestion, errorCode: run.errorCode, createdAt: run.createdAt, endedAt: run.endedAt })),
      outbound: store.outboundOf(task.taskId).map(op => ({ operationId: op.operationId, kind: op.kind, target: op.target, status: op.status, attempts: op.attempts, lastError: op.lastError, externalRef: op.externalRef })),
      activities: store.inboundOf(task.taskId, 50).map(activity => ({
        activityId: activity.activityId, kind: activity.kind, authorName: activity.authorName, classification: activity.classification, handledNote: activity.handledNote,
        body: activity.body.length > BODY_MAX ? `${activity.body.slice(0, BODY_MAX)}…` : activity.body, receivedAt: activity.receivedAt,
      })),
    };
  }

  #instances(userId: string) {
    return [...this.#visibleInstances(userId).values()].map(instance => {
      const state = this.#o.store.instanceState(instance.id);
      let capabilities: unknown;
      try { capabilities = this.#o.capabilities?.(instance.id); } catch { capabilities = undefined; }
      return {
        id: instance.id, connector: instance.connector, enabled: instance.enabled, observeOnly: instance.observeOnly,
        health: state.health, detail: state.detail, lastPollAt: state.lastPollAt, lastOkAt: state.lastOkAt,
        ...(capabilities === undefined ? {} : { capabilities }),
      };
    });
  }
}
