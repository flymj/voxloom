// The account worker's half of a streamed private-task answer: WorkbenchPrivateTasks' transient preview, how a reload sees it, how a
// stored message replaces it, and the stream envelope handler that routes a workbench stream to it (and never to the channel adapter).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { workbenchConversationId, type WorkbenchPushEvent } from "../src/channels/workbench/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { createRootStreamPort, createWorkerStreamHandler, type PrivateTaskDecisionInput } from "../src/accounts/private-task-channel.ts";

const REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const roots: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(options: { accountWorker?: boolean; privateMode?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-wb-private-")); roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  cleanups.push(() => { workspaces.close(); registry.close(); });
  const agent = registry.createAgent({ displayName: "幕僚长", instructions: "Answer.", modelId: "fixture:model", capabilityPacks: ["assistant"] });
  const connection = ensureWorkbenchConnection(registry, credentials);
  const inbound: string[] = [];
  const decisions: PrivateTaskDecisionInput[] = [];
  let answer: "ok" | "decision_not_found" | "decision_conflict" | "decision_unavailable" = "ok";
  const adapter = new WorkbenchAdapter({
    credentials,
    acceptInbound: async (event) => { inbound.push(event.text); const accepted = registry.acceptEvent(event); return { inboxId: accepted.inboxId, duplicate: !accepted.inserted }; },
    listen: { hostname: "127.0.0.1", port: 0 },
    registry, workspaces, accountWorker: options.accountWorker ?? true,
  });
  await adapter.connect(connection);
  cleanups.push(() => adapter.disconnect(connection.connectionId));
  adapter.setPrivateTaskDecider(async (input) => { decisions.push(input); return answer; });
  const openUrl = adapter.openUrl()!;
  const origin = openUrl.slice(0, openUrl.indexOf("/#"));
  const token = decodeURIComponent(new URL(openUrl).hash.replace(/^#token=/, ""));
  const headers = { authorization: `Bearer ${token}`, origin, "content-type": "application/json" };
  const conversationId = workbenchConversationId(agent.agentId);
  const call = (path: string, init: RequestInit = {}) => fetch(`${origin}/api/workbench/v1${path}`, { headers, ...init });
  const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });
  const opened = await (await post("/threads", { agentId: agent.agentId })).json() as { installationId: string; taskMode: string; installationRevision: number };
  if (options.privateMode !== false) registry.setInstallationTaskMode(opened.installationId, "private_task", opened.installationRevision);
  const messages = async () => await (await call(`/conversations/${encodeURIComponent(conversationId)}/messages`)).json() as { messages: Array<Record<string, any>>; busy: { label: string } | null; task: Record<string, any> | null };
  const events: WorkbenchPushEvent[] = [];
  cleanups.push(adapter.hub.subscribe(conversationId, event => events.push(event)));
  const sink = adapter.privateTaskSink()!;
  const deliver = (over: Partial<Parameters<typeof sink.deliver>[0]>) => sink.deliver({
    deliveryId: crypto.randomUUID(), connectionId: connection.connectionId, conversationId, kind: "result", dedupeKey: "result", requestId: REQUEST, text: "", cardJson: null, ...over,
  });
  const statusCard = (state: string, step = "", since = 1_000) => JSON.stringify({ kind: "status", requestId: REQUEST, state, since, step });
  const approvalCard = (id: string, over: Record<string, unknown> = {}) => JSON.stringify({ kind: "approval", requestId: REQUEST, approvalId: id, approvalKind: "agent_config", revision: 1, expiresAt: Date.now() + 600_000,
    items: [{ label: "模型", action: "change", tier: "confirm", before: "a", after: "b" }, { label: "显示名称", action: "change", tier: "direct", before: "x", after: "y" }], ...over });
  return { root, registry, workspaces, adapter, connection, agent, conversationId, call, post, messages, events, deliver, statusCard, approvalCard, decisions, inbound,
    installationId: opened.installationId, setAnswer: (value: typeof answer) => { answer = value; }, origin, headers, credentials, paths };
}


const deltas = (events: WorkbenchPushEvent[]) => events.flatMap((e) => (e.type === "start" || e.type === "delta") ? [e.content] : []);

describe("the live answer of a private task", () => {
  test("start and updates reach the open conversation as stream events; a reload sees the text so far; it is never stored", async () => {
    const f = await fixture();
    const sink = f.adapter.privateTaskSink()!;
    const base = { streamId: "s1", connectionId: f.connection.connectionId };
    sink.startPreview({ ...base, conversationId: f.conversationId, title: "任务回复", content: "" });
    sink.updatePreview({ ...base, content: "Hel", final: false });
    sink.updatePreview({ ...base, content: "Hel", final: false }); // unchanged: not pushed again
    sink.updatePreview({ ...base, content: "Hello", final: false });
    expect(deltas(f.events)).toEqual(["", "Hel", "Hello"]);
    expect(f.events.filter((e) => e.type === "start")).toHaveLength(1);
    const reload = await f.messages() as unknown as { messages: Array<Record<string, any>>; stream: { streamId: string; content: string } | null };
    expect(reload.stream).toEqual({ streamId: "s1", content: "Hello" });
    expect(reload.messages).toEqual([]);
    expect(f.registry.workbenchPrivate().list(f.connection.connectionId, f.conversationId)).toEqual([]);
    expect(f.workspaces.open(f.registry.findInstallation("workbench", f.connection.connectionId, f.conversationId)!).listConversationMessages()).toEqual([]);
  });

  test("the stored result replaces the live answer once, and a late update of the ended stream does not bring it back", async () => {
    const f = await fixture();
    const sink = f.adapter.privateTaskSink()!;
    const base = { streamId: "s1", connectionId: f.connection.connectionId };
    sink.startPreview({ ...base, conversationId: f.conversationId, title: "", content: "Answer so" });
    await f.deliver({ kind: "result", dedupeKey: "result", text: "Answer so far, done" });
    const stored = await f.messages();
    expect(stored.messages.filter((m) => m.text === "Answer so far, done")).toHaveLength(1);
    expect((stored as unknown as { stream: unknown }).stream).toBeNull();
    const before = f.events.length;
    sink.updatePreview({ ...base, content: "Answer so far", final: false }); // stale, from before the result
    sink.updatePreview({ ...base, content: "", final: true });
    expect(f.events.length).toBe(before);
    expect(((await f.messages()) as unknown as { stream: unknown }).stream).toBeNull();
    sink.startPreview({ ...base, conversationId: f.conversationId, title: "", content: "late start" }); // a start after the end is ignored too
    expect(f.events.length).toBe(before);
    // the same delivery arriving again (a retry) stores and pushes nothing more
    await f.deliver({ deliveryId: "d-again", kind: "result", dedupeKey: "result", text: "Answer so far, done" });
    await f.deliver({ deliveryId: "d-again", kind: "result", dedupeKey: "result", text: "Answer so far, done" });
    expect((await f.messages()).messages.filter((m) => m.text === "Answer so far, done")).toHaveLength(2); // d-again once, plus the first delivery
    expect(f.events.filter((e) => e.type === "finalized")).toHaveLength(2);
  });

  test("a question empties the live answer but leaves the stream open for the turns after the answer", async () => {
    const f = await fixture();
    const sink = f.adapter.privateTaskSink()!;
    const base = { streamId: "s1", connectionId: f.connection.connectionId };
    sink.startPreview({ ...base, conversationId: f.conversationId, title: "", content: "Thinking aloud" });
    await f.deliver({ kind: "question", dedupeKey: "question:1", text: "Which project?" });
    expect(((await f.messages()) as unknown as { stream: unknown }).stream).toBeNull();
    sink.updatePreview({ ...base, content: "Next turn", final: false });
    expect(((await f.messages()) as unknown as { stream: { content: string } }).stream?.content).toBe("Next turn");
  });

  test("only this worker's own conversations take a preview", async () => {
    const f = await fixture();
    const sink = f.adapter.privateTaskSink()!;
    expect(sink.handlesConnection(f.connection.connectionId)).toBe(true);
    expect(sink.handlesConnection("someone-else")).toBe(false);
    expect(() => sink.startPreview({ streamId: "s", connectionId: f.connection.connectionId, conversationId: "agent:unknown-agent", title: "", content: "x" })).toThrow();
    // an update for a stream nobody started (a worker that restarted mid-answer) is dropped, not an error
    sink.updatePreview({ streamId: "ghost", connectionId: f.connection.connectionId, content: "x", final: false });
    expect(deltas(f.events)).toEqual([]);
  });
});

describe("the stream envelope handler", () => {
  const wire = async () => {
    const f = await fixture();
    const adapterCalls: string[] = [];
    const refuse = (name: string) => async () => { adapterCalls.push(name); return { providerMessageId: "x", mode: "proactive" as const }; };
    let toWorker: (message: unknown) => boolean = () => false;
    const root = createRootStreamPort((message) => { toWorker(message); });
    toWorker = createWorkerStreamHandler({ startStream: refuse("start") as never, updateStream: refuse("update") as never, sendFinalized: refuse("finalized"), capabilities: () => { throw new Error("n/a"); } },
      (message) => { root.receive(message); }, { workbench: f.adapter.privateTaskSink()! });
    return { f, root: root.port, adapterCalls };
  };
  const target = (f: Awaited<ReturnType<typeof fixture>>) => ({ connectionId: f.connection.connectionId, conversationId: f.conversationId, inboundTransportEventId: "i", conversationKind: "direct" as const, senderId: "me", replyToMessageId: null });

  test("a workbench stream is shown in the conversation and never reaches the channel adapter; its finalized fallback sends nothing", async () => {
    const { f, root, adapterCalls } = await wire();
    await root.startStream({ target: target(f), streamId: "s1", templateId: "t", contentKey: "content", content: "", title: "任务回复", feedbackEnabled: false });
    await root.updateStream({ connectionId: f.connection.connectionId, streamId: "s1", operationId: "o1", contentKey: "content", content: "Hi", full: true, final: false, error: false });
    await root.updateStream({ connectionId: f.connection.connectionId, streamId: "s1", operationId: "o2", contentKey: "content", content: "", full: true, final: true, error: false });
    const receipt = await root.sendFinalized({ target: target(f), idempotencyKey: "s1:finalized", replyToMessageId: "i", presentation: { kind: "text", text: "dup", format: "markdown" } });
    expect(receipt.mode).toBe("proactive");
    expect(deltas(f.events)).toEqual(["", "Hi"]);
    expect(f.events.some((e) => e.type === "finalized" || e.type === "message")).toBe(false);
    expect(adapterCalls).toEqual([]);
  });

  test("a refused conversation fails the start with a retryable code; another provider's stream still goes to the adapter", async () => {
    const { f, root, adapterCalls } = await wire();
    await expect(root.startStream({ target: { ...target(f), conversationId: "agent:nobody" }, streamId: "s2", templateId: "t", contentKey: "content", content: "", title: "", feedbackEnabled: false })).rejects.toThrow();
    await root.startStream({ target: { ...target(f), connectionId: "dingtalk-conn" }, streamId: "s3", templateId: "t", contentKey: "content", content: "card", title: "", feedbackEnabled: true });
    await root.updateStream({ connectionId: "dingtalk-conn", streamId: "s3", operationId: "o", contentKey: "content", content: "card", full: true, final: true, error: false });
    expect(adapterCalls).toEqual(["start", "update"]);
  });
});
