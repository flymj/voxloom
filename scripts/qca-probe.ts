// Answers the platform questions that gate Plan 2 of the QCA remote delegate design.
// Every answer is observed against the live REST API, never inferred.
//
//   V1  Is the object form of `agent` accepted, and is its `version` enforced?
//   V2  Is `metadata` accepted and readable afterwards?
//   V3  Can the SSE stream resume from a record cursor?
//
// Run: bun scripts/qca-probe.ts [--session <id>] [--only v1|v2|v3]
// Requires VOXLOOM_QCA_ENDPOINT and VOXLOOM_QCA_PAT. The token is never printed.
//
// Findings print as each question resolves, so a hang cannot lose earlier answers.
// Every stream read carries a total bound as well as the port's idle bound: the
// platform heartbeats, which resets the idle deadline forever on a quiet stream.
import { FetchQcaHttpPort } from "../src/qca/http-port.ts";
import { QcaClient } from "../src/qca/qca-client.ts";
import { parseQcaSessionEvent, parseQcaStreamText } from "../src/qca/wire.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const STREAM_IDLE_TIMEOUT_MS = 15_000;
const STREAM_TOTAL_BOUND_MS = 20_000;
const PROBE_TITLE = "voxloom probe";
const IMPOSSIBLE_AGENT_VERSION = 99_999;

function required(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`${name} must be set`);
  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emit(question: string, finding: unknown): void {
  process.stdout.write(`${JSON.stringify({ [question]: finding }, null, 2)}\n`);
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

const only = argValue("--only");
const wanted = (question: string): boolean => only === undefined || only === question;

const port = new FetchQcaHttpPort({
  endpoint: required("VOXLOOM_QCA_ENDPOINT"),
  token: required("VOXLOOM_QCA_PAT"),
});
const client = new QcaClient({
  port,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
});

const agents = await client.listAgents();
const agent = agents[0];
if (agent === undefined) throw new Error("no QCA agent is available to probe");
const environments = await client.listEnvironments();
const environment = environments[0];
emit("roster", {
  agentId: agent.id,
  agentVersion: agent.version,
  environmentId: environment?.id ?? null,
});

const created: string[] = [];

async function createSessionRaw(body: Record<string, unknown>): Promise<{
  status: number;
  id: string | null;
  agentVersion: number | null;
  metadata: unknown;
  body: string;
}> {
  const response = await port.send({
    method: "POST",
    path: "/sessions",
    body,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (response.status < 200 || response.status > 299) {
    return { status: response.status, id: null, agentVersion: null, metadata: null, body: response.body };
  }
  const payload = JSON.parse(response.body) as {
    id?: unknown;
    agent?: { version?: unknown };
    metadata?: unknown;
  };
  const id = typeof payload.id === "string" ? payload.id : null;
  if (id !== null) created.push(id);
  return {
    status: response.status,
    id,
    agentVersion: typeof payload.agent?.version === "number" ? payload.agent.version : null,
    metadata: payload.metadata ?? null,
    body: response.body,
  };
}

// ---------------------------------------------------------------------------
// V1: the object form of `agent`. Acceptance alone proves nothing about pinning,
// because sending the *current* version and reading it back is indistinguishable
// from the field being ignored. So send an impossible version: a rejection means
// the field is enforced and a pin is real; a success means it is ignored.
// ---------------------------------------------------------------------------
if (wanted("v1")) {
  try {
    const honest = await createSessionRaw({
      agent: { id: agent.id, type: "agent", version: agent.version },
      ...(environment === undefined ? {} : { environment_id: environment.id }),
      title: `${PROBE_TITLE} v1 object form`,
    });
    const impossible = await createSessionRaw({
      agent: { id: agent.id, type: "agent", version: IMPOSSIBLE_AGENT_VERSION },
      ...(environment === undefined ? {} : { environment_id: environment.id }),
      title: `${PROBE_TITLE} v1 impossible version`,
    });
    const objectFormAccepted = honest.status >= 200 && honest.status <= 299;
    const impossibleAccepted = impossible.status >= 200 && impossible.status <= 299;
    emit("v1", {
      question: "is the object form of agent accepted, and is its version enforced",
      objectFormAccepted,
      objectFormStatus: honest.status,
      objectFormReportedVersion: honest.agentVersion,
      impossibleVersionStatus: impossible.status,
      impossibleVersionAccepted: impossibleAccepted,
      impossibleVersionReported: impossible.agentVersion,
      impossibleVersionBody: impossibleAccepted ? undefined : impossible.body.slice(0, 300),
      // The decision-relevant verdict.
      versionEnforced: objectFormAccepted && !impossibleAccepted,
      verdict:
        !objectFormAccepted
          ? "object form rejected — REST takes an agent id string only"
          : impossibleAccepted
            ? "object form accepted but version ignored — pinning is not real, keep post-hoc detection"
            : "object form accepted and version enforced — pinning is real",
    });
  } catch (error) {
    emit("v1", { error: messageOf(error) });
  }
}

// ---------------------------------------------------------------------------
// V2: metadata, checked on read-back rather than on the create echo. Accepted-but-
// dropped is the dangerous outcome because it looks like it worked.
// ---------------------------------------------------------------------------
let v3SessionId = argValue("--session") ?? null;
if (wanted("v2")) {
  const taskId = `vox-probe-${Date.now()}`;
  try {
    const result = await createSessionRaw({
      agent: agent.id,
      ...(environment === undefined ? {} : { environment_id: environment.id }),
      title: `${PROBE_TITLE} v2 metadata`,
      metadata: { voxloom_task_id: taskId },
    });
    let readBack: unknown = null;
    if (result.id !== null) {
      v3SessionId ??= result.id;
      const response = await port.send({
        method: "GET",
        path: `/sessions/${result.id}`,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      readBack = (JSON.parse(response.body) as { metadata?: unknown }).metadata ?? null;
    }
    emit("v2", {
      question: "is metadata accepted and readable afterwards",
      status: result.status,
      sessionId: result.id,
      sentTaskId: taskId,
      echoedOnCreate: result.metadata,
      echoedOnRead: readBack,
      usableForCorrelation: JSON.stringify(readBack ?? {}).includes(taskId),
    });
  } catch (error) {
    emit("v2", { error: messageOf(error) });
  }
}

// ---------------------------------------------------------------------------
// V3: cursor resume. Run against a session whose turn already finished, so the
// question is purely whether `after_id` replays the recorded tail.
// ---------------------------------------------------------------------------
if (wanted("v3")) {
  if (v3SessionId === null) {
    emit("v3", { skipped: "no session available; pass --session <id>" });
  } else {
    try {
      const all = await client.listEvents({ sessionId: v3SessionId, limit: 100 });
      const cursorIndex = Math.floor(all.length / 2);
      const cursor = all[cursorIndex];
      if (cursor === undefined) throw new Error("the session has no recorded events");
      const expectedTail = all.slice(cursorIndex + 1).map((event) => event.id);

      const opening = await port.stream({
        path: `/sessions/${v3SessionId}/events/stream?after_id=${cursor.id}`,
        idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
      });
      const delivered: string[] = [];
      let frames = 0;
      if (opening.ok) {
        const startedAt = Date.now();
        let buffer = "";
        for await (const chunk of opening.chunks) {
          buffer += chunk.replace(/\r\n?/gu, "\n");
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            for (const frame of parseQcaStreamText(block)) {
              frames += 1;
              try {
                delivered.push(parseQcaSessionEvent(frame.data).id);
              } catch {
                continue;
              }
            }
          }
          // The total bound the idle deadline cannot provide: heartbeats reset it,
          // so a quiet-but-alive stream would otherwise be read forever.
          if (Date.now() - startedAt > STREAM_TOTAL_BOUND_MS) break;
          if (delivered.length >= expectedTail.length && expectedTail.length > 0) break;
        }
      }
      const replayedTail =
        expectedTail.length > 0 && expectedTail.every((id) => delivered.includes(id));
      const replayedBeforeCursor = all
        .slice(0, cursorIndex + 1)
        .some((event) => delivered.includes(event.id));
      emit("v3", {
        question: "can the SSE stream resume from a record cursor",
        sessionId: v3SessionId,
        recordedEventCount: all.length,
        cursorEventId: cursor.id,
        expectedTail,
        reopenStatus: opening.status,
        reopenOk: opening.ok,
        framesSeen: frames,
        deliveredEventIds: delivered,
        replayedTail,
        replayedBeforeCursor,
        verdict: !opening.ok
          ? "stream rejected with after_id"
          : replayedTail && !replayedBeforeCursor
            ? "cursor honoured — the stream replays exactly the tail, reconnection is viable"
            : delivered.length === 0
              ? "stream carries live events only — after a disconnect, fall back to polling listEvents"
              : "cursor not honoured as specified — inspect deliveredEventIds",
        body: opening.ok ? undefined : opening.body.slice(0, 300),
      });
    } catch (error) {
      emit("v3", { error: messageOf(error) });
    }
  }
}

// ---------------------------------------------------------------------------
// Leave no session this run created still running.
// ---------------------------------------------------------------------------
const cleanup: Record<string, string> = {};
for (const sessionId of created) {
  try {
    await client.cancelSession(sessionId);
    cleanup[sessionId] = "cancelled";
  } catch (error) {
    cleanup[sessionId] = messageOf(error);
  }
}
emit("cleanup", cleanup);
