// V4: `voxloom up` with no model yet; the owner adds a provider through a Change (add_model_provider, secret field apiKey) and the RUNNING
// server resolves the platform default and runs the default Agent without a restart. Real up logic, supervised executor child and LLM
// proxy; only the upstream model is scripted. Run alone (it spawns the executor): bun test tests/personal-up-provider-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { makeShortTempDir } from "./support/temp.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, run, supportsChangeFields } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { modelReady, runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(240_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const CANARY = "sk-live-CANARY-add-provider-7f3a9c1e5b2d4a60";

function scriptedModel() {
  const requests: Array<{ authorization: string | null; messages: string }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: unknown; stream?: boolean };
      requests.push({ authorization: request.headers.get("authorization"), messages: JSON.stringify(body.messages) });
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "Scripted answer: pong" }, finish_reason: "stop" }] });
      return new Response([chunk({ role: "assistant", content: "Scripted answer: pong" }, null), chunk({}, "stop")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

test("no model at start; add_model_provider through a Change makes the running server resolve the default and run the default Agent", async () => {
  const root = makeShortTempDir("vlupp-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root);
  const model = scriptedModel();
  let stop!: () => void;
  const shutdown = new Promise<void>((resolve) => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: (text) => err.push(text), onReady: (value) => ready.resolve(value) });
  finished.then((result) => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  expect(report.model).toBe("missing");
  expect(report.agent).toBe("Assistant"); // created with the platform-default sentinel
  expect(modelReady(paths, report.owner.accountId)).toBe(false);

  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  expect(supportsChangeFields(await client.meta())).toBe(true);
  const agent = (await client.agents()).find(row => row.ownerAccountId === report.owner.accountId)!;
  expect(agent).toBeDefined();

  // The app builds its dialog from the server's own tool list, then creates the Change: always pending, the key is not an argument.
  const tool = (await client.listChangeTools!()).find(row => row.name === "add_model_provider")!;
  expect(tool).toMatchObject({ tier: "confirm", scope: "operator", fields: [{ name: "apiKey", secret: true }] });
  expect(Object.keys(tool.inputSchema.properties)).not.toContain("apiKey");
  const { change, result } = await client.createChange!({ tool: "add_model_provider", args: { providerId: "scripted", label: "Scripted", baseUrl: model.url, models: ["model"] } });
  expect(result).toBeUndefined();
  expect(change).toMatchObject({ state: "pending", tier: "confirm", fields: [{ name: "apiKey", secret: true }] });
  expect(modelReady(paths, report.owner.accountId)).toBe(false);
  const applied = await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest, fields: { apiKey: CANARY } });
  expect(applied.state).toBe("applied");
  expect(JSON.stringify(applied)).not.toContain(CANARY);

  // The provisions store holds the provider with the key where it always keeps it, and the default is the new model.
  const stored = readProvisionsRoot(root);
  expect(stored.providers.find(p => p.providerId === "scripted")).toMatchObject({ apiKey: CANARY, models: ["model"], sharedModels: ["model"] });
  expect(stored.defaultModel).toEqual({ providerId: "scripted", model: "model" });

  // Without restarting up: the tenant picks the provisions up on its own reconcile (<= a few seconds) and the default resolves.
  const started = Date.now();
  while (!modelReady(paths, report.owner.accountId) && Date.now() - started < 90_000) await Bun.sleep(250);
  console.log(`running up resolved the default model ${Date.now() - started} ms after the Change was applied`);
  expect(modelReady(paths, report.owner.accountId)).toBe(true);

  // The default Agent (created with the sentinel while no model existed) now answers, through the real executor and the LLM proxy.
  const handle = await run(client, { agent: { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }, input: "ping" });
  expect(await handle.text()).toContain("Scripted answer: pong");
  expect(model.requests.length).toBeGreaterThan(0);
  // The upstream key is used by the platform proxy toward the provider; it is nowhere in what the model was sent.
  expect(model.requests.every(request => !request.messages.includes(CANARY))).toBe(true);

  stop();
  expect((await finished).code).toBe(UP_EXIT.ok);
  expect(readFileSync(join(root, "control", "local-key.json"), "utf8")).not.toContain(CANARY);
});
