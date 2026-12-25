// Moving one person's Agents with their conversations to their other VoxLoom (`/transfer…`): two real servers, only the model scripted.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { renderTransferBriefing, transferableEvents, transferredConversationId, RUN_TRANSFER_LIMITS } from "../src/accounts/personal-tools/run-transfer.ts";
import { freeName } from "../src/agents/bundle/service.ts";
import { createAgentClient, supportsTransfer, supportsTransferLinks, type AgentBackend, type AgentRef, type StartRunInput, type TransferRun } from "../sdk/agent-client/src/index.ts";
import { moveAgent } from "./helpers/agent-transfer.ts";
import { TERMINAL, gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(120_000);
afterEach(async () => { await Promise.all([runFixtureCleanups(), ...others.splice(0).map(stop => stop())]); });

type Engine = { origin: string; token: string; agent: AgentRef };
type Server = Awaited<ReturnType<typeof setup>>;
const client = (engine: Pick<Engine, "origin" | "token">): AgentBackend => createAgentClient(engine);

/** The engine that is left, in a process of its own, and the one that is moved to, here (its model input can be read). */
async function pair(): Promise<[Engine, Engine & Server]> {
  const [from, server] = await Promise.all([otherEngine(), setup()]);
  return [from, { ...server, origin: server.parent.origin }];
}
const others: Array<() => Promise<unknown>> = [];
async function otherEngine(): Promise<Engine> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "helpers/agent-api-server.ts")], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  others.push(async () => { child.stdin.end(); await child.exited; });
  let text = "";
  for await (const chunk of child.stdout) {
    text += new TextDecoder().decode(chunk);
    const line = text.split("\n").slice(0, -1).find(item => item.startsWith("{"));
    if (line !== undefined) return JSON.parse(line) as Engine;
  }
  throw new Error(`the other engine did not start: ${text}`);
}

async function say(engine: Engine, conversation: string, input: string, files?: StartRunInput["files"]) {
  const backend = client(engine);
  let run = await backend.startRun({ agent: { ownerAccountId: engine.agent.ownerAccountId, agentId: engine.agent.agentId }, input, conversation, ...(files === undefined ? {} : { files }) });
  for (let i = 0; i < 400 && !TERMINAL.includes(run.status); i += 1) { await Bun.sleep(25); run = await backend.getRun(run.taskId); }
  expect(run.status).toBe("completed");
  return run;
}
const remember = async (engine: Engine, text: string, scope: "agent" | "person" = "agent") => { await client(engine).rememberPersonalMemory!(engine.agent, { text, scope }); };

/** The owner's own tools, as a settings page uses them. */
async function tool(engine: Engine, name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const response = await fetch(`${engine.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${engine.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const body = await response.json() as { result?: { isError?: boolean; content: Array<{ text: string }> } };
  if (body.result === undefined || body.result.isError === true) throw new Error(JSON.stringify(body));
  return JSON.parse(body.result.content[0]!.text);
}
const definition = async (engine: Engine, agentId: string): Promise<{ revision: number; instructions: string }> => {
  const found = await tool(engine, "get_agent", { ref: `${engine.agent.ownerAccountId}/${agentId}` });
  return { revision: found.revision, instructions: found.definition.instructions };
};
const rewrite = async (engine: Engine, agentId: string, instructions: string) => await tool(engine, "update_agent", { ref: `${engine.agent.ownerAccountId}/${agentId}`, expectedRevision: (await definition(engine, agentId)).revision, instructions });

const move = (from: Engine, to: Engine, stopAfter?: number) => moveAgent({ client: client(from), agent: from.agent }, client(to), stopAfter);
const turns = (history: Awaited<ReturnType<AgentBackend["conversationRuns"]>>) => history.runs.map(({ input, run }) => [input, run.status, run.result?.text, run.createdAt, run.files ?? []]);
const occurrences = (text: string, part: string): number => text.split(part).length - 1;

test("conversations arrive with their times, answers and files; a repeat adds only what is new; the next turn knows what came before", async () => {
  const [from, to] = await pair();
  const here = client(from), there = client(to);
  expect(supportsTransfer(await there.meta())).toBe(true);
  const long = `agent.${from.agent.agentId}`;
  await say(from, long, "我叫小李，在做蓝鲸项目");
  await say(from, long, "STREAM 第二句");
  await say(from, "topic.0011223344556677", "看看这个文件", [{ name: "说明.txt", contentBase64: Buffer.from("附件内容").toString("base64"), mediaType: "text/plain" }]);
  await remember(from, "我们用 pnpm 而不是 npm");
  await remember(from, "请叫我小李", "person");
  // The account already has something of its own.
  await say(to, `agent.${to.agent.agentId}`, "账号里原来的对话");
  const before = { runs: turns(await here.conversationRuns(long)), agents: await here.agents(), native: turns(await there.conversationRuns(`agent.${to.agent.agentId}`)) };

  // Interrupted after one turn, then done again.
  expect((await move(from, to, 1)).sent).toBe(1);
  const moved = await move(from, to);
  expect(moved).toMatchObject({ sent: 2, agent: { state: "existing" } });
  const agentId = moved.agent.agent.agentId;
  const mine = { ...to, agent: moved.agent.agent };
  const agents = await there.agents();
  expect(agents.map(agent => agent.name).sort()).toEqual(["接口助手", "接口助手（书房的 Mac）"]);
  expect(agents.find(agent => agent.agentId === agentId)!.name).toBe("接口助手（书房的 Mac）");

  const history = await there.conversationRuns(`agent.${agentId}`);
  expect(turns(history)).toEqual(before.runs);
  expect(history.runs.map(({ run }) => run.result?.text)).toEqual(["Done.", "Hello world."]);
  const topic = (await there.conversations()).find(item => item.id.startsWith("topic."))!;
  expect(topic).toMatchObject({ busy: false, agent: { ownerAccountId: to.agent.ownerAccountId, agentId } });
  expect((await there.conversationRuns(topic.id)).runs[0]!.run.files).toEqual([{ name: "说明.txt", mediaType: "text/plain", sizeBytes: 12 }]);
  // Both sides are otherwise as they were.
  expect(turns(await here.conversationRuns(long))).toEqual(before.runs);
  expect(await here.agents()).toEqual(before.agents);
  expect(turns(await there.conversationRuns(`agent.${to.agent.agentId}`))).toEqual(before.native);
  const memories = await there.listPersonalMemories!({ ownerAccountId: to.agent.ownerAccountId, agentId });
  expect(JSON.stringify(memories)).toContain("pnpm");

  // Going on: the first new turn carries the history once, and only it; the stored input stays what the person wrote.
  gatewayTexts.length = 0;
  await say(mine, `agent.${agentId}`, "我叫什么？");
  const first = gatewayTexts.find(text => text.includes("我叫什么"))!;
  expect(first).toContain("我叫小李，在做蓝鲸项目");
  expect(first).toContain("Hello world.");
  gatewayTexts.length = 0;
  await say(mine, `agent.${agentId}`, "再说一次");
  const second = gatewayTexts.find(text => text.includes("再说一次"))!;
  expect(occurrences(second, "并入的对话记录")).toBe(1); // it is in the session now, not added again
  expect((await there.conversationRuns(`agent.${agentId}`)).runs.map(item => item.input)).toEqual(["我叫小李，在做蓝鲸项目", "STREAM 第二句", "我叫什么？", "再说一次"]);

  // Something new here: a repeat brings just that, and the next turn there reads just that.
  await say(from, long, "本地又说了一句");
  expect((await move(from, to)).sent).toBe(1);
  expect((await move(from, to)).sent).toBe(0);
  gatewayTexts.length = 0;
  await say(mine, `agent.${agentId}`, "继续");
  expect(occurrences(gatewayTexts.find(text => text.includes("继续"))!, "本地又说了一句")).toBe(1);
  expect((await there.agents()).length).toBe(2);
});

test("an attempt that stopped halfway is made again without a second Agent; what the person deleted afterwards comes back as a new one", async () => {
  const [from, to] = await pair();
  await remember(from, "我们用 pnpm 而不是 npm");
  const first = (await move(from, to)).agent;
  expect(first).toMatchObject({ state: "created", memory: { state: "imported", created: 1, active: 1 } });
  const db = new Database(join(to.paths.root, "control", "personal-tools.sqlite"));
  try { db.exec("PRAGMA busy_timeout=5000"); db.exec("UPDATE transfer_agents SET state='creating'"); } finally { db.close(); }
  const second = (await move(from, to)).agent;
  expect(second.state).toBe("created");
  expect(second.agent.agentId).not.toBe(first.agent.agentId);
  expect((await client(to).agents()).map(agent => agent.agentId).sort()).toEqual([to.agent.agentId, second.agent.agentId].sort());
  // A memory that the person removed there does not return with the next transfer.
  const target = { ownerAccountId: to.agent.ownerAccountId, agentId: second.agent.agentId };
  const [entry] = (await client(to).listPersonalMemories!(target)).agent;
  await client(to).forgetPersonalMemory!(target, entry!.candidateId);
  expect((await move(from, to)).agent).toMatchObject({ state: "existing", memory: { created: 0, alreadyPresent: 1, refused: [] } });
  expect(JSON.stringify(await client(to).listPersonalMemories!(target))).not.toContain("pnpm");
});

test("two engines that keep copies of one Agent: what is added at either end arrives in the same conversation of the other, and nothing comes back twice", async () => {
  const [laptop, account] = await pair();
  const there = client(account), here = client(laptop);
  expect(supportsTransferLinks(await there.meta())).toBe(true);
  const native = account.agent, long = `agent.${native.agentId}`;
  await say(account, long, "账号里的第一句");
  await say(account, "topic.0011223344556677", "账号里的话题");
  await remember(account, "我们用 pnpm 而不是 npm");

  // The laptop keeps a copy, and the account learns that the copy is its own Agent.
  const copy = (await move(account, laptop)).agent.agent;
  const back = { accountId: laptop.agent.ownerAccountId, agentId: copy.agentId };
  expect(await there.linkTransfer!(back, native.agentId)).toEqual({ account: back.accountId, agent: copy.agentId, to: native.agentId, linked: true });
  expect(await there.transferLinks!()).toEqual([{ account: back.accountId, agent: copy.agentId, to: native.agentId, linked: true }]);
  expect(await here.transferLinks!()).toEqual([{ account: native.ownerAccountId, agent: native.agentId, to: copy.agentId, linked: false }]);

  // The account is out of reach: the person goes on with the copy, in both conversations.
  const mirror = { ...laptop, agent: copy as unknown as AgentRef };
  const topicHere = (await here.conversations()).find(item => item.id.startsWith("topic."))!.id;
  await say(mirror, `agent.${copy.agentId}`, "断线时说的");
  await say(mirror, topicHere, "断线时的话题");
  await remember(mirror, "周五发布");
  // Meanwhile a memory was deleted in the account; the copy still has it.
  const [entry] = (await there.listPersonalMemories!(native)).agent;
  await there.forgetPersonalMemory!(native, entry!.candidateId);

  expect(await move(mirror, account)).toMatchObject({ sent: 2, agent: { state: "existing", agent: { agentId: native.agentId } } });
  expect((await there.agents()).length).toBe(1);
  expect((await there.conversationRuns(long)).runs.map(run => run.input)).toEqual(["账号里的第一句", "断线时说的"]);
  expect((await there.conversationRuns("topic.0011223344556677")).runs.map(run => run.input)).toEqual(["账号里的话题", "断线时的话题"]);
  expect((await there.conversations()).length).toBe(2);
  const memories = JSON.stringify((await there.listPersonalMemories!(native)).agent);
  expect(memories).toContain("周五发布");
  expect(memories).not.toContain("pnpm");
  gatewayTexts.length = 0;
  await say(account, long, "接着说");
  expect(gatewayTexts.find(text => text.includes("接着说"))).toContain("断线时说的");
  expect((await move(account, laptop)).sent).toBe(1);
  expect((await move(mirror, account)).sent).toBe(0);
  expect((await here.conversationRuns(`agent.${copy.agentId}`)).runs.map(run => run.input)).toEqual(["账号里的第一句", "断线时说的", "接着说"]);

  await expect(there.linkTransfer!(back, "missing")).rejects.toMatchObject({ code: "not_found" });
  await expect(there.linkTransfer!({ accountId: native.ownerAccountId, agentId: "x" }, native.agentId)).rejects.toMatchObject({ code: "invalid_request" });
});

test("an Agent that was merged into the account gets the account's turns itself, not as a copy of the copy", async () => {
  const [laptop, account] = await pair();
  const here = client(laptop), there = client(account);
  await say(laptop, "topic.0011223344556677", "本机的话题");
  const moved = (await move(laptop, account)).agent.agent;
  const topicThere = (await there.conversations())[0]!.id;
  await say({ ...account, agent: moved as unknown as AgentRef }, topicThere, "在账号里接着说");
  await here.linkTransfer!({ accountId: moved.ownerAccountId, agentId: moved.agentId }, laptop.agent.agentId);
  expect((await move({ ...account, agent: moved as unknown as AgentRef }, laptop)).sent).toBe(1);
  expect((await here.agents()).length).toBe(1);
  expect((await here.conversationRuns("topic.0011223344556677")).runs.map(run => run.input)).toEqual(["本机的话题", "在账号里接着说"]);
});

test("a copy follows its Agent's definition until somebody changes the copy", async () => {
  const [laptop, account] = await pair();
  const here = client(laptop), there = client(account), from = { accountId: account.agent.ownerAccountId, agentId: account.agent.agentId, computer: "x" };
  const send = async (update: boolean) => await here.transferAgent!((await there.exportBundle!(account.agent, { memory: "none", knowledge: "describe" })).bytes, from, { update });
  const copy = (await send(true)).agent;
  expect((await send(true)).state).toBe("existing");
  await rewrite(account, account.agent.agentId, "只用中文回答");
  expect((await send(false)).state).toBe("existing");
  expect(await send(true)).toMatchObject({ state: "updated", agent: { agentId: copy.agentId, name: copy.name } });
  expect((await definition(laptop, copy.agentId)).instructions).toBe("只用中文回答");
  expect((await send(true)).state).toBe("existing");
  await rewrite(laptop, copy.agentId, "本机改过的");
  await rewrite(account, account.agent.agentId, "只用英文回答");
  expect((await send(true)).state).toBe("existing");
  expect((await definition(laptop, copy.agentId)).instructions).toBe("本机改过的");
});

test("who may do it, and what is refused", async () => {
  const [from, to] = await pair();
  await say(from, `agent.${from.agent.agentId}`, "你好");
  const source = { accountId: from.agent.ownerAccountId, agentId: from.agent.agentId };
  const usage = (await (await to.cookieCall(to.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string }).token;
  for (const [method, path] of [["POST", "/transfer/agents"], ["GET", `/transfer/agents/${to.agent.agentId}/runs`], ["POST", "/transfer/runs"], ["POST", "/transfer/runs/missing"], ["GET", "/transfer/links"], ["POST", "/transfer/links"]] as const) {
    expect((await to.api(usage, method, path, method === "POST" ? {} : undefined)).body.code).toBe("scope_required");
    expect((await to.api(null, method, path, method === "POST" ? {} : undefined)).status).toBe(401);
  }
  const page = await client(from).transferRuns!(from.agent.agentId);
  const run = page.runs[0]!;
  const send = (value: unknown, extra: Record<string, unknown> = {}) => to.api(to.token, "POST", "/transfer/runs", { account: source.accountId, agent: source.agentId, run: value, files: [], artifacts: [], ...extra });
  expect((await send(run)).body.code).toBe("not_found"); // its Agent is not here yet
  const file = await client(from).exportBundle!(from.agent, {});
  await expect(client(to).transferAgent!(file.bytes, { accountId: to.agent.ownerAccountId, agentId: from.agent.agentId, computer: "x" })).rejects.toMatchObject({ code: "invalid_request" });
  const moved = await client(to).transferAgent!(file.bytes, { ...source, computer: "x" });
  expect((await send({ ...run, status: "running" })).body.code).toBe("invalid_request");
  expect((await send({ ...run, conversationId: "../x" })).body.code).toBe("invalid_request");
  expect((await send({ ...run, extra: 1 })).body.code).toBe("invalid_request");
  const upload = await client(to).uploadFile!({ name: "a", mediaType: "text/plain", bytes: Buffer.from("other") });
  const listed = { ...run, files: [{ filename: "a.txt", mime: "text/plain", sizeBytes: 5, sha256: createHash("sha256").update("right").digest("hex") }] };
  expect((await send(listed)).body.code).toBe("invalid_request");
  expect((await send(listed, { files: [upload.uploadId] })).body.code).toBe("invalid_request"); // not the listed bytes
  expect((await client(to).conversations()).length).toBe(0); // and nothing of it stayed
  // Another account sees neither the runs nor their files.
  await say(to, "mine", "只有我能看");
  const own = (await client(to).transferRuns!(to.agent.agentId)).runs[0]!;
  const bob = await to.mcpToken(to.bob);
  expect((await to.api(bob, "GET", `/transfer/agents/${to.agent.agentId}/runs`)).body.runs).toEqual([]);
  expect((await to.api(bob, "GET", `/transfer/runs/${own.runId}/files/0`)).status).toBe(404);
  // A run whose answer was gone at the source can be read, and does not block its conversation.
  const old: TransferRun = { ...run, runId: "gone", status: "unknown", events: [] };
  const taken = await client(to).transferRun!(source, old, { files: [], artifacts: [] });
  expect((await client(to).conversationRuns(taken.conversationId)).runs[0]!.run).toMatchObject({ status: "unknown", result: null });
  await say({ ...to, agent: moved.agent }, taken.conversationId, "还在吗");
});

test("the transcript keeps the newest turns within its room, and names what is missing", () => {
  const turn = (n: number) => ({ at: n * 60_000, user: `问题${n}`, added: [], replies: [], answer: `回答${n}`.repeat(400), status: "completed", files: [] });
  const text = renderTransferBriefing(Array.from({ length: 100 }, (_, n) => turn(n)), 10_000)!;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_000);
  expect(text).toContain("问题99");
  expect(text).not.toContain("问题1\n");
  expect(text).toContain("更早的内容太长");
  expect(renderTransferBriefing([turn(1)], 100)).toBeNull();
  expect(renderTransferBriefing([], 10_000)).toBeNull();
});

test("ids and names", () => {
  const source = { accountId: "a", agentId: "old" };
  expect(transferredConversationId(source, "new", "agent.old")).toBe("agent.new");
  expect(transferredConversationId(source, "new", "topic.abc")).toMatch(/^topic\.[0-9a-f]{16}$/u);
  expect(transferredConversationId(source, "new", "whatever")).toMatch(/^moved\.[0-9a-f]{24}$/u);
  expect(freeName("助手", "Mac", new Set())).toBe("助手");
  expect(freeName("助手", "Mac", new Set(["助手", "助手（Mac）"]))).toBe("助手（Mac 2）");
  expect([...freeName("长".repeat(120), "Mac", new Set(["长".repeat(120)]))].length).toBeLessThanOrEqual(120);
  const events = transferableEvents([{ at: 1, event: { kind: "stage", code: "tool_batch" } }, ...Array.from({ length: 500 }, (_, n) => ({ at: n, event: { kind: "body.commit" as const, outputId: `p${n}`, text: "x", purpose: "progress" as const } })),
    { at: 9, event: { kind: "body.commit", outputId: "a", text: "y".repeat(RUN_TRANSFER_LIMITS.text + 1) } }, { at: 10, event: { kind: "terminal", code: "completed" } }]);
  expect(events.length).toBe(RUN_TRANSFER_LIMITS.events);
  expect(events.at(-1)!.event.kind).toBe("terminal");
});
