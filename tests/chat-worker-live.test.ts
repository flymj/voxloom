import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { ensureLlmProxy } from "../src/admin/llm-proxy.ts";
import { ChatWorkerClient } from "../src/chat/worker-client.ts";
import { ChatWorkerPool } from "../src/chat/worker-pool.ts";
import { agentActorId, type ChatActor, type ChatMessage, type ChatRun, type WorkerChatOutput } from "../src/chat/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const sandboxTest = process.platform === "darwin" || process.platform === "linux" ? test : test.skip;

sandboxTest("real sandboxed chat workers project model configuration and isolate room context", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-chat-live-"));
  const paths = resolvePaths(root, {}), db = new Database(":memory:");
  db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db), ownerAccountId = crypto.randomUUID();
  db.query("INSERT INTO app_users VALUES(?,?,?,'unused',1,0)").run(ownerAccountId, "fixture-owner", "Fixture Owner");
  const layout = prepareAccountTenant(paths, ownerAccountId), source = Registry.open(layout.paths.registryDb);
  const agent = source.createAgent({ displayName: "Fixture", modelId: "fixture:chat", pzoneAccess: "public",
    instructions: "Answer from this room only." });
  const requests: Record<string, unknown>[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json() as Record<string, unknown>);
    const content = `Fixture response ${requests.length}`;
    return new Response(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0,
      model: "chat", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } });
  } });
  const previousSandbox = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "1";
  let host: RuntimeHost | undefined;
  const pool = new ChatWorkerPool({ paths, accounts }), client = new ChatWorkerClient(pool);
  const author = { id: `human:${crypto.randomUUID()}`, kind: "human" as const, handle: "visitor", displayName: "Visitor" };
  const run = (roomId: string, body: string): ChatRun => ({
    runId: crypto.randomUUID(), messageId: crypto.randomUUID(), roomId, body,
    ownerAccountId, agentId: agent.agentId, agentRevision: agent.revision, author,
    createdAt: Date.now(), status: "queued", cursor: 0,
  });
  const execute = async (input: ChatRun): Promise<WorkerChatOutput[]> => {
    await client.dispatch(input);
    const outputs: WorkerChatOutput[] = [], deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const page = await client.poll(input);
      for (const event of page.events) { outputs.push(event.output); input.cursor = event.sequence; }
      if (page.complete) return outputs;
      await Bun.sleep(25);
    }
    throw new Error("Sandboxed chat run did not complete before the deadline");
  };
  try {
    // Configure through the same Runtime API the owner's console uses, then close
    // it: successful generation below must come from the separate child Runtime.
    host = await RuntimeHost.start({ paths: layout.paths, sessionStore: source });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai",
      base_url: `${provider.url.origin}/v1`, api_key: "fixture-only-secret" });
    await host.config("runtime.config.upsert_model", { model_id: "fixture:chat", provider_id: "fixture", upstream_model: "chat",
      label: "Chat", api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    await host.close(); host = undefined;
    const firstRoom = crypto.randomUUID(), secondRoom = crypto.randomUUID();
    const first = await execute(run(firstRoom, "ROOM_ONE_PRIVATE_MARKER"));
    expect(first.some(output => output.state === "published" && output.body.includes("Fixture response 1"))).toBe(true);
    const second = await execute(run(secondRoom, "ROOM_TWO_PRIVATE_MARKER"));
    expect(second.some(output => output.state === "published" && output.body.includes("Fixture response 2"))).toBe(true);
    const followup = await execute(run(firstRoom, "Continue our earlier discussion"));
    expect(followup.some(output => output.state === "published" && output.body.includes("Fixture response 3"))).toBe(true);
    expect(requests).toHaveLength(3);
    for (const request of requests) expect(request.tools ?? []).toEqual([]);
    expect(JSON.stringify(requests[1]!.messages)).not.toContain("ROOM_ONE_PRIVATE_MARKER");
    expect(JSON.stringify(requests[1]!.messages)).not.toContain("Fixture response 1");
    expect(JSON.stringify(requests[2]!.messages)).toContain("ROOM_ONE_PRIVATE_MARKER");
    expect(JSON.stringify(requests[2]!.messages)).toContain("Fixture response 1");
    expect(JSON.stringify(requests[2]!.messages)).not.toContain("ROOM_TWO_PRIVATE_MARKER");
    const self: ChatActor = { id: agentActorId({ ownerAccountId, agentId: agent.agentId }), kind: "agent", handle: "a1",
      displayName: agent.displayName, ownerAccountId, agentId: agent.agentId };
    const peer: ChatActor = { id: "agent:peer-owner:peer-agent", kind: "agent", handle: "a2", displayName: "Peer",
      ownerAccountId: "peer-owner", agentId: "peer-agent" };
    const canonical = run(firstRoom, "CANONICAL_TRIGGER @a1");
    const snapshotMessage = (actor: ChatActor, body: string): ChatMessage & { author: ChatActor } => ({
      id: crypto.randomUUID(), roomId: firstRoom, actorId: actor.id, author: actor, body, state: "published",
      streamSeq: 1, createdAt: 100, updatedAt: 100,
    });
    Object.assign(canonical, { chainId: canonical.messageId, initiatorUserId: author.id.slice(6), roomKind: "group",
      context: { kind: "group", title: "Full room", members: [author, self, peer], messages: [
        snapshotMessage(author, "QUIET_SNAPSHOT_MESSAGE"), snapshotMessage(peer, "OTHER_AGENT_SNAPSHOT_REPLY"),
        { ...snapshotMessage(author, canonical.body), id: canonical.messageId },
      ] } });
    expect((await execute(canonical)).some(output => output.state === "published" && output.body.includes("Fixture response 4"))).toBe(true);
    expect(requests).toHaveLength(4);
    const prompt = requests[3]!.messages as Array<{ role: string; content: string }>;
    expect(prompt.map(message => message.role)).toEqual(["system", "user"]);
    expect(requests[3]!.tools ?? []).toEqual([]);
    for (const marker of ["QUIET_SNAPSHOT_MESSAGE", "OTHER_AGENT_SNAPSHOT_REPLY", "CANONICAL_TRIGGER"]) {
      expect(prompt[0]!.content).not.toContain(marker);
      expect(prompt[1]!.content.split(marker)).toHaveLength(2);
    }
    expect(JSON.stringify(prompt)).not.toContain("ROOM_ONE_PRIVATE_MARKER");
    expect(JSON.stringify(prompt)).not.toContain("ROOM_TWO_PRIVATE_MARKER");
    expect(JSON.stringify(prompt)).not.toContain("Fixture response 1");
    expect(source.count("inbox")).toBe(0); expect(source.listInstallations()).toEqual([]);
  } finally {
    await pool.close(); await host?.close(); await ensureLlmProxy(root).stop(); await provider.stop(true);
    source.close(); db.close(); rmSync(root, { recursive: true, force: true });
    if (previousSandbox === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = previousSandbox;
  }
}, 45_000);
