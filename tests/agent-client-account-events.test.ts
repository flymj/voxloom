// SDK side of the account event stream: frame parsing across chunk boundaries, one `ready`, automatic resume by cursor without repeats,
// `reset`, abort, final and retried errors, the callback form. A scripted fetch stands in for the server; no VoxLoom code is involved.
import { expect, test } from "bun:test";
import { AgentApiError, createAgentClient, subscribeAccountEvents, supportsAccountEvents, type AccountEventMessage, type Meta } from "../sdk/agent-client/src/index.ts";

const frame = (seq: number, type: string, extra: Record<string, unknown> = {}): string =>
  `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ type, seq, ...(type === "ready" || type === "reset" ? {} : { at: 1 }), ...extra })}\n\n`;

interface Script { chunks?: string[]; status?: number; body?: string; hang?: boolean }
function scripted(responses: Script[]) {
  const requests: Array<{ url: string; lastEventId: string | null; authorization: string | null }> = [];
  const fetchImpl = (async (input: Request | string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), lastEventId: headers.get("last-event-id"), authorization: headers.get("authorization") });
    const script = responses[Math.min(requests.length - 1, responses.length - 1)]!;
    if (script.status !== undefined && script.status >= 400) return new Response(script.body ?? JSON.stringify({ code: "unauthorized", message: "no" }), { status: script.status });
    const encoder = new TextEncoder();
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of script.chunks ?? []) controller.enqueue(encoder.encode(chunk));
        if (script.hang) signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
        else controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const client = createAgentClient({ origin: "http://127.0.0.1:1", token: "vlu_test", fetch: fetchImpl, retryDelayMs: () => 1 });
  return { client, requests };
}
async function take(iterable: AsyncIterable<AccountEventMessage>, count: number): Promise<AccountEventMessage[]> {
  const out: AccountEventMessage[] = [];
  if (count === 0) return out;
  for await (const message of iterable) { out.push(message); if (out.length >= count) break; }
  return out;
}

test("supportsAccountEvents reads the capability", () => {
  expect(supportsAccountEvents({ capabilities: { accountEvents: true } } as unknown as Meta)).toBe(true);
  expect(supportsAccountEvents({ capabilities: { events: "sse" } } as unknown as Meta)).toBe(false); // the per-run `events` flag is a different thing
  expect(supportsAccountEvents({ capabilities: {} } as unknown as Meta)).toBe(false);
});

test("frames are parsed wherever the chunks split them, with the bearer and no cursor on a first live connection", async () => {
  const text = frame(100, "ready") + frame(101, "agent.changed", { ownerAccountId: "o", agentId: "a", revision: null }) + ": keepalive\n\n" + frame(102, "models.changed");
  const chunks = [text.slice(0, 7), text.slice(7, 90), text.slice(90, 91), text.slice(91)];
  const { client, requests } = scripted([{ chunks, hang: true }]);
  const controller = new AbortController();
  const got = await take(client.accountEvents!({ signal: controller.signal }), 3);
  controller.abort();
  expect(got).toEqual([
    { type: "ready", seq: 100 },
    { type: "agent.changed", seq: 101, at: 1, ownerAccountId: "o", agentId: "a", revision: null },
    { type: "models.changed", seq: 102, at: 1 },
  ]);
  expect(requests[0]).toEqual({ url: "http://127.0.0.1:1/api/agent/v1/events", lastEventId: null, authorization: "Bearer vlu_test" });
});

test("a closed stream resumes from the last seq without repeating or re-announcing ready, and a replayed event is dropped", async () => {
  const { client, requests } = scripted([
    { chunks: [frame(100, "ready"), frame(101, "models.changed")] },
    { chunks: [frame(110, "ready"), frame(101, "models.changed"), frame(102, "change.pending", { changeId: "c1" }), frame(103, "change.settled", { changeId: "c1", state: "applied" })] },
    { chunks: [frame(104, "agent.changed", { ownerAccountId: "o", agentId: "a", revision: 4 })], hang: true },
  ]);
  const controller = new AbortController();
  const got = await take(client.accountEvents!({ signal: controller.signal }), 5);
  controller.abort();
  expect(got.map(message => `${message.type}:${message.seq}`)).toEqual(["ready:100", "models.changed:101", "change.pending:102", "change.settled:103", "agent.changed:104"]);
  expect(requests.map(request => request.lastEventId)).toEqual([null, "101", "103"]);
});

test("reset is delivered and moves the cursor to the server's newest", async () => {
  const { client, requests } = scripted([
    { chunks: [frame(5_000, "reset")] },
    { chunks: [frame(5_001, "models.changed")], hang: true },
  ]);
  const controller = new AbortController();
  const got = await take(client.accountEvents!({ after: 12, signal: controller.signal }), 2);
  controller.abort();
  expect(got).toEqual([{ type: "reset", seq: 5_000 }, { type: "models.changed", seq: 5_001, at: 1 }]);
  expect(requests.map(request => request.lastEventId)).toEqual(["12", "5000"]);
});

test("an event type a newer server adds is passed through, malformed frames are skipped", async () => {
  const { client } = scripted([{ chunks: ["data: not json\n\n", "id: 1\nevent: ready\ndata: {\"type\":\"ready\",\"seq\":1}\n\n", "id: 2\nevent: skills.changed\ndata: {\"type\":\"skills.changed\",\"seq\":2,\"at\":1}\n\n",
    "id: 3\nevent: agent.changed\ndata: {\"type\":\"models.changed\",\"seq\":3}\n\n", frame(4, "models.changed")], hang: true }]);
  const controller = new AbortController();
  const got = await take(client.accountEvents!({ signal: controller.signal }), 3);
  controller.abort();
  expect(got.map(message => message.type)).toEqual(["ready", "skills.changed", "models.changed"]); // the frame whose event name disagrees with its type is not one of ours
});

test("an abort ends the iteration with the abort error, before and during a connection", async () => {
  const { client } = scripted([{ chunks: [frame(1, "ready")], hang: true }]);
  const controller = new AbortController();
  const iterator = client.accountEvents!({ signal: controller.signal })[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toEqual({ type: "ready", seq: 1 });
  const pending = iterator.next();
  controller.abort();
  await expect(pending).rejects.toBeDefined();
  const early = new AbortController();
  early.abort();
  await expect(take(client.accountEvents!({ signal: early.signal }), 1)).rejects.toBeDefined();
});

test("a server verdict is final; transport trouble is retried a bounded number of times", async () => {
  const unauthorized = scripted([{ status: 401 }]);
  await expect(take(unauthorized.client.accountEvents!(), 1)).rejects.toMatchObject({ code: "unauthorized" });
  expect(unauthorized.requests).toHaveLength(1);
  const oldServer = scripted([{ status: 404, body: JSON.stringify({ code: "not_found", message: "Unknown route." }) }]);
  await expect(take(oldServer.client.accountEvents!(), 1)).rejects.toBeInstanceOf(AgentApiError);
  const flaky = scripted([{ status: 503, body: JSON.stringify({ code: "unavailable", message: "later" }) }]);
  await expect(take(flaky.client.accountEvents!(), 1)).rejects.toMatchObject({ code: "unavailable" });
  expect(flaky.requests.length).toBeGreaterThan(1);
  const recovered = scripted([{ status: 503, body: JSON.stringify({ code: "unavailable", message: "later" }) }, { chunks: [frame(7, "ready")], hang: true }]);
  const controller = new AbortController();
  expect(await take(recovered.client.accountEvents!({ signal: controller.signal }), 1)).toEqual([{ type: "ready", seq: 7 }]);
  controller.abort();
});

test("subscribeAccountEvents calls back in order and stop() ends it cleanly", async () => {
  const { client } = scripted([{ chunks: [frame(1, "ready"), frame(2, "models.changed")], hang: true }]);
  const seen: string[] = [];
  const subscription = subscribeAccountEvents(client, message => { seen.push(message.type); if (seen.length === 2) subscription.stop(); });
  await subscription.done;
  expect(seen).toEqual(["ready", "models.changed"]);
  const unsupported = subscribeAccountEvents({ ...client, accountEvents: undefined } as never, () => {});
  await expect(unsupported.done).rejects.toMatchObject({ code: "unsupported" });
});
