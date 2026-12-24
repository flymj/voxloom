// Group chat (`capabilities.groups`, G1) over the real Agent API server: real parent console, real account workers and Runtime, only the
// model scripted. Create a group of two Agents, post with a mention, read granted -> posted -> ended in order on the stream, relay and its
// caps, unaddressed messages under each policy, idempotent posts, resume, account isolation, scope and refusals, and the account stream.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { AGENT_API_VERSION } from "../src/agents/api/contract.ts";
import { randomUUID } from "node:crypto";
import { createAgentClient, createSseParser, supportsGroups, supportsGroupA2aMembers, supportsGroupOpenRouting, GROUP_EVERYONE_TOKENS, type AccountEventMessage, type AgentBackend, type GroupEvent, type GroupStreamMessage, type GroupView, type Meta } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(120_000);
afterEach(() => runFixtureCleanups());

/** The scripted model: what an Agent says in a group turn, decided from its name and the message it answers. */
let script: (agent: string, trigger: string, transcript: string) => string | undefined = () => undefined;
const modelStream = (request: { messages?: unknown; purpose?: string }) => {
  const contents = ((request.messages ?? []) as Array<{ role: string; content: unknown }>).map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  const joined = contents.join("\n");
  let reply: string | undefined;
  if (request.purpose === "final_delivery") {
    // The final-delivery pass restates the checked answer; keep what the scripted agent turn said.
    try { const task = JSON.parse(contents.find(content => content.includes("checked_task_answer")) ?? "{}") as { objective?: string; checked_task_answer?: string }; if (task.objective?.includes("a member of the group chat")) reply = task.checked_task_answer; } catch { /* not ours */ }
  } else {
    const name = /You are "([^"]+)", a member of the group chat/u.exec(joined)?.[1];
    const seq = /Answer message #(\d+) as one message/u.exec(joined)?.[1] ?? /message #(\d+) is the latest/u.exec(joined)?.[1];
    if (name !== undefined && seq !== undefined) reply = script(name, new RegExp(`^#${seq} [^:\\n]+: ([^\\n]*)`, "mu").exec(joined)?.[1] ?? "", joined);
  }
  if (reply === undefined) return undefined;
  return (async function* () {
    for (const delta of reply.match(/.{1,6}/gsu) ?? [""]) yield { kind: "model.content.delta" as const, payload: { delta } };
    yield { kind: "model.stop" as const, payload: { reason: "stop" } };
  })();
};

type Setup = Awaited<ReturnType<typeof setup>>;
/** The fixture starts its in-process Runtime on the first run; two first runs at once would race it, so one plain run goes first. */
async function newSetup() {
  const f = await setup({ modelStream: modelStream as never });
  await f.finish((await f.run("warm up the runtime")).body.run.taskId);
  return f;
}
const eventId = (): string => `evt-${randomUUID()}`;

async function agentNamed(f: Setup, name: string) {
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name });
  expect(created.isError).toBe(false);
  return { ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId as string };
}
async function makeGroup(f: Setup, names = ["Builder", "Reviewer"], extra: Record<string, unknown> = {}) {
  const agents = [];
  for (const name of names) agents.push(await agentNamed(f, name));
  const created = await f.api(f.token, "POST", "/groups", { name: "Release crew", agents, ...extra });
  expect(created.status).toBe(201);
  return { agents, group: created.body.group as GroupView, id: created.body.group.groupId as string };
}
const clientOf = (f: Setup, token = f.token): AgentBackend => createAgentClient({ origin: f.parent.origin, token });

/** An open group stream: every frame in arrival order until closed. */
function watch(client: AgentBackend, groupId: string, after?: number) {
  const controller = new AbortController();
  const frames: GroupStreamMessage[] = [];
  const done = (async () => {
    try { for await (const frame of client.groupEvents!(groupId, { ...(after === undefined ? {} : { after }), signal: controller.signal })) frames.push(frame); } catch { /* aborted */ }
  })();
  const until = async (predicate: (frames: GroupStreamMessage[]) => boolean, ms = 60_000): Promise<GroupStreamMessage[]> => {
    const deadline = Date.now() + ms;
    while (!predicate(frames) && Date.now() < deadline) await Bun.sleep(25);
    return [...frames];
  };
  const logged = (): GroupEvent[] => frames.filter((frame): frame is GroupEvent => typeof (frame as { eventId?: unknown }).eventId === "string");
  return { frames, logged, until, close: async () => { controller.abort(); await done; } };
}
const ended = (count: number) => (frames: GroupStreamMessage[]) => frames.filter(frame => frame.type === "turn.ended").length >= count;
const typesOf = (events: readonly { type: string }[]) => events.map(event => event.type);

test("meta advertises groups and the SDK reads the capability", async () => {
  const f = await newSetup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.capabilities.groups).toBe(true);
  expect(meta.body.api.agent).toEqual(AGENT_API_VERSION);
  expect(supportsGroups(meta.body as Meta)).toBe(true);
});

test("scope and framing: a usage key is refused, no key is unauthorized, bad bodies and methods are refused", async () => {
  const f = await newSetup();
  const usage = (await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string }).token;
  expect((await f.api(usage, "GET", "/groups")).body.code).toBe("scope_required");
  expect((await f.api(usage, "POST", "/groups", { name: "x", agents: [] })).body.code).toBe("scope_required");
  expect((await f.api(null, "GET", "/groups")).body.code).toBe("unauthorized");
  expect((await f.api(f.token, "PUT", "/groups", {})).body.code).toBe("method_not_allowed");
  expect((await f.api(f.token, "POST", "/groups", { name: "x", agents: [], extra: 1 })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/groups", { name: "x", agents: "none" })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "POST", "/groups", { name: "", agents: [] })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "invalid_name" } });
  expect((await f.api(f.token, "GET", "/groups/nope")).body.code).toBe("not_found");
  expect((await f.api(f.token, "GET", "/groups?x=1")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", "/groups")).body).toEqual({ groups: [] });
});

test("create a group of two Agents: members, owner follows Agent, handles, default routing, list and get", async () => {
  const f = await newSetup();
  const { agents, group, id } = await makeGroup(f);
  expect(group).toMatchObject({ name: "Release crew", routing: { policy: "mention_only" }, memberCount: 3, agentCount: 2, headSeq: 4, unread: 0 });
  expect(group.members.map(member => [member.ref.kind, member.handle, member.role])).toEqual([["human", "alice", "admin"], ["agent", "Builder", "member"], ["agent", "Reviewer", "member"]]);
  expect(group.members[0]).toMatchObject({ own: true, via: agents });
  expect(group.settings).toEqual({ chain: { maxRuns: 12, maxRunsPerAgent: 3 }, waiting: { ownerTimeoutSeconds: 1800 }, home: expect.stringMatching(/^eng_/u), history: "from_join" });
  expect(group.waiting).toEqual([]);
  expect((await f.api(f.token, "GET", "/groups")).body.groups.map((item: { groupId: string }) => item.groupId)).toEqual([id]);
  expect((await f.api(f.token, "GET", `/groups/${id}`)).body.group).toMatchObject({ groupId: id, creator: { kind: "human", accountId: f.alice.user.userId } });
  const solo = await f.api(f.token, "POST", "/groups", { name: "Solo", agents: [agents[0]] });
  expect(solo.body.group.routing).toEqual({ policy: "single" });
});

test("a mention gives the turn: message.posted, turn.granted, message.posted, turn.ended arrive in order on the stream", async () => {
  script = (agent, trigger) => agent === "Builder" && trigger.includes("fix the bug") ? "Fixed: the off-by-one is gone." : undefined;
  const f = await newSetup();
  const { agents, id } = await makeGroup(f);
  const stream = watch(clientOf(f), id);
  await stream.until(frames => frames.length >= 5);
  const id1 = eventId();
  const posted = await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: id1, text: "@Builder please fix the bug" });
  expect(posted.status).toBe(201);
  expect(posted.body).toMatchObject({ replayed: false, event: { seq: 5, type: "message.posted", eventId: id1, body: { mentions: [agents[0]] } } });
  const frames = await stream.until(ended(1));
  const after = stream.logged().filter(event => event.seq >= 5);
  expect(typesOf(after)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  expect(after.map(event => event.seq)).toEqual([5, 6, 7, 8]);
  expect(after[1]).toMatchObject({ body: { agent: agents[0], chainId: id1, triggerSeq: 5, upToSeq: 5, reason: "mention" } });
  expect(after[2]).toMatchObject({ author: { kind: "agent", ...agents[0] }, body: { text: "Fixed: the off-by-one is gone.", replyTo: id1 } });
  expect(after[3]).toMatchObject({ body: { outcome: "replied", grantSeq: 6, messageSeq: 7 } });
  // The ready frame came first; live frames (typing, deltas) exist on the wire but never in the log.
  expect(frames[0]).toMatchObject({ type: "ready", groupId: id });
  expect(frames.filter(frame => frame.type === "turn.typing")).toHaveLength(1);
  const view = (await f.api(f.token, "GET", `/groups/${id}`)).body.group as GroupView;
  expect(view).toMatchObject({ headSeq: 8, activeTurns: [], unread: 1, lastMessage: { seq: 7, text: "Fixed: the off-by-one is gone." } });
  // The turn ran as a group-sourced run in a per-Agent group conversation, with the transcript as its input.
  const conversations = (await f.api(f.token, "GET", "/conversations")).body.conversations as Array<{ id: string; agent: { agentId: string } }>;
  expect(conversations.find(item => item.agent.agentId === agents[0]!.agentId)!.id).toMatch(new RegExp(`^group\\.${id}\\.[0-9a-f]{8}\\.own$`, "u"));
  expect(gatewayTexts.some(text => text.includes('You are \\"Builder\\"') && text.includes("#5 alice: @Builder please fix the bug"))).toBe(true);
  await stream.close();
});

test("posting is idempotent on eventId: a retry answers the logged event with 200 and replayed, a different body under that id is a conflict", async () => {
  script = () => "ok";
  const f = await newSetup();
  const { id } = await makeGroup(f);
  const id1 = eventId();
  const first = await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: id1, text: "@Builder hello" });
  const again = await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: id1, text: "@Builder hello" });
  expect([first.status, again.status]).toEqual([201, 200]);
  expect(again.body).toMatchObject({ replayed: true, event: { seq: first.body.event.seq } });
  const conflict = await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: id1, text: "another text" });
  expect(conflict.status).toBe(409);
  expect(conflict.body).toMatchObject({ code: "idempotency_conflict", details: { toolCode: "event_id_reused" } });
  const stream = watch(clientOf(f), id);
  await stream.until(ended(1));
  await Bun.sleep(300);
  expect(stream.logged().filter(event => event.type === "turn.granted")).toHaveLength(1);
  expect(stream.logged().map(event => event.seq)).toEqual(stream.logged().map((_, index) => index + 1));
  await stream.close();
  const bad = await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: "x", text: "hi" });
  expect(bad.body).toMatchObject({ code: "invalid_request", details: { toolCode: "invalid_event_id" } });
});

test("relay: Agents hand the turn to each other in one chain until the per-Agent cap stops them, and every grant has one end", async () => {
  script = (agent) => agent === "Builder" ? "@Reviewer take it from here" : agent === "Reviewer" ? "@Builder and back to you" : undefined;
  const f = await newSetup();
  const { id } = await makeGroup(f);
  const stream = watch(clientOf(f), id);
  const root = eventId();
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: root, text: "@Builder start the pass" });
  // 3 + 3 granted runs, then the 7th hand-over is refused by the cap (a turn.ended with no grant).
  await stream.until(frames => frames.filter(frame => frame.type === "turn.ended").length >= 7, 110_000);
  const log = stream.logged();
  const grants = log.filter(event => event.type === "turn.granted") as Array<Extract<GroupEvent, { type: "turn.granted" }>>;
  expect(grants).toHaveLength(6);
  expect(grants.map(grant => grant.body.reason)).toEqual(["mention", "relay", "relay", "relay", "relay", "relay"]);
  expect(new Set(grants.map(grant => grant.body.chainId))).toEqual(new Set([root]));
  const ends = log.filter(event => event.type === "turn.ended") as Array<Extract<GroupEvent, { type: "turn.ended" }>>;
  expect(ends.filter(end => end.body.grantSeq === null)).toHaveLength(1);
  expect(ends.find(end => end.body.grantSeq === null)!.body).toMatchObject({ outcome: "unavailable", reason: "chain_agent_runs" });
  expect(ends.filter(end => end.body.grantSeq !== null).map(end => end.body.grantSeq).sort()).toEqual(grants.map(grant => grant.seq).sort());
  expect(log.map(event => event.seq)).toEqual(log.map((_, index) => index + 1));
  await stream.close();
});

test("unaddressed messages follow the policy: mention_only is silent, facilitator answers, single answers; a mention still wins", async () => {
  script = (agent) => `${agent} here`;
  const f = await newSetup();
  const { agents, id } = await makeGroup(f);
  const stream = watch(clientOf(f), id);
  await stream.until(frames => frames.length >= 5);
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "is anyone here?" });
  await Bun.sleep(1_000);
  expect(typesOf(stream.logged()).filter(type => type.startsWith("turn."))).toEqual([]);

  const patched = await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "facilitator", facilitator: agents[1] } });
  expect(patched.body.group.routing).toEqual({ policy: "facilitator", facilitator: agents[1] });
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "anyone now?" });
  await stream.until(ended(1));
  expect(stream.logged().find(event => event.type === "turn.granted")).toMatchObject({ body: { agent: agents[1], reason: "routing.facilitator" } });
  expect(stream.logged().findLast(event => event.type === "message.posted")).toMatchObject({ body: { text: "Reviewer here" } });
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Builder you instead" });
  await stream.until(ended(2));
  expect((stream.logged().filter(event => event.type === "turn.granted").at(-1) as Extract<GroupEvent, { type: "turn.granted" }>).body).toMatchObject({ agent: agents[0], reason: "mention" });
  await stream.close();

  // single: one Agent answers everything unaddressed.
  const solo = await f.api(f.token, "POST", "/groups", { name: "Solo", agents: [agents[0]] });
  const soloId = solo.body.group.groupId as string;
  const soloStream = watch(clientOf(f), soloId);
  await f.api(f.token, "POST", `/groups/${soloId}/messages`, { eventId: eventId(), text: "just talking" });
  await soloStream.until(ended(1));
  expect(soloStream.logged().find(event => event.type === "turn.granted")).toMatchObject({ body: { reason: "routing.single" } });
  await soloStream.close();
  // Refusals: single needs one Agent; adding a second Agent to a single group falls back to mention_only and says so in the log.
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "single" } })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "single_needs_one_agent" } });
  const grown = await f.api(f.token, "POST", `/groups/${soloId}/members`, { agents: [agents[1]] });
  expect(grown.body.group.routing).toEqual({ policy: "mention_only" });
});

test("resume: a cursor (?after= or Last-Event-ID) replays exactly the later events; a cursor ahead of the log is refused", async () => {
  script = () => "noted";
  const f = await newSetup();
  const { id } = await makeGroup(f);
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Builder one" });
  const first = watch(clientOf(f), id);
  await first.until(ended(1));
  const all = first.logged();
  await first.close();
  const raw = async (path: string, headers: Record<string, string> = {}) => {
    const controller = new AbortController();
    const response = await fetch(`${f.parent.origin}/api/agent/v1/groups/${id}/events${path}`, { headers: { authorization: `Bearer ${f.token}`, ...headers }, signal: controller.signal });
    if (response.status !== 200) return { response, events: [] as GroupEvent[], ids: [] as string[] };
    const parser = createSseParser();
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const events: GroupEvent[] = [];
    const ids: string[] = [];
    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      const read = await Promise.race([reader.read(), Bun.sleep(150).then(() => null)]);
      if (read === null || read.done) { if (read === null) continue; break; }
      for (const message of parser.feed(decoder.decode(read.value, { stream: true }))) { const frame = JSON.parse(message.data); if (typeof frame.eventId === "string") { events.push(frame); ids.push(message.id ?? ""); } }
    }
    controller.abort();
    return { response, events, ids };
  };
  const cursor = all[4]!.seq;
  const viaQuery = await raw(`?after=${cursor}`);
  expect(viaQuery.events.map(event => event.seq)).toEqual(all.filter(event => event.seq > cursor).map(event => event.seq));
  expect(viaQuery.ids).toEqual(viaQuery.events.map(event => String(event.seq)));
  const viaHeader = await raw("", { "last-event-id": String(cursor) });
  expect(viaHeader.events.map(event => event.seq)).toEqual(viaQuery.events.map(event => event.seq));
  expect((await raw(`?after=${all.at(-1)!.seq}`)).events).toEqual([]);
  const ahead = await raw(`?after=${all.at(-1)!.seq + 1}`);
  expect(ahead.response.status).toBe(404);
  expect(await ahead.response.json()).toMatchObject({ code: "not_found", details: { toolCode: "cursor_ahead" } });
  expect((await raw("?after=abc")).response.status).toBe(400);
  expect((await raw("?foo=1")).response.status).toBe(400);
  // The SDK resumes by itself after a dropped stream and never repeats an event.
  const client = clientOf(f);
  const seen: number[] = [];
  const controller = new AbortController();
  const reading = (async () => { try { for await (const frame of client.groupEvents!(id, { after: cursor, signal: controller.signal })) if (typeof (frame as { eventId?: unknown }).eventId === "string") seen.push((frame as GroupEvent).seq); } catch { /* aborted */ } })();
  await Bun.sleep(400);
  controller.abort(); await reading;
  expect(seen).toEqual(all.filter(event => event.seq > cursor).map(event => event.seq));
});

test("membership: add and remove Agents; owner stays in their own right; removal and deletion are logged", async () => {
  script = () => "ok";
  const f = await newSetup();
  const { agents, id } = await makeGroup(f, ["Builder"]);
  const third = await agentNamed(f, "Tester");
  const added = await f.api(f.token, "POST", `/groups/${id}/members`, { agents: [third] });
  expect(added.body.group.members.map((member: { handle: string }) => member.handle)).toEqual(["alice", "Builder", "Tester"]);
  expect(added.body.group.routing).toEqual({ policy: "mention_only" }); // the single group fell back
  expect((await f.api(f.token, "POST", `/groups/${id}/members`, { agents: [third] })).body).toMatchObject({ code: "revision_conflict", details: { toolCode: "already_member" } });
  const removed = await f.api(f.token, "DELETE", `/groups/${id}/members/${agents[0]!.ownerAccountId}/${agents[0]!.agentId}`);
  expect(removed.body.group.members.map((member: { handle: string }) => member.handle)).toEqual(["alice", "Tester"]);
  expect(removed.body.group.members[0].via).toEqual([third]);
  expect((await f.api(f.token, "DELETE", `/groups/${id}/members/${agents[0]!.ownerAccountId}/${agents[0]!.agentId}`)).body.details.toolCode).toBe("member_not_found");
  const stream = watch(clientOf(f), id);
  const frames = await stream.until(all => all.some(frame => frame.type === "member.removed"));
  expect(frames.find(frame => frame.type === "member.removed")).toMatchObject({ body: { member: { kind: "agent", agentId: agents[0]!.agentId }, cascade: [] } });
  expect((await f.api(f.token, "DELETE", `/groups/${id}`)).body).toEqual({ groupId: id, deleted: true });
  await stream.until(all => all.some(frame => frame.type === "group.deleted"));
  expect(stream.logged().at(-1)!.type).toBe("group.deleted");
  expect((await f.api(f.token, "GET", `/groups/${id}`)).status).toBe(404);
  expect((await f.api(f.token, "GET", "/groups")).body).toEqual({ groups: [] });
  await stream.close();
});

test("only an Agent's owner adds it: another account's Agent is refused with not_owner; an Agent the account imported over A2A is admitted as kind a2a (capability groupA2aMembers)", async () => {
  const f = await newSetup();
  // Bob's own Agent, then Alice trying to put it in her group.
  const bobToken = await f.mcpToken(f.bob);
  const bobAgent = await f.call(bobToken, "create_agent", { idempotencyKey: randomUUID(), name: "BobBot" });
  const foreign = { ownerAccountId: f.bob.user.userId, agentId: bobAgent.payload.agentId as string };
  const refused = await f.api(f.token, "POST", "/groups", { name: "Mine", agents: [foreign] });
  expect(refused.status).toBe(403);
  expect(refused.body).toMatchObject({ code: "not_granted", details: { toolCode: "not_owner" } });
  // An imported A2A Agent lives in the importer's own registry: since `groupA2aMembers` it is the importer's to add.
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.capabilities.groupA2aMembers).toBe(true);
  expect(supportsGroupA2aMembers(meta.body as Meta)).toBe(true);
  const leaf = f.leaves.get(f.alice.user.userId)!;
  const registry = Registry.open(resolvePaths(leaf.root).registryDb);
  let imported;
  try { imported = registry.createAgent({ displayName: "Imported", modelId: "a2a:remote", kind: "a2a", a2aCardUrl: "https://peer.example.com/.well-known/agent-card.json" } as never); } finally { registry.close(); }
  const importedRef = { ownerAccountId: f.alice.user.userId, agentId: imported.agentId };
  const viaImport = await f.api(f.token, "POST", "/groups", { name: "Imported crew", agents: [importedRef] });
  expect(viaImport.status).toBe(201);
  expect(viaImport.body.group.members.map((member: { ref: { kind: string }; agentKind?: string }) => [member.ref.kind, member.agentKind])).toEqual([["human", undefined], ["agent", "a2a"]]);
  expect(viaImport.body.group.members[1]).toMatchObject({ displayName: "Imported", ref: importedRef });
  // Someone else's imported Agent is not Alice's to add, and the account that does not own it sees it as not_owner.
  const bobsImport = await f.api(f.token, "POST", "/groups", { name: "Theirs", agents: [{ ownerAccountId: f.bob.user.userId, agentId: imported.agentId }] });
  expect(bobsImport.body).toMatchObject({ code: "not_granted", details: { toolCode: "not_owner" } });
  const group = await f.api(f.token, "POST", "/groups", { name: "Mine", agents: [f.agent] });
  expect(group.status).toBe(201);
  const added = await f.api(f.token, "POST", `/groups/${group.body.group.groupId}/members`, { agents: [importedRef] });
  expect(added.status).toBe(200);
  expect(added.body.group.members.at(-1)).toMatchObject({ agentKind: "a2a" });
  expect((await f.api(f.token, "GET", `/groups/${group.body.group.groupId}`)).body.group.members.at(-1)).toMatchObject({ agentKind: "a2a" });
  expect((await f.api(f.token, "POST", "/groups", { name: "Ghost", agents: [{ ownerAccountId: f.alice.user.userId, agentId: "no-such-agent" }] })).body).toMatchObject({ code: "not_found", details: { toolCode: "agent_not_found" } });
  expect((await f.api(f.token, "GET", "/groups")).body.groups).toHaveLength(2); // the refused creations left nothing behind (only the imported crew and Mine exist)
});

test("a second account sees nothing: its list is empty and every route answers not_found for the first account's group", async () => {
  script = () => "ok";
  const f = await newSetup();
  const { id } = await makeGroup(f);
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Builder hi" });
  const bobToken = await f.mcpToken(f.bob);
  expect((await f.api(bobToken, "GET", "/groups")).body).toEqual({ groups: [] });
  for (const [method, path, body] of [
    ["GET", `/groups/${id}`], ["PATCH", `/groups/${id}`, { name: "mine" }], ["DELETE", `/groups/${id}`], ["POST", `/groups/${id}/members`, { agents: [f.agent] }],
    ["POST", `/groups/${id}/messages`, { eventId: eventId(), text: "hi" }], ["POST", `/groups/${id}/read`, { seq: 1 }], ["GET", `/groups/${id}/events`],
  ] as Array<[string, string, object?]>) {
    const answer = await f.api(bobToken, method, path, body);
    expect(answer.status, `${method} ${path}`).toBe(404);
    expect(answer.body.code).toBe("not_found");
  }
  // Nor does the account stream of the second account carry any group frame of the first.
  const bobFrames: AccountEventMessage[] = [];
  const stop = new AbortController();
  const bobReading = (async () => { try { for await (const frame of clientOf(f, bobToken).accountEvents!({ signal: stop.signal })) bobFrames.push(frame); } catch { /* aborted */ } })();
  while (bobFrames.length === 0) await Bun.sleep(25);
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Reviewer and you" });
  await f.api(f.token, "PATCH", `/groups/${id}`, { name: "Release crew" });
  await Bun.sleep(1_500);
  stop.abort(); await bobReading;
  expect(bobFrames.filter(frame => frame.type.startsWith("group."))).toEqual([]);
  expect((await f.api(f.token, "GET", `/groups/${id}`)).body.group.name).toBe("Release crew");
});

test("the account stream tells of groups: group.changed on create and change, group.activity per logged event, without polling", async () => {
  script = () => "ok";
  const f = await newSetup();
  const frames: AccountEventMessage[] = [];
  const controller = new AbortController();
  const reading = (async () => { try { for await (const frame of clientOf(f).accountEvents!({ signal: controller.signal })) frames.push(frame); } catch { /* aborted */ } })();
  const wait = async (predicate: () => boolean) => { const deadline = Date.now() + 30_000; while (!predicate() && Date.now() < deadline) await Bun.sleep(25); };
  await wait(() => frames.length >= 1);
  const { id } = await makeGroup(f);
  await wait(() => frames.some(frame => frame.type === "group.changed"));
  expect(frames.find(frame => frame.type === "group.changed")).toMatchObject({ groupId: id });
  await wait(() => frames.filter(frame => frame.type === "group.activity").length >= 4);
  expect(frames.filter(frame => frame.type === "group.activity").map(frame => (frame as { groupSeq: number }).groupSeq)).toEqual([1, 2, 3, 4]);
  frames.length = 0;
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Builder go" });
  await wait(() => frames.filter(frame => frame.type === "group.activity").length >= 4);
  expect(frames.filter(frame => frame.type === "group.activity").map(frame => (frame as { groupSeq: number }).groupSeq)).toEqual([5, 6, 7, 8]);
  expect(frames.some(frame => frame.type === "group.changed")).toBe(false); // messages and turns do not change the list
  await f.api(f.token, "PATCH", `/groups/${id}`, { name: "Renamed crew" });
  await wait(() => frames.some(frame => frame.type === "group.changed"));
  expect(frames.find(frame => frame.type === "group.changed")).toMatchObject({ groupId: id });
  controller.abort(); await reading;
  // A usage key does not receive group frames.
  const usage = (await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string }).token;
  const usageFrames: AccountEventMessage[] = [];
  const usageController = new AbortController();
  const usageReading = (async () => { try { for await (const frame of clientOf(f, usage).accountEvents!({ signal: usageController.signal })) usageFrames.push(frame); } catch { /* aborted */ } })();
  await wait(() => usageFrames.length >= 1);
  await f.api(f.token, "PATCH", `/groups/${id}`, { name: "Again" });
  await Bun.sleep(500);
  usageController.abort(); await usageReading;
  expect(usageFrames.some(frame => frame.type === "group.changed" || frame.type === "group.activity")).toBe(false);
});

test("read markers over the API; a failed or silent Agent still ends its turn", async () => {
  script = (agent) => agent === "Builder" ? "NO_REPLY" : undefined;
  const f = await newSetup();
  const { id } = await makeGroup(f);
  const stream = watch(clientOf(f), id);
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@Builder @Reviewer both of you" });
  await stream.until(ended(2));
  const ends = stream.logged().filter(event => event.type === "turn.ended") as Array<Extract<GroupEvent, { type: "turn.ended" }>>;
  expect(ends.map(end => end.body.outcome).sort()).toEqual(["replied", "silent"]);
  const view = (await f.api(f.token, "GET", `/groups/${id}`)).body.group as GroupView;
  expect(view.unread).toBe(1);
  const read = await f.api(f.token, "POST", `/groups/${id}/read`, { seq: view.headSeq });
  expect(read.body).toEqual({ readSeq: view.headSeq, unread: 0 });
  expect((await f.api(f.token, "POST", `/groups/${id}/read`, { seq: "x" })).body.code).toBe("invalid_request");
  await stream.close();
});

test("free conversation over the API: meta capability, create and update with open and unbounded, refusals, one Agent at a time, @all, Stop and the floor", async () => {
  script = (agent, _trigger, transcript) => agent === "Builder" && !transcript.includes("Builder says") ? "Builder says hello" : "NO_REPLY";
  const f = await newSetup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.capabilities.groupOpenRouting).toBe(true);
  expect(supportsGroupOpenRouting(meta.body as Meta)).toBe(true);
  expect(GROUP_EVERYONE_TOKENS).toEqual(["all", "everyone", "所有人", "全体成员"]);
  const { agents, id } = await makeGroup(f, ["Builder", "Reviewer"], { routing: { policy: "open" } });
  expect((await f.api(f.token, "GET", `/groups/${id}`)).body.group).toMatchObject({ routing: { policy: "open" }, floor: "quiet" });
  // refusals
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "mention_only", unbounded: true } })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "unbounded_needs_open" } });
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "open", unbounded: false } })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "open", facilitator: agents[0] } })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "facilitator_unexpected" } });
  expect((await f.api(f.token, "POST", "/groups", { name: "Nobody", agents: [], routing: { policy: "open" } })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "open_needs_agent" } });
  const unbounded = await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "open", unbounded: true } });
  expect(unbounded.body.group.routing).toEqual({ policy: "open", unbounded: true });
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { routing: { policy: "open" } })).body.group.routing).toEqual({ policy: "open" });
  // an unaddressed message: one turn at a time, routing.open, Reviewer passes after reading Builder's reply
  const stream = watch(clientOf(f), id);
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "what is for lunch?" });
  await stream.until(ended(2));
  await Bun.sleep(300);
  const granted = stream.logged().filter((event): event is Extract<GroupEvent, { type: "turn.granted" }> => event.type === "turn.granted");
  expect(granted.length).toBeGreaterThanOrEqual(2);
  expect(granted.every(event => event.body.reason === "routing.open")).toBe(true);
  let open = 0;
  for (const event of stream.logged()) { if (event.type === "turn.granted") { open += 1; expect(open).toBe(1); } if (event.type === "turn.ended") open -= 1; }
  expect(stream.logged().some(event => event.type === "turn.ended" && event.body.outcome === "silent")).toBe(true);
  expect((await f.api(f.token, "GET", `/groups/${id}`)).body.group.floor).toBe("quiet");
  // @all: both Agents get a mention turn, whatever the policy
  const before = granted.length;
  await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), text: "@all roll call" });
  await stream.until(frames => frames.filter(frame => frame.type === "turn.granted" && (frame as Extract<GroupEvent, { type: "turn.granted" }>).body.reason === "mention").length >= 2);
  const mention = stream.logged().filter(event => event.type === "turn.granted" && event.body.reason === "mention");
  expect(mention.map(event => (event as Extract<GroupEvent, { type: "turn.granted" }>).body.agent.agentId).sort()).toEqual(agents.map(agent => agent.agentId).sort());
  await stream.until(ended(before + 2));
  // Stop: a quiet room answers stopped:false and writes nothing; the SDK method and the route agree
  await Bun.sleep(500);
  const stopped = await f.api(f.token, "POST", `/groups/${id}/stop`, {});
  expect(stopped.status).toBe(200);
  expect(stopped.body).toEqual({ stopped: false, seq: null, floor: "quiet" });
  expect(await clientOf(f).stopGroup!(id)).toEqual({ stopped: false, seq: null, floor: "quiet" });
  expect(stream.logged().some(event => event.type === "floor.stopped")).toBe(false);
  expect((await f.api(f.token, "POST", `/groups/${id}/stop`, { extra: 1 })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", `/groups/${id}/stop`)).body.code).toBe("method_not_allowed");
  expect((await f.api(null, "POST", `/groups/${id}/stop`, {})).body.code).toBe("unauthorized");
  expect((await f.api(f.token, "POST", `/groups/nope/stop`, {})).body.code).toBe("not_found");
  await stream.close();
});
