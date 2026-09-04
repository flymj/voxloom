import { z } from "zod";

const identifierSchema = (prefix: string) =>
  z.string().regex(
    new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,120}$`, "u"),
    `must be a ${prefix}_ identifier`,
  );

export const qcaAgentIdSchema = identifierSchema("agent");
export const qcaEnvironmentIdSchema = identifierSchema("env");
export const qcaSessionIdSchema = identifierSchema("sess");
export const qcaSessionThreadIdSchema = identifierSchema("sthr");
export const qcaSessionEventIdSchema = identifierSchema("evt");

export type QcaAgentId = z.infer<typeof qcaAgentIdSchema>;
export type QcaEnvironmentId = z.infer<typeof qcaEnvironmentIdSchema>;
export type QcaSessionId = z.infer<typeof qcaSessionIdSchema>;
export type QcaSessionThreadId = z.infer<typeof qcaSessionThreadIdSchema>;
export type QcaSessionEventId = z.infer<typeof qcaSessionEventIdSchema>;

export const QCA_AGENT_MESSAGE_EVENT_TYPE = "agent.message";
export const QCA_KEEP_ALIVE_EVENT_NAME = "heartbeat";

// These are event names. A session whose status string is "idle" has not ended a turn;
// only the arrival of one of these events does.
export const QCA_TURN_END_EVENT_TYPES = [
  "session.status_idle",
  "session.status_terminated",
  "session.error",
] as const;

export type QcaTurnEndEventType = (typeof QCA_TURN_END_EVENT_TYPES)[number];

export interface QcaAgentSnapshot {
  id: string;
  version: number;
}

export interface QcaSession {
  id: string;
  status: string;
  environmentId: string;
  agent: QcaAgentSnapshot;
  metadata?: Record<string, string>;
}

export interface QcaSessionEvent {
  id: string;
  type: string;
  processedAt: string;
  payload?: Record<string, unknown>;
  sessionThreadId?: string;
}

export interface QcaStreamEvent {
  name: string;
  data: unknown;
  id?: string;
}

export interface QcaErrorEnvelope {
  type: string;
  message: string;
  requestId: string;
}

export interface QcaEnvironmentSummary {
  id: string;
  name: string;
}

export interface QcaAgentSummary {
  id: string;
  name: string;
  description: string;
  version: number;
}

const agentSnapshotSchema = z.object({
  id: qcaAgentIdSchema,
  version: z.number().int().positive(),
}).passthrough();

const sessionSchema = z.object({
  id: qcaSessionIdSchema,
  status: z.string().min(1),
  environment_id: qcaEnvironmentIdSchema,
  agent: agentSnapshotSchema,
  metadata: z.record(z.string(), z.string()).nullish(),
}).passthrough();

const sessionEventSchema = z.object({
  id: qcaSessionEventIdSchema,
  type: z.string().min(1),
  processed_at: z.string().min(1),
  session_thread_id: qcaSessionThreadIdSchema.nullish(),
}).passthrough();

const environmentSchema = z.object({
  id: qcaEnvironmentIdSchema,
  name: z.string(),
}).passthrough();

const agentSchema = z.object({
  id: qcaAgentIdSchema,
  name: z.string(),
  description: z.string().nullish(),
  version: z.number().int().positive(),
}).passthrough();

const errorEnvelopeSchema = z.object({
  request_id: z.string().nullish(),
  error: z.object({
    type: z.string().nullish(),
    message: z.string().nullish(),
  }).passthrough().nullish(),
}).passthrough();

const textBlockSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
}).passthrough();

const recordListSchema = <Record extends z.ZodTypeAny>(record: Record) =>
  z.object({ data: z.array(record) }).passthrough();

function describeFailure(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join(".") || "<root>"} ${issue.message.toLowerCase()}`)
    .join("; ");
}

function decode<Schema extends z.ZodTypeAny>(
  schema: Schema,
  value: unknown,
  subject: string,
): z.infer<Schema> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new Error(`${subject} is malformed: ${describeFailure(result.error)}`, {
    cause: result.error,
  });
}

// The REST API puts every content-bearing field flat beside the envelope — `content`
// on a message, `stop_reason` on an idle marker, `message` on an error. Only the desktop
// MCP connector nests them under `payload`, and voxloom speaks REST.
const SESSION_EVENT_ENVELOPE_KEYS: readonly string[] = [
  "id",
  "type",
  "processed_at",
  "session_thread_id",
];

function toSessionEvent(wire: z.infer<typeof sessionEventSchema>): QcaSessionEvent {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(wire)) {
    if (SESSION_EVENT_ENVELOPE_KEYS.includes(key) || value === undefined) continue;
    payload[key] = value;
  }
  const threadId = wire.session_thread_id ?? undefined;
  return {
    id: wire.id,
    type: wire.type,
    processedAt: wire.processed_at,
    ...(Object.keys(payload).length === 0 ? {} : { payload }),
    ...(threadId === undefined ? {} : { sessionThreadId: threadId }),
  };
}

export function parseQcaSession(value: unknown): QcaSession {
  const wire = decode(sessionSchema, value, "qca session response");
  const metadata = wire.metadata ?? undefined;
  return {
    id: wire.id,
    status: wire.status,
    environmentId: wire.environment_id,
    agent: { id: wire.agent.id, version: wire.agent.version },
    ...(metadata === undefined ? {} : { metadata }),
  };
}

export function parseQcaSessionEvent(value: unknown): QcaSessionEvent {
  return toSessionEvent(decode(sessionEventSchema, value, "qca session event"));
}

export function parseQcaSessionEvents(value: unknown): QcaSessionEvent[] {
  const wire = decode(recordListSchema(sessionEventSchema), value, "qca session event list");
  return wire.data.map(toSessionEvent);
}

export function parseQcaEnvironments(value: unknown): QcaEnvironmentSummary[] {
  const wire = decode(recordListSchema(environmentSchema), value, "qca environment list");
  return wire.data.map((environment) => ({ id: environment.id, name: environment.name }));
}

export function parseQcaAgents(value: unknown): QcaAgentSummary[] {
  const wire = decode(recordListSchema(agentSchema), value, "qca agent list");
  return wire.data.map((agent) => ({
    id: agent.id,
    name: agent.name,
    description: agent.description ?? "",
    version: agent.version,
  }));
}

export function parseQcaErrorEnvelope(body: unknown): QcaErrorEnvelope {
  const candidate = typeof body === "string" ? jsonOrUndefined(body) : body;
  const result = errorEnvelopeSchema.safeParse(candidate);
  if (!result.success) return { type: "", message: "", requestId: "" };
  return {
    type: result.data.error?.type ?? "",
    message: result.data.error?.message ?? "",
    requestId: result.data.request_id ?? "",
  };
}

export function isQcaTurnEndEventType(type: string): boolean {
  return (QCA_TURN_END_EVENT_TYPES as readonly string[]).includes(type);
}

// The server sends `event: heartbeat` with `data: {}` as an ordinary event, so the
// parser emits it and the consumer drops it with this predicate.
export function isQcaKeepAliveEvent(event: Pick<QcaStreamEvent, "name">): boolean {
  return event.name === QCA_KEEP_ALIVE_EVENT_NAME;
}

// Driven by the caller's chosen event: the final answer rides on `agent.message`,
// and `assistant.message` is never emitted, so matching that name yields nothing.
export function extractQcaMessageText(payload: unknown): string {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return "";
  const content = (payload as Record<string, unknown>).content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    const parsed = textBlockSchema.safeParse(block);
    if (parsed.success) text += parsed.data.text;
  }
  return text;
}

export function parseQcaStreamText(text: string): QcaStreamEvent[] {
  const events: QcaStreamEvent[] = [];
  let name = "";
  let id = "";
  let dataLines: string[] = [];
  let pending = false;

  const flush = (): void => {
    if (!pending) return;
    const data = jsonOrRaw(dataLines.join("\n"));
    events.push({
      name: name === "" ? typeFrom(data) : name,
      data,
      ...(id === "" ? {} : { id }),
    });
    name = "";
    id = "";
    dataLines = [];
    pending = false;
  };

  for (const line of text.replace(/\r\n?/gu, "\n").split("\n")) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const rawValue = separator === -1 ? "" : line.slice(separator + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "data") {
      dataLines.push(value);
      pending = true;
    } else if (field === "event") {
      name = value;
      pending = true;
    } else if (field === "id") {
      id = value;
      pending = true;
    }
  }
  flush();
  return events;
}

function typeFrom(data: unknown): string {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return "";
  const type = (data as Record<string, unknown>).type;
  return typeof type === "string" ? type : "";
}

function jsonOrRaw(raw: string): unknown {
  const parsed = jsonOrUndefined(raw);
  return parsed === undefined ? raw : parsed;
}

function jsonOrUndefined(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
