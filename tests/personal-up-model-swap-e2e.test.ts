// A model added while `voxloom up` runs, then a run started IMMEDIATELY: the supervised executor reads its models only when it starts, so
// a run that reached the old executor was refused inside it (`model_id is not authorized`, task `executor_run_failed`) and, because the
// rejected run was never released from the link, the replacement never happened and every later run failed the same way.
//
// Real up logic on a temp data directory, the real supervised executor child and LLM proxy; only the upstream model is scripted. The adverse
// ordering is forced, not timed: the watcher period is ten minutes and the replacement is held at its last step (`beforeModelRestart`), so
// the runs below are admitted while the model is configured, listed and resolvable but the executor has not read it. Run alone (it spawns
// the executor): bun test tests/personal-up-model-swap-e2e.test.ts
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { makeShortTempDir } from "./support/temp.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, run, supportsModelExecutorState, type AccountEventMessage } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { modelReady, runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";

setDefaultTimeout(240_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const KEY = "sk-live-swap-race-7f3a9c1e5b2d4a60";

function scriptedModel() {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: unknown; stream?: boolean };
      requests.push(JSON.stringify(body.messages));
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "Scripted answer: pong" }, finish_reason: "stop" }] });
      return new Response([chunk({ role: "assistant", content: "Scripted answer: pong" }, null), chunk({}, "stop")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

test("a run started the moment a model is added waits for the executor to read it: it completes, none fails, the executor is replaced once", async () => {
  const root = makeShortTempDir("vlswap-");
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  seedDefaultProviderSkills(root);
  const model = scriptedModel();
  let stop!: () => void;
  const shutdown = new Promise<void>((resolve) => { stop = resolve; });
  const hold = Promise.withResolvers<void>();
  const restartReached = Promise.withResolvers<void>();
  let restarts = 0;
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const finished = runUp({
    paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: (text) => err.push(text), onReady: (value) => ready.resolve(value),
    modelWatchMs: 600_000, // the watcher never ticks here: only the nudge after the model write (or the run's own admission) can start the replacement
    beforeModelRestart: async () => { restarts += 1; restartReached.resolve(); await hold.promise; },
  });
  finished.then((result) => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  expect(report.model).toBe("missing");
  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  expect(supportsModelExecutorState(await client.meta())).toBe(true);
  const agent = (await client.agents()).find(row => row.ownerAccountId === report.owner.accountId)!;
  // No model yet: the executor has read the (empty) configuration that is current.
  expect(await client.modelsState!()).toEqual({ models: [], executorCurrent: true });

  const frames: AccountEventMessage[] = [];
  const controller = new AbortController();
  const reading = (async () => { try { for await (const frame of client.accountEvents!({ signal: controller.signal })) frames.push(frame); } catch { /* aborted */ } })();
  const until = async (predicate: () => boolean | Promise<boolean>, what: string, ms = 120_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) { if (Date.now() > deadline) throw new Error(`timed out: ${what}`); await Bun.sleep(50); }
  };
  await until(() => frames.some(frame => frame.type === "ready"), "ready frame");

  const { change } = await client.createChange!({ tool: "add_model_provider", args: { providerId: "scripted", label: "Scripted", baseUrl: model.url, models: ["model"] } });
  const applied = await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest, fields: { apiKey: KEY } });
  expect(applied.state).toBe("applied");
  // The model is configured and resolvable (the tenant picks the provisions up within a few seconds) ...
  await until(() => modelReady(paths, report.owner.accountId), "the default model resolves");
  // ... and the model write started the replacement at once: the watcher period is ten minutes, so nothing else could have.
  await restartReached.promise;
  const listed = await client.modelsState!();
  expect(listed.models.map(row => row.modelId).length).toBeGreaterThan(0);
  expect(listed.executorCurrent).toBe(false); // honest: listed, but the executor has not read it

  // Three runs while the executor is stale and its replacement is held: they are admitted, not sent to the old executor.
  // One Agent takes one write run at a time in its workspace (`workspace_busy`); that is not what is tested here, so each run has its own Agent.
  const created = async (name: string) => {
    const response = await fetch(`${report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${printed.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { idempotencyKey: randomUUID(), name } } }) });
    return JSON.parse(((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { agentId: string };
  };
  const others = await Promise.all(["Second", "Third", "Fourth", "Fifth"].map(created));
  const inputFor = (agentId: string) => ({ agent: { ownerAccountId: agent.ownerAccountId, agentId }, input: "ping" });
  const handles = await Promise.all([agent.agentId, others[0]!.agentId, others[1]!.agentId].map(agentId => run(client, inputFor(agentId))));
  await Bun.sleep(1_500);
  for (const handle of handles) {
    const view = await client.getRun(handle.run.taskId);
    expect(["completed", "failed", "cancelled"]).not.toContain(view.status);
  }
  expect(model.requests).toHaveLength(0);
  expect(restarts).toBe(1);
  // The stream says the models changed (the list and `executorCurrent: false`); what follows the release is the executor picking them up.
  await until(() => frames.some(frame => frame.type === "models.changed"), "models.changed for the new model");
  await Bun.sleep(700);
  const eventsBefore = frames.length;

  hold.resolve();
  const texts = await Promise.all(handles.map(handle => handle.text()));
  expect(texts.every(text => text.includes("Scripted answer: pong"))).toBe(true);
  // Runs after the swap, and a second wave: none fails (not `executor_run_failed`, not anything else).
  const more = await Promise.all([others[2]!.agentId, others[3]!.agentId].map(agentId => run(client, inputFor(agentId))));
  const moreTexts = await Promise.all(more.map(handle => handle.text()));
  expect(moreTexts.every(text => text.includes("Scripted answer: pong"))).toBe(true);
  for (const handle of [...handles, ...more]) {
    const view = await client.getRun(handle.run.taskId);
    expect(view.status).toBe("completed");
    const events: string[] = [];
    for await (const { event } of handle.events) events.push(JSON.stringify(event));
    expect(events.join("\n")).not.toContain("executor_run_failed");
  }
  // The executor was replaced exactly once, and the client can see that it has the model now.
  expect(restarts).toBe(1);
  expect(err.join("").match(/replacing the executor/gu)?.length).toBe(1);
  await until(async () => (await client.modelsState!()).executorCurrent === true, "executorCurrent turns true");
  await until(() => frames.slice(eventsBefore).some(frame => frame.type === "models.changed"), "models.changed after the executor picked the models up");

  controller.abort(); await reading;
  stop();
  expect((await finished).code).toBe(UP_EXIT.ok);
});
