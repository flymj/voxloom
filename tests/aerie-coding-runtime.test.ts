import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AerieCodingRuntime,
  AerieRetryableError,
} from "../src/aerie/aerie-coding-runtime.ts";
import { AerieExecutionLease } from "../src/aerie/execution-lease.ts";
import type {
  AerieProcessInput,
  AerieProcessPort,
  AerieProcessResult,
} from "../src/aerie/process-port.ts";
import type { AerieCliRecord, AerieRunTerminal } from "../src/aerie/cli-protocol.ts";
import { authenticatedKnowLoom } from "./fixtures/knowloom-mcp.ts";

function sessionRecord(
  approvalMode: "request_approval" | "full_access" = "full_access",
): AerieCliRecord {
  return {
    kind: "session_created",
    sourceRepositoryId: "repo-1",
    sessionId: "session-1",
    approvalMode,
    data: {
      session: {
        repository_id: approvalMode === "full_access" ? "repo-worktree" : "repo-1",
      },
    },
  };
}

function acceptedRecord(): Extract<AerieCliRecord, { kind: "accepted" }> {
  return {
    kind: "accepted",
    runId: "run-1",
    sessionId: "session-1",
    taskId: "task-1",
    clientRequestId: "voxloom:task-1",
  };
}

function replacementAcceptedRecord(): Extract<AerieCliRecord, { kind: "accepted" }> {
  return {
    kind: "accepted",
    runId: "run-2",
    sessionId: "session-1",
    taskId: "task-2",
    clientRequestId: "voxloom:task-1:resend:run-1",
    replacesRunId: "run-1",
  };
}

function terminalRecord(
  state: "completed" | "waiting" | "partial" | "failed" | "cancelled" = "completed",
): AerieRunTerminal {
  const codingStatus = state === "partial" ? "completed" : state === "waiting" ? "waiting_user" : state;
  const useful = state === "completed" || state === "partial";
  return {
    kind: "terminal",
    command: "run",
    state: state === "partial" ? "completed" : state,
    runId: "run-1",
    sessionId: "session-1",
    taskId: "task-1",
    resumeId: "run-1",
    resultText: state === "completed" ? "done" : "work so far",
    errorText: state === "failed" ? "failed" : "",
    exitCode: useful ? 0 : state === "cancelled" ? 130 : state === "failed" ? 5 : 3,
    data: {},
    codingResult: {
      schemaVersion: "aerie.coding-result.v1",
      runId: "run-1",
      status: codingStatus,
      summary: useful ? (state === "partial" ? "work so far" : "done") : "",
      details: useful ? (state === "partial" ? "work so far" : "done") : "",
      proposedQuality: useful ? (state === "partial" ? "with_gaps" : "complete") : null,
      facts: [],
      evidence: useful ? [{ kind: "source", label: "source", locator: "src:main", digest: "sha256:evidence" }] : [],
      artifacts: [],
      gaps: state === "partial" ? ["source evidence unavailable"] : [],
      waitingQuestion: state === "waiting" ? "work so far" : null,
      error: state === "failed" ? { code: "failed", message: "failed", retryable: false } : null,
    },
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

  test("serializes separate lease instances inside one process", async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-lease-"));
    const lockFile = join(root, "executor.lock");
    const firstLease = new AerieExecutionLease({ lockFile });
    const secondLease = new AerieExecutionLease({ lockFile });
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    try {
      const first = firstLease.run("identity-1", async () => {
        order.push("first:start");
        await firstGate;
        order.push("first:end");
      });
      while (order.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      const second = secondLease.run("identity-1", async () => { order.push("second"); });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(order).toEqual(["first:start"]);
      releaseFirst();
      await Promise.all([first, second]);
      expect(order).toEqual(["first:start", "first:end", "second"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("serializes independent processes through SQLite locking", async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-process-lease-"));
    const lockFile = join(root, "executor.sqlite");
    const eventsFile = join(root, "events.log");
    const worker = join(import.meta.dir, "fixtures/aerie-lease-worker.ts");
    const spawnWorker = (label: string, holdMs: number) => Bun.spawn([
      process.execPath,
      worker,
      lockFile,
      eventsFile,
      label,
      String(holdMs),
    ], { stdout: "pipe", stderr: "pipe" });
    try {
      const first = spawnWorker("first", 250);
      const deadline = Date.now() + 2_000;
      while (
        (!existsSync(eventsFile) || !readFileSync(eventsFile, "utf8").includes("first:start")) &&
        Date.now() < deadline
      ) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(readFileSync(eventsFile, "utf8")).toContain("first:start");
      const second = spawnWorker("second", 1);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(readFileSync(eventsFile, "utf8").trim().split("\n")).toEqual(["first:start"]);
      expect(await first.exited).toBe(0);
      expect(await second.exited).toBe(0);
      expect(readFileSync(eventsFile, "utf8").trim().split("\n")).toEqual([
        "first:start",
        "first:end",
        "second:start",
        "second:end",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps the host event loop responsive while another process owns the lease", async () => {
    const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-responsive-lease-"));
    const lockFile = join(root, "executor.sqlite");
    const eventsFile = join(root, "events.log");
    const worker = join(import.meta.dir, "fixtures/aerie-lease-worker.ts");
    try {
      const holder = Bun.spawn([
        process.execPath,
        worker,
        lockFile,
        eventsFile,
        "holder",
        "150",
      ], { stdout: "pipe", stderr: "pipe" });
      const deadline = Date.now() + 2_000;
      while (
        (!existsSync(eventsFile) || !readFileSync(eventsFile, "utf8").includes("holder:start")) &&
        Date.now() < deadline
      ) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(readFileSync(eventsFile, "utf8")).toContain("holder:start");

      const observed: string[] = [];
      const responsiveness = new Promise<void>((resolve) => {
        setTimeout(() => {
          observed.push("host:responsive");
          resolve();
        }, 20);
      });
      const lease = new AerieExecutionLease({ lockFile, acquireTimeoutMs: 1_000 });
      await lease.run("identity-1", async () => {
        observed.push("lease:acquired");
      });
      await responsiveness;
      expect(await holder.exited).toBe(0);
      expect(observed).toEqual(["host:responsive", "lease:acquired"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Aerie coding Runtime adapter", () => {
  test("rejects Agent-owned Skills before spawning the external Aerie CLI", async () => {
    const process = new ScriptedProcess([]);
    const runtime = new AerieCodingRuntime({
      process,
      dataIdentity: "identity-1",
      dataDir: "/aerie-data",
    });

    await expect(runtime.runCodingTask(input({
      agentId: "00000000-0000-4000-8000-000000000001",
      skills: [{ name: "repository-workflow", digest: "a".repeat(64) }],
    }) as never)).rejects.toThrow(/does not support this scope/u);
    expect(process.calls).toHaveLength(0);
  });

  test("rejects an explicit repository scope before spawning the legacy Aerie CLI", async () => {
    const process = new ScriptedProcess([]);
    const runtime = new AerieCodingRuntime({
      process,
      dataIdentity: "identity-1",
      dataDir: "/aerie-data",
    });

    await expect(runtime.runCodingTask(input({
      repositories: [
        { repositoryId: "repo-a", rootPath: "/repo-a", accessMode: "read_only" },
        { repositoryId: "repo-b", rootPath: "/repo-b", accessMode: "controlled_write" },
      ],
      defaultRepositoryId: "repo-a",
    }) as never)).rejects.toThrow(/does not support repository scope/u);
    expect(process.calls).toHaveLength(0);
  });

  test("transfers image bytes as structured stdin without putting them in the prompt or argv", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    let startedRun = "";
    await runtime.runCodingTask(input({
      message: "inspect this screenshot",
      attachments: [{ mime: "image/png", filename: "screen.png", dataBase64: "cGl4ZWxz" }],
      onStarted: async (started: { runtimeRunId: string }) => { startedRun = started.runtimeRunId; },
    }) as never);

    const command = process.calls[1]!;
    expect(command.args).toContain("--input-format");
    expect(command.args[command.args.indexOf("--input-format") + 1]).toBe("json");
    const payload = JSON.parse(command.stdin);
    expect(payload.attachments).toEqual([
      { kind: "image", mime: "image/png", filename: "screen.png", data: "cGl4ZWxz" },
    ]);
    expect(payload.message).toContain("inspect this screenshot");
    expect(payload.message).not.toContain("cGl4ZWxz");
    expect(command.args.join(" ")).not.toContain("cGl4ZWxz");
    expect(startedRun).toBe("run-1");
  });

  test("resumes an accepted image run without submitting its attachments again", async () => {
    const process = new ScriptedProcess([[{ ...terminalRecord(), command: "resume" }]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await runtime.runCodingTask(input({
      existingSessionId: "session-1", existingRunId: "run-1",
      attachments: [{ mime: "image/png", filename: "screen.png", dataBase64: "cGl4ZWxz" }],
    }) as never);
    expect(process.calls[0]?.args).toEqual(["resume", "run-1", "--jsonl", "--no-tui"]);
    expect(process.calls[0]?.stdin).toBe("");
  });

  test("rejects a frozen TaskSpec whose authority digest changed", async () => {
    const process = new ScriptedProcess([]);
    const runtime = new AerieCodingRuntime({
      process,
      dataIdentity: "identity-1",
      dataDir: "/aerie-data",
    });
    const taskSpec = {
      schemaVersion: "voxloom.coding-task-spec.v1",
      taskSpecId: "task-1:attempt:1:spec",
      taskId: "task-1",
      attemptId: "task-1:attempt:1",
      goal: "inspect implementation",
      constraints: ["read only"],
      acceptanceCriteria: ["return evidence"],
      references: [],
      permissionSnapshot: {
        permissionSnapshotId: "task-1:attempt:1:authority",
        attemptId: "task-1:attempt:1",
        accessMode: "read_only",
        capabilities: ["coding"],
        limits: {
          maxConcurrentTasks: null,
          maxChildAgentsPerTask: null,
          maxTaskRuntimeSeconds: null,
          maxChildRuntimeSeconds: null,
          maxToolCallsPerTask: null,
        },
        codingWorkspaceId: "workspace-1",
        codingWorkspaceRevision: 1,
        codingWorkspaceRootDigest: "sha256:root",
        toolCatalogDigest: "sha256:tools",
        knowledgeRevisions: [],
        authorizedBy: "user-1",
        authorizedAt: 1,
        expiresAt: null,
        snapshotDigest: "sha256:expected-authority",
      },
      workspace: {
        workspaceId: "workspace-1",
        displayName: "Repository",
        rootDigest: "sha256:root",
        worktreeMode: "none",
      },
      requestedOutputs: ["answer"],
      specDigest: "sha256:spec",
    };

    await expect(runtime.runCodingTask(input({
      attemptId: "task-1:attempt:1",
      taskSpec,
      taskSpecDigest: "sha256:spec",
      authorityDigest: "sha256:changed-authority",
      effectiveInputDigest: "sha256:input",
    }) as never)).rejects.toThrow("authority digest");
    expect(process.calls).toHaveLength(0);
  });

  test("persists an isolated read session before submitting with the same authority", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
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
      taskBrief: {
        schemaVersion: "voxloom.coding-task-brief.v1",
        intention: "explain why UI ignores the configured home",
        steps: ["trace UI path resolution", "compare it with the CLI"],
        deliverables: ["root cause with source evidence"],
        source: "model",
      },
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
      "--access-mode", "read_only",
      "--client-request-id", "voxloom:task-1", "--jsonl",
    ]);
    expect(persistedSession).toBe("session-1");
    expect(startedRun).toBe("run-1");
    expect(process.calls[1]?.stdin).toContain("inspect the implementation");
    expect(process.calls[1]?.stdin).toContain("explain why UI ignores the configured home");
    expect(process.calls[1]?.stdin).toContain("trace UI path resolution");
    expect(process.calls[1]?.stdin).toContain("root cause with source evidence");
    expect(result).toMatchObject({
      status: "completed",
      runtimeSessionId: "session-1",
      runtimeRunId: "run-1",
      resultText: "done",
    });
    expect(process.calls[1]?.stdin).toContain("Do not wait for Plan approval");
  });

  test("injects KnowLoom instructions and persists MCP for a bound repository", async () => {
    const mcp = authenticatedKnowLoom();
    const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-knowloom-"));
    const repositoryRoot = join(root, "repo");
    const dataDir = join(root, "aerie-data");
    mkdirSync(repositoryRoot, { recursive: true });
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({
      process,
      dataIdentity: "identity-1",
      dataDir,
      knowloomConnection: () => ({ url: mcp.url, token: mcp.token() }),
    });
    try {
      await runtime.runCodingTask(input({
        repositoryRoot,
        knowloomKbs: ["kb_9b2a4a05629b4261a31eafce396d7af5"],
      }) as never);
      expect(process.calls[1]?.stdin).toContain("KNOWLOOM");
      expect(process.calls[1]?.stdin).toContain("kb_9b2a4a05629b4261a31eafce396d7af5");
      expect(process.calls[1]?.stdin).toContain("Do not wait for Plan approval");
      expect(process.calls[1]?.stdin).not.toContain(mcp.token());
      expect(existsSync(join(dataDir, "coding", "mcp-integrations.json"))).toBe(true);
      const payload = JSON.parse(
        readFileSync(join(dataDir, "coding", "mcp-integrations.json"), "utf8"),
      ) as { repositories: Record<string, { servers: Record<string, Record<string, unknown>> }> };
      const servers = Object.values(payload.repositories)[0]?.servers;
      expect(servers?.knowloom).toMatchObject({
        id: "knowloom",
        url: mcp.url,
        headers: { Authorization: `Bearer ${mcp.token()}` },
        status: "connected",
      });
    } finally {
      await mcp.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("creates a full-access direct-checkout session for write tasks", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("full_access")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const result = await runtime.runCodingTask(input({ requiresWrite: true }) as never);
    expect(process.calls[0]?.args).toEqual([
      "session", "create", "--model", "fixture:model",
      "--approval-mode", "full_access", "--json",
    ]);
    expect(process.calls[1]?.args).toContain("full_access");
    expect(result.childRuns).toEqual([]);
  });

  test("uses the versioned coding result without trusting Aerie delivery receipts", async () => {
    const completedWithoutDelivery = terminalRecord();
    completedWithoutDelivery.data = {};
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), completedWithoutDelivery],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await expect(runtime.runCodingTask(input() as never)).resolves.toMatchObject({
      status: "completed",
      resultText: "done",
      codingResult: { schemaVersion: "aerie.coding-result.v1", status: "completed" },
    });
  });

  test("rejects a terminal Run without its versioned coding result", async () => {
    const missingResult = terminalRecord();
    delete missingResult.codingResult;
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), missingResult],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await expect(runtime.runCodingTask(input() as never)).rejects.toThrow(
      "versioned coding result",
    );
  });

  test("merges a managed worktree only after a verified Aerie receipt", async () => {
    const process = new ScriptedProcess([[
      {
        kind: "worktree_merged",
        merged: true,
        mergedHead: "abc1234",
        removed: true,
        branchDeleted: true,
      },
    ]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await expect(runtime.mergeCodingChild({
      installationId: "installation-1",
      runtimeTaskId: "run-1",
      childRunId: "repo-worktree",
    })).resolves.toEqual({
      status: "merged",
      commit: "abc1234",
      removed: true,
      branchDeleted: true,
    });
    expect(process.calls[0]?.args).toEqual([
      "worktree", "merge", "repo-worktree", "--remove", "--delete-branch", "--json",
    ]);
  });

  test("forwards Runtime wall-clock and effect ceilings", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("full_access")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await runtime.runCodingTask(input({
      requiresWrite: true,
      limits: { max_wall_seconds: 90, max_effects: 12 },
    }) as never);
    expect(process.calls[1]?.args).toEqual(expect.arrayContaining([
      "--max-wall-seconds", "90", "--max-effects", "12",
    ]));
    expect(process.calls[1]?.timeoutMs).toBe(100_000);
  });

  test("recovers with an existing session or Run without duplicating durable work", async () => {
    const uncertain = new ScriptedProcess([[acceptedRecord(), terminalRecord("partial")]]);
    const runtime = new AerieCodingRuntime({ process: uncertain, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const partial = await runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never);
    expect(uncertain.calls).toHaveLength(1);
    expect(uncertain.calls[0]?.args[0]).toBe("run");
    expect(uncertain.calls[0]?.args).toContain("voxloom:task-1");
    expect(partial).toMatchObject({ status: "completed", runtimeRunId: "run-1" });

    const resumedProcess = new ScriptedProcess([[
      { ...terminalRecord("waiting"), command: "resume" },
    ]]);
    const resumedRuntime = new AerieCodingRuntime({ process: resumedProcess, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const waiting = await resumedRuntime.runCodingTask(input({
      existingSessionId: "session-1",
      existingRunId: "run-1",
      existingChildRunIds: ["repo-worktree"],
      allowActivationResend: true,
      requiresWrite: true,
    }) as never);
    expect(resumedProcess.calls[0]?.args).toEqual(["resume", "run-1", "--jsonl", "--no-tui"]);
    expect(waiting.status).toBe("waiting");
    expect(waiting.childRuns[0]).toMatchObject({
      runtimeRunId: "repo-worktree",
      status: "waiting",
    });
  });

  test("explicitly resends a cross-activation Run while preserving its session and worktree", async () => {
    const incompatible: AerieRunTerminal = {
      kind: "terminal",
      command: "error",
      state: "unavailable",
      runId: "",
      sessionId: "",
      taskId: "",
      resumeId: "",
      resultText: "",
      errorText: "Run belongs to a different activation",
      exitCode: 69,
      data: {
        code: "run_activation_incompatible",
        message: "Run belongs to a different activation",
        exit_code: 69,
      },
    };
    const replacement = terminalRecord();
    replacement.command = "resend";
    replacement.runId = "run-2";
    replacement.taskId = "task-2";
    replacement.resumeId = "run-2";
    replacement.replacesRunId = "run-1";
    replacement.codingResult = { ...replacement.codingResult!, runId: "run-2" };
    replacement.data = {
      delivery: { status: "completed", agent_run_id: "run-2" },
      replaces_run_id: "run-1",
    };
    const process = new ScriptedProcess([
      [incompatible],
      [replacementAcceptedRecord(), replacement],
    ]);
    let started = "";
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const result = await runtime.runCodingTask(input({
      requiresWrite: true,
      existingSessionId: "session-1",
      existingRunId: "run-1",
      existingChildRunIds: ["repo-worktree"],
      allowActivationResend: true,
      onStarted: async (value: { runtimeRunId: string }) => { started = value.runtimeRunId; },
    }) as never);

    expect(process.calls.map((call) => call.args)).toEqual([
      ["resume", "run-1", "--jsonl", "--no-tui"],
      [
        "resend", "run-1",
        "--client-request-id", "voxloom:task-1:resend:run-1",
        "--jsonl",
      ],
    ]);
    expect(started).toBe("run-2");
    expect(result).toMatchObject({
      status: "completed",
      runtimeSessionId: "session-1",
      runtimeRunId: "run-2",
      resumeId: "run-2",
      childRuns: [expect.objectContaining({ runtimeRunId: "repo-worktree" })],
      replacement: {
        sourceRunId: "run-1",
        requestId: "voxloom:task-1:resend:run-1",
      },
    });
  });

  test("parks an activation mismatch for explicit operator approval instead of resending", async () => {
    const incompatible: AerieRunTerminal = {
      kind: "terminal",
      command: "error",
      state: "unavailable",
      runId: "",
      sessionId: "",
      taskId: "",
      resumeId: "",
      resultText: "",
      errorText: "Run belongs to a different activation",
      exitCode: 69,
      data: {
        code: "run_activation_incompatible",
        message: "Run belongs to a different activation",
        exit_code: 69,
      },
    };
    const process = new ScriptedProcess([[incompatible]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const result = await runtime.runCodingTask(input({
      existingSessionId: "session-1",
      existingRunId: "run-1",
    }) as never);

    expect(process.calls).toHaveLength(1);
    expect(result).toMatchObject({
      status: "waiting",
      runtimeSessionId: "session-1",
      runtimeRunId: "run-1",
      resumeId: "run-1",
    });
    expect(result.errorText).toContain("explicit operator approval");
  });

  test("rejects a foreign replacement acceptance before persisting its Run", async () => {
    const incompatible: AerieRunTerminal = {
      kind: "terminal",
      command: "error",
      state: "unavailable",
      runId: "",
      sessionId: "",
      taskId: "",
      resumeId: "",
      resultText: "",
      errorText: "activation changed",
      exitCode: 69,
      data: { code: "run_activation_incompatible", exit_code: 69 },
    };
    const foreign = replacementAcceptedRecord();
    foreign.replacesRunId = "run-other";
    const process = new ScriptedProcess([[incompatible], [foreign]]);
    let started = false;
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });

    await expect(runtime.runCodingTask(input({
      existingSessionId: "session-1",
      existingRunId: "run-1",
      allowActivationResend: true,
      onStarted: async () => { started = true; },
    }) as never)).rejects.toThrow("expected Run lineage");
    expect(started).toBe(false);
  });

  test("rejects replacement lineage on a normal fresh admission", async () => {
    const foreign = acceptedRecord();
    foreign.replacesRunId = "run-other";
    const process = new ScriptedProcess([[sessionRecord("request_approval")], [foreign]]);
    let started = false;
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });

    await expect(runtime.runCodingTask(input({
      onStarted: async () => { started = true; },
    }) as never)).rejects.toThrow("expected Run lineage");
    expect(started).toBe(false);
  });

  test("resumes a direct-checkout write task without discovering a worktree", async () => {
    const process = new ScriptedProcess([
      [{ ...terminalRecord(), command: "resume" }],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const completed = await runtime.runCodingTask(input({
      requiresWrite: true,
      existingSessionId: "session-1",
      existingRunId: "run-1",
    }) as never);
    expect(process.calls.map((call) => call.args)).toEqual([
      ["resume", "run-1", "--jsonl", "--no-tui"],
    ]);
    expect(completed.childRuns).toEqual([]);
  });

  test("cancels by durable Run ID", async () => {
    const cancelled = { ...terminalRecord("cancelled"), command: "cancel" as const };
    const process = new ScriptedProcess([[cancelled]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await runtime.cancelCodingTask({ runtimeRunId: "run-1", operationId: "cancel-1" });
    expect(process.calls[0]?.args).toEqual(["cancel", "run-1", "--json"]);
  });

  test("interrupts an active follower before issuing durable cancellation", async () => {
    let accepted!: () => void;
    const acceptedGate = new Promise<void>((resolve) => { accepted = resolve; });
    let aborted = false;
    const process: AerieProcessPort = {
      execute: async (command) => {
        if (command.args[0] === "run") {
          await command.onRecord?.(acceptedRecord());
          accepted();
          await new Promise<void>((_resolve, reject) => {
            command.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("active follower aborted"));
            }, { once: true });
          });
        }
        const cancelled = { ...terminalRecord("cancelled"), command: "cancel" as const };
        return { records: [cancelled], exitCode: 130, stderr: "" };
      },
    };
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    const running = runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never);
    await acceptedGate;
    await runtime.cancelCodingTask({ runtimeRunId: "run-1", operationId: "cancel-1" });
    expect(aborted).toBe(true);
    await expect(running).rejects.toThrow("active follower aborted");
  });

  test("keeps temporary executor outcomes retryable with the same durable identity", async () => {
    const temporary = { ...terminalRecord("failed"), state: "temporary" as const, exitCode: 75 };
    const process = new ScriptedProcess([[acceptedRecord(), temporary]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await expect(runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never))
      .rejects.toBeInstanceOf(AerieRetryableError);
  });
});
