// A server moves to another path, as it would to another computer: the real `up` with its executor on both sides and a
// scripted model that answers with what it was sent. Run alone (it spawns the executor): bun test tests/migrate-e2e.test.ts
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { conversation, createAgentClient } from "../sdk/agent-client/src/index.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const main = resolve(import.meta.dir, "../src/main.ts");

function model() {
  const seen: string[] = [];
  const remembered = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
    const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function: { name: string } }>; stream?: boolean };
    const extraction = String(body.messages[0]?.content).startsWith("你是记忆整理器"), fruit = JSON.stringify(body.messages).includes("My favourite fruit is PINEAPPLE");
    if (extraction && fruit) setTimeout(remembered.resolve, 1_000); // after the answer was stored
    if (!extraction) seen.push(JSON.stringify(body.messages));
    const text = extraction ? JSON.stringify({ facts: fruit ? [{ type: "preference", statement: "用户最喜欢的水果是 PINEAPPLE。", subject: "水果", confidence: 0.9, evidence: "My favourite fruit is PINEAPPLE" }] : [] })
      : checkedDeliveryAnswer(body.messages, body.tools) ?? "NOTED";
    if (body.stream === false) return Response.json({ id: "u", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
    const chunk = (delta: Record<string, unknown>, reason: string | null) => `data: ${JSON.stringify({ id: "u", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    return new Response(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen, remembered: remembered.promise };
}

async function up(root: string) {
  const child = Bun.spawn([process.execPath, main, "--data-dir", root, "up", "--json", "--port", "0"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const stop = async () => { child.kill("SIGTERM"); expect(await child.exited).toBe(0); };
  cleanups.push(async () => { child.kill("SIGTERM"); await child.exited; });
  let said = "";
  for await (const chunk of child.stdout) { said += new TextDecoder().decode(chunk); if (said.includes('"event":"ready"')) break; }
  const line = said.split("\n").find(text => text.includes('"event":"ready"'));
  if (line === undefined) throw new Error(`up did not start: ${await new Response(child.stderr).text()}`);
  const ready = JSON.parse(line) as { origin: string; owner: { accountId: string } };
  const { token } = JSON.parse(runEndpoint(["--json", "--with-token"], { paths: resolvePaths(root), json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: ready.origin, token });
  const row = (await client.agents()).find(item => item.ownerAccountId === ready.owner.accountId && item.callable.submitTask)!;
  const chat = conversation(client, { ownerAccountId: row.ownerAccountId, agentId: row.agentId }, "trip");
  return { stop, agentId: row.agentId, accountId: ready.owner.accountId, ask: async (text: string) => await (await chat.send(text)).text() };
}

const cli = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, main, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
};

test("the same Agent goes on with the same conversation on the new server, and again after a second move", async () => {
  const base = makeShortTempDir("vlmig-");
  cleanups.push(() => removeAccountTestRoot(base));
  const a = join(base, "a", "data"), b = join(base, "other user", "data"), c = join(base, "c");
  mkdirSync(a, { recursive: true });
  seedDefaultProviderSkills(a);
  const fake = model();
  writeProvisionsRoot(a, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: fake.url, apiKey: "sk-live-UPSTREAM-KEY-migrate-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const first = await up(a);
  await first.ask("My favourite fruit is PINEAPPLE. The code for today is QX77.");
  await fake.remembered;
  const workspace = (new Database(join(a, "local-executor/workspace-bindings.sqlite"), { readonly: true }).query("SELECT physical_path AS path FROM workspace_bindings").get() as { path: string }).path;
  writeFileSync(join(workspace, "kept.txt"), "made by the Agent\n");

  // The old server still runs: refused, then stopped on request.
  const server = (root: string) => `'${process.execPath}' '${main}' --data-dir '${root}'`;
  const refused = await cli("--data-dir", a, "migrate", "copy", "--to", server(b));
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("--stop-server");
  const moved = await cli("--data-dir", a, "migrate", "copy", "--to", server(b), "--stop-server", "--json");
  expect(moved.stderr).not.toContain("voxloom migrate:");
  expect(JSON.parse(moved.stdout)).toMatchObject({ event: "installed", memories: 1, missingFolders: [] });
  expect((await cli("--data-dir", a, "up", "--json")).code).toBe(8);

  const second = await up(b);
  expect({ agentId: second.agentId, accountId: second.accountId }).toEqual({ agentId: first.agentId, accountId: first.accountId });
  await second.ask("Which code was it? SECOND");
  const request = fake.seen.findLast(text => text.includes("Which code was it? SECOND"))!;
  expect(request).toContain("QX77"); // said in the conversation only, never remembered
  expect(readFileSync(join(workspace.replace(a, b), "kept.txt"), "utf8")).toBe("made by the Agent\n");
  await second.stop();

  // On to a third place, pulled from there this time. What was added on the second one comes along.
  expect((await cli("--data-dir", c, "migrate", "copy", "--from", server(b), "--json")).code).toBe(0);
  const third = await up(c);
  await third.ask("And now? THIRD");
  const last = fake.seen.findLast(text => text.includes("And now? THIRD"))!;
  expect(last).toContain("QX77"); // said in the conversation only, never remembered
  expect(last).toContain("Which code was it? SECOND");
  await third.stop();
});
