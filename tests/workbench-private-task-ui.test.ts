// Workbench private tasks, slice W3, server half: what the account worker persists and pushes for a private-task conversation
// (messages, running state, approval cards), what a reload restores, and the decision / task-mode routes. REAL: WorkbenchAdapter
// over HTTP, the tenant Registry, the workspace store and WorkbenchPrivateTasks. Fake: the IPC decider and the channel ingress.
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
import type { PrivateTaskDecisionInput } from "../src/accounts/private-task-channel.ts";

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
  const agent = registry.createAgent({ displayName: "幕僚长", instructions: "Answer.", modelId: "fixture:model" });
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
  if (options.privateMode !== undefined) registry.setInstallationTaskMode(opened.installationId, options.privateMode ? "private_task" : "conversation", opened.installationRevision);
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

describe("persistence of private-task output", () => {
  test("a result survives a reload, shows in the snapshot, and is never written to the workspace transcript", async () => {
    const f = await fixture();
    f.deliver({ kind: "result", text: "PRIVATE RESULT BODY" });
    f.deliver({ kind: "question", dedupeKey: "question:1", text: "任务需要你回复：\nWhich project?" });
    expect(f.events.filter(e => e.type === "finalized")).toHaveLength(2);
    const before = await f.messages();
    expect(before.messages.map(m => m.text)).toEqual(["PRIVATE RESULT BODY", "任务需要你回复：\nWhich project?"]);
    expect(before.messages[0]).toMatchObject({ direction: "assistant", actorId: f.agent.agentId, messageType: "text" });
    // a "reload": a fresh adapter over the same registry and workspaces sees the same output
    const second = new WorkbenchAdapter({ credentials: f.credentials, acceptInbound: async () => ({ inboxId: "x", duplicate: false }), listen: { hostname: "127.0.0.1", port: 0 }, registry: f.registry, workspaces: f.workspaces, accountWorker: true });
    await second.connect(f.connection); cleanups.push(() => second.disconnect(f.connection.connectionId));
    const url = second.openUrl()!; const origin = url.slice(0, url.indexOf("/#")); const token = decodeURIComponent(new URL(url).hash.replace(/^#token=/, ""));
    const reloaded = await (await fetch(`${origin}/api/workbench/v1/conversations/${encodeURIComponent(f.conversationId)}/messages`, { headers: { authorization: `Bearer ${token}` } })).json() as { messages: Array<{ text: string }> };
    expect(reloaded.messages.map(m => m.text)).toEqual(before.messages.map(m => m.text));
    // the SSE snapshot carries them too
    const abort = new AbortController();
    const sse = await fetch(`${origin}/api/workbench/v1/conversations/${encodeURIComponent(f.conversationId)}/events`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
    const reader = sse.body!.getReader(); let buffer = ""; let snapshot: { messages: Array<{ text: string }> } | null = null;
    while (snapshot === null) {
      const chunk = await reader.read(); if (chunk.done) break;
      buffer += new TextDecoder().decode(chunk.value);
      for (const part of buffer.split("\n\n")) { const line = part.split("\n").find(l => l.startsWith("data: ")); if (line && JSON.parse(line.slice(6)).type === "snapshot") snapshot = JSON.parse(line.slice(6)); }
    }
    abort.abort();
    expect(snapshot!.messages.map(m => m.text)).toContain("PRIVATE RESULT BODY");
    // nothing reached the workspace transcript (memory and Dream read it), the peer path or the registry's inbox
    const installation = f.registry.findInstallation("workbench", f.connection.connectionId, f.conversationId)!;
    expect(f.workspaces.open(installation).listConversationMessages()).toEqual([]);
    expect(f.events.some(e => e.type === "peer")).toBe(false);
  });

  test("a redelivered message is stored once", async () => {
    const f = await fixture();
    const deliveryId = crypto.randomUUID();
    f.deliver({ deliveryId, text: "once" }); f.deliver({ deliveryId, text: "once" });
    expect((await f.messages()).messages).toHaveLength(1);
    expect(f.events.filter(e => e.type === "finalized")).toHaveLength(1);
  });

  test("a conversation that is not this account's enabled conversation is refused and nothing is stored", async () => {
    const f = await fixture();
    expect(() => f.deliver({ conversationId: "agent:nope", text: "x" })).toThrow();
    expect(f.registry.workbenchPrivate().list(f.connection.connectionId, "agent:nope")).toEqual([]);
    expect(() => f.deliver({ text: "bad", cardJson: "{\"kind\":\"mystery\"}" })).toThrow();
  });
});

describe("running state", () => {
  test("status deliveries map to the hub status event and the snapshot, replace each other, and clear on result, failure or cancel", async () => {
    const f = await fixture();
    for (const clearing of ["result", "failure"] as const) {
      f.events.length = 0;
      f.deliver({ kind: "status", dedupeKey: `status:${REQUEST}`, text: "排队中", cardJson: f.statusCard("queued") });
      f.deliver({ kind: "status", dedupeKey: `status:${REQUEST}`, text: "任务执行中", cardJson: f.statusCard("running", "个人操作开始 dws.doc.search", 5_000) });
      expect(f.events.filter(e => e.type === "status")).toEqual([
        { type: "status", conversationId: f.conversationId, phase: "task", requestId: REQUEST, state: "queued", since: 1_000, step: "" },
        { type: "status", conversationId: f.conversationId, phase: "task", requestId: REQUEST, state: "running", since: 5_000, step: "个人操作开始 dws.doc.search" },
      ]);
      // a reload mid-run still knows the task is running, with its start and latest step
      expect((await f.messages()).task).toEqual({ requestId: REQUEST, state: "running", since: 5_000, step: "个人操作开始 dws.doc.search" });
      f.deliver({ kind: clearing, text: clearing === "result" ? "done" : "任务已取消。（owner_cancelled）" });
      expect(f.events.at(-1)).toEqual({ type: "status", conversationId: f.conversationId, phase: "task", requestId: REQUEST, state: "done", since: 0, step: "" });
      expect((await f.messages()).task).toBeNull();
    }
    // waiting states are states of the same task
    f.deliver({ kind: "status", dedupeKey: `status:${REQUEST}`, text: "等待你回答", cardJson: f.statusCard("waiting_for_input") });
    expect((await f.messages()).task).toMatchObject({ state: "waiting_for_input" });
    expect(() => f.deliver({ kind: "status", text: "x", cardJson: f.statusCard("exploding") })).toThrow();
  });

  test("an optional `recent` list (at most two strings) rides along; without it the event and snapshot are unchanged", async () => {
    const f = await fixture();
    const card = (extra: Record<string, unknown>) => JSON.stringify({ kind: "status", requestId: REQUEST, state: "running", since: 5_000, step: "正在搜索：x", ...extra });
    f.deliver({ kind: "status", dedupeKey: `status:${REQUEST}`, text: "任务执行中", cardJson: card({ recent: ["开始处理", "搜索了 1 次", "第三条", 7, ""] }) });
    expect(f.events.at(-1)).toMatchObject({ type: "status", step: "正在搜索：x", recent: ["开始处理", "搜索了 1 次"] });
    expect((await f.messages()).task).toMatchObject({ step: "正在搜索：x", recent: ["开始处理", "搜索了 1 次"] });
    f.deliver({ kind: "status", dedupeKey: `status:${REQUEST}`, text: "任务执行中", cardJson: card({ recent: "nope" }) });
    expect(f.events.at(-1)).not.toHaveProperty("recent");
    expect((await f.messages()).task).not.toHaveProperty("recent");
  });

  test("an ordinary conversation stays busy across a reload until output arrives (message, stream end or peer)", async () => {
    const f = await fixture({ privateMode: false });
    const target = { connectionId: f.connection.connectionId, conversationId: f.conversationId, inboundTransportEventId: "t", conversationKind: "direct" as const, senderId: "local-operator" };
    for (const finish of ["send", "finalized", "stream", "peer"] as const) {
      await f.adapter.ingest({ connectionId: f.connection.connectionId, conversationId: f.conversationId, text: `hello ${finish}`, conversationTitle: "幕僚长" });
      // a reload (snapshot read) while the run is still going
      expect((await f.messages()).busy).toMatchObject({ label: "正在思考" });
      expect((await f.messages()).busy).toMatchObject({ label: "正在思考" });
      if (finish === "send") await f.adapter.send(target, { format: "text", text: "r" });
      if (finish === "finalized") await f.adapter.sendFinalized({ target, idempotencyKey: "k", replyToMessageId: "t", presentation: { kind: "text", format: "text", text: "r" } });
      if (finish === "stream") {
        await f.adapter.startStream({ target, streamId: "s1", templateId: "workbench-stream", contentKey: "content", content: "正在整理答案…", title: "t", feedbackEnabled: false });
        // streaming has started but the reply is not finalized: the mark stays
        expect((await f.messages()).busy).not.toBeNull();
        await f.adapter.updateStream({ connectionId: f.connection.connectionId, streamId: "s1", operationId: "o", contentKey: "content", content: "answer", full: true, final: true, error: false });
      }
      if (finish === "peer") f.adapter.announcePeer(f.conversationId, { agentId: "b", displayName: "B", text: "hi" });
      expect((await f.messages()).busy).toBeNull();
    }
  });
});

describe("approval cards", () => {
  test("a card is persisted pending, restored after reload, updated by the outcome notice, and only an overdue card expires when the task ends", async () => {
    const f = await fixture();
    f.deliver({ kind: "approval_needed", dedupeKey: "approval:ap1", text: "任务需要你确认一项操作，请在下方卡片中处理", cardJson: f.approvalCard("ap1") });
    f.deliver({ kind: "approval_needed", dedupeKey: "approval:ap2", text: "fallback", cardJson: f.approvalCard("ap2", { approvalKind: "dws", items: undefined, summary: { target: "T", effect: "E" } }) });
    expect(f.events.filter(e => e.type === "approval")).toHaveLength(2);
    const before = await f.messages();
    const cards = before.messages.filter(m => m.messageType === "approval_card");
    expect(cards.map(m => m.card.approvalId)).toEqual(["ap1", "ap2"]);
    expect(cards[0]).toMatchObject({ text: "任务需要你确认一项操作，请在下方卡片中处理", card: { state: "pending", approvalKind: "agent_config", revision: 1 } });
    expect(cards[1]!.card).toMatchObject({ approvalKind: "dws", summary: { target: "T", effect: "E" } });
    // an unexpected field in a card is dropped, never forwarded
    f.deliver({ kind: "approval_needed", dedupeKey: "approval:ap3", text: "f", cardJson: f.approvalCard("ap3", { expiresAt: Date.now() - 1, evil: "<img src=x onerror=alert(1)>", actions: [{ label: "x" }] }) });
    expect(JSON.stringify((await f.messages()).messages.find(m => m.card?.approvalId === "ap3")!.card)).not.toContain("evil");
    // the outcome settles one card; a redelivered "needed" card does not reopen it
    f.deliver({ kind: "notice", dedupeKey: "decision:ap1", text: "已批准", cardJson: JSON.stringify({ kind: "approval_outcome", requestId: REQUEST, approvalId: "ap1", outcome: "approved" }) });
    f.deliver({ kind: "approval_needed", dedupeKey: "approval:ap1", text: "t", cardJson: f.approvalCard("ap1") });
    const after = (await f.messages()).messages.filter(m => m.messageType === "approval_card");
    expect(after.find(m => m.card.approvalId === "ap1")!.card.state).toBe("approved");
    expect(after.find(m => m.card.approvalId === "ap2")!.card.state).toBe("pending");
    // the result ends the task, not its approvals: a card stays decidable until its own expiry, only one past it expires
    f.events.length = 0;
    f.deliver({ kind: "result", text: "finished" });
    expect((await f.messages()).messages.filter(m => m.messageType === "approval_card").map(m => m.card.state)).toEqual(["approved", "pending", "expired"]);
    expect(f.events.filter(e => e.type === "approval")).toHaveLength(1);
    // the still-pending card is decided through the route after the result was delivered; the expired one is refused
    const decide = (id: string) => f.post(`/conversations/${encodeURIComponent(f.conversationId)}/private-tasks/${REQUEST}/approvals/${id}`, { decision: "approve", expectedRevision: 1 });
    expect((await decide("ap2")).status).toBe(202);
    expect((await decide("ap3")).status).toBe(409);
    // card text is delivered as data; nothing in it is a button definition
    expect(JSON.stringify(after[0])).not.toContain("onclick");
  });
});

describe("decision route", () => {
  const path = (f: Awaited<ReturnType<typeof fixture>>, request = REQUEST, approval = "ap1", conversation = f.conversationId) =>
    `/conversations/${encodeURIComponent(conversation)}/private-tasks/${request}/approvals/${approval}`;
  const withCard = async () => {
    const f = await fixture();
    f.deliver({ kind: "approval_needed", dedupeKey: "approval:ap1", text: "t", cardJson: f.approvalCard("ap1", { revision: 3 }) });
    return f;
  };

  test("the owner's decision is handed to the root with the card's request and revision and answers 202", async () => {
    const f = await withCard();
    const response = await f.post(path(f), { decision: "approve", expectedRevision: 3 });
    expect(response.status).toBe(202);
    expect(f.decisions).toEqual([{ conversationId: f.conversationId, requestId: REQUEST, approvalId: "ap1", decision: "approve", expectedRevision: 3 }]);
    expect((await f.post(path(f), { decision: "reject", expectedRevision: 3 })).status).toBe(202);
  });

  test("bad bodies, unknown cards, another request, an ordinary conversation and a decided card are refused before the root is asked", async () => {
    const f = await withCard();
    expect((await f.post(path(f), { decision: "maybe", expectedRevision: 3 })).status).toBe(400);
    expect((await f.post(path(f), { decision: "approve" })).status).toBe(400);
    expect((await f.post(path(f), { decision: "approve", expectedRevision: 0 })).status).toBe(400);
    expect((await f.post(path(f, REQUEST, "nope"), { decision: "approve", expectedRevision: 1 })).status).toBe(404);
    expect((await f.post(path(f, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), { decision: "approve", expectedRevision: 3 })).status).toBe(404);
    expect((await f.post(path(f, REQUEST, "ap1", "agent:other"), { decision: "approve", expectedRevision: 3 })).status).toBe(404);
    expect((await f.post(path(f, "not-a-uuid"), { decision: "approve", expectedRevision: 3 })).status).toBe(404);
    f.deliver({ kind: "notice", dedupeKey: "decision:ap1", text: "已拒绝", cardJson: JSON.stringify({ kind: "approval_outcome", requestId: REQUEST, approvalId: "ap1", outcome: "rejected" }) });
    expect((await f.post(path(f), { decision: "approve", expectedRevision: 3 })).status).toBe(409);
    expect(f.decisions).toEqual([]);
    // an installation that is not a private-task conversation has no decisions
    f.registry.setInstallationTaskMode(f.installationId, "conversation", f.registry.getInstallation(f.installationId)!.revision);
    expect((await f.post(path(f), { decision: "approve", expectedRevision: 3 })).status).toBe(404);
  });

  test("the root's refusals map to fixed statuses", async () => {
    const f = await withCard();
    f.setAnswer("decision_not_found"); expect((await f.post(path(f), { decision: "approve", expectedRevision: 3 })).status).toBe(404);
    f.setAnswer("decision_conflict"); expect((await f.post(path(f), { decision: "approve", expectedRevision: 3 })).status).toBe(409);
    f.setAnswer("decision_unavailable"); expect((await f.post(path(f), { decision: "approve", expectedRevision: 3 })).status).toBe(503);
  });

  test("the root bearer session never reaches it: the root adapter answers 404", async () => {
    const f = await fixture({ accountWorker: false });
    f.deliver({ kind: "approval_needed", dedupeKey: "approval:ap1", text: "t", cardJson: f.approvalCard("ap1") });
    expect((await f.post(path(f), { decision: "approve", expectedRevision: 1 })).status).toBe(404);
    expect(f.decisions).toEqual([]);
  });
});

describe("task-mode switch", () => {
  test("a new personal conversation defaults to private, reopening preserves an explicit ordinary choice", async () => {
    const f = await fixture();
    const read = async () => await (await f.post("/threads", { agentId: f.agent.agentId })).json() as { taskMode: string; installationRevision: number };
    const first = await read(); expect(first.taskMode).toBe("private_task");
    await f.post(`/conversations/${encodeURIComponent(f.conversationId)}/task-mode`, { taskMode: "conversation", expectedRevision: first.installationRevision });
    expect((await read()).taskMode).toBe("conversation");
    const root = await fixture({ accountWorker: false });
    expect(root.registry.getInstallation(root.installationId)!.taskMode).toBe("conversation");
  });

  test("the owner's worker flips the installation's mode with the revision check; the session and thread report it; the root answers 404", async () => {
    const f = await fixture({ privateMode: false });
    const session = await (await f.call("/session")).json() as { agents: Array<{ taskMode: string; installationRevision: number }> };
    expect(session.agents[0]).toMatchObject({ taskMode: "conversation" });
    const path = `/conversations/${encodeURIComponent(f.conversationId)}/task-mode`;
    const revision = session.agents[0]!.installationRevision;
    const on = await f.post(path, { taskMode: "private_task", expectedRevision: revision });
    expect(on.status).toBe(200);
    const saved = await on.json() as { taskMode: string; installationRevision: number };
    expect(saved).toMatchObject({ taskMode: "private_task" });
    expect(f.registry.getInstallation(f.installationId)!.taskMode).toBe("private_task");
    expect((await f.post(path, { taskMode: "conversation", expectedRevision: revision })).status).toBe(409);
    expect((await f.post(path, { taskMode: "other", expectedRevision: saved.installationRevision })).status).toBe(400);
    expect((await f.post(path, { taskMode: "conversation", expectedRevision: saved.installationRevision })).status).toBe(200);
    const thread = await (await f.post("/threads", { agentId: f.agent.agentId })).json() as { taskMode: string };
    expect(thread.taskMode).toBe("conversation");
    const root = await fixture({ accountWorker: false, privateMode: false });
    const rootRevision = root.registry.getInstallation(root.installationId)!.revision;
    expect((await root.post(`/conversations/${encodeURIComponent(root.conversationId)}/task-mode`, { taskMode: "private_task", expectedRevision: rootRevision })).status).toBe(404);
    expect(root.registry.getInstallation(root.installationId)!.taskMode).toBe("conversation");
  });
});
