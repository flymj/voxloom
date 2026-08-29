import { describe, expect, test } from "bun:test";

import {
  AerieCodingRuntime,
} from "../src/aerie/aerie-coding-runtime.ts";
import { AerieExecutionLease } from "../src/aerie/execution-lease.ts";
import type {
  AerieProcessInput,
  AerieProcessPort,
  AerieProcessResult,
} from "../src/aerie/process-port.ts";
import type { AerieCliRecord, AerieRunTerminal } from "../src/aerie/cli-protocol.ts";

function sessionRecord(
  approvalMode: "request_approval" | "full_access" = "request_approval",
): AerieCliRecord {
  return {
    kind: "session_created",
    sourceRepositoryId: "repo-1",
    sessionId: "session-1",
    approvalMode,
    data: {},
  };
}

function acceptedRecord(): AerieCliRecord {
  return {
    kind: "accepted",
    runId: "run-1",
    sessionId: "session-1",
    taskId: "task-1",
    clientRequestId: "voxloom:task-1",
  };
}

function terminalRecord(
  state: "completed" | "waiting" | "partial" | "failed" | "cancelled" = "completed",
): AerieRunTerminal {
  return {
    kind: "terminal",
    command: "run",
    state,
    runId: "run-1",
    sessionId: "session-1",
    taskId: "task-1",
    resumeId: "run-1",
    resultText: state === "completed" ? "done" : "work so far",
    errorText: state === "failed" ? "failed" : "",
    exitCode: state === "completed" ? 0 : state === "partial" ? 4 : state === "cancelled" ? 130 : 3,
    data: {},
  };
}

class ScriptedProcess implements AerieProcessPort {
  readonly calls: AerieProcessInput[] = [];
  constructor(private readonly scripts: AerieCliRecord[][]) {}

  async execute(input: AerieProcessInput): Promise<AerieProcessResult> {
    this.calls.push(input);
    const records = this.scripts.shift();
    if (records === undefined) throw new Error("unexpected Aerie process call");
    for (const record of records) await input.onRecord?.(record);
    const terminal = records.at(-1);
    return {
      records,
      exitCode: terminal?.kind === "terminal" ? terminal.exitCode : 0,
      stderr: "",
    };
  }
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    correlationId: "task-1",
    sessionScopeId: "coding-task:task-1",
    workspaceId: "workspace-1",
    instructionRevision: 1,
    repositoryRoot: "/repository",
    instructions: ["Follow the task and verify it."],
    modelId: "fixture:model",
    message: "inspect the implementation",
    limits: {},
    requiresWrite: false,
    ...overrides,
  };
}

describe("Aerie execution lease", () => {
  test("serializes one data identity FIFO and releases after errors", async () => {
    const lease = new AerieExecutionLease();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = lease.run("identity-1", async () => {
      order.push("first:start");
      await firstGate;
      order.push("first:end");
    });
    const second = lease.run("identity-1", async () => { order.push("second"); });
    const parallel = lease.run("identity-2", async () => { order.push("parallel"); });
    await parallel;
    expect(order).toEqual(["first:start", "parallel"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "parallel", "first:end", "second"]);

    await expect(lease.run("identity-1", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(lease.run("identity-1", async () => "released")).resolves.toBe("released");
  });
});

describe("Aerie coding Runtime adapter", () => {
  test("persists an isolated read session before submitting with the same authority", async () => {
    const process = new ScriptedProcess([
      [sessionRecord()],
      [acceptedRecord(), terminalRecord()],
    ]);
    let persistedSession = "";
    let startedRun = "";
    const runtime = new AerieCodingRuntime({
      process,
      dataIdentity: "identity-1",
      dataDir: "/aerie-data",
    });
    const result = await runtime.runCodingTask(input({
      onSessionPrepared: async (sessionId: string) => { persistedSession = sessionId; },
      onStarted: async (started: { runtimeRunId: string }) => { startedRun = started.runtimeRunId; },
    }) as never);

    expect(process.calls).toHaveLength(2);
    expect(process.calls[0]?.args).toEqual([
      "session", "create", "--model", "fixture:model",
      "--approval-mode", "request_approval", "--json",
    ]);
    expect(process.calls[1]?.args).toEqual([
      "run", "--session", "session-1",
      "--approval-mode", "request_approval",
      "--client-request-id", "voxloom:task-1", "--jsonl",
    ]);
    expect(persistedSession).toBe("session-1");
    expect(startedRun).toBe("run-1");
    expect(process.calls[1]?.stdin).toContain("inspect the implementation");
    expect(result).toMatchObject({
      status: "completed",
      runtimeSessionId: "session-1",
      runtimeRunId: "run-1",
      resultText: "done",
    });
  });

  test("creates a full-access managed worktree for write tasks", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("full_access")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await runtime.runCodingTask(input({ requiresWrite: true }) as never);
    expect(process.calls[0]?.args).toEqual([
      "session", "create", "--model", "fixture:model",
      "--approval-mode", "full_access", "--worktree=auto", "--json",
    ]);
    expect(process.calls[1]?.args).toContain("full_access");
  });

  test("recovers with an existing session or Run without duplicating durable work", async () => {
    const uncertain = new ScriptedProcess([[acceptedRecord(), terminalRecord("partial")]]);
    const runtime = new AerieCodingRuntime({ process: uncertain, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const partial = await runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never);
    expect(uncertain.calls).toHaveLength(1);
    expect(uncertain.calls[0]?.args[0]).toBe("run");
    expect(uncertain.calls[0]?.args).toContain("voxloom:task-1");
    expect(partial).toMatchObject({ status: "partial", runtimeRunId: "run-1" });

    const resumedProcess = new ScriptedProcess([[
      { ...terminalRecord("waiting"), command: "resume" },
    ]]);
    const resumedRuntime = new AerieCodingRuntime({ process: resumedProcess, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const waiting = await resumedRuntime.runCodingTask(input({
      existingSessionId: "session-1",
      existingRunId: "run-1",
    }) as never);
    expect(resumedProcess.calls[0]?.args).toEqual(["resume", "run-1", "--jsonl", "--no-tui"]);
    expect(waiting.status).toBe("waiting");
  });

  test("cancels by durable Run ID", async () => {
    const cancelled = { ...terminalRecord("cancelled"), command: "cancel" as const };
    const process = new ScriptedProcess([[cancelled]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await runtime.cancelCodingTask({ runtimeRunId: "run-1", operationId: "cancel-1" });
    expect(process.calls[0]?.args).toEqual(["cancel", "run-1", "--json"]);
  });
});
