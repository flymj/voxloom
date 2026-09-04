import { describe, expect, test } from "bun:test";

import {
  QcaClient,
  QcaClientError,
  type QcaCreateSessionInput,
} from "../src/qca/qca-client.ts";
import type {
  QcaHttpPort,
  QcaHttpRequest,
  QcaHttpResponse,
  QcaStreamOpening,
  QcaStreamRequest,
} from "../src/qca/http-port.ts";
import type { QcaSessionEvent, QcaTurnEndEventType } from "../src/qca/wire.ts";

const TOKEN = "pat_live_9tokenvalue0987654321zz";
const SESSION_ID = "sess_00oavddqqlxq8xzqrxqx";
const AGENT_ID = "agent_00o8tennlspa8gg24bn9";
const ENVIRONMENT_ID = "env_00o8t90v62cxtaibrvv3";

interface FakePort {
  port: QcaHttpPort;
  sent: QcaHttpRequest[];
  opened: QcaStreamRequest[];
}

function fakePort(handlers: {
  respond?: (request: QcaHttpRequest) => QcaHttpResponse | Promise<QcaHttpResponse>;
  open?: (request: QcaStreamRequest) => QcaStreamOpening | Promise<QcaStreamOpening>;
}): FakePort {
  const sent: QcaHttpRequest[] = [];
  const opened: QcaStreamRequest[] = [];
  const port: QcaHttpPort = {
    send(request) {
      sent.push(request);
      const respond = handlers.respond ?? (() => ({ status: 200, body: "{}" }));
      return Promise.resolve(respond(request));
    },
    stream(request) {
      opened.push(request);
      if (handlers.open === undefined) throw new Error("stream was not expected");
      return Promise.resolve(handlers.open(request));
    },
  };
  return { port, sent, opened };
}

function respondWith(status: number, body: string): {
  respond: (request: QcaHttpRequest) => QcaHttpResponse;
} {
  return { respond: () => ({ status, body }) };
}

function sessionWire(agentVersion = 1): string {
  return JSON.stringify({
    id: SESSION_ID,
    status: "idle",
    environment_id: ENVIRONMENT_ID,
    agent: { id: AGENT_ID, version: agentVersion, model: "claude" },
  });
}

// The REST API puts content-bearing fields flat beside the envelope; the parser gathers
// them back into the domain event's `payload`.
function eventWire(id: string, type: string, fields?: Record<string, unknown>) {
  return {
    id,
    type,
    processed_at: "2026-09-03T10:00:00.000Z",
    ...(fields === undefined ? {} : fields),
  };
}

function frame(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function chunksOf(...chunks: string[]): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function client(fake: FakePort): QcaClient {
  return new QcaClient({ port: fake.port, requestTimeoutMs: 5_000, streamIdleTimeoutMs: 9_000 });
}

function createInput(overrides: Partial<QcaCreateSessionInput> = {}): QcaCreateSessionInput {
  return { agentId: AGENT_ID, agentVersion: 1, ...overrides };
}

function only(sent: QcaHttpRequest[]): QcaHttpRequest {
  expect(sent).toHaveLength(1);
  const request = sent[0];
  if (request === undefined) throw new Error("no request was issued");
  return request;
}

async function failure(operation: Promise<unknown>): Promise<QcaClientError> {
  try {
    await operation;
  } catch (error) {
    expect(error).toBeInstanceOf(QcaClientError);
    return error as QcaClientError;
  }
  throw new Error("expected the operation to fail");
}

interface DrainedTurn {
  events: QcaSessionEvent[];
  turnEnd: QcaTurnEndEventType | undefined;
}

async function drainTurn(
  stream: AsyncGenerator<QcaSessionEvent, QcaTurnEndEventType | undefined>,
): Promise<DrainedTurn> {
  const events: QcaSessionEvent[] = [];
  while (true) {
    const step = await stream.next();
    if (step.done === true) return { events, turnEnd: step.value };
    events.push(step.value);
  }
}

describe("QcaClient session operations", () => {
  test("pins the agent version with the object form and omits absent optionals", async () => {
    const fake = fakePort(respondWith(200, sessionWire()));

    const session = await client(fake).createSession(createInput());

    const request = only(fake.sent);
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/sessions");
    expect(request.timeoutMs).toBe(5_000);
    expect(request.body).toEqual({
      agent: { id: AGENT_ID, type: "agent", version: 1 },
    });
    expect(Object.keys(request.body as object)).toEqual(["agent"]);
    expect(session).toEqual({
      id: SESSION_ID,
      status: "idle",
      environmentId: ENVIRONMENT_ID,
      agent: { id: AGENT_ID, version: 1 },
    });
  });

  test("creates a session with environment, title and metadata when supplied", async () => {
    const fake = fakePort(respondWith(200, sessionWire()));

    await client(fake).createSession(
      createInput({
        environmentId: ENVIRONMENT_ID,
        title: "research spike",
        metadata: { voxloom_task_id: "coding-task:inbox-1" },
      }),
    );

    expect(only(fake.sent).body).toEqual({
      agent: { id: AGENT_ID, type: "agent", version: 1 },
      environment_id: ENVIRONMENT_ID,
      title: "research spike",
      metadata: { voxloom_task_id: "coding-task:inbox-1" },
    });
  });

  test("reads a session by id", async () => {
    const fake = fakePort(respondWith(200, sessionWire(4)));

    const session = await client(fake).getSession(SESSION_ID);

    const request = only(fake.sent);
    expect(request.method).toBe("GET");
    expect(request.path).toBe(`/sessions/${SESSION_ID}`);
    expect(request.body).toBeUndefined();
    expect(session.agent.version).toBe(4);
  });

  test("wraps a user message in the text block array", async () => {
    const fake = fakePort(respondWith(200, JSON.stringify({ data: [] })));

    await client(fake).sendUserMessage(SESSION_ID, "summarise the rfc");

    const request = only(fake.sent);
    expect(request.method).toBe("POST");
    expect(request.path).toBe(`/sessions/${SESSION_ID}/events`);
    expect(request.body).toEqual({
      events: [{ type: "user.message", content: [{ type: "text", text: "summarise the rfc" }] }],
    });
  });

  test("rejects a blank user message before it reaches the port", async () => {
    const fake = fakePort({});

    const error = await failure(client(fake).sendUserMessage(SESSION_ID, "   \n\t "));

    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/must not be empty/u);
    await expect(client(fake).sendUserMessage(SESSION_ID, "")).rejects.toThrow(
      /must not be empty/u,
    );
    expect(fake.sent).toHaveLength(0);
  });

  test("cancels a session", async () => {
    const fake = fakePort(respondWith(200, "{}"));

    await client(fake).cancelSession(SESSION_ID);

    const request = only(fake.sent);
    expect(request.method).toBe("POST");
    expect(request.path).toBe(`/sessions/${SESSION_ID}/cancel`);
  });
});

describe("QcaClient collection reads", () => {
  test("polls events in record order and omits the cursor on the first page", async () => {
    const fake = fakePort(
      respondWith(
        200,
        JSON.stringify({
          data: [
            eventWire("evt_0001", "user.message"),
            eventWire("evt_0002", "agent.message", { content: [{ type: "text", text: "hi" }] }),
          ],
        }),
      ),
    );

    const events = await client(fake).listEvents({ sessionId: SESSION_ID, limit: 50 });

    const request = only(fake.sent);
    expect(request.method).toBe("GET");
    expect(request.path).toBe(`/sessions/${SESSION_ID}/events`);
    expect(request.query).toEqual({ limit: 50, order: "asc" });
    expect(Object.keys(request.query ?? {})).not.toContain("after_id");
    expect(events.map((event) => event.id)).toEqual(["evt_0001", "evt_0002"]);
    expect(events[1]).toEqual({
      id: "evt_0002",
      type: "agent.message",
      processedAt: "2026-09-03T10:00:00.000Z",
      payload: { content: [{ type: "text", text: "hi" }] },
    });
  });

  test("polls events after a cursor", async () => {
    const fake = fakePort(respondWith(200, JSON.stringify({ data: [] })));

    const events = await client(fake).listEvents({
      sessionId: SESSION_ID,
      limit: 10,
      afterId: "evt_0002",
    });

    expect(only(fake.sent).query).toEqual({ limit: 10, order: "asc", after_id: "evt_0002" });
    expect(events).toEqual([]);
  });

  test("returns environments as an array rather than a data envelope", async () => {
    const fake = fakePort(
      respondWith(
        200,
        JSON.stringify({ data: [{ id: ENVIRONMENT_ID, name: "Default", networking: {} }] }),
      ),
    );

    const environments = await client(fake).listEnvironments({ limit: 20 });

    const request = only(fake.sent);
    expect(request.method).toBe("GET");
    expect(request.path).toBe("/environments");
    expect(request.query).toEqual({ limit: 20 });
    expect(environments).toEqual([{ id: ENVIRONMENT_ID, name: "Default" }]);
  });

  test("returns agents as an array and defaults a missing description", async () => {
    const fake = fakePort(
      respondWith(
        200,
        JSON.stringify({ data: [{ id: AGENT_ID, name: "Researcher", version: 2 }] }),
      ),
    );

    const agents = await client(fake).listAgents();

    const request = only(fake.sent);
    expect(request.method).toBe("GET");
    expect(request.path).toBe("/agents");
    expect(agents).toEqual([{ id: AGENT_ID, name: "Researcher", description: "", version: 2 }]);
  });
});

describe("QcaClient failure classification", () => {
  for (const status of [429, 500, 502, 503]) {
    test(`treats ${status} as retryable`, async () => {
      const fake = fakePort(respondWith(status, JSON.stringify({ error: { message: "busy" } })));

      const error = await failure(client(fake).listAgents());

      expect(error.retryable).toBe(true);
      expect(error.status).toBe(status);
    });
  }

  for (const status of [400, 401, 403, 404, 409, 422]) {
    test(`treats ${status} as terminal`, async () => {
      const fake = fakePort(respondWith(status, JSON.stringify({ error: { message: "nope" } })));

      const error = await failure(client(fake).listAgents());

      expect(error.retryable).toBe(false);
      expect(error.status).toBe(status);
    });
  }

  test("treats a transport failure as retryable", async () => {
    const fake = fakePort({
      respond: () => {
        throw new Error("connect ECONNREFUSED");
      },
    });

    const error = await failure(client(fake).getSession(SESSION_ID));

    expect(error.retryable).toBe(true);
    expect(error.message).toContain("connect ECONNREFUSED");
  });

  test("treats a 200 that breaks the contract as terminal", async () => {
    const fake = fakePort(
      respondWith(200, JSON.stringify({ id: SESSION_ID, status: "idle" })),
    );

    const error = await failure(client(fake).createSession(createInput()));

    expect(error.retryable).toBe(false);
    expect(error.status).toBe(200);
    expect(error.message).toMatch(/malformed/u);
  });

  test("treats a 200 that is not json as terminal", async () => {
    const fake = fakePort(respondWith(200, "<html>proxy</html>"));

    const error = await failure(client(fake).listEnvironments());

    expect(error.retryable).toBe(false);
    expect(error.status).toBe(200);
  });

  test("surfaces the server error type, message and request id", async () => {
    const fake = fakePort(
      respondWith(
        422,
        JSON.stringify({
          request_id: "req_00o9zz",
          error: { type: "invalid_request_error", message: "agent is required" },
        }),
      ),
    );

    const error = await failure(client(fake).createSession(createInput()));

    expect(error.errorType).toBe("invalid_request_error");
    expect(error.requestId).toBe("req_00o9zz");
    expect(error.message).toContain("agent is required");
    expect(error.message).toContain("422");
  });

  test("never leaks the token when the response body echoes the authorization header", async () => {
    const body = JSON.stringify({
      request_id: "req_00oa11",
      error: { type: "authentication_error", message: "personal access token is invalid" },
      request: { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" } },
    });
    const fake = fakePort(respondWith(401, body));

    const error = await failure(client(fake).getSession(SESSION_ID));

    expect(error.message).not.toContain(TOKEN);
    expect(String(error)).not.toContain(TOKEN);
    expect(error.stack ?? "").not.toContain(TOKEN);
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain(TOKEN);
    // The label rules also consume the word after "token", the accepted cost of catching bare ones.
    expect(error.message).toBe(
      "qca get session failed with status 401: personal access token [REDACTED]",
    );
  });

  test("never leaks the token when the server error message itself repeats it", async () => {
    const body = JSON.stringify({
      request_id: "req_00oa12",
      error: { type: "authentication_error", message: `rejected header Bearer ${TOKEN}` },
    });
    const fake = fakePort(respondWith(403, body));

    const error = await failure(client(fake).listAgents());

    expect(error.message).not.toContain(TOKEN);
  });

  test("never leaks the token when the server error message names it without a bearer prefix", async () => {
    const body = JSON.stringify({
      request_id: "req_00oa14",
      error: { type: "authentication_error", message: `token ${TOKEN} is invalid` },
    });
    const fake = fakePort(respondWith(401, body));

    const error = await failure(client(fake).listAgents());

    expect(error.message).not.toContain(TOKEN);
    expect(String(error)).not.toContain(TOKEN);
    expect(error.message).toContain("401");
    expect(error.message).toContain("is invalid");
  });

  test("falls back to the status alone when the body does not parse", async () => {
    const fake = fakePort(respondWith(500, `<html>Bearer ${TOKEN}</html>`));

    const error = await failure(client(fake).listAgents());

    expect(error.message).not.toContain(TOKEN);
    expect(error.message).toContain("500");
    expect(error.errorType).toBe("");
    expect(error.requestId).toBe("");
  });
});

describe("QcaClient turn streaming", () => {
  test("yields parsed events in order, drops heartbeats and stops at the turn end", async () => {
    let sourceClosed = false;
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: {
          async *[Symbol.asyncIterator]() {
            try {
              yield frame("heartbeat", eventWire("evt_0000", "heartbeat", { processed: true }));
              yield frame("session.status_running", eventWire("evt_0001", "session.status_running"));
              yield frame("heartbeat", eventWire("evt_0005", "heartbeat"));
              yield frame("agent.message", eventWire("evt_0002", "agent.message", {
                content: [{ type: "text", text: "done" }],
              }));
              yield frame("session.status_idle", eventWire("evt_0003", "session.status_idle"));
              yield frame("agent.message", eventWire("evt_0004", "agent.message"));
            } finally {
              sourceClosed = true;
            }
          },
        },
      }),
    });

    const turn = await drainTurn(client(fake).streamTurnEvents(SESSION_ID));

    expect(fake.opened).toEqual([
      { path: `/sessions/${SESSION_ID}/events/stream`, idleTimeoutMs: 9_000 },
    ]);
    expect(turn.events.map((event) => event.type)).toEqual([
      "session.status_running",
      "agent.message",
      "session.status_idle",
    ]);
    expect(turn.events.map((event) => event.id)).toEqual(["evt_0001", "evt_0002", "evt_0003"]);
    expect(turn.events.map((event) => event.id)).not.toContain("evt_0004");
    expect(turn.turnEnd).toBe("session.status_idle");
    expect(sourceClosed).toBe(true);
  });

  test("reassembles an event split across chunk boundaries", async () => {
    const whole =
      frame("agent.message", eventWire("evt_0009", "agent.message", {
        content: [{ type: "text", text: "split" }],
      })) + frame("session.status_idle", eventWire("evt_0010", "session.status_idle"));
    const cut = Math.floor(whole.length / 3);
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: chunksOf(whole.slice(0, cut), whole.slice(cut)),
      }),
    });

    const turn = await drainTurn(client(fake).streamTurnEvents(SESSION_ID));

    expect(turn.events.map((event) => event.id)).toEqual(["evt_0009", "evt_0010"]);
    expect(turn.events[0]?.payload).toEqual({ content: [{ type: "text", text: "split" }] });
    expect(turn.turnEnd).toBe("session.status_idle");
  });

  test("reports a session error as the turn end distinctly from an idle end", async () => {
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: chunksOf(
          frame("session.error", eventWire("evt_0011", "session.error", { message: "quota" })),
        ),
      }),
    });

    const turn = await drainTurn(client(fake).streamTurnEvents(SESSION_ID));

    expect(turn.turnEnd).toBe("session.error");
    expect(turn.events.at(-1)?.payload).toEqual({ message: "quota" });
  });

  test("reports a terminated session as the turn end", async () => {
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: chunksOf(
          frame("session.status_terminated", eventWire("evt_0012", "session.status_terminated")),
        ),
      }),
    });

    expect((await drainTurn(client(fake).streamTurnEvents(SESSION_ID))).turnEnd).toBe(
      "session.status_terminated",
    );
  });

  test("flushes a trailing frame that arrives without a closing blank line", async () => {
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: chunksOf(
          `event: session.status_idle\ndata: ${JSON.stringify(
            eventWire("evt_0013", "session.status_idle"),
          )}`,
        ),
      }),
    });

    const turn = await drainTurn(client(fake).streamTurnEvents(SESSION_ID));

    expect(turn.events.map((event) => event.id)).toEqual(["evt_0013"]);
    expect(turn.turnEnd).toBe("session.status_idle");
  });

  test("reports no turn end when the stream closes without one", async () => {
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: chunksOf(frame("agent.thinking", eventWire("evt_0014", "agent.thinking"))),
      }),
    });

    const turn = await drainTurn(client(fake).streamTurnEvents(SESSION_ID));

    expect(turn.events).toHaveLength(1);
    expect(turn.turnEnd).toBeUndefined();
  });

  test("releases the underlying stream when the caller abandons the turn early", async () => {
    let sourceClosed = false;
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: {
          async *[Symbol.asyncIterator]() {
            try {
              yield frame("agent.thinking", eventWire("evt_0020", "agent.thinking"));
              yield frame("agent.message", eventWire("evt_0021", "agent.message"));
            } finally {
              sourceClosed = true;
            }
          },
        },
      }),
    });

    const seen: string[] = [];
    for await (const event of client(fake).streamTurnEvents(SESSION_ID)) {
      seen.push(event.id);
      break;
    }

    expect(seen).toEqual(["evt_0020"]);
    expect(sourceClosed).toBe(true);
  });

  test("raises the typed error when the stream cannot be opened", async () => {
    const fake = fakePort({
      open: () => ({
        ok: false,
        status: 403,
        body: JSON.stringify({
          request_id: "req_00oa13",
          error: { type: "permission_error", message: "session is archived" },
          request: { headers: { Authorization: `Bearer ${TOKEN}` } },
        }),
      }),
    });

    const error = await failure(drainTurn(client(fake).streamTurnEvents(SESSION_ID)));

    expect(error.retryable).toBe(false);
    expect(error.status).toBe(403);
    expect(error.errorType).toBe("permission_error");
    expect(error.requestId).toBe("req_00oa13");
    expect(error.message).toContain("session is archived");
    expect(error.message).not.toContain(TOKEN);
  });

  test("classifies a 503 on stream open as retryable", async () => {
    const fake = fakePort({ open: () => ({ ok: false, status: 503, body: "" }) });

    const error = await failure(drainTurn(client(fake).streamTurnEvents(SESSION_ID)));

    expect(error.retryable).toBe(true);
  });

  test("classifies a throwing stream open as retryable", async () => {
    const fake = fakePort({
      open: () => {
        throw new Error("socket hang up");
      },
    });

    const error = await failure(drainTurn(client(fake).streamTurnEvents(SESSION_ID)));

    expect(error.retryable).toBe(true);
    expect(error.message).toContain("socket hang up");
  });

  test("raises the typed error when the stream fails mid flight", async () => {
    const fake = fakePort({
      open: () => ({
        ok: true,
        status: 200,
        chunks: {
          async *[Symbol.asyncIterator]() {
            yield frame("agent.message", eventWire("evt_0015", "agent.message"));
            throw new Error("qca stream was idle for 9000ms");
          },
        },
      }),
    });

    const stream = client(fake).streamTurnEvents(SESSION_ID);
    expect((await stream.next()).value).toMatchObject({ id: "evt_0015" });
    const error = await failure(stream.next());

    expect(error.retryable).toBe(true);
    expect(error.message).toContain("idle");
  });
});

describe("QcaClient agent version pinning", () => {
  test("always sends the pinned version so the platform can enforce it", async () => {
    const fake = fakePort(respondWith(200, sessionWire(3)));

    const session = await client(fake).createSession(
      createInput({ agentVersion: 3 }),
    );

    expect(session.agent.version).toBe(3);
    // The platform resolves `agent.version` and rejects a stale pin with 404,
    // so no post-hoc drift check exists on this side.
    expect((only(fake.sent).body as { agent: unknown }).agent).toEqual({
      id: AGENT_ID,
      type: "agent",
      version: 3,
    });
  });

  test("surfaces a stale pin rejection as a terminal error", async () => {
    const fake = fakePort(
      respondWith(
        404,
        JSON.stringify({
          type: "error",
          error: { type: "not_found_error", message: "agent version not found" },
          request_id: "req_pin",
        }),
      ),
    );

    const error = await failure(
      client(fake).createSession(createInput({ agentVersion: 99_999 })),
    );

    expect(error.retryable).toBe(false);
    expect(error.status).toBe(404);
    expect(error.errorType).toBe("not_found_error");
  });
});
