import { join } from "node:path";
import type { TaskConnectorCapabilities } from "../plugins/task-connector-contract.ts";
import type { TaskConnectorConfig, TaskConnectorInstanceConfig } from "./config.ts";
import type { ConnectorResolver, FeedbackPort, TaskRunPort } from "./ports.ts";
import { TaskRouter } from "./router.ts";
import { TaskConnectorStore } from "./store.ts";

/**
 * Composition of Task Core for one deployment: the store, the single router
 * and the Agent-facing create entry. The host builds the three ports and
 * starts this only when the `task-connector` feature is on.
 */

export interface TaskConnectorRuntimeOptions {
  root: string;
  config: TaskConnectorConfig;
  runs: TaskRunPort;
  feedback: FeedbackPort;
  connectors: ConnectorResolver;
  now?: () => number;
  /** Timer period of the router loop; each instance still polls on its own interval. */
  tickMs?: number;
  /** Test seam: an already opened store. */
  store?: TaskConnectorStore;
  log?: (line: string) => void;
}

export type CreateExternalTaskResult =
  | { status: "created"; taskId: string; externalId: string; url: string | null }
  | { status: "pending" | "unknown"; taskId: string; message: string }
  | { status: "refused"; code: string; message: string };

export interface CreateExternalTaskInput {
  /** Connector instance ID; null picks the only one available to the requester. */
  target: string | null;
  title: string;
  body: string;
  requester: { userId: string; agentId: string; requestId: string; toolCallId: string };
}

export function taskConnectorStorePath(root: string): string {
  return join(root, "control", "task-connector.sqlite");
}

export class TaskConnectorRuntime {
  readonly store: TaskConnectorStore;
  readonly config: TaskConnectorConfig;
  readonly router: TaskRouter;
  readonly #connectors: ConnectorResolver;
  readonly #now: () => number;
  readonly #tickMs: number;
  readonly #log: (line: string) => void;
  #timer: ReturnType<typeof setInterval> | null = null;
  #inflight: Promise<unknown> | null = null;
  #closed = false;

  private constructor(options: TaskConnectorRuntimeOptions, store: TaskConnectorStore) {
    this.store = store;
    this.config = options.config;
    this.#connectors = options.connectors;
    this.#now = options.now ?? Date.now;
    this.#tickMs = options.tickMs ?? 5_000;
    this.#log = options.log ?? (line => console.warn(line));
    this.router = new TaskRouter({ store, config: options.config, runs: options.runs, feedback: options.feedback, connectors: options.connectors, now: this.#now, log: this.#log });
  }

  static open(options: TaskConnectorRuntimeOptions): TaskConnectorRuntime {
    return new TaskConnectorRuntime(options, options.store ?? TaskConnectorStore.open(taskConnectorStorePath(options.root)));
  }

  start(): void {
    if (this.#timer || this.#closed) return;
    const run = () => {
      if (this.#inflight || this.#closed) return;
      this.#inflight = this.router.tick()
        .catch(error => this.#log(`task_connector tick failed: ${error instanceof Error ? error.message : "error"}`))
        .finally(() => { this.#inflight = null; });
    };
    this.#timer = setInterval(run, this.#tickMs);
    this.#timer.unref?.();
    run();
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#inflight;
    try { this.store.releaseLease(this.router.owner); } catch { /* the lease expires on its own */ }
    this.store.close();
  }

  instance(id: string): TaskConnectorInstanceConfig | null {
    return this.config.instances.find(item => item.id === id) ?? null;
  }

  /** Declared capabilities of an instance's connector (with their verified flags), for operators. */
  async capabilities(instanceId: string): Promise<TaskConnectorCapabilities | null> {
    const instance = this.instance(instanceId);
    if (!instance) return null;
    try { return (await this.#connectors.resolve(instance))?.capabilities() ?? null; }
    catch { return null; }
  }

  // ---- Agent-facing create ("能派"的最小形态) ----

  /** Instances through which this account's Agent runs may create external tasks. */
  targets(userId: string): { id: string; connector: string }[] {
    return this.config.instances
      .filter(item => item.enabled && item.create.enabled && (item.router.userId === userId || item.run.userId === userId || item.create.users.includes(userId)))
      .map(item => ({ id: item.id, connector: item.connector }));
  }

  /**
   * Create a task in the external system for an Agent run. The create is an
   * outbound operation like any other write: recorded first, sent once,
   * reconciled when its outcome is unknown. A repeat of the same tool call
   * returns the same operation.
   */
  async create(input: CreateExternalTaskInput): Promise<CreateExternalTaskResult> {
    if (this.#closed) return { status: "refused", code: "unavailable", message: "任务连接器未运行。" };
    const available = this.targets(input.requester.userId);
    const chosen = input.target === null ? (available.length === 1 ? available[0]! : null) : available.find(item => item.id === input.target) ?? null;
    if (chosen === null) {
      return available.length === 0
        ? { status: "refused", code: "no_target", message: "当前账号没有可用于建单的连接器实例。" }
        : { status: "refused", code: "target_required", message: `请指定 target，可选：${available.map(item => item.id).join("、")}` };
    }
    const instance = this.instance(chosen.id)!;
    // The same boundary as every other write: what may leave the network is the instance's policy, enforced here.
    if (instance.writeback.content === "notice") return { status: "refused", code: "writeback_forbidden", message: "该连接器实例不允许把正文写到外部系统（writeback.content = notice）。" };
    const title = input.title.trim(), body = this.#outgoing(instance, input.body);
    if (title === "" || body === "") return { status: "refused", code: "invalid_input", message: "标题和正文不能为空。" };
    const now = this.#now();
    const dedupeKey = `create:${input.requester.requestId}:${input.requester.toolCallId}`;
    const operation = this.store.transaction(() => {
      const existing = this.store.findOutboundByDedupe(dedupeKey);
      if (existing) return existing;
      const task = this.store.createUnlinkedTask({ instanceId: instance.id, origin: "created", state: "dispatched", title, body, now });
      this.store.appendEvent(task.taskId, now, "task.create_requested", { byUser: input.requester.userId, byAgent: input.requester.agentId, byRequest: input.requester.requestId });
      return this.store.enqueueOutbound({ instanceId: instance.id, taskId: task.taskId, target: "external", kind: "create", dedupeKey, now, payload: { title, body, initialRawStatus: instance.create.initialStatus } }).operation;
    });
    const after = operation.status === "pending" ? await this.router.sendNow(instance, operation.operationId) ?? operation : operation;
    const link = this.store.linksOf(after.taskId)[0] ?? null;
    if ((after.status === "sent" || after.status === "confirmed") && link) return { status: "created", taskId: after.taskId, externalId: link.externalId, url: link.url };
    if (after.status === "unknown") return { status: "unknown", taskId: after.taskId, message: "建单请求已发出但结果未知，系统正在向外部系统核对。不要重复建单。" };
    if (after.status === "abandoned") return { status: "refused", code: "create_failed", message: `建单失败：${after.lastError ?? "原因未知"}` };
    return { status: "pending", taskId: after.taskId, message: "建单请求已记录，将由系统发送。不要重复建单。" };
  }

  #outgoing(instance: TaskConnectorInstanceConfig, text: string): string {
    let body = text;
    for (const pattern of instance.writeback.redact) body = body.replace(new RegExp(pattern, "gu"), "[已隐去]");
    const cap = instance.writeback.content === "full" ? 20_000 : instance.writeback.maxChars;
    return (body.length > cap ? body.slice(0, cap) : body).trim();
  }
}
