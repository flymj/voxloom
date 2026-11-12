import { afterEach, describe, expect, test as bunTest } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../../src/channels/workbench/adapter.ts";
import type { WorkbenchPushEvent } from "../../src/channels/workbench/model.ts";
import { ensureWorkbenchConnection } from "../../src/channels/workbench/ensure.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { CredentialStore } from "../../src/secrets/credential-store.ts";
import { Registry } from "../../src/storage/registry.ts";
import { WorkspaceManager } from "../../src/workspaces/workspace-manager.ts";
import { openAgent, restoreSession, sendMessage } from "../../src/channels/workbench/client/state/actions.ts";
import { createWorkbenchRuntime } from "../../src/channels/workbench/client/state/StoreProvider.tsx";
import { activeConversation, createWorkbenchStore } from "../../src/channels/workbench/client/state/store.ts";
import { useClientDom } from "../helpers/workbench-client-app.tsx";

/** Each test boots a real adapter on a loopback port; a cold or loaded machine needs longer than the 5 s default, and a timeout would also tear the server down under a still-running test. */
const test = (name: string, fn: () => Promise<void>) => bunTest(name, fn, 30_000);

// A real WorkbenchAdapter on a loopback port, driven by the client's own transport and store actions.
const app = useClientDom();
const roots: string[] = [];
const live: Array<{ adapter: WorkbenchAdapter; connectionId: string; close: () => void }> = [];

afterEach(async () => {
  for (const item of live.splice(0)) {
    await item.adapter.disconnect(item.connectionId);
    item.close();
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function boot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-workbench-live-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const first = registry.createAgent({ displayName: "幕僚长", instructions: "Answer.", modelId: "fixture:model" });
  const second = registry.createAgent({ displayName: "研发助手", instructions: "Answer.", modelId: "fixture:model" });
  const connection = ensureWorkbenchConnection(registry, credentials);
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async (event) => {
      const accepted = registry.acceptEvent(event);
      return { inboxId: accepted.inboxId, duplicate: !accepted.inserted };
    },
    listen: { hostname: "127.0.0.1", port: 0 },
    registry,
    workspaces,
    paths,
  });
  await adapter.connect(connection);
  live.push({ adapter, connectionId: connection.connectionId, close: () => { workspaces.close(); registry.close(); } });
  const openUrl = adapter.openUrl()!;
  return { openUrl, origin: new URL(openUrl).origin, agents: [first, second], adapter };
}

/** The browser attaches Origin to mutations; the client's api does not set it itself. */
function browserFetch(origin: string): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, { ...init, headers: { origin, ...(init?.headers as Record<string, string> | undefined) } })) as typeof fetch;
}


const until = async (condition: () => boolean, what: string) => {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("conversation updates over the real event stream", () => {
  test("inbound, stream, task status and approval events reach the store through the SSE reader", async () => {
    const { openUrl, origin, agents, adapter } = await boot();
    app.dom().window.happyDOM.setURL(openUrl);
    const runtime = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    const { store, context } = runtime;
    await restoreSession(context);
    const agentId = agents[0]!.agentId;
    const conversationId = `agent:${agentId}`;
    await openAgent(context, agentId, null);
    const conversation = () => activeConversation(store.getState())!;
    const publish = (event: Record<string, unknown>) => adapter.hub.publish({ conversationId, ...event } as WorkbenchPushEvent);

    // The stream subscribes after the first /messages sync: probe until an event arrives.
    const probe = setInterval(() => publish({ type: "status", phase: "thinking", label: "正在思考" }), 40);
    try { await until(() => conversation().busy !== null, "the stream to connect"); } finally { clearInterval(probe); }

    publish({ type: "inbound", inboxId: "in-1", text: "你好 **世界**", senderId: "local-operator", senderDisplayName: "我" });
    await until(() => conversation().messages.some((m) => m.messageId === "in-1"), "the inbound message");
    expect(conversation().messages.find((m) => m.messageId === "in-1")).toMatchObject({ direction: "inbound", text: "你好 **世界**", actorId: "local-operator" });

    publish({ type: "start", streamId: "s1", content: "正在整理答案…", title: "" });
    publish({ type: "delta", streamId: "s1", content: "第一段", final: false, error: false });
    publish({ type: "delta", streamId: "s1", content: "第一段，第二段", final: false, error: false });
    await until(() => conversation().stream?.content === "第一段，第二段", "the streamed text");
    expect(conversation().busy).toBeNull();
    publish({ type: "delta", streamId: "s1", content: "第一段，第二段，完成", final: true, error: false });
    await until(() => conversation().stream === null, "the final delta");
    expect(conversation().messages.at(-1)).toMatchObject({ direction: "assistant", text: "第一段，第二段，完成", actorId: agentId, actorDisplayName: "幕僚长" });

    publish({ type: "status", phase: "task", requestId: "r1", state: "running", since: Date.now(), step: "读取文件", recent: ["开始"] });
    await until(() => conversation().task !== null, "the task status");
    expect(conversation().task).toMatchObject({ requestId: "r1", state: "running", step: "读取文件", recent: ["开始"] });

    const card = { kind: "approval", requestId: "r1", approvalId: "ap1", approvalKind: "agent_config", revision: 1, expiresAt: Date.now() + 60_000, state: "pending", items: [{ label: "模型", tier: "confirm", before: "a", after: "b" }] };
    publish({ type: "approval", card });
    await until(() => conversation().messages.some((m) => m.card?.approvalId === "ap1"), "the approval card");
    publish({ type: "approval", card: { ...card, state: "approved" } });
    await until(() => conversation().messages.find((m) => m.card?.approvalId === "ap1")?.card?.state === "approved", "the settled card");
    expect(conversation().messages.filter((m) => m.card?.approvalId === "ap1")).toHaveLength(1);

    publish({ type: "finalized", presentation: { kind: "text", text: "最终结果", format: "markdown" } });
    publish({ type: "status", phase: "task", requestId: "r1", state: "done", since: 0, step: "" });
    await until(() => conversation().task === null, "the task to end");
    expect(conversation().messages.at(-1)!.text).toBe("最终结果");

    // Switching conversation stops the stream: later events for the first one change nothing.
    await openAgent(context, agents[1]!.agentId, null);
    publish({ type: "inbound", inboxId: "late", text: "late", senderId: "local-operator", senderDisplayName: "我" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(Object.keys(store.getState().conversations)).toEqual([`agent:${agents[1]!.agentId}`]);
    expect(store.getState().conversations[conversationId]).toBeUndefined();
    runtime.live.stop();
  });

  test("ending the session stops the live updates", async () => {
    const { openUrl, origin, agents, adapter } = await boot();
    app.dom().window.happyDOM.setURL(openUrl);
    const runtime = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    await restoreSession(runtime.context);
    const agentId = agents[0]!.agentId;
    await openAgent(runtime.context, agentId, null);
    const probe = setInterval(() => adapter.hub.publish({ type: "status", conversationId: `agent:${agentId}`, phase: "thinking", label: "x" }), 40);
    try { await until(() => activeConversation(runtime.store.getState())?.busy !== null, "the stream to connect"); } finally { clearInterval(probe); }
    runtime.context.dispatch({ type: "session/cleared" });
    const after = runtime.store.getState();
    adapter.hub.publish({ type: "inbound", conversationId: `agent:${agentId}`, inboxId: "x", text: "x", senderId: "s", senderDisplayName: "s" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(runtime.store.getState()).toBe(after);
  });

  test("a message sent through the client is accepted by the real adapter and lands once in the store", async () => {
    const { openUrl, origin, agents, adapter } = await boot();
    app.dom().window.happyDOM.setURL(openUrl);
    const runtime = createWorkbenchRuntime(createWorkbenchStore(), { baseUrl: origin, fetch: browserFetch(origin) });
    const { store, context } = runtime;
    await restoreSession(context);
    const agentId = agents[0]!.agentId;
    const conversationId = `agent:${agentId}`;
    await openAgent(context, agentId, null);
    const conversation = () => activeConversation(store.getState())!;
    const probe = setInterval(() => adapter.hub.publish({ type: "status", conversationId, phase: "thinking", label: "正在思考" }), 40);
    try { await until(() => conversation().busy !== null, "the stream to connect"); } finally { clearInterval(probe); }

    await sendMessage(context, "  你好，**世界**  ");
    const sent = () => conversation().messages.filter((m) => m.direction === "inbound");
    expect(conversation().submitting).toBe(false);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ text: "你好，**世界**", actorId: "local-operator", actorDisplayName: "我" });
    expect(store.getState().drafts).toEqual({});

    // The stream announcing the same inbox id changes nothing; a different one arrives through the real stream.
    const inboxId = sent()[0]!.messageId;
    adapter.hub.publish({ type: "inbound", conversationId, inboxId, text: "你好，**世界**", senderId: "local-operator", senderDisplayName: "我" });
    adapter.hub.publish({ type: "inbound", conversationId, inboxId: "other", text: "另一条", senderId: "local-operator", senderDisplayName: "我" });
    await until(() => conversation().messages.some((m) => m.messageId === "other"), "the other inbound message");
    expect(conversation().messages.filter((m) => m.messageId === inboxId)).toHaveLength(1);
    runtime.live.stop();
  });
});
