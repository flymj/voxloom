import { describe, expect, test } from "bun:test";

import {
  QCA_AGENT_MESSAGE_EVENT_TYPE,
  QCA_KEEP_ALIVE_EVENT_NAME,
  QCA_TURN_END_EVENT_TYPES,
  extractQcaMessageText,
  isQcaKeepAliveEvent,
  isQcaTurnEndEventType,
  parseQcaAgents,
  parseQcaEnvironments,
  parseQcaErrorEnvelope,
  parseQcaSession,
  parseQcaSessionEvent,
  parseQcaSessionEvents,
  parseQcaStreamText,
  qcaAgentIdSchema,
  qcaEnvironmentIdSchema,
  qcaSessionEventIdSchema,
  qcaSessionIdSchema,
  qcaSessionThreadIdSchema,
} from "../src/qca/wire.ts";

const sessionBody = {
  id: "sess_00oavddqqlxq8xzqrxqx",
  status: "idle",
  environment_id: "env_00o8t90v62cxtaibrvv3",
  metadata: { taskId: "task-7", attempt: "2" },
  agent: {
    id: "agent_00o8tennlspa8gg24bn9",
    version: 4,
    model: "qoder-1",
    tools: ["Read", "WebSearch"],
  },
  usage: { total_credits: 6.93 },
};

const wireEvent = (
  id: string,
  type: string,
  extra: Record<string, unknown> = {},
) => ({ id, type, processed_at: "2026-09-03T04:05:06Z", ...extra });

const textBlocks = (...texts: string[]) => texts.map((text) => ({ type: "text", text }));

// Captured verbatim from GET /sessions/sess_00odxc1ldhaf4c98mrzz/events on 2026-09-04.
// The SSE stream sends the identical shape. Content-bearing fields sit flat beside the
// envelope: the nested `payload` object only exists in the desktop MCP connector's
// reshaped output, which is not the REST contract.
const restTurn = [
  {
    id: "evt_00odxc2kh2mm85dso857",
    processed_at: "2026-09-04T00:58:26.991777589Z",
    type: "session.status_running",
  },
  {
    agent_name: "flymj",
    id: "evt_00odxc2kh2mm9jv34xxo",
    processed_at: "2026-09-04T00:58:26.991777589Z",
    session_thread_id: "sthr_00odxc1n8wjr534fd9c5",
    type: "session.thread_status_running",
  },
  {
    content: [{ text: "请用一句话回答：你是谁，你运行在哪个平台上？", type: "text" }],
    id: "evt_00odxc2g68x6pvwuuwt8",
    processed_at: "2026-09-04T00:58:26.991777589Z",
    type: "user.message",
  },
  {
    id: "evt_00odxc2gdqm83pqqix13",
    processed_at: "2026-09-04T00:58:27.0531055Z",
    type: "span.model_request_start",
  },
  {
    content: [{ text: "我是 flymj，运行在 Linux 云端沙箱环境中。", type: "text" }],
    id: "evt_00odxc2gdqm81eze26yr",
    processed_at: "2026-09-04T00:58:31.120233Z",
    type: "agent.message",
  },
  {
    id: "evt_00odxcafwj8xs80j8mrl",
    is_error: false,
    model_request_start_id: "evt_00odxc2gdqm83pqqix13",
    model_usage: { credits: 5.68 },
    processed_at: "2026-09-04T00:58:31.120233Z",
    type: "span.model_request_end",
  },
  {
    agent_name: "flymj",
    id: "evt_00odxcago04qo9hi4s23",
    processed_at: "2026-09-04T00:58:31.120233Z",
    session_thread_id: "sthr_00odxc1n8wjr534fd9c5",
    stop_reason: { type: "end_turn" },
    type: "session.thread_status_idle",
  },
  {
    id: "evt_00odxcaedlhc0ymewgs1",
    processed_at: "2026-09-04T00:58:31.120233Z",
    stop_reason: { type: "end_turn" },
    type: "session.status_idle",
  },
];

describe("QCA identifier schemas", () => {
  const cases: Array<[string, { safeParse: (value: unknown) => { success: boolean } }, string]> = [
    ["agent_00o8tennlspa8gg24bn9", qcaAgentIdSchema, "agent"],
    ["env_00o8t90v62cxtaibrvv3", qcaEnvironmentIdSchema, "environment"],
    ["sess_00oavddqqlxq8xzqrxqx", qcaSessionIdSchema, "session"],
    ["sthr_00oavddqqlxq8xzqrxq1", qcaSessionThreadIdSchema, "thread"],
    ["evt_00oavddqqlxq8xzqrxq2", qcaSessionEventIdSchema, "event"],
  ];

  test("each schema accepts its own prefix and rejects every other prefix", () => {
    for (const [ownValue, schema, label] of cases) {
      expect({ label, ok: schema.safeParse(ownValue).success }).toEqual({ label, ok: true });
      for (const [otherValue] of cases) {
        if (otherValue === ownValue) continue;
        expect({ label, otherValue, ok: schema.safeParse(otherValue).success })
          .toEqual({ label, otherValue, ok: false });
      }
    }
  });

  test("rejects a bare prefix, a foreign character, and an oversized suffix", () => {
    expect(qcaSessionIdSchema.safeParse("sess_").success).toBe(false);
    expect(qcaSessionIdSchema.safeParse("sess_has spaces").success).toBe(false);
    expect(qcaSessionIdSchema.safeParse(`sess_${"a".repeat(120)}`).success).toBe(true);
    expect(qcaSessionIdSchema.safeParse(`sess_${"a".repeat(121)}`).success).toBe(false);
    expect(qcaSessionIdSchema.safeParse("sess_A-b_0").success).toBe(true);
  });
});

describe("QCA session parsing", () => {
  test("returns a camelCase session with the embedded agent snapshot and metadata", () => {
    expect(parseQcaSession(sessionBody)).toEqual({
      id: "sess_00oavddqqlxq8xzqrxqx",
      status: "idle",
      environmentId: "env_00o8t90v62cxtaibrvv3",
      agent: { id: "agent_00o8tennlspa8gg24bn9", version: 4 },
      metadata: { taskId: "task-7", attempt: "2" },
    });
  });

  test("omits metadata entirely when the server sends none", () => {
    const { metadata: _ignored, ...withoutMetadata } = sessionBody;
    const session = parseQcaSession(withoutMetadata);
    expect(session.metadata).toBeUndefined();
    expect("metadata" in session).toBe(false);
  });

  test("rejects a session whose agent version is not a positive integer", () => {
    expect(() => parseQcaSession({ ...sessionBody, agent: { id: sessionBody.agent.id, version: 0 } }))
      .toThrow(/session/i);
  });

  test("rejects a metadata map holding a non-string value", () => {
    expect(() => parseQcaSession({ ...sessionBody, metadata: { attempt: 2 } })).toThrow();
  });

  test("rejects a session id carrying the wrong prefix", () => {
    expect(() => parseQcaSession({ ...sessionBody, id: "sthr_00oavddqqlxq8xzqrxqx" })).toThrow();
  });
});

describe("QCA session event collection", () => {
  // These processed_at values disagree with record order on purpose: spec 3.1 observed a
  // real session listing an event before its own cause at the same timestamp, so do not tidy.
  test("preserves the record order the server sent even when timestamps disagree", () => {
    const events = parseQcaSessionEvents({
      data: [
        wireEvent("evt_1", "session.status_running", {
          session_thread_id: "sthr_1",
          processed_at: "2026-09-03T04:05:09Z",
        }),
        wireEvent("evt_2", "user.message", {
          content: textBlocks("go"),
          processed_at: "2026-09-03T04:05:06Z",
        }),
        wireEvent("evt_3", "agent.message", {
          content: textBlocks("done"),
          processed_at: "2026-09-03T04:05:07Z",
        }),
        wireEvent("evt_4", "session.status_idle", { processed_at: "2026-09-03T04:05:06Z" }),
      ],
    });
    expect(events.map((event) => event.type)).toEqual([
      "session.status_running",
      "user.message",
      "agent.message",
      "session.status_idle",
    ]);
    expect(events.map((event) => event.id)).toEqual(["evt_1", "evt_2", "evt_3", "evt_4"]);
    expect(events.map((event) => event.processedAt)).toEqual([
      "2026-09-03T04:05:09Z",
      "2026-09-03T04:05:06Z",
      "2026-09-03T04:05:07Z",
      "2026-09-03T04:05:06Z",
    ]);
  });

  // Mixed case from spec 3.1: a shared processed_at interleaved with differing ones, which a
  // stable sort would partially preserve and so hide the reordering.
  test("keeps record order when one timestamp repeats among differing neighbours", () => {
    const shared = "2026-09-03T04:05:06Z";
    const events = parseQcaSessionEvents({
      data: [
        wireEvent("evt_1", "session.status_running", { processed_at: shared }),
        wireEvent("evt_2", "user.message", { processed_at: "2026-09-03T04:05:11Z" }),
        wireEvent("evt_3", "agent.tool_use", { processed_at: shared }),
        wireEvent("evt_4", "agent.message", { processed_at: shared }),
        wireEvent("evt_5", "session.status_idle", { processed_at: "2026-09-03T04:05:08Z" }),
      ],
    });
    expect(events.map((event) => event.id))
      .toEqual(["evt_1", "evt_2", "evt_3", "evt_4", "evt_5"]);
    expect(events.map((event) => event.type)).toEqual([
      "session.status_running",
      "user.message",
      "agent.tool_use",
      "agent.message",
      "session.status_idle",
    ]);
  });

  test("parses an event that carries no payload and no thread", () => {
    const [event] = parseQcaSessionEvents({ data: [wireEvent("evt_9", "session.status_idle")] });
    expect(event).toEqual({
      id: "evt_9",
      type: "session.status_idle",
      processedAt: "2026-09-03T04:05:06Z",
    });
  });

  test("gathers the flat fields REST sends beside the envelope into the payload", () => {
    expect(parseQcaSessionEvent({
      content: [{ text: "我是 flymj，运行在 Linux 云端沙箱环境中。", type: "text" }],
      id: "evt_00odxc2gdqm81eze26yr",
      processed_at: "2026-09-04T00:58:31.120233Z",
      type: "agent.message",
    })).toEqual({
      id: "evt_00odxc2gdqm81eze26yr",
      type: "agent.message",
      processedAt: "2026-09-04T00:58:31.120233Z",
      payload: { content: [{ text: "我是 flymj，运行在 Linux 云端沙箱环境中。", type: "text" }] },
    });
  });

  test("keeps the envelope out of the gathered payload and maps the thread id once", () => {
    expect(parseQcaSessionEvent({
      agent_name: "flymj",
      id: "evt_00odxcago04qo9hi4s23",
      processed_at: "2026-09-04T00:58:31.120233Z",
      session_thread_id: "sthr_00odxc1n8wjr534fd9c5",
      stop_reason: { type: "end_turn" },
      type: "session.thread_status_idle",
    })).toEqual({
      id: "evt_00odxcago04qo9hi4s23",
      type: "session.thread_status_idle",
      processedAt: "2026-09-04T00:58:31.120233Z",
      sessionThreadId: "sthr_00odxc1n8wjr534fd9c5",
      payload: { agent_name: "flymj", stop_reason: { type: "end_turn" } },
    });
  });

  test("recovers the remote answer from a recorded REST turn", () => {
    const events = parseQcaSessionEvents({ data: restTurn });
    expect(events.map((event) => event.id)).toEqual(restTurn.map((event) => event.id));
    const answer = events
      .filter((event) => event.type === QCA_AGENT_MESSAGE_EVENT_TYPE)
      .map((event) => extractQcaMessageText(event.payload))
      .join("");
    expect(answer).toBe("我是 flymj，运行在 Linux 云端沙箱环境中。");
  });

  test("maps the thread identifier to camelCase and gathers the remaining fields", () => {
    expect(parseQcaSessionEvent(
      wireEvent("evt_5", "agent.tool_use", {
        session_thread_id: "sthr_00oavddqqlxq8xzqrxq1",
        tool_name: "Read",
      }),
    )).toEqual({
      id: "evt_5",
      type: "agent.tool_use",
      processedAt: "2026-09-03T04:05:06Z",
      sessionThreadId: "sthr_00oavddqqlxq8xzqrxq1",
      payload: { tool_name: "Read" },
    });
  });

  test("rejects a collection that is not an array of events", () => {
    expect(() => parseQcaSessionEvents({ data: {} })).toThrow(/event/i);
    expect(() => parseQcaSessionEvents({ items: [] })).toThrow(/event/i);
  });

  test("returns an empty list for an empty collection", () => {
    expect(parseQcaSessionEvents({ data: [] })).toEqual([]);
  });
});

describe("QCA stream framing", () => {
  test("parses a realistic multi-event stream, skipping comments", () => {
    const stream = [
      ": keep-alive comment",
      "",
      "id: evt_1",
      "event: session.status_running",
      'data: {"id":"evt_1","type":"session.status_running","processed_at":"2026-09-03T04:05:06Z"}',
      "",
      "event: heartbeat",
      "data: {}",
      "",
      "id: evt_2",
      "event: agent.message",
      'data: {"content":[{"text":"hi","type":"text"}],"id":"evt_2","type":"agent.message"}',
      "",
      "event: session.status_idle",
      'data: {"id":"evt_3","type":"session.status_idle"}',
      "",
    ].join("\n");

    const frames = parseQcaStreamText(stream);
    expect(frames.map((frame) => frame.name)).toEqual([
      "session.status_running",
      "heartbeat",
      "agent.message",
      "session.status_idle",
    ]);
    expect(frames[0]?.id).toBe("evt_1");
    expect(frames[0]?.data).toEqual({
      id: "evt_1",
      type: "session.status_running",
      processed_at: "2026-09-03T04:05:06Z",
    });
    expect(frames.filter(isQcaKeepAliveEvent).map((frame) => frame.name))
      .toEqual([QCA_KEEP_ALIVE_EVENT_NAME]);
    const business = frames.filter((frame) => !isQcaKeepAliveEvent(frame));
    expect(business).toHaveLength(3);
    expect(business.some((frame) => isQcaTurnEndEventType(frame.name))).toBe(true);
  });

  test("a heartbeat is a real frame that the consumer must drop itself", () => {
    const frames = parseQcaStreamText("event: heartbeat\ndata: {}\n\n");
    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toEqual({});
    expect(isQcaKeepAliveEvent(frames[0]!)).toBe(true);
  });

  test("a comment-only stream yields no frames", () => {
    expect(parseQcaStreamText(":ok\n: still here\n\n\n")).toEqual([]);
  });

  test("joins multiple data lines with a newline", () => {
    const frames = parseQcaStreamText(
      'event: agent.message\ndata: {"id":"evt_7","type":"agent.message",\ndata: "content":[]}\n\n',
    );
    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toEqual({
      id: "evt_7",
      type: "agent.message",
      content: [],
    });
  });

  test("keeps data that is not JSON as the raw joined string", () => {
    const frames = parseQcaStreamText("event: note\ndata: first\ndata: second\n\n");
    expect(frames[0]?.data).toBe("first\nsecond");
  });

  test("strips only one leading space after the field colon", () => {
    const frames = parseQcaStreamText("event: note\ndata:  padded\n\n");
    expect(frames[0]?.name).toBe("note");
    expect(frames[0]?.data).toBe(" padded");
  });

  test("falls back to the data type when no event line is present", () => {
    const frames = parseQcaStreamText('data: {"id":"evt_8","type":"session.error"}\n\n');
    expect(frames[0]?.name).toBe("session.error");
    expect(frames[0]?.id).toBeUndefined();
  });

  test("flushes a trailing frame that has no closing blank line", () => {
    const frames = parseQcaStreamText(
      'event: session.status_idle\ndata: {"id":"evt_9","type":"session.status_idle"}',
    );
    expect(frames.map((frame) => frame.name)).toEqual(["session.status_idle"]);
  });

  test("accepts CRLF framing", () => {
    const frames = parseQcaStreamText(
      ': hi\r\n\r\nevent: agent.message\r\ndata: {"type":"agent.message"}\r\n\r\n',
    );
    expect(frames.map((frame) => frame.name)).toEqual(["agent.message"]);
    expect(frames[0]?.data).toEqual({ type: "agent.message" });
  });

  test("ignores unknown stream fields and empty input", () => {
    expect(parseQcaStreamText("")).toEqual([]);
    const frames = parseQcaStreamText("retry: 3000\nevent: note\ndata: x\n\n");
    expect(frames).toHaveLength(1);
    expect(frames[0]?.name).toBe("note");
  });
});

describe("QCA turn termination", () => {
  test("recognises all three turn-end event names", () => {
    expect([...QCA_TURN_END_EVENT_TYPES]).toEqual([
      "session.status_idle",
      "session.status_terminated",
      "session.error",
    ]);
    for (const name of QCA_TURN_END_EVENT_TYPES) {
      expect(isQcaTurnEndEventType(name)).toBe(true);
    }
  });

  test("does not treat a mid-turn event or a session status string as terminal", () => {
    for (const name of [
      "session.status_running",
      "session.thread_status_idle",
      "agent.message",
      "idle",
      "terminated",
      "",
    ]) {
      expect({ name, terminal: isQcaTurnEndEventType(name) }).toEqual({ name, terminal: false });
    }
  });
});

describe("QCA message text extraction", () => {
  test("joins text blocks and skips non-text blocks", () => {
    expect(extractQcaMessageText({
      content: [
        { type: "text", text: "The answer " },
        { type: "image", source: { data: "…", media_type: "image/png" } },
        { type: "text", text: "is 42." },
      ],
    })).toBe("The answer is 42.");
  });

  test("skips a non-text block by its type even when it carries a text field", () => {
    expect(extractQcaMessageText({
      content: [
        { type: "tool_use", text: "LEAK" },
        { type: "text", text: "ok" },
      ],
    })).toBe("ok");

    const extracted = extractQcaMessageText({
      content: [
        { type: "thinking", text: "SECRET_THOUGHT" },
        { type: "text", text: "The answer " },
        { type: "tool_result", text: "RAW_TOOL_OUTPUT" },
        { type: "image", text: "ALT_TEXT_LEAK", source: { data: "…" } },
        { type: "text", text: "is 42." },
      ],
    });
    expect(extracted).toBe("The answer is 42.");
    expect(extracted).not.toContain("SECRET_THOUGHT");
    expect(extracted).not.toContain("RAW_TOOL_OUTPUT");
    expect(extracted).not.toContain("ALT_TEXT_LEAK");
    expect(extractQcaMessageText({ content: [{ type: "tool_use", text: "LEAK" }] })).toBe("");
  });

  test("returns an empty string when nothing usable is present", () => {
    expect(extractQcaMessageText(undefined)).toBe("");
    expect(extractQcaMessageText({})).toBe("");
    expect(extractQcaMessageText({ content: [] })).toBe("");
    expect(extractQcaMessageText({ content: [{ type: "image" }] })).toBe("");
    expect(extractQcaMessageText({ content: "plain" })).toBe("");
    expect(extractQcaMessageText({ content: [{ type: "text" }] })).toBe("");
  });

  test("extraction follows the event the caller picked, not a name match", () => {
    const events = parseQcaSessionEvents({
      data: [
        wireEvent("evt_1", "assistant.message", { content: textBlocks("wrong answer") }),
        wireEvent("evt_2", "agent.message", { content: textBlocks("right answer") }),
      ],
    });
    const agentMessage = events.find((event) => event.type === QCA_AGENT_MESSAGE_EVENT_TYPE);
    expect(QCA_AGENT_MESSAGE_EVENT_TYPE).toBe("agent.message");
    expect(extractQcaMessageText(agentMessage?.payload)).toBe("right answer");
    const decoy = events.find((event) => event.type === "assistant.message");
    expect(extractQcaMessageText(decoy?.payload)).toBe("wrong answer");
  });
});

describe("QCA error envelope", () => {
  test("parses the server envelope", () => {
    expect(parseQcaErrorEnvelope({
      request_id: "req_00oav1",
      error: { type: "invalid_request_error", message: "agent not found" },
    })).toEqual({
      type: "invalid_request_error",
      message: "agent not found",
      requestId: "req_00oav1",
    });
  });

  test("parses an envelope delivered as a JSON string body", () => {
    expect(parseQcaErrorEnvelope(JSON.stringify({
      request_id: "req_2",
      error: { type: "rate_limit_error", message: "slow down" },
    }))).toEqual({ type: "rate_limit_error", message: "slow down", requestId: "req_2" });
  });

  test("degrades without throwing on a non-JSON, empty, or unrecognised body", () => {
    const empty = { type: "", message: "", requestId: "" };
    expect(parseQcaErrorEnvelope("<html>502 Bad Gateway</html>")).toEqual(empty);
    expect(parseQcaErrorEnvelope("")).toEqual(empty);
    expect(parseQcaErrorEnvelope("   ")).toEqual(empty);
    expect(parseQcaErrorEnvelope(undefined)).toEqual(empty);
    expect(parseQcaErrorEnvelope(null)).toEqual(empty);
    expect(parseQcaErrorEnvelope({ error: "boom" })).toEqual(empty);
    expect(parseQcaErrorEnvelope({ error: { message: "half" } }))
      .toEqual({ type: "", message: "half", requestId: "" });
  });
});

describe("QCA environment and agent collections", () => {
  test("reduces environments to identity and name", () => {
    expect(parseQcaEnvironments({
      data: [
        { id: "env_1", name: "Default", networking: { type: "limited", allowed_hosts: [] } },
        { id: "env_2", name: "Research" },
      ],
    })).toEqual([
      { id: "env_1", name: "Default" },
      { id: "env_2", name: "Research" },
    ]);
  });

  test("reduces agents to identity, name, description and version", () => {
    expect(parseQcaAgents({
      data: [
        {
          id: "agent_1",
          name: "Researcher",
          description: "reads the web",
          version: 3,
          system: "you are…",
        },
        { id: "agent_2", name: "Nameless", version: 1 },
        { id: "agent_3", name: "Blank", description: null, version: 2 },
      ],
    })).toEqual([
      { id: "agent_1", name: "Researcher", description: "reads the web", version: 3 },
      { id: "agent_2", name: "Nameless", description: "", version: 1 },
      { id: "agent_3", name: "Blank", description: "", version: 2 },
    ]);
  });

  test("rejects a collection missing its record list", () => {
    expect(() => parseQcaEnvironments({})).toThrow(/environment/i);
    expect(() => parseQcaAgents({ data: [{ id: "agent_1" }] })).toThrow(/agent/i);
  });
});
