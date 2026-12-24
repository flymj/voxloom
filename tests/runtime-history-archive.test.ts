// Old Runs are packed by the embedded Runtime. What VoxLoom relies on: a conversation goes on afterwards, and the Runtime writes no
// lessons of its own, because VoxLoom keeps memory per account and Agent (experience: "none").
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureAdvanceModelGateway } from "../node_modules/@aerie/agent-core/src/rpc-server/run-advance.ts";
import { archiveColdRuns } from "../node_modules/@aerie/agent-core/src/rpc-server/history-archive.ts";
import { sessionStoreFor } from "../node_modules/@aerie/agent-core/src/rpc-server/sessions.ts";
import { searchRunHistory } from "../node_modules/@aerie/agent-core/src/persistence/run-history.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

test("a conversation whose old Runs were packed goes on, and the Runtime keeps no lessons", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-archive-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.env.AERIE_HOME; process.env.AERIE_HOME = join(root, "aerie-home");
  cleanups.push(() => { if (previous === undefined) delete process.env.AERIE_HOME; else process.env.AERIE_HOME = previous; });
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { stream?: boolean; messages: unknown };
    seen.push(JSON.stringify(body.messages));
    if (body.stream !== true) return Response.json({ id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] });
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    return new Response(`${chunk({ role: "assistant", content: "端口是 8080" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => { void server.stop(true); });
  const repo = join(root, "repo"); mkdirSync(repo);
  const paths = resolvePaths(join(root, "data")), registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  configureAdvanceModelGateway(null);
  const host = await RuntimeHost.start({ paths, sessionStore: registry });
  cleanups.push(() => host.close());
  await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "F", api_format: "openai", base_url: `http://127.0.0.1:${server.port}/v1`, api_key: "k" });
  await host.config("runtime.config.upsert_model", { model_id: "fixture:m", provider_id: "fixture", upstream_model: "m", label: "M", api_format: "openai", capabilities: ["text_generation", "streaming", "tool_use"] });
  const run = (correlationId: string, message: string) => host.run({ correlationId, sessionScopeId: "s", workspaceId: "w", instructionRevision: 1,
    requestedCapabilities: ["read"], instructions: ["Be brief"], modelId: "fixture:m", message, repositoryRoot: repo });
  expect((await run("one", "服务用哪个端口")).status).toBe("completed");

  const dataDir = paths.runtimeDataDir, artifacts = join(dataDir, "artifacts");
  const report = await archiveColdRuns({ store: sessionStoreFor(dataDir), dataDir, days: 7, now: () => Date.now() + 8 * 86_400_000, pauseMs: 0 });
  expect(report).toMatchObject({ archived: 1, failed: 0, ended: "done" });
  expect(readdirSync(artifacts).some(name => name.endsWith(".archive.json"))).toBe(true);
  expect(searchRunHistory(dataDir, "端口")).toMatchObject([{ request: "服务用哪个端口", answer: "端口是 8080" }]);

  seen.length = 0;
  expect((await run("two", "再说一遍")).status).toBe("completed");
  expect(seen.some(messages => messages.includes("端口是 8080"))).toBe(true);
  expect(existsSync(join(process.env.AERIE_HOME!, "experience"))).toBe(false);
}, 60_000);
