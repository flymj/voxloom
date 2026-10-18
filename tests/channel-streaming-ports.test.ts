import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelStreamingPorts } from "../src/admin/channel-streaming-ports.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { chooseDeliveryMode } from "../src/accounts/personal-tools/run-events/mode.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
import { DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID, type ChannelConnection } from "../src/domain.ts";

const VERDICT = { verifiedAt: 1, connectionId: "conn-1", templateId: DINGTALK_BUILTIN_CODING_CARD_TEMPLATE_ID, createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" };
const CONNECTION = { provider: "chat", streamingCardTemplateId: null, codingCardTemplateId: null } as unknown as ChannelConnection;
const DINGTALK = { provider: "dingtalk", streamingCardTemplateId: null, codingCardTemplateId: null } as unknown as ChannelConnection;
const INTAKE = { connectionId: "conn-1", conversationKind: "direct" } as never;

function fixture(world: { verdict: boolean; connection: ChannelConnection | null; produces: boolean | "pending"; drained: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "streaming-ports-")));
  const verdictPath = join(root, "verdict.json");
  if (world.verdict) writeFileSync(verdictPath, JSON.stringify(VERDICT));
  const log = new RunEventLog(root);
  const sink = new ParentEventSink({ log, taskId: "t1", userId: "u1", isTerminal: () => false });
  const seen: { reads: [string, number, number][]; drains: string[]; owners: string[] } = { reads: [], drains: [], owners: [] };
  const ports = createChannelStreamingPorts({
    service: {
      runEventLog: log,
      get producesRunEvents() {
        if (world.produces === "pending") throw new Error("run_event_support_pending");
        return world.produces;
      },
      taskEventSink: (taskId) => (taskId === "t1" ? sink : null),
      taskProducerDrained: (taskId) => { seen.drains.push(taskId); return world.drained; },
    },
    getConnection: (connectionId, userId) => { seen.owners.push(userId); return connectionId === "conn-1" ? world.connection : null; },
    verdictPath,
  });
  return { root, ports, sink, log, seen, readPage: (taskId: string, after: number, limit: number) => { seen.reads.push([taskId, after, limit]); return ports.readPage(taskId, after, limit); } };
}

test("mode input falls back to legacy when the verdict file is absent", () => {
  const f = fixture({ verdict: false, connection: DINGTALK, produces: true, drained: true });
  try {
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("mode input falls back to legacy when the connection has no card template", () => {
  const f = fixture({ verdict: true, connection: CONNECTION, produces: true, drained: true });
  try {
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("mode input falls back to legacy when the installation cannot produce run events", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: false, drained: true });
  try {
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("mode input chooses streaming once verdict, template and producer line up", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: true, drained: true });
  try {
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("streaming");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("production group admission uses matching E0 and retries unknown producer support", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: true, drained: true });
  try {
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: { connectionId: "conn-1", conversationKind: "group" } as never }))).toBe("streaming");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
  const pending = fixture({ verdict: true, connection: DINGTALK, produces: "pending", drained: true });
  try { expect(() => pending.ports.modeInput({ userId: "u1", intake: { connectionId: "conn-1", conversationKind: "group" } as never })).toThrow("run_event_support_pending"); }
  finally { rmSync(pending.root, { recursive: true, force: true }); }
});

test("mode input rejects E0 evidence from another connection", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: true, drained: true });
  try {
    writeFileSync(join(f.root, "verdict.json"), JSON.stringify({ ...VERDICT, connectionId: "another-connection" }));
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("mode input rejects E0 evidence from another effective card template", () => {
  const f = fixture({ verdict: true, connection: { ...DINGTALK, codingCardTemplateId: "changed-template" }, produces: true, drained: true });
  try {
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("mode input rechecks evidence and template identity on the next admission", () => {
  const connection = { ...DINGTALK, codingCardTemplateId: "custom-template" };
  const f = fixture({ verdict: true, connection, produces: true, drained: true });
  try {
    writeFileSync(join(f.root, "verdict.json"), JSON.stringify({ ...VERDICT, templateId: "custom-template" }));
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("streaming");
    connection.codingCardTemplateId = "replacement-template";
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("sink, read page and drain state delegate to the service round", async () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: true, drained: false });
  try {
    expect(f.ports.sink({ userId: "u1", taskId: "t1" })).toBe(f.sink);
    expect(f.ports.sink({ userId: "u1", taskId: "other" })).toBeNull();
    await f.sink.accept({ source: [{ taskId: "t1", runRound: 1, sourceSeq: 1 }], events: [{ kind: "stage", code: "tool_batch" }] });
    const page = f.readPage("t1", 0, 10);
    expect(page.events).toHaveLength(1);
    expect(f.seen.reads).toEqual([["t1", 0, 10]]);
    expect(f.ports.producerDrained("t1")).toBe(false);
    expect(f.seen.drains).toEqual(["t1"]);
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: INTAKE }))).toBe("streaming");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("connection lookup is scoped to the admitted account", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: true, drained: true });
  try { f.ports.modeInput({ userId: "u1", intake: INTAKE }); expect(f.seen.owners).toEqual(["u1"]); }
  finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a workbench intake streams whenever the installation produces run events: no verdict, no card template", () => {
  const f = fixture({ verdict: false, connection: null, produces: true, drained: true });
  try {
    const input = f.ports.modeInput({ userId: "u1", intake: { connectionId: "wb-1", conversationKind: "direct", provider: "workbench" } as never });
    expect(input).toEqual({ verdict: null, connectionTemplateConfigured: false, producerSupported: true, workbench: true });
    expect(chooseDeliveryMode(input)).toBe("streaming");
    // the connection of a workbench is never looked up in the DingTalk card registry
    expect(f.seen.owners).toEqual([]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a workbench intake stays legacy when the installation cannot produce run events, and a pending probe is the caller's to retry", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: false, drained: true });
  try {
    const input = f.ports.modeInput({ userId: "u1", intake: { connectionId: "conn-1", conversationKind: "direct", provider: "workbench" } as never });
    expect(chooseDeliveryMode(input)).toBe("legacy");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
  const pending = fixture({ verdict: true, connection: DINGTALK, produces: "pending", drained: true });
  try {
    expect(() => pending.ports.modeInput({ userId: "u1", intake: { connectionId: "conn-1", conversationKind: "direct", provider: "workbench" } as never })).toThrow("run_event_support_pending");
  } finally { rmSync(pending.root, { recursive: true, force: true }); }
});

 test("group card admission ignores obsolete shared capability metadata", () => {
  const f = fixture({ verdict: true, connection: DINGTALK, produces: true, drained: true });
  try {
    const input = f.ports.modeInput({ userId: "u1", intake: { connectionId: "conn-1", conversationKind: "group" } as never });
    expect(chooseDeliveryMode(input)).toBe("streaming");
    // even a stray capability source on an old row changes nothing
    expect(chooseDeliveryMode(f.ports.modeInput({ userId: "u1", intake: { connectionId: "conn-1", conversationKind: "group", capabilitySource: { accountId: "u1", pluginIds: ["a1"], bindingEpoch: 1 } } as never }))).toBe("streaming");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
