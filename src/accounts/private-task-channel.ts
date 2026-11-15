import { questionEventInteractionSchema } from "./personal-tools/run-events/model.ts";
import { taskImagesSchema } from "./personal-tools/task-images.ts";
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
import {
  ChannelSendError, type ChannelCapabilities, type FinalizedSend, type MessageTarget, type SendReceipt,
  type StreamStart, type StreamUpdate, type QuestionCardActionEvent, type AcceptQuestionAction,
} from "../channels/contracts.ts";
import type { OutboundMessage } from "../domain.ts";
import {
  createChannelDeliverySend,
  assertRegistrationHelpConnection,
  CHANNEL_DELIVERY_CODES,
  channelDeliveryCode,
  type PrivateTaskChannelDeliveryPort,
  type RobotAnnouncementSend,
  type WorkbenchPrivateTaskSink,
  type ChannelDeliveryCode,
  PrivateTaskDeliveryPump,
  PrivateTaskSendRejected,
  PrivateTaskSendRetry,
  type PrivateTaskDeliveryPumpPorts,
  type PrivateTaskConnectionResolver,
} from "../dispatch/private-task-delivery.ts";
import type { ChannelSenderContext, PrivateTaskIntakePort } from "../dispatch/private-task-intake.ts";
import {
  CHANNEL_CARD_MAX_BYTES,
  CHANNEL_INTAKE_BODY_MAX_BYTES,
  CHANNEL_OUTBOX_BODY_MAX_CHARS,
  type ChannelTaskLedger,
  type ClaimedDelivery,
  type IntakeView,
  type SubmitIntakeInput,
} from "./personal-tools/channel-ledger.ts";
import { parseRunUserEventsEnvelope, personalRunUserEventsSchema, RUN_USER_EVENTS_ENVELOPE_TYPE } from "./personal-tools/parent-port.ts";
import type { AccountTenantLayout } from "./tenant-layout.ts";
import { isOnboardingPrivateKey } from "./personal-tools/registration-help.ts";
import { PersonalControlError } from "./personal-tools/control-validation.ts";

const INSPECT = "private_task_sender_context";
const INSPECT_RESULT = "private_task_sender_context_result";
const INTAKE = "private_task_intake";
const INTAKE_RESULT = "private_task_intake_result";
const DELIVERY = "private_task_delivery";
const DELIVERY_RESULT = "private_task_delivery_result";
const STREAM_START = "private_task_stream_start";
const STREAM_UPDATE = "private_task_stream_update";
const STREAM_FINALIZED = "private_task_stream_finalized";
const STREAM_RESULT = "private_task_stream_result";
const STREAM_CAPABILITIES = "private_task_stream_capabilities";
const QUESTION_ACTION = "private_task_question_action";
const QUESTION_ACTION_RESULT = "private_task_question_action_result";
const DECISION = "private_task_decision";
const DECISION_RESULT = "private_task_decision_result";
const TYPES: readonly unknown[] = [
  QUESTION_ACTION, QUESTION_ACTION_RESULT, INSPECT, INSPECT_RESULT, INTAKE, INTAKE_RESULT, DELIVERY, DELIVERY_RESULT, DECISION, DECISION_RESULT, STREAM_FINALIZED, STREAM_START, STREAM_UPDATE, STREAM_RESULT, STREAM_CAPABILITIES,
  RUN_USER_EVENTS_ENVELOPE_TYPE,
];
const MAX_PENDING = 64;
const INTAKE_TIMEOUT_MS = 10_000;
const DELIVERY_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 30_000;
const STREAM_CODES = [...CHANNEL_DELIVERY_CODES, "send_failed"] as const;
type StreamFailureCode = typeof STREAM_CODES[number];
type RunUserEventsEnvelope = NonNullable<ReturnType<typeof parseRunUserEventsEnvelope>>;

export type PrivateTaskIntakeRefusal =
  | "intake_invalid" | "intake_unavailable" | "intake_account_mismatch"
  | "intake_connection_invalid" | "intake_installation_invalid" | "intake_failed";
export type PrivateTaskDeliveryAnswer = "sent" | "retry" | "rejected";
interface DeliveryAnswerWire { result: PrivateTaskDeliveryAnswer; code?: ChannelDeliveryCode }

const REQUEST_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const TEXT = z.string().min(1).max(512);
const sender = z.strictObject({
  clientId: TEXT, corpId: z.string().max(512), subjectKind: z.enum(["staff", "open", "account"]), subjectId: TEXT, displayName: z.string().max(512),
});
const intakeInput = z.strictObject({
  provider: z.enum(["dingtalk", "workbench"]), hostAccountId: TEXT, connectionId: TEXT, installationId: TEXT, conversationId: TEXT,
  conversationKind: z.enum(["direct", "group"]), messageId: TEXT, sender, agentOwnerId: TEXT, agentId: TEXT,
  agentRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), text: z.string().max(CHANNEL_INTAKE_BODY_MAX_BYTES), images: taskImagesSchema.optional(),
  resultRobot: z.strictObject({ robotId: TEXT, bindingId: TEXT }).nullable().optional(),
  resultRobotNote: z.enum(["robot_ambiguous", "robot_unknown"]).nullable().optional(),
  ingressRobotCode: TEXT.optional(),
  inboxId: TEXT.optional(), correlationId: TEXT.optional(),
  // Accepted so a worker running the same dispatcher code can send it, but never believed: the root restamps it.
  ingressIsolated: z.boolean().optional(),
});
const intakeRequest = z.strictObject({ type: z.literal(INTAKE), requestId: REQUEST_ID, input: intakeInput });
const inspectionRequest = z.strictObject({ type: z.literal(INSPECT), requestId: REQUEST_ID, input: intakeInput });
const senderContextSchema = z.strictObject({ bound: z.boolean(), accountId: z.string().min(1).max(128).optional(), personalExecution: z.boolean(), services: z.array(z.strictObject({ provider: z.enum(["a1", "dws", "github"]), connection: z.string().max(40), capabilities: z.array(z.string().max(80)).max(4) })).max(3).optional(), selfRoute: z.enum(["sender_registered", "sender_provisionable", "sender_open", "provision_disabled", "provision_capped"]).optional() })
  .refine(value => value.bound || !value.personalExecution);
const inspectionResult = z.strictObject({ type: z.literal(INSPECT_RESULT), requestId: REQUEST_ID, context: senderContextSchema.nullable() });
const intakeResult = z.union([
  z.strictObject({ type: z.literal(INTAKE_RESULT), requestId: REQUEST_ID, result: z.literal("ok"), created: z.boolean() }),
  z.strictObject({
    type: z.literal(INTAKE_RESULT), requestId: REQUEST_ID, result: z.literal("refused"),
    code: z.enum(["intake_invalid", "intake_unavailable", "intake_account_mismatch", "intake_connection_invalid", "intake_installation_invalid", "intake_failed"]),
  }),
]);
const subject = z.strictObject({ subjectKind: z.enum(["staff", "open", "account"]), subjectId: TEXT });
const deliveryRequest = z.strictObject({
  type: z.literal(DELIVERY), requestId: REQUEST_ID,
  delivery: z.strictObject({
    deliveryId: TEXT, targetKind: z.enum(["conversation", "direct", "robot"]), connectionId: TEXT, conversationId: TEXT,
    hostAccountId: TEXT.optional(), audience: z.enum(["initiator", "conversation", "public"]).optional(),
    conversationKind: z.enum(["direct", "group"]), recipient: subject.nullable(), text: z.string().max(CHANNEL_OUTBOX_BODY_MAX_CHARS),
    robotId: TEXT.nullable().optional(),
    // Workbench deliveries: which kind of message this is, its dedupe key, the task, and the host-rendered card.
    kind: z.enum(["ack", "status", "question", "approval_needed", "account_needed", "result", "failure", "notice"]).optional(),
    dedupeKey: TEXT.optional(), requestId: z.string().max(64).nullable().optional(),
    cardJson: z.string().max(CHANNEL_CARD_MAX_BYTES).nullable().optional(),
  }),
  intake: subject.extend({
    provider: z.enum(["dingtalk", "workbench"]).optional(), hostAccountId: TEXT.optional(), connectionId: TEXT.optional(),
    conversationId: TEXT.optional(), conversationKind: z.enum(["direct", "group"]).optional(), clientId: TEXT.optional(), corpId: TEXT.optional(), ingressRobotCode: TEXT.optional(),
    agentId: TEXT.optional(), agentRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    outcome: z.literal('task').optional(), userId: z.string().uuid().optional(), requestId: z.string().uuid().optional(),
    resultRobot: z.strictObject({ robotId: TEXT, bindingId: TEXT }).nullable().optional(),
  }),
});
const decisionInput = z.strictObject({
  conversationId: TEXT, requestId: z.string().uuid(), approvalId: TEXT,
  decision: z.enum(["approve", "reject"]), expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
const decisionRequest = z.strictObject({ type: z.literal(DECISION), requestId: REQUEST_ID, input: decisionInput });
export type PrivateTaskDecisionRefusal = "decision_invalid" | "decision_unavailable" | "decision_not_found" | "decision_conflict" | "decision_failed";
const DECISION_REFUSALS = ["decision_invalid", "decision_unavailable", "decision_not_found", "decision_conflict", "decision_failed"] as const;
const decisionResult = z.union([
  z.strictObject({ type: z.literal(DECISION_RESULT), requestId: REQUEST_ID, result: z.literal("ok") }),
  z.strictObject({ type: z.literal(DECISION_RESULT), requestId: REQUEST_ID, result: z.literal("refused"), code: z.enum(DECISION_REFUSALS) }),
]);
export type PrivateTaskDecisionInput = z.infer<typeof decisionInput>;
const deliveryResult = z.strictObject({
  type: z.literal(DELIVERY_RESULT), requestId: REQUEST_ID, result: z.enum(["sent", "retry", "rejected"]),
  code: z.enum(CHANNEL_DELIVERY_CODES).optional(),
});
const questionActionEvent = z.strictObject({
  connectionId: TEXT, providerEventId: TEXT, streamId: TEXT, actorId: TEXT,
  receiver: z.strictObject({ clientId: TEXT, robotCode: TEXT }),
  token: z.string().uuid(), choiceIndex: z.number().int().min(0).max(7), occurredAt: z.number().int().nonnegative(),
});
const questionActionRequest = z.strictObject({ type: z.literal(QUESTION_ACTION), requestId: REQUEST_ID, event: questionActionEvent });
const questionActionResult = z.strictObject({ type: z.literal(QUESTION_ACTION_RESULT), requestId: REQUEST_ID, accepted: z.boolean(), duplicate: z.boolean() });
export type PrivateTaskQuestionActionHandler = (event: QuestionCardActionEvent, hostAccountId: string) => ReturnType<AcceptQuestionAction>;
const streamMeta = {
  waitingForInput: z.boolean().optional(),
  questionInteraction: questionEventInteractionSchema.optional(),
  progress: z.array(z.string().max(120)).max(5).optional(),
  generationMeta: z.string().max(4096).optional(),
  attachments: z.array(z.string().max(2048)).max(16).optional(),
};
const streamTarget = z.strictObject({
  connectionId: TEXT, conversationId: TEXT, inboundTransportEventId: TEXT,
  conversationKind: z.enum(["group", "direct"]), senderId: TEXT,
  addressing: z.enum(["conversation", "originator"]).optional(), replyToMessageId: TEXT.nullable().optional(),
});
const streamStartRequest = z.strictObject({
  type: z.literal(STREAM_START), requestId: REQUEST_ID,
  input: z.strictObject({
    target: streamTarget, streamId: TEXT, templateId: TEXT, contentKey: TEXT,
    content: z.string().max(CHANNEL_OUTBOX_BODY_MAX_CHARS), title: z.string().max(512), feedbackEnabled: z.boolean(),
    ...streamMeta,
  }),
});
const streamUpdateRequest = z.strictObject({
  type: z.literal(STREAM_UPDATE), requestId: REQUEST_ID,
  input: z.strictObject({
    connectionId: TEXT, streamId: TEXT, operationId: TEXT, contentKey: TEXT,
    content: z.string().max(CHANNEL_OUTBOX_BODY_MAX_CHARS), full: z.boolean(), final: z.boolean(), error: z.boolean(),
    ...streamMeta,
  }),
});
const streamFinalizedRequest = z.strictObject({
  type: z.literal(STREAM_FINALIZED), requestId: REQUEST_ID,
  input: z.strictObject({ target: streamTarget, idempotencyKey: TEXT, replyToMessageId: TEXT,
    presentation: z.strictObject({ kind: z.literal("text"), text: z.string().max(CHANNEL_OUTBOX_BODY_MAX_CHARS), format: z.enum(["text", "markdown"]), title: z.string().min(1).max(120).optional() }) }),
});
const streamReceipt = z.strictObject({ providerMessageId: TEXT, mode: z.enum(["reply_capability", "native_reply", "proactive"]) });
const streamCapabilitiesRequest = z.strictObject({ type: z.literal(STREAM_CAPABILITIES), requestId: REQUEST_ID, connectionId: TEXT });
const streamCapabilitiesPayload = z.strictObject({
  reaction: z.boolean(), streamingMessage: z.boolean(), directSend: z.boolean(), nativeReply: z.boolean(),
  finalizedResultCard: z.boolean(), feedbackActions: z.boolean(),
  structuredProgress: z.boolean().optional(),
  streamingMaxChars: z.number().int().positive().max(1_048_576).optional(),
  templateRevision: z.string().max(512).nullable(), templateDigest: z.string().max(512).nullable(),
  isolatesStaleUpdates: z.boolean(),
});
const streamResult = z.union([
  z.strictObject({ type: z.literal(STREAM_RESULT), requestId: REQUEST_ID, result: z.literal("receipt"), receipt: streamReceipt }),
  z.strictObject({ type: z.literal(STREAM_RESULT), requestId: REQUEST_ID, result: z.literal("ok") }),
  z.strictObject({ type: z.literal(STREAM_RESULT), requestId: REQUEST_ID, result: z.literal("failed"), code: z.enum(STREAM_CODES) }),
  z.strictObject({ type: z.literal(STREAM_RESULT), requestId: REQUEST_ID, result: z.literal("capabilities"), capabilities: streamCapabilitiesPayload }),
]);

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

export interface PrivateTaskIpcPort {
  readonly connected: boolean;
  send(message: unknown, callback?: (error: Error | null) => void): unknown;
  on(event: "message" | "disconnect", listener: (message: unknown) => void): unknown;
  removeListener(event: "message" | "disconnect", listener: (message: unknown) => void): unknown;
}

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
  const inspections = new Map<string, { timer: ReturnType<typeof setTimeout>; resolve(value: ChannelSenderContext): void; reject(error: Error): void }>();
  const finishInspection = (id: string, value: ChannelSenderContext | null): void => {
    const entry = inspections.get(id); if (entry === undefined) return;
    clearTimeout(entry.timer); inspections.delete(id);
    if (value === null) entry.reject(new Error("sender_context_unavailable")); else entry.resolve(value);
  };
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
      inspectSender: input => new Promise<ChannelSenderContext>((resolve, reject) => {
        if (closed || inspections.size + pending.size >= MAX_PENDING) return reject(new Error("sender_context_unavailable"));
        const id = randomUUID();
        const timer = setTimeout(() => finishInspection(id, null), timeoutMs);
        inspections.set(id, { timer, resolve, reject });
        try { send({ type: INSPECT, requestId: id, input }); } catch { finishInspection(id, null); }
      }),
      submit: input => new Promise<{ created: boolean }>((resolveSubmit, reject) => {
        if (closed || pending.size >= MAX_PENDING) return reject(new Error("private_task_unavailable"));
        const id = randomUUID();
        const timer = setTimeout(() => finish(id, new Error("intake_timeout")), timeoutMs);
        pending.set(id, { timer, resolve: created => resolveSubmit({ created }), reject });
        try { send({ type: INTAKE, requestId: id, input }); } catch { finish(id, new Error("intake_unavailable")); }
      }),
    },
    receive(message) {
      if (typeOf(message) === INSPECT_RESULT) {
        const parsed = inspectionResult.safeParse(message);
        if (parsed.success) finishInspection(parsed.data.requestId, parsed.data.context);
        return true;
      }
      if (typeOf(message) !== INTAKE_RESULT) return false;
      const parsed = intakeResult.safeParse(message);
      if (!parsed.success) return true;
      const answer = parsed.data;
      finish(answer.requestId, answer.result === "ok" ? answer.created : new Error(answer.code));
      return true;
    },
    close() {
      closed = true;
      for (const id of [...inspections.keys()]) finishInspection(id, null);
      for (const id of [...pending.keys()]) finish(id, new Error("intake_unavailable"));
    },
  };
}

interface PendingDecision { timer: ReturnType<typeof setTimeout>; resolve(answer: "ok" | PrivateTaskDecisionRefusal): void }

/**
 * The worker's decision port: sends one owner decision up and settles on the root's fixed answer. The root derives the account
 * from this worker and checks the task's intake itself; nothing here is believed on its own.
 */
export function createWorkerDecisionPort(
  send: (message: unknown) => void,
  options: { timeoutMs?: number } = {},
): { submit(input: PrivateTaskDecisionInput): Promise<"ok" | PrivateTaskDecisionRefusal>; receive(message: unknown): boolean; close(): void } {
  const timeoutMs = Math.max(1, options.timeoutMs ?? INTAKE_TIMEOUT_MS);
  const pending = new Map<string, PendingDecision>();
  let closed = false;
  const finish = (id: string, answer: "ok" | PrivateTaskDecisionRefusal): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.resolve(answer);
  };
  return {
    submit: input => new Promise(resolveSubmit => {
      if (closed || pending.size >= MAX_PENDING) return resolveSubmit("decision_unavailable");
      const id = randomUUID();
      const timer = setTimeout(() => finish(id, "decision_unavailable"), timeoutMs);
      pending.set(id, { timer, resolve: resolveSubmit });
      try { send({ type: DECISION, requestId: id, input }); } catch { finish(id, "decision_unavailable"); }
    }),
    receive(message) {
      if (typeOf(message) !== DECISION_RESULT) return false;
      const parsed = decisionResult.safeParse(message);
      if (parsed.success) finish(parsed.data.requestId, parsed.data.result === "ok" ? "ok" : parsed.data.code);
      return true;
    },
    close() {
      closed = true;
      for (const id of [...pending.keys()]) finish(id, "decision_unavailable");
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
  channels: PrivateTaskChannelDeliveryPort,
  reply: (message: unknown) => void,
  robot?: RobotAnnouncementSend,
  workbench?: WorkbenchPrivateTaskSink,
  getConnection?: PrivateTaskConnectionResolver,
): (message: unknown) => boolean {
  const deliver = createChannelDeliverySend(channels, robot, workbench, getConnection);
  return message => {
    if (typeOf(message) !== DELIVERY) return false;
    const id = requestIdOf(message);
    const parsed = deliveryRequest.safeParse(message);
    if (id === null) return true;
    const answer = (result: PrivateTaskDeliveryAnswer, code?: ChannelDeliveryCode): void => {
      try { reply({ type: DELIVERY_RESULT, requestId: id, result, ...(code === undefined ? {} : { code }) }); } catch { /* the parent times out and retries */ }
    };
    if (!parsed.success) { answer("rejected"); return true; }
    const { delivery, intake } = parsed.data;
    const { subjectKind, subjectId, clientId, corpId, ...rest } = intake;
    const view = { ...rest, sender: { subjectKind, subjectId, clientId, corpId }, agentId: rest.agentId ?? "", agentRevision: rest.agentRevision ?? 0, resultRobot: rest.resultRobot ?? null };
    void deliver({ ...delivery, robotId: delivery.robotId ?? null } as unknown as ClaimedDelivery, view as unknown as IntakeView)
      .then(() => answer("sent"), error => answer(permanent(error) ? "rejected" : "retry",
        channelDeliveryCode(error)));
    return true;
  };
}

/** The worker's own channel adapter, as far as the stream envelopes need it. */
export interface PrivateTaskStreamAdapter {
  sendFinalized?(input: FinalizedSend): Promise<SendReceipt>;
  capabilities(connectionId: string): ChannelCapabilities;
  startStream(input: StreamStart): Promise<void>;
  updateStream(input: StreamUpdate): Promise<void>;
}

/**
 * Executes one stream request from the parent with this worker's own channel adapter; answers carry only whitelisted
 * codes, never provider text. `isolatesStaleUpdates` comes from the connection's E0 verdict.
 */
export function createWorkerStreamHandler(
  adapter: PrivateTaskStreamAdapter,
  reply: (message: unknown) => void,
  options: { isolatesStaleUpdates?: boolean; workbench?: WorkbenchPrivateTaskSink } = {},
): (message: unknown) => boolean {
  const workbench = options.workbench;
  const isolatesStaleUpdates = options.isolatesStaleUpdates ?? false;
  const answer = (id: string, payload:
    | { result: "receipt"; receipt: SendReceipt }
    | { result: "ok" }
    | { result: "failed"; code: StreamFailureCode }
    | { result: "capabilities"; capabilities: ChannelCapabilities & { isolatesStaleUpdates: boolean } }): void => {
    try { reply({ type: STREAM_RESULT, requestId: id, ...payload }); } catch { /* the root times out */ }
  };
  const fail = (id: string, error?: unknown): void => {
    const code = error === undefined ? undefined : channelDeliveryCode(error);
    answer(id, { result: "failed", code: code ?? "send_failed" });
  };
  return message => {
    const type = typeOf(message);
    if (type !== STREAM_START && type !== STREAM_UPDATE && type !== STREAM_FINALIZED && type !== STREAM_CAPABILITIES) return false;
    const id = requestIdOf(message);
    if (id === null) return true;
    if (type === STREAM_FINALIZED) {
      const parsed = streamFinalizedRequest.safeParse(message);
      // A workbench stream is a preview: its answer was delivered as a message of its own, so a finalized copy would only duplicate it.
      if (parsed.success && workbench?.handlesConnection?.(parsed.data.input.target.connectionId) === true) {
        answer(id, { result: "receipt", receipt: { providerMessageId: `${parsed.data.input.idempotencyKey}`, mode: "proactive" } });
        return true;
      }
      if (!parsed.success || adapter.sendFinalized === undefined) { fail(id); return true; }
      void adapter.sendFinalized(parsed.data.input as FinalizedSend).then(receipt => {
        const safe = streamReceipt.safeParse(receipt);
        if (safe.success) answer(id, { result: "receipt", receipt: safe.data }); else fail(id);
      }, error => fail(id, error));
      return true;
    }
    if (type === STREAM_CAPABILITIES) {
      const parsed = streamCapabilitiesRequest.safeParse(message);
      if (!parsed.success) { fail(id); return true; }
      try {
        answer(id, { result: "capabilities", capabilities: { ...adapter.capabilities(parsed.data.connectionId), isolatesStaleUpdates } });
      } catch (error) { fail(id, error); }
      return true;
    }
    const parsed = type === STREAM_START ? streamStartRequest.safeParse(message) : streamUpdateRequest.safeParse(message);
    if (!parsed.success) { fail(id); return true; }
    if (workbench?.startPreview !== undefined && workbench.updatePreview !== undefined) {
      const data = parsed.data.input;
      const connectionId = "target" in data ? data.target.connectionId : data.connectionId;
      if (workbench.handlesConnection?.(connectionId) === true) {
        try {
          if ("target" in data) workbench.startPreview({ streamId: data.streamId, connectionId, conversationId: data.target.conversationId, title: data.title, content: data.content });
          else workbench.updatePreview({ streamId: data.streamId, connectionId, content: data.content, final: data.final });
          answer(id, { result: "ok" });
        } catch (error) { fail(id, error); }
        return true;
      }
    }
    const run = type === STREAM_START
      ? adapter.startStream(parsed.data.input as StreamStart)
      : adapter.updateStream(parsed.data.input as StreamUpdate);
    void run.then(() => answer(id, { result: "ok" }), error => fail(id, error));
    return true;
  };
}

export function createWorkerQuestionActionPort(send: (message: unknown) => void, options: { timeoutMs?: number } = {}): {
  submit: AcceptQuestionAction; receive(message: unknown): boolean; close(): void;
} {
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; resolve(value: {accepted:boolean;duplicate:boolean}): void }>();
  let closed = false;
  const rejected = {accepted:false,duplicate:false};
  const finish = (id:string,value:{accepted:boolean;duplicate:boolean}) => { const p=pending.get(id); if(p){clearTimeout(p.timer);pending.delete(id);p.resolve(value);} };
  return {
    submit: event => new Promise(resolve => {
      if(closed || pending.size>=MAX_PENDING || !questionActionEvent.safeParse(event).success){resolve(rejected);return;}
      const requestId=randomUUID();
      const timer=setTimeout(()=>finish(requestId,rejected),Math.max(1,options.timeoutMs??INTAKE_TIMEOUT_MS));
      pending.set(requestId,{timer,resolve});
      try{send({type:QUESTION_ACTION,requestId,event});}catch{finish(requestId,rejected);}
    }),
    receive(message) { if(typeOf(message)!==QUESTION_ACTION_RESULT)return false; const parsed=questionActionResult.safeParse(message);if(parsed.success)finish(parsed.data.requestId,{accepted:parsed.data.accepted,duplicate:parsed.data.duplicate});return true; },
    close(){closed=true;for(const id of pending.keys())finish(id,rejected);},
  };
}

/** Wires intake and delivery on the worker's parent IPC. */
export function attachWorkerPrivateTask(
  channels: PrivateTaskChannelDeliveryPort & Partial<PrivateTaskStreamAdapter>,
  ipc: PrivateTaskIpcPort = processPort(),
  options: { timeoutMs?: number; robot?: RobotAnnouncementSend; isolatesStaleUpdates?: boolean; workbench?: WorkbenchPrivateTaskSink; getConnection?: PrivateTaskConnectionResolver } = {},
): { port: PrivateTaskIntakePort; questionAction: AcceptQuestionAction; decide(input: PrivateTaskDecisionInput): Promise<"ok" | PrivateTaskDecisionRefusal>; sendRunEvents(envelope: unknown): boolean; close(): void } {
  const send = (message: unknown): void => {
    if (!ipc.connected) throw new Error("private_task_unavailable");
    ipc.send(message);
  };
  const intake = createWorkerIntakePort(send, options);
  const deliveries = createWorkerDeliveryHandler(channels, send, options.robot, options.workbench, options.getConnection);
  const decisions = createWorkerDecisionPort(send, options);
  const questionActions = createWorkerQuestionActionPort(send, options);
  const streams = channels.startStream !== undefined && channels.updateStream !== undefined && channels.capabilities !== undefined
    ? createWorkerStreamHandler({
      startStream: input => channels.startStream!(input),
      updateStream: input => channels.updateStream!(input),
      capabilities: connectionId => channels.capabilities!(connectionId),
      ...(channels.sendFinalized === undefined ? {} : { sendFinalized: input => channels.sendFinalized!(input) }),
    }, send, options)
    : () => false;
  const listener = (message: unknown): void => { if (!intake.receive(message) && !decisions.receive(message) && !questionActions.receive(message)) { if (!deliveries(message)) streams(message); } };
  const disconnect = (): void => { intake.close(); decisions.close(); questionActions.close(); };
  ipc.on("message", listener);
  ipc.on("disconnect", disconnect);
  return {
    port: intake.port,
    decide: input => decisions.submit(input),
    questionAction: event => questionActions.submit(event),
    /** The worker's onOutput projection hands its Task 2 event envelopes here; invalid envelopes are dropped. */
    sendRunEvents(envelope: unknown): boolean {
      if (!personalRunUserEventsSchema.safeParse(envelope).success) return false;
      try { send(envelope); return true; } catch { return false; }
    },
    close() {
      ipc.removeListener("message", listener);
      ipc.removeListener("disconnect", disconnect);
      intake.close();
      decisions.close();
      questionActions.close();
    },
  };
}

// ---------------------------------------------------------------- parent side

function unavailable(): Error { return new Error("private task channel unavailable"); }

export interface PrivateTaskStreamSendPort {
  capabilities(connectionId: string): Promise<ChannelCapabilities & { isolatesStaleUpdates: boolean }>;
  startStream(input: StreamStart): Promise<void>;
  updateStream(input: StreamUpdate): Promise<void>;
  sendFinalized(input: FinalizedSend): Promise<SendReceipt>;
  /** Plain markdown message for answer content the card cannot render. */
  sendPlain?(streamId: string, target: MessageTarget, text: string): Promise<SendReceipt>;
}

/** A stream answer that failed with a whitelisted code; `send_failed` is the generic, retryable bucket. */
export class PrivateTaskStreamFailed extends Error {
  readonly retryable: boolean;
  constructor(readonly code: StreamFailureCode) {
    super("stream_send_failed");
    this.name = "PrivateTaskStreamFailed";
    this.retryable = code === "send_failed";
  }
}

interface PendingStream { timer: ReturnType<typeof setTimeout>; resolve(payload: unknown): void; reject(error: Error): void }

/**
 * The serve root's StreamSendPort over the worker IPC: requests go down, whitelisted answers settle them; the stream
 * pump itself lives in the root process. Finalized fallback reuses the delivery path the caller injects.
 */
export function createRootStreamPort(
  send: (message: unknown) => void,
  options: { timeoutMs?: number; sendFinalized?: (input: FinalizedSend) => Promise<SendReceipt> } = {},
): { port: PrivateTaskStreamSendPort; receive(message: unknown): boolean; close(): void } {
  const timeoutMs = Math.max(1, options.timeoutMs ?? STREAM_TIMEOUT_MS);
  const pending = new Map<string, PendingStream>();
  let closed = false;
  const finish = (id: string, outcome: unknown): void => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (outcome instanceof Error) entry.reject(outcome); else entry.resolve(outcome);
  };
  const request = (type: string, payload: Record<string, unknown>): Promise<unknown> => new Promise((resolveRequest, reject) => {
    if (closed || pending.size >= MAX_PENDING) { reject(new Error("private_task_unavailable")); return; }
    const id = randomUUID();
    const timer = setTimeout(() => finish(id, new Error("stream_timeout")), timeoutMs);
    pending.set(id, { timer, resolve: resolveRequest, reject });
    try { send({ type, requestId: id, ...payload }); } catch { finish(id, new Error("private_task_unavailable")); }
  });
  return {
    port: {
      capabilities: connectionId => request(STREAM_CAPABILITIES, { connectionId }) as Promise<ChannelCapabilities & { isolatesStaleUpdates: boolean }>,
      startStream: input => request(STREAM_START, { input }) as Promise<void>,
      updateStream: input => request(STREAM_UPDATE, { input }) as Promise<void>,
      sendFinalized: input => options.sendFinalized !== undefined
        ? options.sendFinalized(input)
        : request(STREAM_FINALIZED, { input }) as Promise<SendReceipt>,
    },
    receive(message) {
      if (typeOf(message) !== STREAM_RESULT) return false;
      const parsed = streamResult.safeParse(message);
      if (!parsed.success) return true;
      const answer = parsed.data;
      if (answer.result === "ok") finish(answer.requestId, undefined);
      else if (answer.result === "failed") finish(answer.requestId, new PrivateTaskStreamFailed(answer.code));
      else if (answer.result === "receipt") finish(answer.requestId, answer.receipt);
      else finish(answer.requestId, answer.capabilities);
      return true;
    },
    close() {
      closed = true;
      for (const id of [...pending.keys()]) finish(id, new Error("private_task_unavailable"));
    },
  };
}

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
function intakeBelongsToTenant(layout: AccountTenantLayout, accountId: string, input: Pick<SubmitIntakeInput, "provider" | "connectionId" | "installationId" | "conversationId" | "conversationKind" | "sender" | "agentId" | "resultRobot"> & { ingressRobotCode?: string | null }): boolean | "connection" | "installation" | "robot" {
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
    const connection = db.query<{ provider: string; enabled: number; client_id: string; robot_code: string }, [string]>(
      "SELECT provider, enabled, client_id, robot_code FROM connections WHERE connection_id = ?",
    ).get(input.connectionId);
    const installation = db.query<{
      provider: string; connection_id: string; conversation_id: string; agent_id: string; enabled: number; task_mode: string;
    }, [string]>(
      "SELECT provider, connection_id, conversation_id, agent_id, enabled, task_mode FROM installations WHERE installation_id = ?",
    ).get(input.installationId);
    const after = canonicalFile(path);
    if (before.dev !== after.dev || before.ino !== after.ino) throw unavailable();
    // A workbench message carries the account the ROOT derived from the sending worker (`accountId`), never one the worker named.
    const workbench = input.provider === "workbench";
    if (workbench
      ? connection?.provider !== "workbench" || connection.enabled !== 1 || input.sender.clientId !== input.connectionId
        || input.sender.subjectKind !== "account" || input.sender.subjectId !== accountId || input.sender.corpId !== accountId
        || input.conversationKind !== "direct"
      : connection?.provider !== "dingtalk" || connection.enabled !== 1 || connection.client_id !== input.sender.clientId
        || (input.ingressRobotCode !== undefined && connection.robot_code !== input.ingressRobotCode) || input.sender.subjectKind === "account") return "connection";
    if (installation === null || installation === undefined || installation.provider !== input.provider || installation.enabled !== 1
      || (workbench && installation.task_mode !== "private_task") || installation.connection_id !== input.connectionId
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
  inspectSender?: (input: SubmitIntakeInput) => ChannelSenderContext;
  layout: AccountTenantLayout;
  allowed(): boolean;
  /** The serve ROOT's own resolved `localExecution` flag (disabled at its start). Whatever the worker sends is overwritten. Default false. */
  ingressIsolated?: boolean;
  ledger: () => Pick<ChannelTaskLedger, "submitIntake"> | null;
  send(message: unknown): void;
}

function handleSenderInspection(message: unknown, context: PrivateTaskIntakeContext): boolean {
  if (typeOf(message) !== INSPECT) return false;
  const id = requestIdOf(message); if (id === null) return true;
  let answer: ChannelSenderContext | null = null;
  try {
    const parsed = inspectionRequest.safeParse(message);
    if (parsed.success && context.allowed() && context.inspectSender !== undefined) {
      const input = parsed.data.input as SubmitIntakeInput;
      if (input.hostAccountId === context.accountId && input.agentOwnerId === context.accountId) {
        const belongs = intakeBelongsToTenant(context.layout, context.accountId, input);
        if (belongs !== "connection" && belongs !== "installation" && context.allowed()) {
          const result = senderContextSchema.safeParse(context.inspectSender(input));
          if (result.success) {
            // A tenant worker learns an account id only for its own account: another person's id never crosses into a tenant.
            const { accountId, ...rest } = result.data;
            answer = accountId === context.accountId ? result.data : rest;
          }
        }
      }
    }
  } catch { /* No account state is invented when the host cannot verify it. */ }
  try { context.send({ type: INSPECT_RESULT, requestId: id, context: answer }); } catch { /* worker times out */ }
  return true;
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
  } catch (error) {
    // The ledger refusing the input itself (malformed, or the same message with a different body) is final; anything else may be retried.
    const refused = error instanceof PersonalControlError && (error.code === "INVALID_INPUT" || error.code === "CONFLICT");
    answer = { result: "refused", code: refused ? "intake_invalid" : "intake_failed" };
  }
  try { context.send({ type: INTAKE_RESULT, requestId: id, ...answer }); } catch { /* the worker times out */ }
  return true;
}

export interface PrivateTaskDecisionContext {
  /** The account of the worker that sent the message, as known by the manager. */
  accountId: string;
  allowed(): boolean;
  ledger: () => Pick<ChannelTaskLedger, "findIntakeByRequest" | "submitDecision"> | null;
  send(message: unknown): void;
}

/**
 * Handles one owner decision from a worker. The account is the sending worker's, never a field of the message: the request must
 * be a workbench task intake of exactly this account, in exactly the conversation the worker named. Anything else is refused
 * with a fixed code and nothing is written.
 */
export function handlePrivateTaskDecision(message: unknown, context: PrivateTaskDecisionContext): boolean {
  if (typeOf(message) !== DECISION) return false;
  const id = requestIdOf(message);
  if (id === null) return true;
  let answer: { result: "ok" } | { result: "refused"; code: PrivateTaskDecisionRefusal };
  try {
    const parsed = decisionRequest.safeParse(message);
    const ledger = context.allowed() ? context.ledger() : null;
    if (!parsed.success) answer = { result: "refused", code: "decision_invalid" };
    else if (ledger === null) answer = { result: "refused", code: "decision_unavailable" };
    else {
      const input = parsed.data.input;
      const intake = ledger.findIntakeByRequest(input.requestId);
      if (intake === null || intake.provider !== "workbench" || intake.userId !== context.accountId || intake.hostAccountId !== context.accountId
        || intake.sender.subjectKind !== "account" || intake.sender.subjectId !== context.accountId || intake.conversationId !== input.conversationId) {
        answer = { result: "refused", code: "decision_not_found" };
      } else if (!context.allowed()) answer = { result: "refused", code: "decision_unavailable" };
      else {
        try {
          ledger.submitDecision({ requestId: input.requestId, approvalId: input.approvalId, userId: context.accountId,
            conversationId: input.conversationId, decision: input.decision, expectedRevision: input.expectedRevision });
          answer = { result: "ok" };
        } catch (error) {
          answer = { result: "refused", code: (error as { code?: unknown }).code === "CONFLICT" ? "decision_conflict" : "decision_failed" };
        }
      }
    }
  } catch { answer = { result: "refused", code: "decision_failed" }; }
  try { context.send({ type: DECISION_RESULT, requestId: id, ...answer }); } catch { /* the worker times out */ }
  return true;
}

export interface PrivateTaskParentLinkOptions extends PrivateTaskIntakeContext {
  ledger: () => ChannelTaskLedger | null;
  deliveryTimeoutMs?: number;
  pump?: Partial<Pick<PrivateTaskDeliveryPumpPorts, "pollMs" | "now" | "maxAttempts" | "staleAfterMs" | "unreachableAfterMs">>;
  streams?: { receive(message: unknown): boolean; close(): void };
  runEvents?: (envelope: RunUserEventsEnvelope) => void;
  acceptQuestionAction?: PrivateTaskQuestionActionHandler;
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
    if (typeOf(message) === INSPECT) return handleSenderInspection(message, this.#o);
    if (typeOf(message) === INTAKE) return handlePrivateTaskIntake(message, this.#o);
    if (typeOf(message) === DECISION) return handlePrivateTaskDecision(message, this.#o);
    if (typeOf(message) === QUESTION_ACTION) {
      const requestId=requestIdOf(message);if(requestId===null)return true;
      void (async()=>{
        let result={accepted:false,duplicate:false};
        try {
          const parsed=questionActionRequest.safeParse(message), ledger=this.#o.ledger();
          if(parsed.success && ledger && !this.#stopped && this.#o.allowed() && this.#o.acceptQuestionAction) {
            const event=parsed.data.event, stream=ledger.streamRecord(event.streamId), intake=stream?ledger.getIntake(stream.intakeId):null;
            if(stream?.hostAccountId===this.#o.accountId && intake?.hostAccountId===this.#o.accountId && intake.connectionId===event.connectionId && stream.connectionId===event.connectionId
              && intake.provider==="dingtalk" && intake.sender.subjectKind==="staff" && intake.sender.subjectId===event.actorId && intake.ingressRobotCode===event.receiver.robotCode && intake.sender.clientId===event.receiver.clientId
              && intakeBelongsToTenant(this.#o.layout,this.#o.accountId,intake)===true && this.#o.allowed()) result=await this.#o.acceptQuestionAction(event,this.#o.accountId);
          }
        }catch { /* No durable acceptance means no success acknowledgement. */ }
        try{this.#o.send({type:QUESTION_ACTION_RESULT,requestId,...result});}catch{ /* worker timeout rejects */ }
      })();
      return true;
    }
    if (typeOf(message) === DELIVERY_RESULT) {
      const parsed = deliveryResult.safeParse(message);
      if (parsed.success) this.#settle(parsed.data.requestId, { result: parsed.data.result, ...(parsed.data.code === undefined ? {} : { code: parsed.data.code }) });
      return true;
    }
    if (typeOf(message) === RUN_USER_EVENTS_ENVELOPE_TYPE) {
      const envelope = parseRunUserEventsEnvelope(message);
      if (envelope !== null) this.#o.runEvents?.(envelope);
      return true;
    }
    if (typeOf(message) === STREAM_RESULT) {
      this.#o.streams?.receive(message);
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
    this.#o.streams?.close();
    for (const id of [...this.#pending.keys()]) this.#fail(id, new Error("worker_stopped"));
  }

  /** Test seam: one pump pass. */
  tick(): Promise<void> { return this.#pump?.tick() ?? Promise.resolve(); }

  #forward(delivery: ClaimedDelivery, intake: IntakeView): Promise<void> {
    assertRegistrationHelpConnection(delivery, intake, connectionId => {
      const { layout, accountId } = this.#o;
      if (intake.hostAccountId !== accountId || layout.accountId !== accountId
        || layout.root !== join(layout.platformRoot, "users", accountId) || layout.paths.registryDb !== join(layout.root, "registry.sqlite")) {
        throw new PrivateTaskSendRejected("onboarding host rejected");
      }
      canonicalFile(layout.paths.registryDb);
      const db = new Database(layout.paths.registryDb, { readonly: true });
      try {
        const row = db.query<{ provider: "dingtalk" | "workbench"; enabled: number; client_id: string; robot_code: string }, [string]>("SELECT provider, enabled, client_id, robot_code FROM connections WHERE connection_id = ?").get(connectionId);
        return row === null ? null : { connectionId, provider: row.provider, enabled: row.enabled === 1, clientId: row.client_id, robotCode: row.robot_code };
      } finally { db.close(); }
    });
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
            hostAccountId: delivery.hostAccountId, audience: delivery.audience,
            conversationId: delivery.conversationId, conversationKind: delivery.conversationKind,
            recipient: delivery.recipient, text: delivery.text, robotId: delivery.robotId,
            kind: delivery.kind, dedupeKey: delivery.dedupeKey, requestId: delivery.requestId, cardJson: delivery.cardJson ?? null,
          },
          intake: {
            subjectKind: intake.sender.subjectKind, subjectId: intake.sender.subjectId,
            ...(isOnboardingPrivateKey(delivery.dedupeKey) || delivery.dedupeKey.startsWith('dingtalk-send:') ? { provider: intake.provider, hostAccountId: intake.hostAccountId,
              connectionId: intake.connectionId, conversationId: intake.conversationId, conversationKind: intake.conversationKind,
              clientId: intake.sender.clientId, corpId: intake.sender.corpId,
              ...(typeof intake.ingressRobotCode === "string" ? { ingressRobotCode: intake.ingressRobotCode } : {}) } : {}),
            ...(delivery.dedupeKey.startsWith('dingtalk-send:') ? { outcome: intake.outcome, userId: intake.userId, requestId: intake.requestId } : {}),
            ...(delivery.targetKind === "robot" ? { agentId: intake.agentId, agentRevision: intake.agentRevision, resultRobot: intake.resultRobot } : {}),
          },
        });
      } catch { this.#fail(id, new Error("worker_unavailable")); }
    }).then(answer => {
      if (answer.result === "rejected") throw new PrivateTaskSendRejected("worker rejected the delivery", answer.code);
      if (answer.result === "retry") throw new PrivateTaskSendRetry(answer.code);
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
