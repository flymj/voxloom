import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentLinkRunEventsSink, projectWorkerRunEvents } from "../src/app.ts";
import { attachWorkerPrivateTask, PrivateTaskParentLink } from "../src/accounts/private-task-channel.ts";
import { createCachedSyncStreamPort, type StreamCapabilities } from "../src/accounts/personal-tools/run-events/stream-port-cache.ts";
import type { DingTalkBindingIpcPort } from "../src/accounts/dingtalk-binding-channel.ts";
import type { FinalizedSend, MessageTarget, StreamStart, StreamUpdate } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { RuntimeOutputEvent } from "../src/domain.ts";
import type { RuntimePort } from "../src/dispatch/dispatcher.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* already gone */ } } });

type IpcListener = (message: unknown) => void;

interface IpcSide extends DingTalkBindingIpcPort {
  readonly listeners: Set<IpcListener>;
}

function ipcPair(): [IpcSide, IpcSide] {
  const lanes: [Set<IpcListener>, Set<IpcListener>] = [new Set(), new Set()];
  const make = (own: 0 | 1): IpcSide => {
    const side: IpcSide = {
      listeners: lanes[own],
      connected: true,
      send(message: unknown) {
        lanes[own === 0 ? 1 : 0].forEach(listener => listener(message));
        return true;
      },
      on(event, listener) {
        if (event === "message") lanes[own].add(listener);
        return side;
      },
      removeListener(event, listener) {
        if (event === "message") lanes[own].delete(listener);
        return side;
      },
    };
    return side;
  };
  return [make(0), make(1)];
}

const target: MessageTarget = {
  connectionId: "c1", conversationId: "conv-1", conversationKind: "direct",
  senderId: "staff-1", inboundTransportEventId: "inbound-1",
};

test("worker onOutput projects through sendRunEvents into the root service sink", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-rew-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const layout = prepareAccountTenant(resolvePaths(root, {}), crypto.randomUUID());
  const [workerSide, rootSide] = ipcPair();
  const workerLink = attachWorkerPrivateTask({ send: async () => ({ providerMessageId: "m1", mode: "proactive" as const }) }, workerSide, {});
  const pushed: Array<{ runRef: string; envelope: unknown }> = [];
  const service = { pushRunUserEvents(runRef: string, envelope: unknown): void { pushed.push({ runRef, envelope }); } };
  const rootLink = new PrivateTaskParentLink({
    accountId: layout.accountId,
    layout,
    ledger: () => null,
    allowed: () => true,
    send: () => {},
    runEvents: parentLinkRunEventsSink(service),
  });
  rootSide.on("message", message => { rootLink.handle(message); });
  const event: RuntimeOutputEvent = { kind: "delta", outputId: "out-1", delta: "hello", sequence: 1, occurredAt: 1 };
  const base: RuntimePort = {
    resolveIntake: async () => { throw new Error("unused"); },
    run: async (input, options) => {
      await options?.onOutput?.(event);
      return { correlationId: input.correlationId, runtimeSessionId: "s1", runtimeRunId: "r1", status: "completed", resultText: "", errorText: "" };
    },
  };
  const input: GenericRunInput = {
    correlationId: "task-42", sessionScopeId: "scope-1", workspaceId: "ws-1",
    instructionRevision: 1, requestedCapabilities: [], instructions: [], modelId: "m", message: "hi",
  };
  await projectWorkerRunEvents(base, workerLink).run(input, { onOutput: async () => {} });
  expect(pushed.length).toBe(1);
  expect(pushed[0]?.runRef).toBe("task-42");
  expect(pushed[0]?.envelope).toEqual({
    taskId: "task-42",
    runRound: 1,
    events: [{ kind: "body.delta", outputId: "out-1", delta: "hello" }],
  });
  workerLink.close();
  rootLink.stop();
});

test("cached sync stream port prefetches over IPC and invalidates on verdict mtime change", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vox-rsc-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const verdictPath = join(dir, "verdict.json");
  writeFileSync(verdictPath, "{}\n");
  const caps: StreamCapabilities = {
    reaction: false, streamingMessage: true, directSend: true, nativeReply: false,
    finalizedResultCard: false, feedbackActions: false, templateRevision: null, templateDigest: null,
    isolatesStaleUpdates: true,
  };
  let capabilityCalls = 0;
  const ops: string[] = [];
  const port = {
    capabilities: async (_connectionId: string): Promise<StreamCapabilities> => {
      capabilityCalls += 1;
      return caps;
    },
    startStream: async (_input: StreamStart): Promise<void> => { ops.push("start"); },
    updateStream: async (_input: StreamUpdate): Promise<void> => { ops.push("update"); },
    sendFinalized: async (_input: FinalizedSend) => ({ providerMessageId: "p1", mode: "proactive" as const }),
  };
  const cached = await createCachedSyncStreamPort({ port, verdictPath, connectionIds: ["c1"] });
  expect(capabilityCalls).toBe(1);
  expect(cached.capabilities("c1")).toEqual(caps);
  expect(capabilityCalls).toBe(1);
  const start: StreamStart = { target, streamId: "s1", templateId: "t", contentKey: "k", content: "c", title: "t", feedbackEnabled: false };
  await cached.startStream(start);
  const update: StreamUpdate = { connectionId: "c1", streamId: "s1", operationId: "o1", contentKey: "k", content: "c2", full: true, final: false, error: false };
  await cached.updateStream(update);
  expect(ops).toEqual(["start", "update"]);
  const later = new Date(Date.now() + 5_000);
  utimesSync(verdictPath, later, later);
  expect(() => cached.capabilities("c1")).toThrow("stream_capabilities_unavailable");
  await cached.prefetch(["c1"]);
  expect(capabilityCalls).toBeGreaterThanOrEqual(2);
  expect(cached.capabilities("c1")).toEqual(caps);
});
