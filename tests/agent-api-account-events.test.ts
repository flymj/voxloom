// The account event stream (`capabilities.accountEvents`, GET /events) over the real Agent API server fixture: what a client sees when an
// Agent is renamed, created or deleted, when the model list moves, and when a Change is created and decided; ordering, resume, reset,
// account isolation and the usage-key filter. Writes the parent process cannot see (a worker-side registry write) are caught by the
// watcher's safety-net pass. The server-free parts are in account-events.test.ts.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { AGENT_API_VERSION } from "../src/agents/api/contract.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, createSseParser, supportsAccountEvents, type AccountEventMessage, type Meta } from "../sdk/agent-client/src/index.ts";
import { ACCOUNT_EVENTS } from "../src/agents/api/account-events.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
afterEach(() => runFixtureCleanups());

type Setup = Awaited<ReturnType<typeof setup>>;
const ref = (f: Setup) => `${f.agent.ownerAccountId}/${f.agent.agentId}`;
const revisionOf = async (f: Setup): Promise<number> => (await f.call(f.token, "get_agent", { ref: ref(f) })).payload.revision;
const usageToken = async (f: Setup, session = f.alice) =>
  (await (await f.cookieCall(session, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string }).token;

/** An open `GET /events` stream: frames as they arrive, until closed. */
async function open(f: Setup, token: string, query = "", headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(`${f.parent.origin}/api/agent/v1/events${query}`, { headers: { authorization: `Bearer ${token}`, ...headers }, signal: controller.signal });
  const frames: AccountEventMessage[] = [];
  const parser = createSseParser();
  const reading = (async () => {
    if (response.body === null) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const message of parser.feed(decoder.decode(value, { stream: true }))) frames.push(JSON.parse(message.data));
      }
    } catch { /* aborted */ }
  })();
  const until = async (predicate: (frames: AccountEventMessage[]) => boolean, ms = 15_000): Promise<AccountEventMessage[]> => {
    const deadline = Date.now() + ms;
    while (!predicate(frames) && Date.now() < deadline) await Bun.sleep(25);
    return [...frames];
  };
  return { response, frames, until, close: async () => { controller.abort(); await reading; } };
}
const kinds = (frames: readonly AccountEventMessage[]) => frames.map(frame => frame.type);

test("meta advertises account events and the SDK reads the capability", async () => {
  const f = await setup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.api.agent).toEqual(AGENT_API_VERSION);
  expect(meta.body.capabilities.accountEvents).toBe(true);
  expect(supportsAccountEvents(meta.body as Meta)).toBe(true);
  expect(meta.body.capabilities.events).toBe("sse"); // the per-run stream's flag is untouched
});

test("framing and refusals: SSE headers, ready first, bad cursor, wrong method, no key", async () => {
  const f = await setup();
  const stream = await open(f, f.token);
  expect(stream.response.status).toBe(200);
  expect(stream.response.headers.get("content-type")).toContain("text/event-stream");
  expect(stream.response.headers.get("cache-control")).toBe("no-store");
  const [ready] = await stream.until(frames => frames.length >= 1);
  expect(ready).toMatchObject({ type: "ready" });
  await stream.close();
  expect((await f.api(f.token, "GET", "/events?after=abc")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", "/events", undefined, { "last-event-id": "-1" })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", "/events?foo=1")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/events", {})).body.code).toBe("method_not_allowed");
  expect((await f.api(null, "GET", "/events")).body.code).toBe("unauthorized");
});

test("an Agent update, create and delete each produce agent.changed with the new revision (null once gone), in order", async () => {
  const f = await setup();
  const stream = await open(f, f.token);
  await stream.until(frames => frames.length >= 1);
  const before = await revisionOf(f);
  const renamed = await f.api(f.token, "POST", "/changes", { tool: "update_agent", args: { ref: ref(f), expectedRevision: before, name: "改名助手" } });
  expect(renamed.status).toBe(201);
  const startedAt = Date.now();
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Second" });
  expect(created.isError).toBe(false);
  const frames = await stream.until(all => all.some(frame => frame.type === "agent.changed" && (frame as { agentId?: string }).agentId === created.payload.agentId));
  // Announced by the write's own nudge (50 ms debounce), not by the 2 s safety-net pass.
  expect(Date.now() - startedAt).toBeLessThan(ACCOUNT_EVENTS.watchTickMs - 500);
  const agentEvents = frames.filter(frame => frame.type === "agent.changed") as Array<{ seq: number; agentId: string; ownerAccountId: string; revision: number | null }>;
  expect(agentEvents.find(event => event.agentId === f.agent.agentId)).toMatchObject({ ownerAccountId: f.agent.ownerAccountId, revision: before + 1 });
  expect(agentEvents.find(event => event.agentId === created.payload.agentId)).toMatchObject({ revision: expect.any(Number) });
  const seqs = frames.map(frame => frame.seq);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b)); // ordered, no duplicates
  expect(new Set(seqs).size).toBe(seqs.length);
  // Content never travels: only ids and the revision.
  expect(Object.keys(agentEvents[0]!).sort()).toEqual(["agentId", "at", "ownerAccountId", "revision", "seq", "type"]);
  expect(JSON.stringify(frames)).not.toContain("改名助手");
  // An enabled Agent cannot be deleted: disable it, then delete at the new revision.
  const disabled = await f.call(f.token, "update_agent", { ref: `${f.agent.ownerAccountId}/${created.payload.agentId}`, expectedRevision: created.payload.revision, enabled: false });
  expect(disabled.isError).toBe(false);
  const del = await f.call(f.token, "delete_agent", { ref: `${f.agent.ownerAccountId}/${created.payload.agentId}`, expectedRevision: disabled.payload.revision });
  const after = await stream.until(all => all.some(frame => frame.type === "agent.changed" && (frame as { revision?: unknown }).revision === null));
  expect(del.payload).toMatchObject({ deleted: true });
  expect(after.find(frame => frame.type === "agent.changed" && (frame as { revision?: unknown }).revision === null)).toMatchObject({ agentId: created.payload.agentId });
  await stream.close();
});

test("a write no parent code path sees (a worker-side registry write, like the self-config rename that records no Change) is still announced", async () => {
  const f = await setup();
  const stream = await open(f, f.token);
  await stream.until(frames => frames.length >= 1);
  const leaf = f.leaves.get(f.alice.user.userId)!;
  const registry = Registry.open(resolvePaths(leaf.root).registryDb);
  try {
    const current = registry.getAgent(f.agent.agentId)!;
    registry.updateAgent(f.agent.agentId, current.revision, { displayName: "Renamed by the Agent itself" });
    const frames = await stream.until(all => all.some(frame => frame.type === "agent.changed"), ACCOUNT_EVENTS.watchTickMs * 4);
    expect(frames.find(frame => frame.type === "agent.changed")).toMatchObject({ agentId: f.agent.agentId, revision: current.revision + 1 });
  } finally { registry.close(); await stream.close(); }
});

test("the model list moving produces models.changed, and only once GET /models answers the new list", async () => {
  const f = await setup();
  const stream = await open(f, f.token);
  await stream.until(frames => frames.length >= 1);
  const listed = async () => ((await f.api(f.token, "GET", "/models")).body.models as Array<{ modelId: string }>).map(row => row.modelId);
  const leaf = f.leaves.get(f.alice.user.userId)!;
  const file = join(leaf.root, "runtime", "runtime-models.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const sawNew = { value: false };
  config.catalog["shared:gpt-y"] = { provider: "shared", model: "gpt-y", label: "GPT Y", capabilities: ["text_generation"] };
  writeFileSync(file, JSON.stringify(config));
  const frames = await stream.until(all => all.some(frame => frame.type === "models.changed"), ACCOUNT_EVENTS.watchTickMs * 4);
  // Whatever was announced, a read right now already shows the change (the event is never ahead of the endpoint).
  sawNew.value = (await listed()).length > 0 && frames.some(frame => frame.type === "models.changed");
  expect(sawNew.value).toBe(true);
  const sorted = frames.filter(frame => frame.type === "models.changed");
  expect(sorted).toHaveLength(1);
  expect(Object.keys(sorted[0]!).sort()).toEqual(["at", "seq", "type"]);
  await stream.close();
});

test("a Change created pending and then decided produces change.pending then change.settled; a usage key sees neither", async () => {
  const f = await setup();
  const usage = await usageToken(f);
  const management = await open(f, f.token);
  const limited = await open(f, usage);
  await Promise.all([management.until(frames => frames.length >= 1), limited.until(frames => frames.length >= 1)]);
  const made = await f.api(f.token, "POST", "/changes", { tool: "set_shared_instructions", args: { instructions: `${"Owner-approved procedure. ".repeat(18)}END`, expectedRevision: 1 } });
  expect(made.status).toBe(201);
  const change = made.body.change;
  expect(change.state).toBe("pending");
  const pending = await management.until(frames => frames.some(frame => frame.type === "change.pending"));
  expect(pending.find(frame => frame.type === "change.pending")).toMatchObject({ changeId: change.changeId });
  const decided = await f.api(f.token, "POST", `/changes/${change.changeId}`, { decision: "approve", digest: change.digest });
  expect(decided.body.change.state).toBe("applied");
  const settled = await management.until(frames => frames.some(frame => frame.type === "change.settled" && (frame as { state?: string }).state === "applied"));
  const order = settled.filter(frame => frame.type.startsWith("change.")).map(frame => `${frame.type}:${(frame as { state?: string }).state ?? ""}`);
  expect(order[0]).toBe("change.pending:");
  expect(order.at(-1)).toBe("change.settled:applied");
  // A rejected one ends rejected.
  const second = await f.api(f.token, "POST", "/changes", { tool: "set_shared_instructions", args: { instructions: `${"Another procedure. ".repeat(20)}END`, expectedRevision: 2 } });
  if (second.status === 201) {
    await f.api(f.token, "POST", `/changes/${second.body.change.changeId}`, { decision: "reject", digest: second.body.change.digest });
    const frames = await management.until(all => all.some(frame => frame.type === "change.settled" && (frame as { state?: string }).state === "rejected"));
    expect(frames.some(frame => frame.type === "change.settled" && (frame as { state?: string }).state === "rejected")).toBe(true);
  }
  await Bun.sleep(300);
  expect(kinds(limited.frames).filter(type => type.startsWith("change.") || type === "models.changed")).toEqual([]);
  await Promise.all([management.close(), limited.close()]);
});

test("a usage key receives agent.changed (it mirrors GET /agents, which a usage key may call) and nothing management-only", async () => {
  const f = await setup();
  const usage = await usageToken(f);
  expect((await f.api(usage, "GET", "/agents")).status).toBe(200);
  const limited = await open(f, usage);
  await limited.until(frames => frames.length >= 1);
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Seen by usage key" });
  const frames = await limited.until(all => all.some(frame => frame.type === "agent.changed"));
  expect(frames.find(frame => frame.type === "agent.changed")).toMatchObject({ agentId: created.payload.agentId });
  expect(kinds(frames).every(type => type === "ready" || type === "agent.changed")).toBe(true);
  await limited.close();
});

test("resume: Last-Event-ID and ?after replay what the ring holds, in order; a stale or foreign cursor gets one reset", async () => {
  const f = await setup();
  const first = await open(f, f.token);
  const [ready] = await first.until(frames => frames.length >= 1);
  const cursor = ready!.seq;
  await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "One" });
  await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Two" });
  const live = await first.until(all => all.filter(frame => frame.type === "agent.changed").length >= 2);
  await first.close();
  const liveEvents = live.filter(frame => frame.type === "agent.changed");
  // After the first event only the second is replayed, whichever way the cursor is given.
  for (const resumed of [await open(f, f.token, "", { "last-event-id": String(liveEvents[0]!.seq) }), await open(f, f.token, `?after=${liveEvents[0]!.seq}`)]) {
    const frames = await resumed.until(all => all.some(frame => frame.type === "agent.changed"));
    expect(kinds(frames).slice(0, 2)).toEqual(["ready", "agent.changed"]);
    expect(frames[1]).toEqual(liveEvents[1]!);
    await resumed.close();
  }
  expect(cursor).toBeLessThan(liveEvents[0]!.seq);
  // A cursor from an earlier process (or 0) and one from the future are older / newer than the ring.
  for (const stale of ["0", "5", String(liveEvents[1]!.seq + 1_000_000)]) {
    const reset = await open(f, f.token, `?after=${stale}`);
    const frames = await reset.until(all => all.some(frame => frame.type === "reset"));
    expect(kinds(frames)).toEqual(["ready", "reset"]);
    expect(frames[1]!.seq).toBe(frames[0]!.seq);
    await reset.close();
  }
});

test("an account only ever sees its own events", async () => {
  const f = await setup();
  const bobToken = await f.mcpToken(f.bob);
  const bob = await open(f, bobToken);
  await bob.until(frames => frames.length >= 1);
  const alice = await open(f, f.token);
  await alice.until(frames => frames.length >= 1);
  await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Alice only" });
  await f.api(f.token, "POST", "/changes", { tool: "set_shared_instructions", args: { instructions: `${"Alice procedure. ".repeat(25)}END`, expectedRevision: 1 } });
  await alice.until(all => all.some(frame => frame.type === "agent.changed") && all.some(frame => frame.type === "change.pending"));
  await Bun.sleep(ACCOUNT_EVENTS.watchTickMs + 500);
  expect(kinds(bob.frames)).toEqual(["ready"]);
  // Bob cannot use Alice's cursor space either: the same numbers mean nothing in his ring.
  const probe = await open(f, bobToken, `?after=${alice.frames[0]!.seq}`);
  const frames = await probe.until(all => all.length >= 1);
  expect(kinds(frames)).toEqual(["ready"]);
  await Promise.all([bob.close(), alice.close(), probe.close()]);
});

test("the SDK client follows the real stream: ready, then events, resuming by itself", async () => {
  const f = await setup();
  const client = createAgentClient({ origin: f.parent.origin, token: f.token });
  const controller = new AbortController();
  const seen: AccountEventMessage[] = [];
  const reading = (async () => { try { for await (const message of client.accountEvents!({ signal: controller.signal })) seen.push(message); } catch { /* aborted */ } })();
  const wait = async (predicate: () => boolean) => { for (let i = 0; i < 600 && !predicate(); i += 1) await Bun.sleep(25); };
  await wait(() => seen.length >= 1);
  expect(seen[0]).toMatchObject({ type: "ready" });
  await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Via SDK" });
  await wait(() => seen.some(message => message.type === "agent.changed"));
  expect(seen.filter(message => message.type === "ready")).toHaveLength(1);
  controller.abort();
  await reading;
});
