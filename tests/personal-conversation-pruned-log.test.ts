import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient } from "../sdk/agent-client/src/index.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

setDefaultTimeout(60_000);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const USER_A = "11111111-1111-4111-8111-111111111111";
const MGMT_TOKEN = "vlu_mgmt_token";

function startService(root: string, registry: Registry, agentRow: ReturnType<Registry["createAgent"]>) {
  const paths = resolvePaths(root);
  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths,
      loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: {
        runtime: async () => ({
          run: async (input: { message: string }, hooks?: { onStarted?: (info: { runtimeRunId: string }) => Promise<void> }) => {
            await hooks?.onStarted?.({ runtimeRunId: `rt-${randomUUID()}` });
            return { runtimeRunId: "rt", runtimeSessionId: "s", status: "completed" as const, resultText: `Done: ${input.message}` };
          },
          runStatus: async () => "completed",
          cancelCodingTask: async () => undefined,
        }) as never,
      },
    },
  });
  const agentView = {
    ownerAccountId: USER_A,
    agentId: agentRow.agentId,
    revision: agentRow.revision,
    name: agentRow.displayName,
    access: agentRow.pzoneAccess,
    serviceProfile: agentRow.serviceProfile,
    kind: "local" as const,
    a2aCardUrl: null,
    a2aAuth: "none" as const,
    a2aPublished: false,
    readOnly: false,
    maxTaskRuntimeSeconds: null,
  };
  const agentApi = new AgentApiHttp({
    authenticate: (request) => (request.headers.get("authorization") === `Bearer ${MGMT_TOKEN}` ? { userId: USER_A, displayName: "Alice", preset: "management", operator: true } : null),
    service,
    context: () => ({ service, ownedAgents: () => [agentRow as never], agents: { list: () => [agentView], get: () => agentView } }),
    deliveryAdapters: () => [],
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => (await agentApi.handle(request)) ?? new Response(null, { status: 404 }),
  });
  return { service, origin: `http://127.0.0.1:${server.port}`, stop: async () => { server.stop(true); await service.close(); } };
}

test("a conversation whose newest run lost its event log accepts the next turn", async () => {
  const root = realpathSync(mkdtempSync(join("/tmp", "pruned-log-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, {
    schemaVersion: 1,
    revision: 1,
    channels: [],
    defaultModel: { providerId: "fixture", model: "model" },
    providers: [{ providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }],
  });
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agentRow = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const agentRef = { ownerAccountId: USER_A, agentId: agentRow.agentId };

  // A first process runs one turn of the conversation to its end.
  const first = startService(root, registry, agentRow);
  const sdk = createAgentClient({ origin: first.origin, token: MGMT_TOKEN });
  const started = await sdk.startRun({ agent: agentRef, input: "hello", conversation: "c1", idempotencyKey: randomUUID() });
  const taskId = started.taskId;
  let view = await sdk.getRun(taskId);
  for (let attempt = 0; attempt < 200 && !["completed", "failed", "cancelled"].includes(view.status); attempt += 1) {
    await Bun.sleep(25);
    view = await sdk.getRun(taskId);
  }
  expect(view.status).toBe("completed");
  await first.stop();

  // The event log of that run is pruned (the store keeps only the newest runs of an account), and a new process starts.
  rmSync(join(root, "run-events", USER_A, `${taskId}.jsonl`), { force: true });
  rmSync(join(root, "run-events", USER_A, `${taskId}.meta.json`), { force: true });

  const second = startService(root, registry, agentRow);
  cleanups.push(() => second.stop());
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${second.origin}/api/agent/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${MGMT_TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, any> | null };
  };

  // What is left of the finished run: this process never saw it and its outcome record is gone.
  expect((await api("GET", `/runs/${taskId}`)).body?.run?.status).toBe("unknown");

  // The conversation is not running anything, so the next turn must be admitted.
  const next = await api("POST", "/runs", { agent: agentRef, input: "second", conversation: "c1", idempotencyKey: randomUUID() });
  expect([next.status, next.body?.code ?? null]).toEqual([201, null]);
});
