import { redactSensitiveText } from "../secrets/credential-store.ts";
import type {
  QcaHttpMethod,
  QcaHttpPort,
  QcaHttpQuery,
  QcaHttpResponse,
  QcaStreamOpening,
} from "./http-port.ts";
import {
  isQcaKeepAliveEvent,
  isQcaTurnEndEventType,
  parseQcaAgents,
  parseQcaEnvironments,
  parseQcaErrorEnvelope,
  parseQcaSession,
  parseQcaSessionEvent,
  parseQcaSessionEvents,
  parseQcaStreamText,
  type QcaAgentSummary,
  type QcaEnvironmentSummary,
  type QcaSession,
  type QcaSessionEvent,
  type QcaTurnEndEventType,
} from "./wire.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_EVENT_PAGE_SIZE = 100;
const NO_HTTP_STATUS = 0;

export interface QcaClientOptions {
  port: QcaHttpPort;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
}

export interface QcaCreateSessionInput {
  agentId: string;
  environmentId?: string;
  title?: string;
  expectedAgentVersion?: number;
}

export interface QcaListEventsInput {
  sessionId: string;
  limit?: number;
  afterId?: string;
}

export interface QcaListEnvironmentsInput {
  limit?: number;
}

export interface QcaClientErrorDetail {
  retryable: boolean;
  status: number;
  errorType: string;
  requestId: string;
}

export class QcaClientError extends Error {
  readonly retryable: boolean;
  readonly status: number;
  readonly errorType: string;
  readonly requestId: string;

  constructor(message: string, detail: QcaClientErrorDetail) {
    super(message);
    this.name = "QcaClientError";
    this.retryable = detail.retryable;
    this.status = detail.status;
    this.errorType = detail.errorType;
    this.requestId = detail.requestId;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function suffix(detail: string): string {
  // The shared redactor, not a local regex: it covers bare `token <value>` and ws urls too.
  const trimmed = redactSensitiveText(detail, []).trim();
  return trimmed === "" ? "" : `: ${trimmed}`;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function turnEndTypeOf(type: string): QcaTurnEndEventType | undefined {
  return isQcaTurnEndEventType(type) ? (type as QcaTurnEndEventType) : undefined;
}

// The response body can echo the rejected Authorization header, so only the parsed
// envelope message is ever surfaced, and it is scrubbed in case the server repeats it.
function responseFailure(status: number, body: string, action: string): QcaClientError {
  const envelope = parseQcaErrorEnvelope(body);
  return new QcaClientError(`qca ${action} failed with status ${status}${suffix(envelope.message)}`, {
    retryable: isRetryableStatus(status),
    status,
    errorType: envelope.type,
    requestId: envelope.requestId,
  });
}

function transportFailure(action: string, error: unknown): QcaClientError {
  return new QcaClientError(`qca ${action} could not reach the service${suffix(messageOf(error))}`, {
    retryable: true,
    status: NO_HTTP_STATUS,
    errorType: "",
    requestId: "",
  });
}

function contractFailure(status: number, action: string, detail: string): QcaClientError {
  return new QcaClientError(`qca ${action} returned an unusable response${suffix(detail)}`, {
    retryable: false,
    status,
    errorType: "",
    requestId: "",
  });
}

export class QcaClient {
  readonly #port: QcaHttpPort;
  readonly #requestTimeoutMs: number;
  readonly #streamIdleTimeoutMs: number;

  constructor(options: QcaClientOptions) {
    this.#port = options.port;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }

  async createSession(input: QcaCreateSessionInput): Promise<QcaSession> {
    const body = {
      agent: input.agentId,
      ...(input.environmentId === undefined ? {} : { environment_id: input.environmentId }),
      ...(input.title === undefined ? {} : { title: input.title }),
    };
    const session = await this.#json(
      { method: "POST", path: "/sessions", body },
      "create session",
      parseQcaSession,
    );
    // REST accepts only an agent id, so a version cannot be pinned. This compares what the
    // server reports against the expectation and fails loudly; it is a check, never a pin.
    const expected = input.expectedAgentVersion;
    if (expected !== undefined && session.agent.version !== expected) {
      throw new QcaClientError(
        `qca agent version check failed: session ${session.id} reports agent version ${session.agent.version} but version ${expected} was expected`,
        { retryable: false, status: NO_HTTP_STATUS, errorType: "", requestId: "" },
      );
    }
    return session;
  }

  async getSession(sessionId: string): Promise<QcaSession> {
    return await this.#json(
      { method: "GET", path: `/sessions/${sessionId}` },
      "get session",
      parseQcaSession,
    );
  }

  async sendUserMessage(sessionId: string, text: string): Promise<void> {
    if (text.trim() === "") {
      throw new QcaClientError("qca user message must not be empty", {
        retryable: false,
        status: NO_HTTP_STATUS,
        errorType: "",
        requestId: "",
      });
    }
    await this.#send(
      {
        method: "POST",
        path: `/sessions/${sessionId}/events`,
        body: {
          events: [{ type: "user.message", content: [{ type: "text", text }] }],
        },
      },
      "send user message",
    );
  }

  async listEvents(input: QcaListEventsInput): Promise<QcaSessionEvent[]> {
    return await this.#json(
      {
        method: "GET",
        path: `/sessions/${input.sessionId}/events`,
        query: {
          limit: input.limit ?? DEFAULT_EVENT_PAGE_SIZE,
          order: "asc",
          ...(input.afterId === undefined ? {} : { after_id: input.afterId }),
        },
      },
      "list events",
      parseQcaSessionEvents,
    );
  }

  async cancelSession(sessionId: string): Promise<void> {
    await this.#send(
      { method: "POST", path: `/sessions/${sessionId}/cancel` },
      "cancel session",
    );
  }

  async listEnvironments(
    input: QcaListEnvironmentsInput = {},
  ): Promise<QcaEnvironmentSummary[]> {
    return await this.#json(
      {
        method: "GET",
        path: "/environments",
        ...(input.limit === undefined ? {} : { query: { limit: input.limit } }),
      },
      "list environments",
      parseQcaEnvironments,
    );
  }

  async listAgents(): Promise<QcaAgentSummary[]> {
    return await this.#json({ method: "GET", path: "/agents" }, "list agents", parseQcaAgents);
  }

  /**
   * Consume the session event stream for one turn. The generator yields every session
   * event including the one that ends the turn, and returns which of the turn-end
   * events stopped it, or undefined when the stream closed without one.
   */
  async *streamTurnEvents(
    sessionId: string,
  ): AsyncGenerator<QcaSessionEvent, QcaTurnEndEventType | undefined> {
    const action = "stream events";
    const path = `/sessions/${sessionId}/events/stream`;
    let opening: QcaStreamOpening;
    try {
      opening = await this.#port.stream({ path, idleTimeoutMs: this.#streamIdleTimeoutMs });
    } catch (error) {
      throw transportFailure(action, error);
    }
    if (!opening.ok) throw responseFailure(opening.status, opening.body, action);

    let buffer = "";
    const iterator = opening.chunks[Symbol.asyncIterator]();
    try {
      while (true) {
        let step: IteratorResult<string>;
        try {
          step = await iterator.next();
        } catch (error) {
          throw transportFailure(action, error);
        }
        if (step.done === true) break;
        buffer += step.value.replace(/\r\n?/gu, "\n");
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          for (const event of sessionEventsOf(block)) {
            yield event;
            const end = turnEndTypeOf(event.type);
            if (end !== undefined) return end;
          }
        }
      }
      for (const event of sessionEventsOf(buffer)) {
        yield event;
        const end = turnEndTypeOf(event.type);
        if (end !== undefined) return end;
      }
      return undefined;
    } finally {
      await iterator.return?.(undefined);
    }
  }

  async #json<Value>(
    request: { method: QcaHttpMethod; path: string; query?: QcaHttpQuery; body?: unknown },
    action: string,
    decode: (value: unknown) => Value,
  ): Promise<Value> {
    const response = await this.#send(request, action);
    let payload: unknown;
    try {
      payload = JSON.parse(response.body);
    } catch {
      throw contractFailure(response.status, action, "the body is not json");
    }
    try {
      return decode(payload);
    } catch (error) {
      throw contractFailure(response.status, action, messageOf(error));
    }
  }

  async #send(
    request: { method: QcaHttpMethod; path: string; query?: QcaHttpQuery; body?: unknown },
    action: string,
  ): Promise<QcaHttpResponse> {
    let response: QcaHttpResponse;
    try {
      response = await this.#port.send({ ...request, timeoutMs: this.#requestTimeoutMs });
    } catch (error) {
      throw transportFailure(action, error);
    }
    if (response.status < 200 || response.status > 299) {
      throw responseFailure(response.status, response.body, action);
    }
    return response;
  }
}

function sessionEventsOf(block: string): QcaSessionEvent[] {
  const events: QcaSessionEvent[] = [];
  for (const frame of parseQcaStreamText(block)) {
    if (isQcaKeepAliveEvent(frame)) continue;
    try {
      events.push(parseQcaSessionEvent(frame.data));
    } catch {
      continue;
    }
  }
  return events;
}
