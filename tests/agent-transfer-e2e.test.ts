// A person's Agent goes from the voxloom on their computer to the one of their account, which is in use already: two real `up`s with
// their executors and a scripted model that is asked what it was sent. Run alone, not as root: bun test tests/agent-transfer-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { conversation, createAgentClient, type AgentBackend, type AgentRef } from "../sdk/agent-client/src/index.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { moveAgent } from "./helpers/agent-transfer.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Message = { role: string; content?: unknown };
const steps = [["write_file", { path: "report.md", content: "# 蓝鲸项目周报\n" }], ["agent_artifacts_publish", { kind: "file", name: "周报.md", path: "report.md", media_type: "text/markdown" }]] as const;
function nextTool(body: { messages: Message[]; tools?: Array<{ function: { name: string } }> }): { name: string; arguments: string } | null {
  const asked = body.messages.findLastIndex(message => message.role === "user" && JSON.stringify(message.content).includes("MAKE"));
  if (asked < 0 || body.messages.slice(asked + 1).some(message => message.role === "user")) return null;
  const step = steps[body.messages.slice(asked).filter(message => message.role === "tool").length];
  const name = step === undefined ? undefined : (body.tools ?? []).find(tool => tool.function.name.startsWith(step[0]))?.function.name;
  return step === undefined || name === undefined ? null : { name, arguments: JSON.stringify(step[1]) };
}
/** Answers NOTED; asked to MAKE a file, it writes one and publishes it first. */
function model() {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: Message[]; tools?: Array<{ function: { name: string } }>; stream?: boolean };
    if (body.tools !== undefined && body.tools.length > 0) seen.push(JSON.stringify(body.messages)); // turns, not the memory extractor
    const text = checkedDeliveryAnswer(body.messages, body.tools) ?? "NOTED";
    const id = "u", created = 1, name = "m";
    if (body.stream === false) return Response.json({ id, object: "chat.completion", created, model: name, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
    const tool = nextTool(body);
    const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: name, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    if (tool !== null) return new Response(`${chunk({ role: "assistant", tool_calls: [{ index: 0, id: crypto.randomUUID(), type: "function", function: tool }] }, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    return new Response(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

async function up(root: string, url: string): Promise<{ client: AgentBackend; agent: AgentRef }> {
  mkdirSync(root, { recursive: true });
  seedDefaultProviderSkills(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: url, apiKey: "sk-live-UPSTREAM-KEY-transfer-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/main.ts"), "--data-dir", root, "up", "--json", "--port", "0"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  cleanups.push(async () => { child.kill("SIGTERM"); await child.exited; });
  let said = "";
  for await (const chunk of child.stdout) { said += new TextDecoder().decode(chunk); if (said.includes('"event":"ready"')) break; }
  const line = said.split("\n").find(text => text.includes('"event":"ready"'));
  if (line === undefined) throw new Error(`up did not start: ${await new Response(child.stderr).text()}`);
  const { token } = JSON.parse(runEndpoint(["--json", "--with-token"], { paths: resolvePaths(root), json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: (JSON.parse(line) as { origin: string }).origin, token });
  const { ownerAccountId, agentId } = (await client.agents())[0]!;
  return { client, agent: { ownerAccountId, agentId } };
}
const ask = async (engine: { client: AgentBackend; agent: AgentRef }, id: string, text: string) => await (await conversation(engine.client, engine.agent, id).send(text)).text();

test("the Agent goes on in the account with everything that was said, and what it made", async () => {
  const base = makeShortTempDir("vltr-");
  cleanups.push(() => removeAccountTestRoot(base));
  const fake = model();
  const [here, there] = await Promise.all([up(join(base, "a"), fake.url), up(join(base, "b"), fake.url)]);
  const long = `agent.${here.agent.agentId}`;
  await ask(here, long, "The code for today is QX77.");
  await ask(here, long, "MAKE the weekly report");
  await ask(there, `agent.${there.agent.agentId}`, "Something of the account");

  expect((await moveAgent(here, there.client, 1)).sent).toBe(1);
  const moved = await moveAgent(here, there.client);
  expect([moved.sent, moved.agent.state, moved.agent.agent.name]).toEqual([1, "existing", "Assistant（书房的 Mac）"]);
  const taken = { client: there.client, agent: { ownerAccountId: moved.agent.agent.ownerAccountId, agentId: moved.agent.agent.agentId } };
  const history = (await there.client.conversationRuns(`agent.${taken.agent.agentId}`)).runs;
  expect(history.map(item => [item.input, item.run.status, item.run.result?.text])).toEqual([["The code for today is QX77.", "completed", "NOTED"], ["MAKE the weekly report", "completed", "NOTED"]]);
  const made = history[1]!.run.artifacts![0]!;
  expect(made).toMatchObject({ name: "周报.md", mediaType: "text/markdown" });
  expect(new TextDecoder().decode((await there.client.getRunArtifactContent!(history[1]!.run.taskId, made.revisionId)).bytes)).toBe("# 蓝鲸项目周报\n");

  await ask(taken, `agent.${taken.agent.agentId}`, "Which code was it? SECOND");
  expect(fake.seen.findLast(text => text.includes("SECOND"))).toContain("QX77");
  await ask(taken, `agent.${taken.agent.agentId}`, "And now? THIRD");
  const last = fake.seen.findLast(text => text.includes("THIRD") && text.includes("SECOND"))!;
  expect(last.split("QX77").length - 1).toBe(1); // still known, and told once
  expect((await there.client.conversationRuns(`agent.${there.agent.agentId}`)).runs).toHaveLength(1);
  expect((await here.client.conversationRuns(long)).runs).toHaveLength(2);
});
