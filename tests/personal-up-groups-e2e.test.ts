// Group chat under `voxloom up` (G1): the real up logic on a temp data directory, the real supervised executor child and LLM proxy; only the
// upstream model is scripted. One person, two Agents: a group is created through the SDK, a mention gets its turn through the real
// executor, the log survives an up restart and the stream resumes from a cursor. Run alone (it spawns the executor).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { makeShortTempDir } from "./support/temp.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, supportsGroups, type GroupEvent, type GroupStreamMessage } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(240_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function scriptedModel() {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: unknown[]; stream?: boolean };
      const joined = JSON.stringify(body.messages);
      requests.push(joined);
      const group = /You are \\"([^"\\]+)\\", a member of the group chat/u.exec(joined)?.[1];
      const text = checkedDeliveryAnswer(body.messages, body.tools) ?? (group === undefined ? "Scripted answer: pong" : `${group} read the transcript and says hello`);
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
      return new Response([chunk({ role: "assistant", content: text }, null), chunk({}, "stop")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

test("up: a group of two Agents answers a mention through the real executor, and the log and the stream survive a restart", async () => {
  const root = makeShortTempDir("vlupg-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root);
  const model = scriptedModel();
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: model.url, apiKey: "sk-live-UPSTREAM-KEY-up-groups-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  async function boot() {
    let stop!: () => void;
    const shutdown = new Promise<void>((resolve) => { stop = resolve; });
    const ready = Promise.withResolvers<UpReady>();
    const err: string[] = [];
    const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: (text) => err.push(text), onReady: (value) => ready.resolve(value) });
    finished.then((result) => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
    const report = await ready.promise;
    const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
    const client = createAgentClient({ origin: report.origin, token: printed.token });
    return { report, client, token: printed.token, stop: async () => { stop(); expect((await finished).code).toBe(UP_EXIT.ok); } };
  }
  const first = await boot();
  expect(supportsGroups(await first.client.meta())).toBe(true);
  const owner = first.report.owner.accountId;
  const defaultAgent = (await first.client.agents()).find(row => row.ownerAccountId === owner && row.callable.submitTask)!;
  // A second Agent of the same person, through the MCP tool the default Agent is created with.
  const created = await fetch(`${first.report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${first.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { idempotencyKey: randomUUID(), name: "Reviewer" } } }) });
  const second = JSON.parse(((await created.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { agentId: string };
  const agents = [{ ownerAccountId: owner, agentId: defaultAgent.agentId }, { ownerAccountId: owner, agentId: second.agentId }];

  const group = await first.client.createGroup!({ name: "Up crew", agents });
  expect(group.members.map(member => member.ref.kind === "agent" ? member.handle : "person")).toEqual(["person", defaultAgent.name, "Reviewer"]);
  expect(group.members[0]).toMatchObject({ own: true, role: "admin" });
  expect(group.routing).toEqual({ policy: "mention_only" });
  const frames: GroupStreamMessage[] = [];
  const controller = new AbortController();
  const reading = (async () => { try { for await (const frame of first.client.groupEvents!(group.groupId, { signal: controller.signal })) frames.push(frame); } catch { /* aborted */ } })();
  const until = async (predicate: () => boolean) => { const deadline = Date.now() + 120_000; while (!predicate() && Date.now() < deadline) await Bun.sleep(50); };
  const posted = await first.client.postGroupMessage!(group.groupId, { eventId: "evt-up-0001", text: "@Reviewer hello there" });
  await until(() => frames.some(frame => frame.type === "turn.ended"));
  controller.abort(); await reading;
  const logged = frames.filter((frame): frame is GroupEvent => "eventId" in frame);
  expect(logged.filter(event => event.seq >= posted.event.seq).map(event => event.type)).toEqual(["message.posted", "turn.granted", "message.posted", "turn.ended"]);
  const reply = logged.find(event => event.type === "message.posted" && event.author.kind === "agent")!;
  expect(reply).toMatchObject({ body: { text: "Reviewer read the transcript and says hello", replyTo: "evt-up-0001" } });
  expect(logged.at(-1)).toMatchObject({ body: { outcome: "replied" } });
  // The Agent saw the transcript, in a group conversation of its own, as a group-sourced run.
  expect(model.requests.some(request => request.includes("#" + posted.event.seq + " ") && request.includes("hello there"))).toBe(true);
  const head = logged.at(-1)!.seq;
  await first.stop();

  // Restart: the group, its log and its read marker are still there; the stream resumes from a cursor; a new turn works.
  const again = await boot();
  const listed = await again.client.listGroups!();
  expect(listed.map(item => item.groupId)).toEqual([group.groupId]);
  expect(listed[0]).toMatchObject({ headSeq: head, memberCount: 3 });
  const resumed: number[] = [];
  const stop = new AbortController();
  const resuming = (async () => { try { for await (const frame of again.client.groupEvents!(group.groupId, { after: posted.event.seq, signal: stop.signal })) if ("eventId" in frame) resumed.push((frame as GroupEvent).seq); } catch { /* aborted */ } })();
  await until(() => resumed.length >= head - posted.event.seq);
  expect(resumed).toEqual(logged.filter(event => event.seq > posted.event.seq).map(event => event.seq));
  await again.client.postGroupMessage!(group.groupId, { eventId: "evt-up-0002", text: `@${defaultAgent.name} and you?` });
  await until(() => resumed.length >= head - posted.event.seq + 4);
  stop.abort(); await resuming;
  expect(resumed.slice(-1)[0]).toBe(head + 4);
  await again.stop();
});
