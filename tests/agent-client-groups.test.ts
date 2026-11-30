// SDK side of group chat: request shapes of every call, `supportsGroups`, and the event stream's resume (cursor by seq, no repeats, one
// `ready`, live frames passed on without moving the cursor, the end after `group.deleted`, final and retried errors). A scripted fetch
// stands in for the server; no VoxLoom code is involved.
import { expect, test } from "bun:test";
import { AgentApiError, createAgentClient, GROUP_EVENT_TYPES, GROUP_EVERYONE_TOKENS, GROUP_GRANT_REASONS, GROUP_ROUTING_POLICIES, supportsGroupOpenRouting, supportsGroups, type GroupEvent, type GroupRouting, type GroupStreamMessage, type GroupSummary, type GroupView, type Meta } from "../sdk/agent-client/src/index.ts";

const G = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const logged = (seq: number, type: string, body: Record<string, unknown> = {}): string =>
  `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ groupId: G, seq, eventId: `evt-${seq}-xxxxxx`, author: { kind: "system" }, at: 1, type, body })}\n\n`;
const live = (type: string, extra: Record<string, unknown> = {}): string => `event: ${type}\ndata: ${JSON.stringify({ type, groupId: G, ...extra })}\n\n`;
const ready = (seq: number): string => `event: ready\ndata: ${JSON.stringify({ type: "ready", groupId: G, seq })}\n\n`;

interface Script { chunks?: string[]; status?: number; body?: string; hang?: boolean }
function scripted(responses: Script[]) {
  const requests: Array<{ url: string; method: string; lastEventId: string | null; body: unknown }> = [];
  const fetchImpl = (async (input: Request | string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), method: init?.method ?? "GET", lastEventId: headers.get("last-event-id"), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const script = responses[Math.min(requests.length - 1, responses.length - 1)]!;
    if (script.status !== undefined && script.status >= 400) return new Response(script.body ?? JSON.stringify({ code: "not_found", message: "no" }), { status: script.status });
    if (script.chunks === undefined) return Response.json(JSON.parse(script.body ?? "{}"), { status: script.status ?? 200 });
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
async function take(iterable: AsyncIterable<GroupStreamMessage>, count: number): Promise<GroupStreamMessage[]> {
  const out: GroupStreamMessage[] = [];
  for await (const message of iterable) { out.push(message); if (out.length >= count) break; }
  return out;
}
const label = (message: GroupStreamMessage): string => `${message.type}${typeof (message as { seq?: unknown }).seq === "number" && "eventId" in message ? `:${(message as { seq: number }).seq}` : ""}`;

test("supportsGroups reads the capability", () => {
  expect(supportsGroups({ capabilities: { groups: true } } as unknown as Meta)).toBe(true);
  expect(supportsGroups({ capabilities: { accountEvents: true } } as unknown as Meta)).toBe(false);
});

test("every call has its method, path and body", async () => {
  const group = { groupId: G, name: "Crew" } as unknown as GroupView;
  const event = { seq: 5 } as unknown as GroupEvent;
  const { client, requests } = scripted([{ body: JSON.stringify({ groups: [group] }) }, { body: JSON.stringify({ group }), status: 200 }, { body: JSON.stringify({ group }) }, { body: JSON.stringify({ group }) }, { body: JSON.stringify({ deleted: true }) },
    { body: JSON.stringify({ group }) }, { body: JSON.stringify({ group }) }, { body: JSON.stringify({ event, replayed: false }) }, { body: JSON.stringify({ readSeq: 5, unread: 0 }) }]);
  const a = { ownerAccountId: "o/1", agentId: "a b" };
  expect(await client.listGroups!()).toEqual([group as unknown as GroupSummary]);
  expect(await client.createGroup!({ name: "Crew", agents: [a], routing: { policy: "single" } })).toEqual(group);
  expect(await client.getGroup!(G)).toEqual(group);
  expect(await client.updateGroup!(G, { name: "New", settings: { chain: { maxRuns: 4 } } })).toEqual(group);
  await client.deleteGroup!(G);
  expect(await client.addGroupAgents!(G, [a])).toEqual(group);
  expect(await client.removeGroupAgent!(G, a)).toEqual(group);
  expect(await client.postGroupMessage!(G, { eventId: "evt-aaaaaaaa", text: "hi", mentions: [a] })).toEqual({ event, replayed: false });
  expect(await client.readGroup!(G, 5)).toEqual({ readSeq: 5, unread: 0 });
  const base = "http://127.0.0.1:1/api/agent/v1";
  expect(requests.map(request => `${request.method} ${request.url.slice(base.length)}`)).toEqual([
    "GET /groups", "POST /groups", `GET /groups/${G}`, `PATCH /groups/${G}`, `DELETE /groups/${G}`, `POST /groups/${G}/members`,
    `DELETE /groups/${G}/members/o%2F1/a%20b`, `POST /groups/${G}/messages`, `POST /groups/${G}/read`,
  ]);
  expect(requests[1]!.body).toEqual({ name: "Crew", agents: [a], routing: { policy: "single" } });
  expect(requests[7]!.body).toEqual({ eventId: "evt-aaaaaaaa", text: "hi", mentions: [a] });
  expect(requests[8]!.body).toEqual({ seq: 5 });
});

test("a refusal carries the code and the group's own reason (toolCode)", async () => {
  const { client } = scripted([{ status: 403, body: JSON.stringify({ code: "not_granted", message: "Only an Agent's owner can add it.", details: { toolCode: "not_owner" } }) }]);
  const error = await client.createGroup!({ name: "x", agents: [] }).catch(caught => caught as AgentApiError);
  expect(error).toBeInstanceOf(AgentApiError);
  expect(error).toMatchObject({ code: "not_granted", status: 403, toolCode: "not_owner" });
});

test("the stream: one ready, logged events in order, live frames passed on, no cursor on the first request", async () => {
  const text = ready(3) + logged(1, "group.created") + logged(2, "member.joined") + live("turn.typing", { chainId: "c", grantSeq: 3, agent: { ownerAccountId: "o", agentId: "a" } }) + ": keepalive\n\n" + logged(3, "message.posted", { text: "x" }) + live("message.delta", { delta: "he" });
  const { client, requests } = scripted([{ chunks: [text.slice(0, 11), text.slice(11, 200), text.slice(200)], hang: true }]);
  const controller = new AbortController();
  const got = await take(client.groupEvents!(G, { signal: controller.signal }), 6);
  controller.abort();
  expect(got.map(label)).toEqual(["ready", "group.created:1", "member.joined:2", "turn.typing", "message.posted:3", "message.delta"]);
  expect(requests[0]).toMatchObject({ url: `http://127.0.0.1:1/api/agent/v1/groups/${G}/events`, lastEventId: null });
});

test("a closed stream resumes from the last logged seq, without repeats and without a second ready; live frames never move the cursor", async () => {
  const { client, requests } = scripted([
    { chunks: [ready(2), logged(1, "group.created"), logged(2, "member.joined"), live("turn.typing")] },
    { chunks: [ready(4), logged(2, "member.joined"), logged(3, "message.posted"), logged(4, "turn.granted")] },
    { chunks: [logged(5, "turn.ended")], hang: true },
  ]);
  const controller = new AbortController();
  const got = await take(client.groupEvents!(G, { signal: controller.signal }), 7);
  controller.abort();
  expect(got.map(label)).toEqual(["ready", "group.created:1", "member.joined:2", "turn.typing", "message.posted:3", "turn.granted:4", "turn.ended:5"]);
  expect(requests.map(request => request.lastEventId)).toEqual([null, "2", "4"]);
});

test("an explicit `after` is sent as the cursor; the stream ends by itself after group.deleted", async () => {
  const { client, requests } = scripted([{ chunks: [ready(9), logged(8, "message.posted"), logged(9, "group.deleted")], hang: true }]);
  const got: GroupStreamMessage[] = [];
  for await (const message of client.groupEvents!(G, { after: 7 })) got.push(message);
  expect(got.map(label)).toEqual(["ready", "message.posted:8", "group.deleted:9"]);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.lastEventId).toBe("7");
});

test("a server verdict ends the stream at once; transport trouble is retried a bounded number of times", async () => {
  const gone = scripted([{ status: 404, body: JSON.stringify({ code: "not_found", message: "Group not found.", details: { toolCode: "group_not_found" } }) }]);
  await expect(take(gone.client.groupEvents!(G), 1)).rejects.toMatchObject({ code: "not_found", toolCode: "group_not_found" });
  expect(gone.requests).toHaveLength(1);
  const ahead = scripted([{ status: 404, body: JSON.stringify({ code: "not_found", message: "ahead", details: { toolCode: "cursor_ahead" } }) }]);
  await expect(take(ahead.client.groupEvents!(G, { after: 99 }), 1)).rejects.toMatchObject({ toolCode: "cursor_ahead" });
  const flaky = scripted([{ status: 503, body: JSON.stringify({ code: "unavailable", message: "later" }) }, { chunks: [ready(1), logged(1, "group.created")], hang: true }]);
  const controller = new AbortController();
  const got = await take(flaky.client.groupEvents!(G, { signal: controller.signal }), 2);
  controller.abort();
  expect(got.map(label)).toEqual(["ready", "group.created:1"]);
  expect(flaky.requests).toHaveLength(2);
  const dead = scripted([{ status: 503, body: JSON.stringify({ code: "unavailable", message: "down" }) }]);
  await expect(take(dead.client.groupEvents!(G), 1)).rejects.toMatchObject({ code: "unavailable" });
  expect(dead.requests.length).toBe(5);
});

test("abort stops the stream with the abort error", async () => {
  const { client } = scripted([{ chunks: [ready(1)], hang: true }]);
  const controller = new AbortController();
  const seen: string[] = [];
  const reading = (async () => { for await (const message of client.groupEvents!(G, { signal: controller.signal })) { seen.push(message.type); controller.abort(); } })();
  await expect(reading).rejects.toBeDefined();
  expect(seen).toEqual(["ready"]);
});

test("open routing (SDK 1.4.25): the capability, the values, the routing shape, and Stop's request", async () => {
  expect(supportsGroupOpenRouting({ capabilities: { groupOpenRouting: true } } as unknown as Meta)).toBe(true);
  expect(supportsGroupOpenRouting({ capabilities: { groups: true } } as unknown as Meta)).toBe(false);
  expect(supportsGroupOpenRouting(null as unknown as Meta)).toBe(false);
  expect([...GROUP_ROUTING_POLICIES]).toContain("open");
  expect([...GROUP_GRANT_REASONS]).toEqual(["mention", "relay", "routing.facilitator", "routing.open", "routing.single"]);
  expect([...GROUP_EVENT_TYPES]).toContain("floor.stopped");
  expect([...GROUP_EVERYONE_TOKENS]).toEqual(["all", "everyone", "所有人", "全体成员"]);
  const routing: GroupRouting = { policy: "open", unbounded: true };
  const { client, requests } = scripted([{ body: JSON.stringify({ group: { groupId: G } }) }, { body: JSON.stringify({ stopped: true, seq: 9, floor: "running" }) }]);
  await client.updateGroup!(G, { routing });
  expect(requests[0]).toMatchObject({ method: "PATCH", body: { routing: { policy: "open", unbounded: true } } });
  expect(await client.stopGroup!(G)).toEqual({ stopped: true, seq: 9, floor: "running" });
  expect(requests[1]).toMatchObject({ method: "POST", url: `http://127.0.0.1:1/api/agent/v1/groups/${G}/stop`, body: {} });
});
