/**
 * Private-task IPC between a serve-kind account worker and the serve root. The worker never opens the platform
 * channel ledger: it hands intake facts up to the root, which verifies them against the worker's own tenant registry
 * (read-only, like the DingTalk binding channel) and writes the ledger; deliveries for that tenant's host account are
 * claimed by the root and sent down to the worker, which uses its own channel adapter. Every envelope is a strict,
 * data-only object; the account always comes from WHICH worker sent a message, never from its content.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { z } from "zod";
import { ChannelSendError, type MessageTarget, type SendReceipt } from "../channels/contracts.ts";
import type { OutboundMessage } from "../domain.ts";
import {
  createChannelDeliverySend,
  ROBOT_DELIVERY_CODES,
  type RobotAnnouncementSend,
  type RobotDeliveryCode,
  PrivateTaskDeliveryPump,
  PrivateTaskSendRejected,
  type PrivateTaskDeliveryPumpPorts,
} from "../dispatch/private-task-delivery.ts";
import type { PrivateTaskIntakePort } from "../dispatch/private-task-intake.ts";
import {
  CHANNEL_INTAKE_BODY_MAX_BYTES,
  CHANNEL_OUTBOX_BODY_MAX_CHARS,
  type ChannelTaskLedger,
  type ClaimedDelivery,
  type IntakeView,
  type SubmitIntakeInput,
} from "./personal-tools/channel-ledger.ts";
import type { DingTalkBindingIpcPort } from "./dingtalk-binding-channel.ts";
import type { AccountTenantLayout } from "./tenant-layout.ts";

const INTAKE = "private_task_intake";
const INTAKE_RESULT = "private_task_intake_result";
const DELIVERY = "private_task_delivery";
const DELIVERY_RESULT = "private_task_delivery_result";
const TYPES: readonly unknown[] = [INTAKE, INTAKE_RESULT, DELIVERY, DELIVERY_RESULT];
const MAX_PENDING = 64;
const INTAKE_TIMEOUT_MS = 10_000;
const DELIVERY_TIMEOUT_MS = 30_000;

export type PrivateTaskIntakeRefusal =
  | "intake_invalid" | "intake_unavailable" | "intake_account_mismatch"
  | "intake_connection_invalid" | "intake_installation_invalid" | "intake_failed";
export type PrivateTaskDeliveryAnswer = "sent" | "retry" | "rejected";
interface DeliveryAnswerWire { result: PrivateTaskDeliveryAnswer; code?: RobotDeliveryCode }

const REQUEST_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const TEXT = z.string().min(1).max(512);
const sender = z.strictObject({
  clientId: TEXT, corpId: z.string().max(512), subjectKind: z.enum(["staff", "open"]), subjectId: TEXT, displayName: z.string().max(512),
});
const intakeInput = z.strictObject({
  provider: z.literal("dingtalk"), hostAccountId: TEXT, connectionId: TEXT, installationId: TEXT, conversationId: TEXT,
  conversationKind: z.enum(["direct", "group"]), messageId: TEXT, sender, agentOwnerId: TEXT, agentId: TEXT,
  agentRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), text: z.string().max(CHANNEL_INTAKE_BODY_MAX_BYTES),
  resultRobot: z.strictObject({ robotId: TEXT, bindingId: TEXT }).nullable().optional(),
  resultRobotNote: z.enum(["robot_ambiguous", "robot_unknown"]).nullable().optional(),
  // Accepted so a worker running the same dispatcher code can send it, but never believed: the root restamps it.
  ingressIsolated: z.boolean().optional(),
});
const intakeRequest = z.strictObject({ type: z.literal(INTAKE), requestId: REQUEST_ID, input: intakeInput });
const intakeResult = z.union([
  z.strictObject({ type: z.literal(INTAKE_RESULT), requestId: REQUEST_ID, result: z.literal("ok"), created: z.boolean() }),
  z.strictObject({
    type: z.literal(INTAKE_RESULT), requestId: REQUEST_ID, result: z.literal("refused"),
    code: z.enum(["intake_invalid", "intake_unavailable", "intake_account_mismatch", "intake_connection_invalid", "intake_installation_invalid", "intake_failed"]),
  }),
]);
const subject = z.strictObject({ subjectKind: z.enum(["staff", "open"]), subjectId: TEXT });
const deliveryRequest = z.strictObject({
  type: z.literal(DELIVERY), requestId: REQUEST_ID,
  delivery: z.strictObject({
    deliveryId: TEXT, targetKind: z.enum(["conversation", "direct", "robot"]), connectionId: TEXT, conversationId: TEXT,
    conversationKind: z.enum(["direct", "group"]), recipient: subject.nullable(), text: z.string().max(CHANNEL_OUTBOX_BODY_MAX_CHARS),
    robotId: TEXT.nullable().optional(),
  }),
  intake: subject.extend({
    agentId: TEXT.optional(), agentRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    resultRobot: z.strictObject({ robotId: TEXT, bindingId: TEXT }).nullable().optional(),
  }),
});
const deliveryResult = z.strictObject({
  type: z.literal(DELIVERY_RESULT), requestId: REQUEST_ID, result: z.enum(["sent", "retry", "rejected"]),
  code: z.enum(ROBOT_DELIVERY_CODES).optional(),
});

function ours(message: unknown): boolean {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return false;
  return TYPES.includes(Object.getOwnPropertyDescriptor(message, "type")?.value);
}
function typeOf(message: unknown): unknown {
  return message !== null && typeof message === "object" ? Object.getOwnPropertyDescriptor(message, "type")?.value : undefined;
}
function requestIdOf(message: unknown): string | null {
  const id = message !== null && typeof message === "object" ? Object.getOwnPropertyDescriptor(message, "requestId")?.value : undefined;
  return REQUEST_ID.safeParse(id).success ? id as string : null;
}

// ---------------------------------------------------------------- worker side

export interface PrivateTaskIpcPort extends DingTalkBindingIpcPort {}

function processPort(): PrivateTaskIpcPort {
  return {
    get connected() { return process.connected === true && typeof process.send === "function"; },
    send(message, callback) {
      if (typeof process.send !== "function") throw new Error("private task channel unavailable");
      return process.send(message, callback);
    },
    on: (event, listener) => process.on(event, listener),
    removeListener: (event, listener) => process.removeListener(event, listener),
  };
}

interface PendingIntake { timer: ReturnType<typeof setTimeout>; resolve(created: boolean): void; reject(error: Error): void }

/**
 * The worker's intake port: sends the request up and settles on the parent's answer. A malformed answer is ignored
 * (the timeout still ends the request); a refusal or a timeout rejects with a fixed code.
 */
export function createWorkerIntakePort(
  send: (message: unknown) => void,
  options: { timeoutMs?: number } = {},
): { port: PrivateTaskIntakePort; receive(message: unknown): boolean; close(): void } {
  const timeoutMs = Math.max(1, options.timeoutMs ?? INTAKE_TIMEOUT_MS);
  const pending = new Map<string, PendingIntake>();
  let closed = false;
  const finish = (id: string, outcome: boolean | Error): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (typeof outcome === "boolean") entry.resolve(outcome); else entry.reject(outcome);
  };
  return {
    port: {
      submit: input => new Promise<{ created: boolean }>((resolveSubmit, reject) => {
        if (closed || pending.size >= MAX_PENDING) return reject(new Error("private_task_unavailable"));
        const id = randomUUID();
        const timer = setTimeout(() => finish(id, new Error("intake_timeout")), timeoutMs);
        pending.set(id, { timer, resolve: created => resolveSubmit({ created }), reject });
        try { send({ type: INTAKE, requestId: id, input }); } catch { finish(id, new Error("intake_unavailable")); }
      }),
    },
    receive(message) {
      if (typeOf(message) !== INTAKE_RESULT) return false;
      const parsed = intakeResult.safeParse(message);
      if (!parsed.success) return true;
      const answer = parsed.data;
      finish(answer.requestId, answer.result === "ok" ? answer.created : new Error(answer.code));
      return true;
    },
    close() {
      closed = true;
      for (const id of [...pending.keys()]) finish(id, new Error("intake_unavailable"));
    },
  };
}

function permanent(error: unknown): boolean {
  if (error instanceof PrivateTaskSendRejected) return true;
  if (typeof error === "object" && error !== null && (error as { retryable?: unknown }).retryable === false) return true;
  return error instanceof ChannelSendError && error.classification === "permanent";
}

/** Executes one delivery request from the parent with this worker's own channel adapter; never returns error text. */
export function createWorkerDeliveryHandler(
  channels: { send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> },
  reply: (message: unknown) => void,
  robot?: RobotAnnouncementSend,
): (message: unknown) => boolean {
  const deliver = createChannelDeliverySend(channels, robot);
  return message => {
    if (typeOf(message) !== DELIVERY) return false;
    const id = requestIdOf(message);
    const parsed = deliveryRequest.safeParse(message);
    if (id === null) return true;
    const answer = (result: PrivateTaskDeliveryAnswer, code?: RobotDeliveryCode): void => {
      try { reply({ type: DELIVERY_RESULT, requestId: id, result, ...(code === undefined ? {} : { code }) }); } catch { /* the parent times out and retries */ }
    };
    if (!parsed.success) { answer("rejected"); return true; }
    const { delivery, intake } = parsed.data;
    const { subjectKind, subjectId, ...rest } = intake;
    const view = { sender: { subjectKind, subjectId }, agentId: rest.agentId ?? "", agentRevision: rest.agentRevision ?? 0, resultRobot: rest.resultRobot ?? null };
    void deliver({ ...delivery, robotId: delivery.robotId ?? null } as unknown as ClaimedDelivery, view as unknown as IntakeView)
      .then(() => answer("sent"), error => answer(permanent(error) ? "rejected" : "retry",
        error instanceof PrivateTaskSendRejected ? error.code : undefined));
    return true;
  };
}

/** Wires intake and delivery on the worker's parent IPC. */
export function attachWorkerPrivateTask(
  channels: { send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> },
  ipc: PrivateTaskIpcPort = processPort(),
  options: { timeoutMs?: number; robot?: RobotAnnouncementSend } = {},
): { port: PrivateTaskIntakePort; close(): void } {
  const send = (message: unknown): void => {
    if (!ipc.connected) throw new Error("private_task_unavailable");
    ipc.send(message);
  };
  const intake = createWorkerIntakePort(send, options);
  const deliveries = createWorkerDeliveryHandler(channels, send, options.robot);
  const listener = (message: unknown): void => { if (!intake.receive(message)) deliveries(message); };
  const disconnect = (): void => intake.close();
  ipc.on("message", listener);
  ipc.on("disconnect", disconnect);
  return {
    port: intake.port,
    close() {
      ipc.removeListener("message", listener);
      ipc.removeListener("disconnect", disconnect);
      intake.close();
    },
  };
}

// ---------------------------------------------------------------- parent side

function unavailable(): Error { return new Error("private task channel unavailable"); }

function canonicalFile(path: string): Stats {
  if (!isAbsolute(path) || resolve(path) !== path || /[\\\u0000-\u001f\u007f]/u.test(path)) throw unavailable();
  let current = parse(path).root;
  let info: Stats | undefined;
  for (const part of path.slice(current.length).split("/")) {
    current = join(current, part);
    info = lstatSync(current);
    if (info.isSymbolicLink() || (current === path ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
      || realpathSync(current) !== current) throw unavailable();
  }
  if (info === undefined) throw unavailable();
  return info;
}

/** Read-only check against the worker tenant's own registry, never against a path the message names. */
function intakeBelongsToTenant(layout: AccountTenantLayout, accountId: string, input: SubmitIntakeInput): boolean | "connection" | "installation" | "robot" {
  if (layout.accountId !== accountId || layout.root !== join(layout.platformRoot, "users", accountId)
    || layout.paths.registryDb !== join(layout.root, "registry.sqlite")) return "connection";
  const path = layout.paths.registryDb;
  const before = canonicalFile(path);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { canonicalFile(path + suffix); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unavailable(); }
  }
  const db = new Database(path, { readonly: true, create: false });
  try {
    const connection = db.query<{ provider: string; enabled: number; client_id: string }, [string]>(
      "SELECT provider, enabled, client_id FROM connections WHERE connection_id = ?",
    ).get(input.connectionId);
    const installation = db.query<{
      provider: string; connection_id: string; conversation_id: string; agent_id: string; enabled: number; task_mode: string;
    }, [string]>(
      "SELECT provider, connection_id, conversation_id, agent_id, enabled, task_mode FROM installations WHERE installation_id = ?",
    ).get(input.installationId);
    const after = canonicalFile(path);
    if (before.dev !== after.dev || before.ino !== after.ino) throw unavailable();
    if (connection?.provider !== "dingtalk" || connection.enabled !== 1 || connection.client_id !== input.sender.clientId) return "connection";
    if (installation === null || installation === undefined || installation.provider !== "dingtalk" || installation.enabled !== 1
      || installation.task_mode !== "private_task" || installation.connection_id !== input.connectionId
      || installation.conversation_id !== input.conversationId || installation.agent_id !== input.agentId) return "installation";
    // The robot the worker chose must be an active binding of this installation's Agent; anything else is dropped.
    if (input.resultRobot !== undefined && input.resultRobot !== null) {
      const bound = db.query<{ one: number }, [string, string, string]>(
        `SELECT 1 AS one FROM agent_robot_bindings b JOIN notify_robots r ON r.robot_id = b.robot_id
         WHERE b.binding_id = ? AND b.robot_id = ? AND b.agent_id = ? AND b.enabled = 1 AND r.enabled = 1`,
      ).get(input.resultRobot.bindingId, input.resultRobot.robotId, installation.agent_id);
      if (bound === null || bound === undefined) return "robot";
    }
    return true;
  } finally { db.close(); }
}

export interface PrivateTaskIntakeContext {
  /** The account of the worker that sent the message, as known by the manager. */
  accountId: string;
  layout: AccountTenantLayout;
  allowed(): boolean;
  /** The serve ROOT's own resolved `localExecution` flag (disabled at its start). Whatever the worker sends is overwritten. Default false. */
  ingressIsolated?: boolean;
  ledger: () => Pick<ChannelTaskLedger, "submitIntake"> | null;
  send(message: unknown): void;
}

/** Handles one intake request from a worker. Returns true when the message was ours (valid or not). */
export function handlePrivateTaskIntake(message: unknown, context: PrivateTaskIntakeContext): boolean {
  if (typeOf(message) !== INTAKE) return false;
  const id = requestIdOf(message);
  if (id === null) return true;
  let answer: { result: "ok"; created: boolean } | { result: "refused"; code: PrivateTaskIntakeRefusal };
  try {
    const parsed = intakeRequest.safeParse(message);
    const ledger = context.allowed() ? context.ledger() : null;
    if (!parsed.success) answer = { result: "refused", code: "intake_invalid" };
    else if (ledger === null) answer = { result: "refused", code: "intake_unavailable" };
    else {
      let input = { ...(parsed.data.input as SubmitIntakeInput), ingressIsolated: context.ingressIsolated === true };
      if (input.hostAccountId !== context.accountId || input.agentOwnerId !== context.accountId) {
        answer = { result: "refused", code: "intake_account_mismatch" };
      } else {
        const belongs = intakeBelongsToTenant(context.layout, context.accountId, input);
        if (belongs === "connection") answer = { result: "refused", code: "intake_connection_invalid" };
        else if (belongs === "installation") answer = { result: "refused", code: "intake_installation_invalid" };
        else if (!context.allowed()) answer = { result: "refused", code: "intake_unavailable" };
        else {
          if (belongs === "robot") input = { ...input, resultRobot: null, resultRobotNote: "robot_unknown" };
          answer = { result: "ok", created: ledger.submitIntake(input).created };
        }
      }
    }
  } catch { answer = { result: "refused", code: "intake_failed" }; }
  try { context.send({ type: INTAKE_RESULT, requestId: id, ...answer }); } catch { /* the worker times out */ }
  return true;
}

export interface PrivateTaskParentLinkOptions extends PrivateTaskIntakeContext {
  ledger: () => ChannelTaskLedger | null;
  deliveryTimeoutMs?: number;
  pump?: Partial<Pick<PrivateTaskDeliveryPumpPorts, "pollMs" | "now" | "maxAttempts" | "staleAfterMs" | "unreachableAfterMs">>;
}

interface PendingDelivery { timer: ReturnType<typeof setTimeout>; resolve(answer: DeliveryAnswerWire): void; reject(error: Error): void }

/** Everything the serve root keeps for one running worker: the intake handler and that account's delivery pump. */
export class PrivateTaskParentLink {
  readonly #o: PrivateTaskParentLinkOptions;
  readonly #pending = new Map<string, PendingDelivery>();
  #pump: PrivateTaskDeliveryPump | null = null;
  #stopped = false;

  constructor(options: PrivateTaskParentLinkOptions) { this.#o = options; }

  /** Returns true when the message belonged to this channel. */
  handle(message: unknown): boolean {
    if (!ours(message)) return false;
    if (typeOf(message) === INTAKE) return handlePrivateTaskIntake(message, this.#o);
    if (typeOf(message) === DELIVERY_RESULT) {
      const parsed = deliveryResult.safeParse(message);
      if (parsed.success) this.#settle(parsed.data.requestId, { result: parsed.data.result, ...(parsed.data.code === undefined ? {} : { code: parsed.data.code }) });
      return true;
    }
    return true;
  }

  /** Claims this account's rows only once the worker is ready; a missing ledger or worker leaves rows queued. */
  startPump(): void {
    if (this.#pump !== null || this.#stopped) return;
    const ledger = this.#o.ledger();
    if (ledger === null) return;
    this.#pump = new PrivateTaskDeliveryPump({
      ledger, hostAccountId: this.#o.accountId, send: (delivery, intake) => this.#forward(delivery, intake), ...this.#o.pump,
    });
    this.#pump.start();
  }

  stop(): void {
    this.#stopped = true;
    this.#pump?.stop();
    this.#pump = null;
    for (const id of [...this.#pending.keys()]) this.#fail(id, new Error("worker_stopped"));
  }

  /** Test seam: one pump pass. */
  tick(): Promise<void> { return this.#pump?.tick() ?? Promise.resolve(); }

  #forward(delivery: ClaimedDelivery, intake: IntakeView): Promise<void> {
    if (this.#stopped || !this.#o.allowed() || this.#pending.size >= MAX_PENDING) return Promise.reject(new Error("worker_unavailable"));
    const id = randomUUID();
    return new Promise<DeliveryAnswerWire>((resolveAnswer, reject) => {
      const timer = setTimeout(() => this.#fail(id, new Error("worker_timeout")), this.#o.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS);
      this.#pending.set(id, { timer, resolve: resolveAnswer, reject });
      try {
        this.#o.send({
          type: DELIVERY, requestId: id,
          delivery: {
            deliveryId: delivery.deliveryId, targetKind: delivery.targetKind, connectionId: delivery.connectionId,
            conversationId: delivery.conversationId, conversationKind: delivery.conversationKind,
            recipient: delivery.recipient, text: delivery.text, robotId: delivery.robotId,
          },
          intake: {
            subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId,
            ...(delivery.targetKind === "robot" ? { agentId: intake.agentId, agentRevision: intake.agentRevision, resultRobot: intake.resultRobot } : {}),
          },
        });
      } catch { this.#fail(id, new Error("worker_unavailable")); }
    }).then(answer => {
      if (answer.result === "rejected") throw new PrivateTaskSendRejected("worker rejected the delivery", answer.code);
      if (answer.result === "retry") throw new Error("worker_retry");
    });
  }

  #settle(id: string, answer: DeliveryAnswerWire): void {
    const entry = this.#pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.#pending.delete(id);
    entry.resolve(answer);
  }

  #fail(id: string, error: Error): void {
    const entry = this.#pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.#pending.delete(id);
    entry.reject(error);
  }
}
