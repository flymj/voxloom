import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelemetryAttributionStore } from "../src/telemetry/attribution.ts";

const input = { runtimeIdentity: "runtime-a", runtimeSessionId: "session-a", clientRequestId: "voxloom:request-a",
  source: "coding" as const, startedAt: 1_800_000_000_125, agentId: "agent-a", agentRevision: 3,
  installationId: "installation-a", taskId: "task-a", attemptId: "attempt-a", correlationId: "request-a", modelId: "provider:model" };
function fixture(run: (path: string) => void) { const root = mkdtempSync(join(tmpdir(), "voxloom-attribution-")); try { run(join(root, "attribution.sqlite")); } finally { rmSync(root, { recursive: true, force: true }); } }

test("submission attribution survives acceptance before callback and restart", () => fixture(path => {
  let store = new TelemetryAttributionStore(path);
  store.prepare(input); store.close();
  store = new TelemetryAttributionStore(path);
  expect(store.resolve(input)).toMatchObject(input);
  expect(store.forRun(input.runtimeIdentity, "public-run-a")).toBeNull();
  store.bind(input, "public-run-a"); store.close();
  store = new TelemetryAttributionStore(path);
  expect(store.forRun(input.runtimeIdentity, "public-run-a")).toMatchObject({ ...input, publicRunId: "public-run-a" });
  store.bind(input, "public-run-a"); expect(store.pending(input.runtimeIdentity)).toEqual([]);
  store.close();
}));

test("identical request IDs in other sessions or Runtime identities remain isolated", () => fixture(path => {
  const store = new TelemetryAttributionStore(path);
  try {
    store.prepare(input);
    const otherSession = { ...input, runtimeSessionId: "session-b", agentId: "agent-b", installationId: "installation-b" };
    const otherRuntime = { ...input, runtimeIdentity: "runtime-b", agentId: "agent-c" };
    store.prepare(otherSession); store.prepare(otherRuntime);
    store.bind(input, "public-run-a"); store.bind(otherRuntime, "public-run-a");
    expect(store.resolve(otherSession)?.agentId).toBe("agent-b");
    expect(store.forRun("runtime-a", "public-run-a")?.agentId).toBe("agent-a");
    expect(store.forRun("runtime-b", "public-run-a")?.agentId).toBe("agent-c");
    expect(store.pending("runtime-a")).toHaveLength(1);
    expect(store.resolve({ ...input, clientRequestId: "absent" })).toBeNull();
  } finally { store.close(); }
}));

test("prepared identity is immutable and accepted aliases cannot cross owners", () => fixture(path => {
  const store = new TelemetryAttributionStore(path);
  try {
    store.prepare(input); store.prepare({ ...input, startedAt: input.startedAt + 100 });
    expect(store.resolve(input)?.startedAt).toBe(input.startedAt);
    expect(() => store.prepare({ ...input, agentId: "other" })).toThrow("attribution conflict");
    expect(() => store.prepare({ ...input, attemptId: "other" })).toThrow("attribution conflict");
    store.bind(input, "public-run-a");
    expect(() => store.bind(input, "different-public-run")).toThrow("binding conflict");
    const reply = { ...input, clientRequestId: "voxloom:reply", correlationId: "reply", startedAt: input.startedAt + 50 };
    store.prepare(reply); store.bind(reply, "public-run-a");
    expect(store.forRun(input.runtimeIdentity, "public-run-a")?.correlationId).toBe("request-a");
    const different = { ...input, clientRequestId: "voxloom:other", agentId: "other" };
    store.prepare(different);
    expect(() => store.bind(different, "public-run-a")).toThrow("owner conflict");
    expect(store.resolve(different)?.publicRunId).toBeNull();
    expect(() => store.bind({ ...input, clientRequestId: "missing" }, "public-run")).toThrow("Unknown submission");
  } finally { store.close(); }
}));

test("recovery keyset does not skip records when earlier pending pages bind", () => fixture(path => {
  const store = new TelemetryAttributionStore(path);
  try {
    for (let i = 0; i < 4; i++) store.prepare({ ...input, clientRequestId: "request-" + i });
    const first = store.pending(input.runtimeIdentity, 2);
    expect(first.at(-1)!.submissionOrder).toBe(2);
    for (const row of first) store.bind(row, "run-" + row.clientRequestId);
    const second = store.pending(input.runtimeIdentity, 2, first.at(-1)!.submissionOrder);
    expect(second.map(row => row.clientRequestId)).toEqual(["request-2", "request-3"]);
    for (const row of second) store.bind(row, "run-" + row.clientRequestId);
    expect(store.pending(input.runtimeIdentity)).toEqual([]);
  } finally { store.close(); }
}));

test("a same-millisecond reply cannot displace the first originating submission", () => fixture(path => {
  let store = new TelemetryAttributionStore(path);
  const origin = { ...input, clientRequestId: "z-origin", correlationId: "origin" };
  const reply = { ...input, clientRequestId: "a-reply", correlationId: "reply" };
  store.prepare(origin); store.bind(origin, "run-one");
  store.prepare(reply); store.bind(reply, "run-one"); store.close();
  store = new TelemetryAttributionStore(path);
  expect(store.forRun(input.runtimeIdentity, "run-one")?.correlationId).toBe("origin");
  store.close();
}));

test("a clock rollback cannot replace the first submission's origin", () => fixture(path => {
  const store = new TelemetryAttributionStore(path);
  try {
    store.prepare(input); store.bind(input, "run-one");
    const reply = { ...input, clientRequestId: "reply-after-clock-adjustment", startedAt: input.startedAt - 1000, correlationId: "reply", source: "analysis" as const };
    store.prepare(reply); store.bind(reply, "run-one");
    expect(store.forRun(input.runtimeIdentity, "run-one")).toMatchObject({ correlationId: "request-a", source: "coding", startedAt: input.startedAt });
  } finally { store.close(); }
}));

test("only allowlisted attribution is persisted and pending work is paginated", () => fixture(path => {
  const store = new TelemetryAttributionStore(path);
  try {
    store.prepare({ ...input, message: "SECRET-PROMPT-ONLY", token: "SECRET-TOKEN-ONLY", requestDigest: "SECRET-DIGEST-ONLY" } as typeof input);
    for (let i = 0; i < 5; i++) store.prepare({ ...input, clientRequestId: "request-" + i, correlationId: "correlation-" + i, startedAt: input.startedAt + i + 1 });
    expect(store.pending(input.runtimeIdentity, 2, 0).map(row => row.clientRequestId)).toEqual([input.clientRequestId, "request-0"]);
    expect(store.pending(input.runtimeIdentity, 2, 2).map(row => row.clientRequestId)).toEqual(["request-1", "request-2"]);
    expect(() => store.pending(input.runtimeIdentity, 0)).toThrow();
    expect(() => store.prepare({ ...input, runtimeSessionId: "bad\nidentity" })).toThrow();
    expect(() => store.prepare({ ...input, startedAt: NaN })).toThrow();
  } finally { store.close(); }
  const bytes = readFileSync(path).toString("utf8");
  expect(bytes).not.toContain("SECRET-PROMPT-ONLY"); expect(bytes).not.toContain("SECRET-TOKEN-ONLY"); expect(bytes).not.toContain("SECRET-DIGEST-ONLY");
}));
