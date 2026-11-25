// Group chat G3 on a real engine (`voxloom up`: console, executor child, Runtime, Dream); only the upstream model is scripted. A group run
// notes an observation with `memory_note` (the model calls the real agent_self tool in the executor child); the note stays in the group's
// notebook (L1) and in no store the Agent's private conversation reads; `dream_now` turns it into a candidate in the Dream report with its gates;
// the owner decides through the Agent API; the entry is then an observation with origin `group:<id>` in the private conversation's memory;
// `forget_group` takes it away again. Run alone (it spawns an executor).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, run, supportsGroupMemory, type AgentRef, type DreamReport } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(300_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const until = async (predicate: () => boolean | Promise<boolean>, what: string, ms = 120_000): Promise<void> => { const end = Date.now() + ms; while (!(await predicate()) && Date.now() < end) await Bun.sleep(50); if (!(await predicate())) throw new Error(`timed out: ${what}`); };

const PIN = "发布窗口固定在周三下午";
const NOTE = "团队约定：构建用 bun，不用 npm";
/** What the memory keeps: NFKC-normalised. */
const STORED = NOTE.normalize("NFKC");
interface ModelLog { requests: string[]; notes: number }

function scriptedModel(log: ModelLog) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const joined = JSON.stringify(body.messages);
      log.requests.push(joined);
      const names = (body.tools ?? []).map(tool => String(tool.function?.name ?? ""));
      const toolResults = body.messages.filter(message => message.role === "tool").length;
      const noteTool = names.find(name => /agent.?self.*memory.?note/u.test(name));
      const groupTurn = /a member of the group chat/u.test(joined);
      const seq = /Answer message #(\d+) as one message/u.exec(joined)?.[1];
      let message: Record<string, unknown>; let finish = "stop";
      const delivered = checkedDeliveryAnswer(body.messages as never, body.tools ?? []);
      if (delivered !== null) {
        // The final-delivery pass restates the checked answer (a Dream's verdict JSON included).
        message = { role: "assistant", content: delivered };
      } else if (groupTurn && noteTool !== undefined && toolResults === 0 && seq !== undefined) {
        const pin = new RegExp(`^#${seq} [^:\\n]+: PIN-PLEASE`, "mu").test(joined.replace(/\\n/g, "\n"));
        if (!pin) log.notes += 1;
        message = { role: "assistant", tool_calls: [{ id: `call-${seq}`, type: "function", function: { name: noteTool, arguments: JSON.stringify(pin
          ? { text: PIN, idempotency_key: `e2e-pin-${seq}`, seqs: [Number(seq)], pin: true }
          : { text: NOTE, idempotency_key: `e2e-note-${seq}`, seqs: [Number(seq)] }) } }] };
        finish = "tool_calls";
      } else if (joined.includes("群聊记忆")) {

        // The Dream judging the notes of a group (ids c1, c2 ...): the structured verdict.
        const ids = [...joined.matchAll(/(?:\\n|^|")(c\d+): /gu)].map(match => match[1]!);
        message = { role: "assistant", content: JSON.stringify({ verdicts: [...new Set(ids)].map(id => ({ id, kind: "project_fact", general: true, about_other_person_private: false })) }) };
      } else if (joined.includes("每日自省")) {
        message = { role: "assistant", content: JSON.stringify({ summary: "没有需要提炼的内容。", entries: [] }) };
      } else {
        const text = groupTurn ? "已记下。" : "Scripted answer: pong";
        message = { role: "assistant", content: text };
      }
      const chunk = (delta: Record<string, unknown>, reason: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: reason }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message, finish_reason: finish }] });
      return new Response([chunk(message, null), chunk({}, finish)].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

async function boot(modelUrl: string) {
  const root = mkdtempSync("/tmp/vlg3e2e-");
  cleanups.push(() => removeAccountTestRoot(root));
  seedDefaultProviderSkills(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: modelUrl, apiKey: "sk-live-UPSTREAM-KEY-g3-memory-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const paths = resolvePaths(root);
  // The Dream runs on the console's own in-process Runtime: its model catalog names the scripted model (the executor child gets its own from the provisions).
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture", base_url: modelUrl, api_key: "sk-live-UPSTREAM-KEY-g3-memory-0123456789abcdef" } },
    catalog: { "fixture.model": { id: "fixture.model", provider: "fixture", model: "model", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  let stop!: () => void;
  const shutdown = new Promise<void>(resolve => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: text => err.push(text), env: { ...process.env }, onReady: value => ready.resolve(value) });
  finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  const meta = await client.meta();
  expect(supportsGroupMemory(meta)).toBe(true);
  let stopped = false;
  cleanups.push(async () => { if (stopped) return; stopped = true; stop(); expect((await finished).code).toBe(UP_EXIT.ok); });
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; payload: any }> => {
    const response = await fetch(`${report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${printed.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const result = ((await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    return { isError: result.isError === true, payload: JSON.parse(result.content[0]!.text) };
  };
  return { root, report, client, owner: report.owner.accountId, token: printed.token, tool };
}

test("a group run notes, the Dream proposes with its gates, the owner approves, the private conversation reads it, forget_group removes it", async () => {
  const log: ModelLog = { requests: [], notes: 0 };
  const e = await boot(scriptedModel(log));
  const created = await e.tool("create_agent", { idempotencyKey: randomUUID(), name: "Builder" });
  expect(created.isError).toBe(false);
  const agent: AgentRef = { ownerAccountId: e.owner, agentId: created.payload.agentId as string };
  const group = await e.client.createGroup!({ name: "Release crew", agents: [agent] });
  const groupId = group.groupId;
  expect(group.routing.policy).toBe("single");

  // Two messages are two chains: the same note made in both is corroborated (two chains) by its provenance, which the host reads from the log.
  const endedTurns = async (): Promise<number> => {
    const abort = new AbortController(); let ended = 0;
    const head = (await e.client.getGroup!(groupId)).headSeq;
    for await (const frame of e.client.groupEvents!(groupId, { signal: abort.signal })) {
      const logged = frame as { eventId?: string; seq?: number; type: string };
      if (typeof logged.eventId === "string") { if (logged.type === "turn.ended") ended += 1; if ((logged.seq ?? 0) >= head) break; }
    }
    abort.abort();
    return ended;
  };
  for (const [index, text] of ["我们的构建工具有什么约定？", "再确认一下构建约定"].entries()) {
    await e.client.postGroupMessage!(groupId, { eventId: `evt-g3-note-000${index}`, text });
    await until(async () => await endedTurns() >= index + 1, `turn ${index + 1} ended`);
  }
  expect(log.notes).toBe(2);

  // The note is in the group's notebook, not in the Agent's own memory: no private store exists, nothing was learnt into L2.
  const listed = await e.tool("list_memories", { agentId: agent.agentId, status: "all" });
  expect(listed.payload.entries ?? []).toEqual([]);

  const warm = await run(e.client, { agent, input: "你好，先聊点别的", conversation: `private-${randomUUID().slice(0, 8)}` });
  await warm.text();
  // Dream now: the report has a candidate with its gates and a decision state.
  const started = await e.tool("dream_now", { agentId: agent.agentId });
  expect(started.payload.state).toBe("started");
  let report!: DreamReport;
  await until(async () => { report = await e.client.dreamReport!(agent); return (report.groups?.sections.length ?? 0) > 0; }, "the Dream report names the group");
  const section = report.groups!.sections[0]!;
  expect(section).toMatchObject({ groupId, groupName: "Release crew", groupMemory: "may_be_learnt", promote: "ask" });
  expect(section.candidates).toHaveLength(1);
  const candidate = section.candidates[0]!;
  expect(candidate).toMatchObject({ text: STORED, kind: "project_fact", state: "proposed", provenance: { chains: 2, authors: [{ kind: "human", accountId: e.owner, isOwner: true }] } });
  expect(candidate.gates.map(g => `${g.gate}:${g.by}:${g.passed}`)).toEqual(["policy:code:true", "confidentiality:code:true", "source_trust:code:true", "corroboration:code:true", "generality:model:true", "other_people:model:true"]);
  // Nothing is in the Agent's memory yet.
  expect((await e.tool("list_memories", { agentId: agent.agentId, status: "all" })).payload.entries.filter((entry: { origin: string }) => entry.origin.startsWith("group:"))).toEqual([]);

  // The owner approves; the entry is an observation with origin, in the memory the private conversation reads.
  const decided = await e.client.decideDream!(agent, { reportId: report.groups!.reportId, decisions: [{ candidateId: candidate.candidateId, decision: "approve" }] });
  expect(decided.results).toEqual([expect.objectContaining({ ok: true, state: "probation" })]);
  const entries = (await e.tool("list_memories", { agentId: agent.agentId, status: "all" })).payload.entries as Array<{ origin: string; tier: string; excerpt: string }>;
  expect(entries.filter(entry => entry.origin === `group:${groupId}`)).toEqual([expect.objectContaining({ tier: "observation", excerpt: STORED })]);
  const before = log.requests.length;
  const asked = await run(e.client, { agent, input: "构建工具用 bun 还是 npm？", conversation: `private-${randomUUID().slice(0, 8)}` });
  await asked.text();
  expect(log.requests.slice(before).some(request => request.includes(STORED))).toBe(true);

  // forget_group (owner door): the entry whose origin is this group goes, and a private run no longer sees it.
  expect(await e.client.forgetGroupMemory!(agent, groupId, true)).toEqual({ notebook: true, candidates: 1, promoted: 1 });
  expect((await e.tool("list_memories", { agentId: agent.agentId, status: "all" })).payload.entries.filter((entry: { origin: string; status: string }) => entry.origin === `group:${groupId}` && entry.status !== "forgotten")).toEqual([]);
  const mark = log.requests.length;
  const again = await run(e.client, { agent, input: "构建工具用 bun 还是 npm？再说一次", conversation: `private-${randomUUID().slice(0, 8)}` });
  await again.text();
  expect(log.requests.slice(mark).some(request => request.includes(STORED))).toBe(false);
});

test("pins on a real engine: an Agent proposes with memory_note pin, a person confirms through the Agent API, every Agent's next turn carries it, a person removes it", async () => {
  const log: ModelLog = { requests: [], notes: 0 };
  const e = await boot(scriptedModel(log));
  const created = await e.tool("create_agent", { idempotencyKey: randomUUID(), name: "Builder" });
  const agent: AgentRef = { ownerAccountId: e.owner, agentId: created.payload.agentId as string };
  const groupId = (await e.client.createGroup!({ name: "Release crew", agents: [agent] })).groupId;
  const turns = async (): Promise<number> => {
    const abort = new AbortController(); let ended = 0;
    const head = (await e.client.getGroup!(groupId)).headSeq;
    for await (const frame of e.client.groupEvents!(groupId, { signal: abort.signal })) {
      const logged = frame as { eventId?: string; seq?: number; type: string };
      if (typeof logged.eventId === "string") { if (logged.type === "turn.ended") ended += 1; if ((logged.seq ?? 0) >= head) break; }
    }
    abort.abort();
    return ended;
  };
  await e.client.postGroupMessage!(groupId, { eventId: "evt-g3-pin-0001", text: "PIN-PLEASE 请把发布窗口记成大家的共识" });
  await until(async () => await turns() >= 1, "the proposing turn ended");
  let view = await e.client.getGroup!(groupId);
  expect(view.pins).toEqual([]);
  expect(view.pinProposals).toEqual([expect.objectContaining({ text: PIN, proposer: expect.objectContaining({ kind: "agent", agentId: agent.agentId }), sources: [expect.any(Number)] })]);
  // A person confirms; the pin is in the log and the view; the next turn's input carries it.
  const pinId = view.pinProposals![0]!.pinId;
  expect(await e.client.decideGroupPin!(groupId, pinId, "confirm")).toMatchObject({ pinId, state: "added", pin: { text: PIN } });
  view = await e.client.getGroup!(groupId);
  expect(view.pins).toEqual([expect.objectContaining({ pinId, text: PIN, confirmedBy: { kind: "human", accountId: e.owner, engineId: expect.any(String) } })]);
  expect(view.pinProposals).toEqual([]);
  const mark = log.requests.length;
  await e.client.postGroupMessage!(groupId, { eventId: "evt-g3-pin-0002", text: "发布窗口是什么时候？" });
  await until(async () => await turns() >= 2, "the next turn ended");
  expect(log.requests.slice(mark).some(request => request.includes("pinned by the room") && request.includes(PIN))).toBe(true);
  // Removing: idempotent, and the next turn no longer carries it.
  expect(await e.client.removeGroupPin!(groupId, pinId)).toEqual({ pinId, state: "removed" });
  expect((await e.client.getGroup!(groupId)).pins).toEqual([]);
  const mark2 = log.requests.length;
  await e.client.postGroupMessage!(groupId, { eventId: "evt-g3-pin-0003", text: "再确认一次发布窗口" });
  await until(async () => await turns() >= 3, "the third turn ended");
  // The conversation replays earlier turns' inputs; only the newest input (from its own head) says what is pinned now.
  const newest = log.requests.slice(mark2).filter(request => /Answer message #\d+ as one message/u.test(request)).map(request => request.slice(request.lastIndexOf("a member of the group chat"))).at(-1)!;
  expect(newest).toContain("再确认一次发布窗口");
  expect(newest).not.toContain("pinned by the room");
  expect(newest).not.toContain(PIN);
  // An unknown pin and a bad decision are refused with the closed codes.
  await expect(e.client.decideGroupPin!(groupId, "pin-does-not-exist", "confirm")).rejects.toMatchObject({ code: "not_found" });
  await expect(e.client.decideGroupPin!(groupId, pinId, "maybe" as never)).rejects.toMatchObject({ code: "invalid_request" });
});
