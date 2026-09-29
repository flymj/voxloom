import { expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import type { WorkbenchPushEvent } from "../src/channels/workbench/model.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const NORMAL_BUDGET = 256 * 1024;
const HARD_CAP = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-stream-bounds-")));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const connection = ensureWorkbenchConnection(registry, credentials);
  let handler!: (request: Request) => Promise<Response>;
  // Capture the real leaf handler: an HTTP server would drain its stream for us.
  const serve = spyOn(Bun, "serve").mockImplementation(((options: {
    fetch: typeof handler;
  }) => {
    handler = options.fetch;
    return { port: 43210, stop() {} };
  }) as typeof Bun.serve);
  const adapter = new WorkbenchAdapter({
    registry, workspaces, credentials, accountWorker: true,
    listen: { port: 0 },
    acceptInbound: async () => ({ inboxId: "unused", duplicate: false }),
  });
  try {
    await adapter.connect(connection);
  } finally {
    serve.mockRestore();
  }
  const agent = registry.createAgent({ displayName: "Stream test", modelId: "fixture:chat" });
  const { conversationId } = adapter.openAgentThread(connection.connectionId, agent.agentId);
  const installation = registry.findInstallation("workbench", connection.connectionId, conversationId)!;
  const url = new URL(adapter.openUrl()!);
  const token = new URLSearchParams(url.hash.slice(1)).get("token");
  const subscriptions: Array<{
    listener: ReturnType<typeof mock<(event: WorkbenchPushEvent) => void>>;
    unsubscribe: ReturnType<typeof mock<() => void>>;
  }> = [];
  const subscribe = adapter.hub.subscribe.bind(adapter.hub);
  const subscriptionSpy = spyOn(adapter.hub, "subscribe").mockImplementation((id, listener) => {
    const observed = mock(listener);
    const unsubscribe = mock(subscribe(id, observed));
    subscriptions.push({ listener: observed, unsubscribe });
    return unsubscribe;
  });
  const clear = spyOn(globalThis, "clearInterval");
  const timers: Array<{ handle: ReturnType<typeof setInterval>; tick: () => void }> = [];
  const requests: AbortController[] = [];
  const bodies: ReadableStream<Uint8Array>[] = [];
  return {
    adapter, conversationId, subscriptions, timers, clear,
    retain(text: string, index: number) {
      workspaces.open(installation).retainAssistantMessage({ sourceForgetEpoch: 0,
        runtimeRunId: `run-${index}`, actorId: agent.agentId, actorDisplayName: agent.displayName,
        text, recordedAt: index,
      });
    },
    delta(content: string, final = false) {
      adapter.hub.publish({
        type: "delta", conversationId, streamId: "stream", content, final, error: false,
      });
    },
    async open() {
      const abort = new AbortController();
      requests.push(abort);
      const interval = globalThis.setInterval;
      const timerSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, ms: number) => {
        const handle = interval(callback, ms);
        timers.push({ handle, tick: callback });
        return handle;
      }) as typeof setInterval);
      try {
        const response = await handler(new Request(
          `${url.origin}/api/workbench/v1/conversations/${encodeURIComponent(conversationId)}/events`,
          { headers: { authorization: `Bearer ${token}` }, signal: abort.signal },
        ));
        if (response.body !== null) bodies.push(response.body);
        return { response, abort };
      } finally {
        timerSpy.mockRestore();
      }
    },
    async close() {
      for (const abort of requests) abort.abort();
      for (const body of bodies) if (!body.locked) await body.cancel();
      for (const { handle } of timers) clearInterval(handle);
      clear.mockRestore();
      subscriptionSpy.mockRestore();
      await adapter.stopListening();
      workspaces.close();
      registry.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function read(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("SSE read did not settle")), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function drain(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">, budget: number) {
  const frames: string[] = [];
  let bytes = 0;
  for (;;) {
    const item = await read(reader);
    if (item.done) return { bytes, frames };
    bytes += item.value.byteLength;
    expect(bytes).toBeLessThanOrEqual(budget);
    frames.push(decoder.decode(item.value));
  }
}

function event(frame: string): WorkbenchPushEvent {
  return JSON.parse(frame.split("\ndata: ")[1]!.trim()) as WorkbenchPushEvent;
}

function expectCleanup(value: Awaited<ReturnType<typeof fixture>>) {
  expect(value.subscriptions).toHaveLength(1);
  expect(value.subscriptions[0]!.unsubscribe).toHaveBeenCalledTimes(1);
  expect(value.timers).toHaveLength(1);
  expect(value.clear).toHaveBeenCalledTimes(1);
  expect(value.clear).toHaveBeenCalledWith(value.timers[0]!.handle);
}

test("stalled leaf bounds cumulative updates and closes with subscription and heartbeat cleanup", async () => {
  const value = await fixture();
  try {
    const { response } = await value.open();
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    // No read/pull until all 1,000 cumulative updates have been published.
    for (let i = 1; i <= 1_000; i++) value.delta("x".repeat(i * 20));
    const pending = await drain(reader, NORMAL_BUDGET);
    expect(pending.bytes).toBeGreaterThan(NORMAL_BUDGET / 2);
    expect(event(pending.frames[0]!)).toMatchObject({ type: "snapshot", messages: [] });
    expect(pending.frames[1]).toBe(": connected\n\n");
    expect(pending.frames.length).toBeGreaterThan(2);
    expect(pending.frames.length).toBeLessThan(1_002);
    expectCleanup(value);
    const delivered = value.subscriptions[0]!.listener.mock.calls.length;
    value.delta("must not be retained", true);
    value.timers[0]!.tick(); // Even an already-dispatched heartbeat is harmless.
    expect(value.subscriptions[0]!.listener).toHaveBeenCalledTimes(delivered);
    expect(await read(reader)).toEqual({ done: true, value: undefined });
    await reader.cancel();
    expectCleanup(value);
  } finally {
    await value.close();
  }
});

test("a single oversized UTF-8 update is not queued", async () => {
  const value = await fixture();
  try {
    const { response } = await value.open();
    const reader = response.body!.getReader();
    const content = "界".repeat(100_000);
    expect(content.length).toBeLessThan(NORMAL_BUDGET);
    expect(encoder.encode(content).byteLength).toBeGreaterThan(NORMAL_BUDGET);
    value.delta(content);
    const pending = await drain(reader, NORMAL_BUDGET);
    expect(pending.frames).toHaveLength(2);
    expectCleanup(value);
  } finally {
    await value.close();
  }
});

test("consuming leaf receives snapshot, status, cumulative deltas and final without exhausting its budget", async () => {
  const value = await fixture();
  try {
    value.retain("saved history", 0);
    const { response } = await value.open();
    const reader = response.body!.getReader();
    expect(event(decoder.decode((await read(reader)).value))).toMatchObject({
      type: "snapshot", messages: [{ text: "saved history" }],
    });
    expect(decoder.decode((await read(reader)).value)).toBe(": connected\n\n");
    value.adapter.hub.publish({
      type: "status", conversationId: value.conversationId, phase: "thinking", label: "Thinking",
    });
    expect(event(decoder.decode((await read(reader)).value))).toMatchObject({ type: "status" });
    // Total delivered bytes exceed the budget, but each consumed frame releases capacity.
    for (let i = 1; i <= 5; i++) {
      const content = "界".repeat(i * 10_000);
      value.delta(content, i === 5);
      expect(event(decoder.decode((await read(reader)).value))).toMatchObject({
        type: "delta", content, final: i === 5,
      });
    }
    value.timers[0]!.tick();
    expect(decoder.decode((await read(reader)).value)).toBe(": ping\n\n");
    expect(value.subscriptions[0]!.unsubscribe).not.toHaveBeenCalled();
    await reader.cancel();
    expectCleanup(value);
  } finally {
    await value.close();
  }
});

test("large initial history below 16 MiB keeps every message and the connected frame", async () => {
  const value = await fixture();
  try {
    // Each retained message must respect the store's 64,000-character limit.
    const texts = ["first", ...Array.from({ length: 93 }, (_, i) => `${i}:${"界".repeat(60_000)}`), "last"];
    texts.forEach((text, i) => value.retain(text, i));
    const { response } = await value.open();
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const snapshot = (await read(reader)).value!;
    expect(snapshot.byteLength).toBeGreaterThan(NORMAL_BUDGET);
    expect(snapshot.byteLength + encoder.encode(": connected\n\n").byteLength).toBeLessThan(HARD_CAP);
    const initial = event(decoder.decode(snapshot));
    expect(initial.type).toBe("snapshot");
    if (initial.type !== "snapshot") throw new Error("Expected snapshot");
    expect(initial.messages.map((message) => message.text)).toEqual(texts);
    expect(decoder.decode((await read(reader)).value)).toBe(": connected\n\n");
    value.delta("live after history", true);
    expect(event(decoder.decode((await read(reader)).value))).toMatchObject({
      type: "delta", content: "live after history", final: true,
    });
    expect(value.subscriptions[0]!.unsubscribe).not.toHaveBeenCalled();
    await reader.cancel();
    expectCleanup(value);
  } finally {
    await value.close();
  }
});

test("stalled large history uses its startup-byte budget and reconnect still returns complete history", async () => {
  const value = await fixture();
  try {
    const texts = Array.from({ length: 10 }, (_, i) => `${i}:${"h".repeat(60_000)}`);
    texts.forEach((text, i) => value.retain(text, i));
    const messages = texts.map((text) => ({ text }));
    const { response } = await value.open();
    const reader = response.body!.getReader();
    value.delta("over the full startup budget");
    const pending = await drain(reader, 610_000);
    expect(pending.frames).toHaveLength(2);
    expect(event(pending.frames[0]!)).toMatchObject({ type: "snapshot", messages });
    expect(pending.frames[1]).toBe(": connected\n\n");
    expectCleanup(value);
    const reconnected = await value.open();
    const next = reconnected.response.body!.getReader();
    expect(event(decoder.decode((await read(next)).value))).toMatchObject({
      type: "snapshot", messages,
    });
    expect(decoder.decode((await read(next)).value)).toBe(": connected\n\n");
    value.delta("recovered", true);
    expect(event(decoder.decode((await read(next)).value))).toMatchObject({ content: "recovered" });
    await next.cancel();
  } finally {
    await value.close();
  }
});

test("initial history exceeding 16 MiB returns a bounded explicit failure without subscribing", async () => {
  const value = await fixture();
  try {
    // UTF-8 bytes, not JS string length, must determine the hard cap.
    for (let i = 0; i < 94; i++) value.retain("界".repeat(60_000), i);
    const { response } = await value.open();
    expect(response.status).toBe(413);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = await response.text();
    expect(encoder.encode(body).byteLength).toBeLessThan(1_024);
    expect(JSON.parse(body)).toMatchObject({ code: "snapshot_too_large" });
    expect(value.subscriptions).toHaveLength(0);
    expect(value.timers).toHaveLength(0);
  } finally {
    await value.close();
  }
});

test("request abort cleans up a leaf even before the queued startup frames are read", async () => {
  const value = await fixture();
  try {
    const { response, abort } = await value.open();
    const reader = response.body!.getReader();
    abort.abort();
    expectCleanup(value);
    value.delta("ignored after abort");
    const pending = await drain(reader, NORMAL_BUDGET);
    expect(pending.frames).toHaveLength(2);
    expect(value.subscriptions[0]!.listener).not.toHaveBeenCalled();
  } finally {
    await value.close();
  }
});
