import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLlmProxy, type LlmProxyHandle } from "../src/admin/llm-proxy.ts";
import { type AccountWorkerPool } from "../src/accounts/worker-manager.ts";
import { createVoxLoomPlugin, VoxLoomPluginError } from "../plugin/src/index.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { ChatWorkerPool } from "../src/chat/worker-pool.ts";
import { type ChatMessage, type PublishedAgent } from "../src/chat/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

test("anonymous visitor can use a root public Agent through an isolated chat worker", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-root-chat-")));
  const oldSandbox = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "0";
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  let runtime: RuntimeHost | undefined;
  let front: WorkbenchAdapter | undefined;
  let pool: ChatWorkerPool | undefined;
  let proxy: LlmProxyHandle | undefined;
  const requests: Request[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(request);
    const body = await request.json() as Record<string, unknown>;
    expect(body.tools ?? []).toEqual([]);
    return new Response(`data: ${JSON.stringify({ id: "root-chat", object: "chat.completion.chunk", created: 0,
      model: "chat", choices: [{ index: 0, delta: { role: "assistant", content: "Root public reply" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const publicAgent = registry.createAgent({ displayName: "Root Public", modelId: "fixture:chat", pzoneAccess: "public" });
    const privateAgent = registry.createAgent({ displayName: "Root Private", modelId: "fixture:chat", pzoneAccess: "off" });
    runtime = await RuntimeHost.start({ paths, sessionStore: registry });
    await runtime.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture",
      api_format: "openai", base_url: `${upstream.url.origin}/v1`, api_key: "" });
    await runtime.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture",
      upstream_model: "chat", label: "Chat", api_format: "openai", capabilities: ["text_generation"] });
    await runtime.close(); runtime = undefined;

    const accounts = registry.accounts();
    proxy = ensureLlmProxy(root);
    pool = new ChatWorkerPool({ paths, accounts });
    const accountWorkers: AccountWorkerPool = {
      ensure: async () => { throw new Error("Account worker should not be used"); },
      reconcile: async () => {}, close: async () => {},
    };
    front = new WorkbenchAdapter({ paths, registry, credentials, workspaces, accountWorkers, chatWorkers: pool,
      acceptInbound: async event => { const accepted = registry.acceptEvent(event); return { inboxId: accepted.inboxId, duplicate: !accepted.inserted }; },
      listen: { port: 0 } });
    await front.connect(ensureWorkbenchConnection(registry, credentials));
    const origin = new URL(front.openUrl()!).origin;
    const anonymousAgents = () => fetch(`${origin}/api/chat/v1/agents`);

    const listed = await anonymousAgents();
    expect(listed.status).toBe(200);
    const directory = await listed.json() as { agents: PublishedAgent[] };
    expect(directory.agents.map(agent => agent.agentId)).toEqual([publicAgent.agentId]);
    expect(directory.agents[0]!.ownerAccountId).not.toBe("");
    expect(directory.agents.some(agent => agent.agentId === privateAgent.agentId)).toBe(false);

    const client = createVoxLoomPlugin({ server: origin, credential: null }).client;
    expect((await client.agents()).map(agent => agent.agentId)).toEqual([publicAgent.agentId]);
    const room = await client.openDirect({ ownerAccountId: directory.agents[0]!.ownerAccountId, agentId: publicAgent.agentId });
    await client.send(room.id, "Hello root", "root-one");
    let history: ChatMessage[] = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      history = (await client.messages(room.id)).messages as ChatMessage[];
      if (history.some(message => message.body === "Root public reply" && message.state === "published")) break;
      await Bun.sleep(100);
    }
    expect(history.some(message => message.body === "Root public reply" && message.state === "published")).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get("authorization")).toBeNull();
    registry.updateAgent(publicAgent.agentId, publicAgent.revision, { pzoneAccess: "off" });
    const afterWithdrawal = await (await anonymousAgents()).json() as { agents: PublishedAgent[] };
    expect(afterWithdrawal.agents).toEqual([]);
    await expect(client.send(room.id, "after withdrawal", "root-two"))
      .rejects.toMatchObject({ status: 403 } satisfies Partial<VoxLoomPluginError>);
  } finally {
    await front?.stopListening();
    await pool?.close();
    await runtime?.close();
    await proxy?.stop();
    await upstream.stop(true);
    workspaces.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
    if (oldSandbox === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = oldSandbox;
  }
}, 30_000);
