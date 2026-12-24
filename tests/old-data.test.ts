// Data of versions people have installed must open in this one: every fixture is a data directory that was filled by that very version
// (fixtures/old-data/make.ts). Never regenerate one with a newer engine; add another. Run not as root: bun test tests/old-data.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createAgentClient, type AgentBackend } from "../sdk/agent-client/src/index.ts";
import { OLD_DATA, unpackOldData } from "./helpers/old-data.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const main = resolve(import.meta.dir, "../src/main.ts");
function model() {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!request.headers.get("authorization")?.includes("fixture-key-0123456789")) return new Response(null, { status: 401 });
    const body = await request.json() as { messages: unknown; tools?: unknown[]; stream?: boolean };
    if ((body.tools ?? []).length > 0) seen.push(JSON.stringify(body.messages)); // turns, not the memory extractor
    const answer = (key: string, message: object, reason: string | null) => ({ id: "u", created: 1, model: "m", object: body.stream === false ? "chat.completion" : "chat.completion.chunk", choices: [{ index: 0, [key]: message, finish_reason: reason }] });
    if (body.stream === false) return Response.json(answer("message", { role: "assistant", content: "NEW" }, "stop"));
    return new Response(`data: ${JSON.stringify(answer("delta", { role: "assistant", content: "NEW" }, null))}\n\ndata: ${JSON.stringify(answer("delta", {}, "stop"))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => server.stop(true));
  return { port: server.port!, seen };
}

const run = (root: string, ...args: string[]): Record<string, any> => {
  const done = Bun.spawnSync([process.execPath, main, "--data-dir", root, ...args, "--json"]);
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return JSON.parse(done.stdout.toString()) as Record<string, any>;
};

async function up(root: string): Promise<{ client: AgentBackend; events: string[]; stop(): Promise<void> }> {
  const child = Bun.spawn([process.execPath, main, "--data-dir", root, "up", "--json", "--port", "0"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stop = async () => { child.kill("SIGTERM"); await child.exited; };
  cleanups.push(stop);
  let said = "";
  for await (const chunk of child.stdout) { said += new TextDecoder().decode(chunk); if (said.includes('"event":"ready"')) break; }
  const events = said.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as { event: string; origin: string });
  const ready = events.find(event => event.event === "ready");
  if (ready === undefined) throw new Error(`up did not start: ${await new Response(child.stderr).text()}`);
  const { token } = run(root, "endpoint", "--with-token") as { token: string };
  return { client: createAgentClient({ origin: ready.origin, token }), events: events.map(event => event.event), stop };
}

const inputs = async (client: AgentBackend, agentId: string) => (await client.conversationRuns(`agent.${agentId}`)).runs.map(turn => [turn.input, turn.run.status]);

for (const file of readdirSync(OLD_DATA).filter(name => name.endsWith(".tar.gz"))) test(`${file} opens with everything in it, goes on, and can be put back`, async () => {
  const { port, seen } = model(), base = realpathSync(makeShortTempDir("vlod-")), root = join(base, "data");
  cleanups.push(() => { Bun.spawnSync(["chmod", "-R", "u+rwX", base]); rmSync(base, { recursive: true, force: true }); });
  unpackOldData(join(OLD_DATA, file), root, port);
  const first = await up(root), { client } = first;
  expect(first.events).toEqual(["backup", "ready"]);

  const agents = await client.agents(), blue = agents.find(agent => agent.name === "小蓝")!, assistant = agents.find(agent => agent.name === "Assistant")!;
  expect(agents).toHaveLength(2);
  const old = [["今天的暗号是蓝鲸七十七", "completed"], ["帮我记一下明天开会", "completed"]];
  expect(await inputs(client, blue.agentId)).toEqual(old);
  expect((await client.conversationRuns(`agent.${assistant.agentId}`)).runs[0]!.run.files).toMatchObject([{ name: "a.txt" }]);
  expect(await client.schedules!()).toMatchObject([{ agentId: blue.agentId, enabled: true, title: "每周一汇总" }]);
  expect(await client.listGroups!()).toMatchObject([{ name: "项目群", agentCount: 2 }]);
  expect(await client.listContacts!()).toMatchObject([{ state: "active" }]);
  expect((await client.providers!()).providers).toMatchObject([{ providerId: "fixture" }]);
  expect((await client.listMcpServers!()).servers).toMatchObject([{ serverId: "tools" }]);
  expect(JSON.stringify(run(root, "knowledge", "source", "list"))).toContain("团队知识库");

  const agent = { ownerAccountId: blue.ownerAccountId, agentId: blue.agentId };
  const { taskId } = await client.startRun({ agent, input: "暗号是什么？", conversation: `agent.${blue.agentId}` });
  while (!["completed", "failed"].includes((await client.getRun(taskId)).status)) await Bun.sleep(200);
  expect((await client.getRun(taskId)).status).toBe("completed");
  const prompt = seen.find(text => text.includes("暗号是什么"))!;
  expect(prompt).toContain("蓝鲸七十七"); // the conversation
  expect(prompt).toContain("用户喜欢简短的回答"); // the memory
  await first.stop();

  const { backups } = run(root, "backup", "list") as { backups: Array<{ id: string; from: unknown }> };
  expect(backups).toMatchObject([{ reason: "upgrade", from: null }]);
  run(root, "backup", "restore", backups[0]!.id);
  const again = await up(root);
  expect(again.events).toEqual(["ready"]);
  expect(await inputs(again.client, blue.agentId)).toEqual(old);
  await again.stop();
});
