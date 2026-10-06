import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelStreamingPorts } from "../src/admin/channel-streaming-ports.ts";
import { RunEventLog } from "../src/accounts/personal-tools/run-events/log-store.ts";
import { chooseDeliveryMode } from "../src/accounts/personal-tools/run-events/mode.ts";
import { ParentEventSink } from "../src/accounts/personal-tools/run-events/parent-sink.ts";
import type { ChannelConnection } from "../src/domain.ts";

const VERDICT = { verifiedAt: 1, connectionId: "c", templateId: "t", createIdempotent: true, resumeUpdateByStreamId: true, terminalRetryOk: true, isolatesStaleUpdates: true, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" };
const CONNECTION = { provider: "chat", streamingCardTemplateId: null, codingCardTemplateId: null } as unknown as ChannelConnection;
const DINGTALK = { provider: "dingtalk", streamingCardTemplateId: null, codingCardTemplateId: null } as unknown as ChannelConnection;
const INTAKE = { connectionId: "conn-1" } as never;

function fixture(world: { verdict: boolean; connection: ChannelConnection | null; produces: boolean; drained: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "streaming-ports-")));
  const verdictPath = join(root, "verdict.json");
  if (world.verdict) writeFileSync(verdictPath, JSON.stringify(VERDICT));
  const log = new RunEventLog(root);
  const sink = new ParentEventSink({ log, taskId: "t1", userId: "u1", isTerminal: () => false });
  const seen: { reads: [string, number, number][]; drains: string[] } = { reads: [], drains: [] };
  const ports = createChannelStreamingPorts({
    service: {
      runEventLog: log,
      producesRunEvents: world.produces,
      taskEventSink: (taskId) => (taskId === "t1" ? sink : null),
      taskProducerDrained: (taskId) => { seen.drains.push(taskId); return world.drained; },
    },
    getConnection: (connectionId) => (connectionId === "conn-1" ? world.connection : null),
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
