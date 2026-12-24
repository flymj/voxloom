// One Agent on two computers, end to end: the real `up` with its real executor child, two real `voxloom computer-agent`
// processes with homes of their own, and a scripted model that calls the tools. Only ssh is left out: the agents run
// `voxloom computer-link` directly. Run alone (it spawns the executor): bun test tests/personal-up-computers-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { conversation, createAgentClient } from "../sdk/agent-client/src/index.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { makeShortTempDir } from "./support/temp.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const main = resolve(import.meta.dir, "../src/main.ts");

interface Message { role: string; content?: unknown }
/** Reads the current computer from what the host tells the model, runs one command there, then answers with its output. */
function modelThatWorksOnTheCurrentComputer(command: string) {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
    const body = await request.json() as { messages: Message[]; tools?: Array<{ function: { name: string } }>; stream?: boolean };
    const all = JSON.stringify(body.messages);
    seen.push(all);
    const checked = checkedDeliveryAnswer(body.messages, body.tools);
    const lastUser = body.messages.map(message => message.role).lastIndexOf("user");
    const results = body.messages.slice(lastUser + 1).filter(message => message.role === "tool").map(message => String(message.content));
    const target = /"targetId\\*":\\*"(pc-[a-z0-9]+)/u.exec(body.messages.filter(message => message.role === "system").map(message => String(message.content)).join("\n"))?.[1];
    const tool = body.tools?.find(item => /machines[._]+exec/u.test(item.function.name))?.function.name;
    const call = checked === null && results.length === 0 && target !== undefined && tool !== undefined;
    const text = checked ?? (results.length > 0 ? `RESULT ${results.join(" ")}` : `NO COMPUTER target=${String(target)} tool=${String(tool)}`);
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${seen.length}`, type: "function", function: { name: tool, arguments: JSON.stringify({ targetId: target, configVersion: 1, command }) } }] } : { role: "assistant", content: text };
    const finish = call ? "tool_calls" : "stop";
    if (body.stream === false) return Response.json({ id: "u", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: delta, finish_reason: finish }] });
    const chunk = (value: Record<string, unknown>, reason: string | null) => `data: ${JSON.stringify({ id: "u", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: value, finish_reason: reason }] })}\n\n`;
    return new Response(`${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

test("one conversation moves from one computer to another and works on each one's own files", async () => {
  const root = makeShortTempDir("vlupcc-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root);
  const model = modelThatWorksOnTheCurrentComputer("cat note.txt && echo touched > made-here.txt");
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: model.url, apiKey: "sk-live-UPSTREAM-KEY-up-e2e-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const stop = Promise.withResolvers<void>(), ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => stop.promise, out: () => {}, err: text => err.push(text), onReady: value => ready.resolve(value) });
  void finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  cleanups.push(async () => { stop.resolve(); await finished; });
  const report = await ready.promise;

  const computer = async (name: string, note: string) => {
    const home = join(root, `home-${name}`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "note.txt"), `${note}\n`);
    const child = Bun.spawn([process.execPath, main, "--data-dir", join(home, "data"), "computer-agent", "--name", name, "--exit-with-parent", "--", process.execPath, main, "--data-dir", root, "computer-link"],
      { env: { ...process.env, HOME: home, SHELL: "/bin/sh" }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    cleanups.push(async () => { child.stdin.end(); expect(await child.exited).toBe(0); });
    let said = "", id = "";
    for await (const chunk of child.stdout) {
      said += new TextDecoder().decode(chunk);
      const events = said.split("\n").filter(line => line.endsWith("}")).map(line => JSON.parse(line) as { event: string; id?: string });
      id = events.find(event => event.event === "starting")?.id ?? "";
      if (events.some(event => event.event === "connected")) break;
    }
    return { id, home };
  };
  const [laptop, studio] = await Promise.all([computer("laptop", "PINEAPPLE on the laptop"), computer("studio", "MANGO in the studio")]);

  const { token } = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token });
  expect((await client.computers!()).computers.map(({ id, name, connected }) => ({ id, name, connected }))).toEqual([{ id: laptop.id, name: "laptop", connected: true }, { id: studio.id, name: "studio", connected: true }]);
  const row = (await client.agents()).find(item => item.ownerAccountId === report.owner.accountId && item.callable.submitTask)!;
  const agent = { ownerAccountId: row.ownerAccountId, agentId: row.agentId };
  const chat = conversation(client, agent, "trip");
  const ask = async (input: string) => await (await chat.send(input)).text();

  await client.setConversationComputer!("trip", laptop.id);
  expect(await ask("What does my note say?")).toContain("PINEAPPLE on the laptop");
  await client.setConversationComputer!("trip", studio.id);
  expect(await ask("I moved. What does my note say here?")).toContain("MANGO in the studio");
  // The second turn still had the first: one history, whichever computer the person is on.
  expect(model.seen.some(request => request.includes("What does my note say here?") && request.includes("PINEAPPLE on the laptop"))).toBe(true);
  expect(readFileSync(join(laptop.home, "made-here.txt"), "utf8")).toBe("touched\n");
  expect(readFileSync(join(studio.home, "made-here.txt"), "utf8")).toBe("touched\n");

  // Another conversation named no computer: it is told of none.
  const other = conversation(client, agent, "elsewhere");
  expect(await (await other.send("What does my note say?")).text()).toContain("NO COMPUTER target=undefined");
  stop.resolve();
  expect((await finished).code).toBe(UP_EXIT.ok);
});
