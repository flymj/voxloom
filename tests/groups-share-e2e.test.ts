// Group chat G4: an Agent shares a file into the room, on a real engine (`voxloom up`: console, executor child, Runtime); only the upstream model is scripted.
// The model calls the real agent_self tool `group_share` in the executor child; the owner is asked through the run's ordinary approval (the turn parks:
// `turn.waiting`), only an approval attaches the file to the Agent's reply, a refusal leaves no trace in the room, and a path outside the Agent's working
// directories is refused before anyone is asked. Run alone (it spawns an executor).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, supportsGroupFiles, type AgentRef, type GroupEvent, type GroupView } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";
import { sha256 } from "./support/group-files.ts";

setDefaultTimeout(300_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const until = async <T>(check: () => Promise<T | false | undefined>, what: string, ms = 120_000): Promise<T> => { const end = Date.now() + ms; for (;;) { const got = await check(); if (got) return got; if (Date.now() > end) throw new Error(`timed out: ${what}`); await Bun.sleep(50); } };

/** What the scripted Agent does on a turn: share the file named after "SHARE " in the message, then say what happened from the tool's answer. */
interface ModelLog { requests: string[]; results: string[] }
function scriptedModel(log: ModelLog) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }>; stream?: boolean };
      const joined = JSON.stringify(body.messages);
      log.requests.push(joined);
      const names = (body.tools ?? []).map(tool => String(tool.function?.name ?? ""));
      const toolMessages = body.messages.filter(message => message.role === "tool").map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      const shareTool = names.find(name => /agent.?self.*group.?share/u.test(name));
      const groupTurn = /a member of the group chat/u.test(joined);
      const wanted = [...joined.matchAll(/SHARE ([^\s"\\]+)/gu)].at(-1)?.[1]; // the newest request: the conversation replays the older ones
      let message: Record<string, unknown>; let finish = "stop";
      const delivered = checkedDeliveryAnswer(body.messages as never, body.tools ?? []);
      if (delivered !== null) message = { role: "assistant", content: delivered };
      else if (groupTurn && shareTool !== undefined && wanted !== undefined && toolMessages.length === 0) {
        message = { role: "assistant", tool_calls: [{ id: `call-${randomUUID().slice(0, 8)}`, type: "function", function: { name: shareTool, arguments: JSON.stringify({ path: wanted, idempotency_key: `share-${randomUUID().slice(0, 12)}` }) } }] };
        finish = "tool_calls";
      } else if (groupTurn && toolMessages.length > 0) {
        log.results.push(toolMessages.at(-1)!);
        const last = toolMessages.at(-1)!;
        const status = /(self_share_\w+)/u.exec(last)?.[1] ?? /(?:shared|declined|expired|duplicate)/u.exec(last)?.[0] ?? "unknown";
        message = { role: "assistant", content: `share result: ${status}` };
      } else message = { role: "assistant", content: groupTurn ? "ok" : "Scripted answer: pong" };
      const chunk = (delta: Record<string, unknown>, reason: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: reason }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message, finish_reason: finish }] });
      return new Response([chunk(message, null), chunk({}, finish)].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

async function boot(modelUrl: string) {
  const root = mkdtempSync(join(tmpdir(), "vlg4share-"));
  cleanups.push(() => removeAccountTestRoot(root));
  seedDefaultProviderSkills(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: modelUrl, apiKey: "sk-live-UPSTREAM-KEY-g4-share-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const paths = resolvePaths(root);
  // The Dream runs on the console's own in-process Runtime: its model catalog names the scripted model (the executor child gets its own from the provisions).
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture", base_url: modelUrl, api_key: "sk-live-UPSTREAM-KEY-g4-share-0123456789abcdef" } },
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
  expect(supportsGroupFiles(meta)).toBe(true);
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


const logOf = async (e: Awaited<ReturnType<typeof boot>>, groupId: string): Promise<GroupEvent[]> => {
  const out: GroupEvent[] = []; const abort = new AbortController();
  const head = (await e.client.getGroup!(groupId)).headSeq;
  for await (const frame of e.client.groupEvents!(groupId, { signal: abort.signal })) { if ("eventId" in frame) { out.push(frame as GroupEvent); if ((frame as GroupEvent).seq >= head) break; } }
  abort.abort();
  return out;
};
const approvalsOf = async (e: Awaited<ReturnType<typeof boot>>, runId: string) => (await e.client.getRun(runId)) as unknown as { revision: number; status: string; mcpApprovals: Array<{ approvalId: string; revision: number; tool: string; serverId: string; argsSummary: string; level?: string }> };

test("an Agent shares a file: the owner is asked, the turn waits, an approval attaches the file to the reply; a refusal leaves no trace; a path outside its directories is refused", async () => {
  const log: ModelLog = { requests: [], results: [] };
  const e = await boot(scriptedModel(log));
  const created = await e.tool("create_agent", { idempotencyKey: randomUUID(), name: "Builder" });
  expect(created.isError).toBe(false);
  const agent: AgentRef = { ownerAccountId: e.owner, agentId: created.payload.agentId as string };
  const groupId = (await e.client.createGroup!({ name: "Release crew", agents: [agent] })).groupId;
  const home = join(resolvePaths(e.root).agentHomesDir, agent.agentId);
  mkdirSync(home, { recursive: true });
  const report = new TextEncoder().encode("Release report\nAll green on Friday.\n");
  writeFileSync(join(home, "report.txt"), report);
  writeFileSync(join(home, "empty.txt"), "");
  const outside = join(e.root, "secret.txt");
  writeFileSync(outside, "the owner's private file\n");
  symlinkSync(outside, join(home, "link.txt"));

  // 1. A share waits for the owner: turn.waiting (approval), no attachment in the room yet; the approval names the file and the group.
  await e.client.postGroupMessage!(groupId, { eventId: "evt-share-0001", text: "SHARE report.txt please" });
  const waiting = await until(async () => { const view = await e.client.getGroup!(groupId); return view.waiting?.length === 1 ? view : false; }, "the turn waits for the owner");
  expect(waiting.waiting![0]).toMatchObject({ kind: "approval" });
  const parked = await approvalsOf(e, waiting.waiting![0]!.runId);
  expect(parked.status).toBe("waiting_for_approval");
  expect(parked.mcpApprovals).toHaveLength(1);
  expect(parked.mcpApprovals[0]).toMatchObject({ serverId: "voxloom-group", tool: "share_file", level: "high" });
  expect(parked.mcpApprovals[0]!.argsSummary).toContain("report.txt");
  expect(parked.mcpApprovals[0]!.argsSummary).toContain("Release crew");
  const mid = await logOf(e, groupId);
  expect(mid.some(event => event.type === "turn.waiting")).toBe(true);
  expect(mid.filter(event => event.type === "message.posted" && ((event.body as { attachments?: unknown[] }).attachments?.length ?? 0) > 0)).toEqual([]);

  // 2. The owner approves through the ordinary run route: the reply carries the file, sniffed, and the blob is served.
  await e.client.approve(waiting.waiting![0]!.runId, parked.mcpApprovals[0]!.approvalId, { expectedRevision: parked.mcpApprovals[0]!.revision, decision: "approve" });
  await until(async () => (await logOf(e, groupId)).some(event => event.type === "turn.ended"), "the turn ended");
  const done = await logOf(e, groupId);
  const reply = done.filter(event => event.type === "message.posted").at(-1) as Extract<GroupEvent, { type: "message.posted" }>;
  expect(reply.author).toMatchObject({ kind: "agent", agentId: agent.agentId });
  expect(reply.body.text).toBe("share result: shared");
  expect(reply.body.attachments).toEqual([{ sha256: sha256(report), name: "report.txt", mediaType: "text/plain", size: report.length, kind: "file" }]);
  expect(done.at(-1)).toMatchObject({ type: "turn.ended", body: { outcome: "replied" } });
  const served = await e.client.getGroupBlob!(groupId, sha256(report));
  expect(new Uint8Array(served.bytes)).toEqual(new Uint8Array(report));

  // 3. A refusal: the Agent is told, the room sees nothing of the file, the staged bytes are gone.
  const second = new TextEncoder().encode("A second report the owner will not allow\n");
  writeFileSync(join(home, "second.txt"), second);
  await e.client.postGroupMessage!(groupId, { eventId: "evt-share-0002", text: "SHARE second.txt now" });
  const waiting2 = await until(async () => { const view = await e.client.getGroup!(groupId); return view.waiting?.length === 1 ? view : false; }, "the second turn waits");
  const parked2 = await approvalsOf(e, waiting2.waiting![0]!.runId);
  await e.client.approve(waiting2.waiting![0]!.runId, parked2.mcpApprovals[0]!.approvalId, { expectedRevision: parked2.mcpApprovals[0]!.revision, decision: "reject" });
  await until(async () => (await logOf(e, groupId)).filter(event => event.type === "turn.ended").length >= 2, "the second turn ended");
  const after = await logOf(e, groupId);
  const reply2 = after.filter(event => event.type === "message.posted").at(-1) as Extract<GroupEvent, { type: "message.posted" }>;
  expect(reply2.body.text).toBe("share result: declined");
  expect(reply2.body.attachments).toBeUndefined();
  expect((await e.client.headGroupBlob!(groupId, sha256(second))).state).toBe("absent");

  // 4. Nothing outside the Agent's directories, no link out, no empty file, no missing file: the Agent is told, the owner is never asked.
  const waitingBefore = (await e.client.getGroup!(groupId)).waiting!.length;
  for (const [n, [path, code]] of ([["../secret.txt", "self_share_source_denied"], ["link.txt", "self_share_source_denied"], [outside, "self_share_source_denied"], ["empty.txt", "self_share_not_found"], ["nope.txt", "self_share_not_found"]] as const).entries()) {
    const before = (await logOf(e, groupId)).filter(event => event.type === "turn.ended").length;
    await e.client.postGroupMessage!(groupId, { eventId: `evt-share-bad-${n}`, text: `SHARE ${path} please` });
    await until(async () => (await logOf(e, groupId)).filter(event => event.type === "turn.ended").length > before, `turn for ${path} ended`);
    const last = (await logOf(e, groupId)).filter(event => event.type === "message.posted").at(-1) as Extract<GroupEvent, { type: "message.posted" }>;
    expect(last.body.text).toBe(`share result: ${code}`);
    expect(last.body.attachments).toBeUndefined();
  }
  expect((await e.client.getGroup!(groupId)).waiting!.length).toBe(waitingBefore);
  expect(JSON.stringify(await logOf(e, groupId))).not.toContain("private file");
  void ({} as GroupView);
});
