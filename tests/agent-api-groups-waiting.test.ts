// A group turn that needs its Agent's owner (design 2026-11-25-group-chat.md section 3, Approvals) over the real Agent API server: real parent
// console, account workers and Runtime; only the model is scripted. The turn parks (`turn.waiting`), the owner decides through the ordinary run
// routes with the run id of `GET /groups/:id` `waiting`, and the turn ends as an ordinary one.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAgentClient, type AgentBackend, type GroupEvent, type GroupView } from "../sdk/agent-client/src/index.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(120_000);
afterEach(() => runFixtureCleanups());

let script: (agent: string, trigger: string, results: string[]) => { tool: string; args: Record<string, unknown> } | { say: string } | undefined = () => undefined;
const modelStream = (request: { messages?: unknown; purpose?: string }) => {
  const messages = (request.messages ?? []) as Array<{ role: string; content: unknown }>;
  const contents = messages.map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  const joined = contents.join("\n");
  if (request.purpose === "final_delivery") {
    try { const task = JSON.parse(contents.find(content => content.includes("checked_task_answer")) ?? "{}") as { objective?: string; checked_task_answer?: string }; if (task.objective?.includes("a member of the group chat")) { const answer = task.checked_task_answer ?? ""; return (async function* () { yield { kind: "model.content.delta" as const, payload: { delta: answer } }; yield { kind: "model.stop" as const, payload: { reason: "stop" } }; })(); } } catch { /* not ours */ }
    return undefined;
  }
  const name = /You are "([^"]+)", a member of the group chat/u.exec(joined)?.[1];
  const seq = /Answer message #(\d+) as one message/u.exec(joined)?.[1];
  if (name === undefined || seq === undefined) return undefined;
  const trigger = new RegExp(`^#${seq} [^:\\n]+: ([^\\n]*)`, "mu").exec(joined)?.[1] ?? "";
  const results = messages.filter(message => message.role === "tool").map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  const step = script(name, trigger, results);
  if (step === undefined) return undefined;
  return (async function* () {
    if ("say" in step) {
      for (const delta of step.say.match(/.{1,6}/gsu) ?? [""]) yield { kind: "model.content.delta" as const, payload: { delta } };
      yield { kind: "model.stop" as const, payload: { reason: "stop" } };
      return;
    }
    const id = randomUUID();
    const json = JSON.stringify(step.args);
    yield { kind: "model.tool.request.started" as const, payload: { index: 0, call_id: id, name: step.tool } };
    yield { kind: "model.tool.arguments.delta" as const, payload: { index: 0, call_id: id, delta: json } };
    yield { kind: "model.tool.request.completed" as const, payload: { index: 0, call_id: id, name: step.tool, arguments: json } };
    yield { kind: "model.stop" as const, payload: { reason: "tool_calls" } };
  })();
};

type Setup = Awaited<ReturnType<typeof setup>>;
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
const clientOf = (f: Setup): AgentBackend => createAgentClient({ origin: f.parent.origin, token: f.token });
const viewOf = async (f: Setup, id: string): Promise<GroupView> => (await f.api(f.token, "GET", `/groups/${id}`)).body.group as GroupView;
async function until<T>(check: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const got = await check(); if (got) return got; if (Date.now() > end) throw new Error("timed out"); await Bun.sleep(50); }
}

/** An open group stream: every logged event in arrival order until closed. */
function watch(client: AgentBackend, groupId: string) {
  const controller = new AbortController();
  const logged: GroupEvent[] = [];
  const done = (async () => {
    try { for await (const frame of client.groupEvents!(groupId, { signal: controller.signal })) if (typeof (frame as { eventId?: unknown }).eventId === "string") logged.push(frame as GroupEvent); } catch { /* aborted */ }
  })();
  const until = async (predicate: (events: GroupEvent[]) => boolean, ms = 60_000): Promise<GroupEvent[]> => {
    const end = Date.now() + ms;
    while (!predicate(logged) && Date.now() < end) await Bun.sleep(25);
    return [...logged];
  };
  return { logged, until, close: async () => { controller.abort(); await done; } };
}
const typesOf = (events: readonly { type: string }[]) => events.map(event => event.type);
const runOf = async (f: Setup, runId: string) => (await f.api(f.token, "GET", `/runs/${runId}`)).body.run;

test("a question only the owner can answer parks the turn: turn.waiting without a run id, the owner replies through the run door, the answer is posted", async () => {
  script = (_agent, _trigger, results) => results.length === 0 ? { tool: "ask_user_question", args: { prompt: "Which environment?" } } : { say: `Deployed to ${/staging/u.test(results.join(" ")) ? "staging" : "?"}.` };
  const f = await newSetup();
  const builder = await agentNamed(f, "Builder");
  const group = (await f.api(f.token, "POST", "/groups", { name: "Crew", agents: [builder] })).body.group as GroupView;
  const id = group.groupId;
  const stream = watch(clientOf(f), id);
  const frames = await stream.until(events => events.length >= 3);
  expect(frames.length).toBe(3);
  const trigger = eventId();
  expect((await f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: trigger, text: "@Builder deploy it" })).status).toBe(201);
  const waitingEvents = await stream.until(events => events.some(event => event.type === "turn.waiting"));
  const wait = waitingEvents.find((event): event is Extract<GroupEvent, { type: "turn.waiting" }> => event.type === "turn.waiting")!;
  expect(wait.body).toMatchObject({ agent: builder, chainId: trigger, grantSeq: 5, kind: "input" });
  expect(Object.keys(wait.body).sort()).toEqual(["agent", "chainId", "grantSeq", "kind"]); // no run id in the log
  // The owner's view names the run; the turn is still active and has not ended.
  const view = await until(async () => { const current = await viewOf(f, id); return current.waiting?.length === 1 ? current : false; });
  expect(view.waiting).toEqual([{ agent: builder, grantSeq: 5, runId: expect.any(String), kind: "input", sinceSeq: wait.seq }]);
  expect(view.activeTurns).toHaveLength(1);
  const runId = view.waiting![0]!.runId;
  expect(JSON.stringify(waitingEvents)).not.toContain(runId);
  // The ordinary run door shows the question and takes the reply.
  const parked = await runOf(f, runId);
  expect(parked.status).toBe("waiting_for_input");
  expect(typesOf(await stream.until(() => true))).not.toContain("turn.ended");
  const answered = await f.api(f.token, "POST", `/runs/${runId}/reply`, { expectedRevision: parked.revision, message: "staging please" });
  expect(answered.status).toBe(200);
  const after = await stream.until(events => events.some(event => event.type === "turn.ended"));
  expect(typesOf(after.filter(event => event.seq >= 5))).toEqual(["turn.granted", "turn.waiting", "message.posted", "turn.ended"]);
  expect(after.at(-2)).toMatchObject({ author: { kind: "agent", ...builder }, body: { text: "Deployed to staging.", replyTo: trigger } });
  expect(after.at(-1)).toMatchObject({ body: { outcome: "replied", grantSeq: 5 } });
  expect((await viewOf(f, id)).waiting).toEqual([]);
  expect((await viewOf(f, id)).activeTurns).toEqual([]);
  await stream.close();
});

/** Parks a Builder turn on a question and returns what a test needs to act on it. */
async function parkedTurn(names: string[] = ["Builder"]) {
  script = () => ({ tool: "ask_user_question", args: { prompt: "Which environment?" } });
  const f = await newSetup();
  const agents = [];
  for (const name of names) agents.push(await agentNamed(f, name));
  const group = (await f.api(f.token, "POST", "/groups", { name: "Crew", agents })).body.group as GroupView;
  const stream = watch(clientOf(f), group.groupId);
  await stream.until(events => events.length >= 2 + agents.length);
  expect((await f.api(f.token, "POST", `/groups/${group.groupId}/messages`, { eventId: eventId(), text: `@${names[0]} deploy it` })).status).toBe(201);
  const view = await until(async () => { const current = await viewOf(f, group.groupId); return current.waiting?.length === 1 ? current : false; });
  return { f, agents, id: group.groupId, stream, runId: view.waiting![0]!.runId, view };
}

test("the owner cancels the parked run through the run door: the turn ends cancelled with the reason, and nothing is posted", async () => {
  const { f, id, stream, runId, agents } = await parkedTurn();
  expect((await f.api(f.token, "POST", `/runs/${runId}/cancel`, {})).status).toBe(200);
  const after = await stream.until(events => events.some(event => event.type === "turn.ended"));
  expect(after.at(-1)).toMatchObject({ type: "turn.ended", body: { agent: agents[0], outcome: "cancelled", reason: "cancelled", grantSeq: 5 } });
  expect(typesOf(after.filter(event => event.seq >= 5))).toEqual(["turn.granted", "turn.waiting", "turn.ended"]);
  expect((await viewOf(f, id)).waiting).toEqual([]);
  await stream.close();
});

test("removing the Agent or deleting the group while its turn waits cancels the run", async () => {
  const first = await parkedTurn();
  expect((await first.f.api(first.f.token, "DELETE", `/groups/${first.id}/members/${first.agents[0]!.ownerAccountId}/${first.agents[0]!.agentId}`)).status).toBe(200);
  const removed = await first.stream.until(events => events.some(event => event.type === "turn.ended"));
  expect(removed.find(event => event.type === "turn.ended")).toMatchObject({ body: { outcome: "cancelled", reason: "removed" } });
  expect((await runOf(first.f, first.runId)).status).toBe("cancelled");
  expect((await viewOf(first.f, first.id)).waiting).toEqual([]);
  await first.stream.close();
  await runFixtureCleanups();
  const second = await parkedTurn();
  expect((await second.f.api(second.f.token, "DELETE", `/groups/${second.id}`)).status).toBe(200);
  await until(async () => (await runOf(second.f, second.runId)).status === "cancelled");
  await second.stream.close();
});

test("a second account never sees the waiting turn or its run id; the run door refuses it too", async () => {
  const { f, id, runId, stream } = await parkedTurn();
  const bobToken = await f.mcpToken(f.bob);
  expect((await f.api(bobToken, "GET", `/groups/${id}`)).body.code).toBe("not_found");
  expect((await f.api(bobToken, "GET", `/runs/${runId}`)).status).toBe(404);
  expect((await f.api(bobToken, "POST", `/runs/${runId}/cancel`, {})).status).toBe(404);
  expect((await runOf(f, runId)).status).toBe("waiting_for_input"); // untouched
  await stream.close();
});

test("settings.waiting is read and patched over the API within its bounds", async () => {
  const f = await newSetup();
  const builder = await agentNamed(f, "Builder");
  const id = ((await f.api(f.token, "POST", "/groups", { name: "Crew", agents: [builder] })).body.group as GroupView).groupId;
  expect((await viewOf(f, id)).settings).toEqual({ chain: { maxRuns: 12, maxRunsPerAgent: 3 }, waiting: { ownerTimeoutSeconds: 1800 }, home: expect.stringMatching(/^eng_/u), history: "from_join" });
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { settings: { waiting: { ownerTimeoutSeconds: 300 } } })).body.group.settings.waiting).toEqual({ ownerTimeoutSeconds: 300 });
  for (const bad of [59, 86_401]) expect((await f.api(f.token, "PATCH", `/groups/${id}`, { settings: { waiting: { ownerTimeoutSeconds: bad } } })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "invalid_waiting" } });
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { settings: { waiting: { other: 1 } } })).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "PATCH", `/groups/${id}`, { settings: { waiting: "soon" } })).body.code).toBe("invalid_request");
  expect((await viewOf(f, id)).settings.waiting).toEqual({ ownerTimeoutSeconds: 300 });
});
