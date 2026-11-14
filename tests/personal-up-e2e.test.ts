// `voxloom up` end to end (design 2026-11-14 section 5): the real up logic on a temp data directory with port 0, the
// real supervised executor child and the real LLM proxy; only the upstream model is scripted (a local HTTP server
// behind a shared provider in provisions.json). Run alone (it spawns the executor): bun test tests/personal-up-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { conversation, createAgentClient, run } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { readEndpointFile } from "../src/admin/endpoint-file.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { savedLogin } from "../src/cli/local-login.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(180_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function scriptedModel(answer?: (messages: unknown) => string) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: unknown[]; stream?: boolean };
      requests.push(JSON.stringify(body.messages));
      const text = checkedDeliveryAnswer(body.messages, body.tools) ?? answer?.(body.messages) ?? "Scripted answer: pong";
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
      return new Response([chunk({ role: "assistant", content: text }, null), chunk({}, "stop")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
function executorPids(root: string): number[] {
  const marker = join(root, "local-executor");
  return Bun.spawnSync(["pgrep", "-f", `agent-executor --data-dir ${marker}`]).stdout.toString().split("\n").filter(Boolean).map(Number);
}

test("up: owner, key, default Agent, a task run through the real supervised executor, clean shutdown", async () => {
  const root = mkdtempSync("/tmp/vlupe-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root); // the default bundle location for this data directory
  const model = scriptedModel();
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: model.url, apiKey: "sk-live-UPSTREAM-KEY-up-e2e-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });

  let stop!: () => void;
  const shutdown = new Promise<void>((resolve) => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const out: string[] = [], err: string[] = [];
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: (text) => out.push(text), err: (text) => err.push(text), onReady: (value) => ready.resolve(value) });
  finished.then((result) => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;

  // The one JSON line, and the discovery file, name the same live server.
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0]!)).toEqual(report);
  expect(report).toMatchObject({ event: "ready", pid: process.pid, executor: "connected", model: "ready", agent: "Assistant" });
  const endpoint = readEndpointFile(root);
  expect(endpoint?.origin).toBe(report.origin);
  expect(report.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  expect(existsSync(join(root, "up.lock"))).toBe(true);
  const children = executorPids(root);
  expect(children.length).toBeGreaterThan(0);

  // A second `up` on the same data directory is refused and names the running endpoint.
  const second = { out: [] as string[], err: [] as string[] };
  const refused = await runUp({ paths, port: 0, shutdown: () => new Promise<void>(() => {}), out: (t) => second.out.push(t), err: (t) => second.err.push(t) });
  expect(refused.code).toBe(UP_EXIT.alreadyRunning);
  expect(second.err.join("")).toContain(report.origin);
  expect(readEndpointFile(root)?.pid).toBe(process.pid);

  // `voxloom endpoint --with-token` works with no login step, and its key is the one the SDK uses.
  const printed = runEndpoint(["--json", "--with-token"], { paths, json: false });
  expect(printed.code).toBe(0);
  const view = JSON.parse(printed.stdout) as { origin: string; token: string; account: { accountId: string } };
  expect(view.account.accountId).toBe(report.owner.accountId);
  expect(savedLogin(paths, report.origin)?.token).toBe(view.token);

  // Registration is closed while it runs.
  const registration = await fetch(`${report.origin}/api/auth/v1/register`, { method: "POST", headers: { origin: report.origin, "content-type": "application/json" }, body: JSON.stringify({ username: "intruder", password: "Intruder-password-123" }) });
  expect(registration.status).toBe(403);
  expect((await registration.json() as { code: string }).code).toBe("registration_closed");

  // SDK: the default Agent is listed and one task completes through the supervised executor child.
  const client = createAgentClient({ origin: report.origin, token: view.token });
  const agents = await client.agents();
  const agent = agents.find((row) => row.ownerAccountId === report.owner.accountId && row.callable.submitTask);
  expect(agent).toBeDefined();
  const handle = await run(client, { agent: { ownerAccountId: agent!.ownerAccountId, agentId: agent!.agentId }, input: "ping" });
  expect(await handle.text()).toContain("Scripted answer: pong");
  expect(model.requests.length).toBeGreaterThan(0);

  // Shutdown: the executor child is gone, endpoint.json and the lock are removed, up returns 0.
  stop();
  expect((await finished).code).toBe(UP_EXIT.ok);
  expect(existsSync(join(root, "endpoint.json"))).toBe(false);
  expect(existsSync(join(root, "up.lock"))).toBe(false);
  for (const pid of children) expect(alive(pid)).toBe(false);
  expect(executorPids(root)).toEqual([]);
  expect(readFileSync(join(root, "control", "local-key.json"), "utf8")).toContain(report.owner.accountId);
});

test("conversations: a second turn sees the first through the real executor session, another conversation does not, and it survives an up restart", async () => {
  const root = mkdtempSync("/tmp/vlupc-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root);
  // The reply depends on what the model is sent: how many times the codeword is in the request.
  const model = scriptedModel(messages => `CODEWORD-COUNT=${(JSON.stringify(messages).match(/PINEAPPLE-7/gu) ?? []).length}`);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: model.url, apiKey: "sk-live-UPSTREAM-KEY-up-e2e-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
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
    const row = (await client.agents()).find((item) => item.ownerAccountId === report.owner.accountId && item.callable.submitTask)!;
    return { client, agent: { ownerAccountId: row.ownerAccountId, agentId: row.agentId }, stop: async () => { stop(); expect((await finished).code).toBe(UP_EXIT.ok); } };
  }
  const since = (from: number) => model.requests.slice(from);

  const first = await boot();
  const meta = await first.client.meta();
  expect(meta.api.agent.revision).toBeGreaterThanOrEqual(2);
  expect(meta.capabilities.conversations).toBe(true);
  const chat = conversation(first.client, first.agent, "C");
  const a = await chat.send("My codeword is PINEAPPLE-7. Just acknowledge it.");
  expect(await a.text()).toBe("CODEWORD-COUNT=1");
  expect(a.run.conversation).toBe("C");
  const afterA = model.requests.length;
  const b = await chat.send("What did I just tell you?");
  // Run 2 never typed the codeword: it can only be in the request through the session's history.
  expect(await b.text()).toBe("CODEWORD-COUNT=1");
  expect(b.run.conversation).toBe("C");
  const bRequests = since(afterA);
  expect(bRequests.some(body => body.includes("PINEAPPLE-7") && body.includes("What did I just tell you?"))).toBe(true);
  expect(bRequests.some(body => body.includes("CODEWORD-COUNT=1"))).toBe(true); // run 1's assistant answer is in the history too

  // Another conversation, and a run without one, start from nothing.
  const afterB = model.requests.length;
  const other = await conversation(first.client, first.agent, "D").send("What did I just tell you?");
  expect(await other.text()).toBe("CODEWORD-COUNT=0");
  const plain = await run(first.client, { agent: first.agent, input: "What did I just tell you?" });
  expect(await plain.text()).toBe("CODEWORD-COUNT=0");
  expect(since(afterB).some(body => body.includes("PINEAPPLE-7") || body.includes("CODEWORD-COUNT=1"))).toBe(false);
  expect(plain.run.conversation).toBeNull();

  // History and listing come from the task records, in order.
  expect((await chat.history()).map(turn => [turn.input, turn.run.taskId, turn.run.conversation])).toEqual([
    ["My codeword is PINEAPPLE-7. Just acknowledge it.", a.run.taskId, "C"], ["What did I just tell you?", b.run.taskId, "C"]]);
  const listed = await first.client.conversations();
  expect(listed.map(item => [item.id, item.runCount, item.busy])).toEqual([["D", 1, false], ["C", 2, false]]);
  expect(listed[1]!.title).toBe("My codeword is PINEAPPLE-7. Just acknowledge it.");
  await first.stop();

  // A restarted up (new process state, same data directory, new executor child) still continues C.
  const second = await boot();
  const afterRestart = model.requests.length;
  const c = await conversation(second.client, second.agent, "C").send("And once more: what did I tell you?");
  expect(await c.text()).toBe("CODEWORD-COUNT=1");
  expect(since(afterRestart).some(body => body.includes("PINEAPPLE-7") && body.includes("And once more"))).toBe(true);
  expect((await conversation(second.client, second.agent, "C").history()).map(turn => turn.run.taskId)).toEqual([a.run.taskId, b.run.taskId, c.run.taskId]);
  await second.stop();
});
