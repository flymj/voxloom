import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AerieCodingRuntime,
  AerieRetryableError,
} from "../src/aerie/aerie-coding-runtime.ts";
import { AerieExecutionLease } from "../src/aerie/execution-lease.ts";
import { AerieProcessError } from "../src/aerie/process-port.ts";
import type {
  AerieProcessInput,
  AerieProcessPort,
  AerieProcessResult,
} from "../src/aerie/process-port.ts";
import type { AerieCliRecord, AerieRunTerminal } from "../src/aerie/cli-protocol.ts";
import { Registry } from "../src/storage/registry.ts";
import { normalizeReturnedRunScope, startup, type RunKnowledgeScopeCoordinator, type RunKnowledgeScopeRequest } from "../src/knowledge/run-knowledge-scope.ts";

const emptyScope = { schema_version: "flyclaw.runtime.mcp-scope.v1" as const, server_ids: [] as string[] };
const scopeArgs = ["--mcp-scope-json", JSON.stringify(emptyScope)];
const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const publicRow = (id: string, run_scoped = false) => ({ id, enabled: true, run_scoped, status: "connected" as const, available: true });

// Existing legacy behavior tests have an explicitly retained denial, not an
// implicit grant minted on resume. Fresh private-scope tests use the real store.
function savedScopes(): RunKnowledgeScopeCoordinator {
  const prepared = { scopeId: "saved-denial", kbIds: [], mcp_scope: emptyScope };
  return {
    prepare: async () => { throw new Error("must not prepare a historical Run"); },
    lookup: () => prepared,
    assertReturned: (_identity, run) => {
      if (JSON.stringify(normalizeReturnedRunScope(run)) !== JSON.stringify(emptyScope)) throw new Error("Knowledge scope mismatch");
      return prepared;
    },
    close: async () => {},
  };
}

class ScopeProcess implements AerieProcessPort {
  readonly calls: AerieProcessInput[] = [];
  readonly configs = new Map<string, Record<string, unknown>>();
  repositoryId = "repo-actual-child";
  sessions = [{ sessionId: "session-1", repositoryId: this.repositoryId }];
  failure: "inventory" | "upsert" | "run" | undefined;
  acceptedScope: unknown = undefined;
  terminalScope: unknown = undefined;
  async execute(command: AerieProcessInput): Promise<AerieProcessResult> {
    this.calls.push(command);
    const action = command.args[0];
    const arg = (name: string) => command.args[command.args.indexOf(name) + 1]!;
    if (this.failure && command.args.includes(this.failure)) throw new Error("SECRET-BEARER transport http://secret.invalid");
    let records: AerieCliRecord[];
    if (action === "session") {
      records = command.args[1] === "create"
        ? [{ ...sessionRecord("request_approval"), repositoryId: this.repositoryId, data: { session: { repository_id: this.repositoryId } } } as AerieCliRecord]
        : [{ kind: "session_list", sessions: this.sessions }];
    } else if (action === "config") {
      if (command.args[2] === "upsert") {
        const id = arg("--id"); this.configs.set(id, JSON.parse(command.stdin));
        records = [{ kind: "mcp_upsert", id, status: "upserted" }];
      } else {
        const privateIds = JSON.parse(arg("--run-scoped-ids-json")) as string[];
        const servers = [publicRow("project"), publicRow("knowloom"), publicRow("voxloom-web"), ...[...this.configs.keys()].filter(id => privateIds.includes(id)).map(id => publicRow(id, true))];
        records = [{ kind: "mcp_inventory", inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers, total: servers.length, complete: true } }];
      }
    } else {
      const mcpScope = command.args.includes("--mcp-scope-json") ? JSON.parse(arg("--mcp-scope-json")) : undefined;
      const accepted = { ...acceptedRecord(), mcpScope: this.acceptedScope === undefined ? mcpScope : this.acceptedScope } as AerieCliRecord;
      const terminal = { ...terminalRecord(), command: action, mcpScope: this.terminalScope === undefined ? mcpScope : this.terminalScope } as AerieRunTerminal;
      records = action === "resume" ? [terminal] : [accepted, terminal];
    }
    for (const record of records) await command.onRecord?.(record);
    return { records, exitCode: 0, stderr: "SECRET-BEARER stderr" };
  }
}

async function scopeFixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-scope-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite3"));
  cleanup.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Agent", instructions: "Answer", modelId: "fixture:model", knowloomKbs: ["kb_a", "kb_b"] });
  registry.createConnection({ connectionId: "c1", displayName: "D", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  const coordinator = await startup({ root, registry, connection: () => { throw new Error("must not read account token in host"); } });
  cleanup.push(() => coordinator.close());
  const process = new ScopeProcess();
  const requests: RunKnowledgeScopeRequest[] = [];
  const knowledgeScopes: RunKnowledgeScopeCoordinator = { ...coordinator, prepare: async (request, adapter) => { requests.push(request); return coordinator.prepare(request, adapter); } };
  const runtime = new AerieCodingRuntime({ process, dataIdentity: root, dataDir: root, knowledgeScopes });
  const task = input({ agentId: agent.agentId, installationId: installation.installationId, instructionRevision: agent.revision, knowloomKbs: ["kb_a"], telemetry: { agentId: "spoof", installationId: "spoof", knowloomKbs: ["kb_b"] } });
  return { root, registry, agent, installation, process, coordinator, requests, runtime, task };
}

type StoreUpsert = (options: {
  repository_id: string;
  name: string;
  config: Record<string, unknown>;
  repository_root: string;
}) => Promise<unknown>;

type InventoryRow = {
  id: string;
  enabled: boolean;
  run_scoped: boolean;
  status: "connected" | "disabled" | "failed" | "unknown";
  available: boolean;
};

// The retirement write must be accepted by the REAL Runtime store and must
// actually rewrite the public record, so the config lane of this port is
// backed by the agent-core CodingMcpStore instead of a synthetic receipt.
class StoreBackedScopeProcess extends ScopeProcess {
  constructor(
    readonly storePath: string,
    readonly storeRoot: string,
    private readonly storeUpsert: StoreUpsert,
  ) {
    super();
  }

  private inventoryRows(privateIds: readonly string[]): InventoryRow[] {
    const payload = existsSync(this.storePath)
      ? JSON.parse(readFileSync(this.storePath, "utf8")) as {
          repositories?: Record<string, { servers?: Record<string, Record<string, unknown>> }>;
        }
      : {};
    const servers = Object.values(payload.repositories?.[this.repositoryId]?.servers ?? {});
    const rows: InventoryRow[] = servers.map((server) => ({
      id: String(server["id"] ?? ""),
      enabled: server["enabled"] === true,
      run_scoped: server["run_scoped"] === true,
      status: (["connected", "disabled", "failed"].includes(String(server["status"]))
        ? String(server["status"])
        : "unknown") as InventoryRow["status"],
      available: server["enabled"] === true && server["status"] === "connected",
    }));
    return [
      ...rows,
      ...[...this.configs.keys()]
        .filter((id) => privateIds.includes(id))
        .map((id) => publicRow(id, true) as InventoryRow),
    ];
  }

  async execute(command: AerieProcessInput): Promise<AerieProcessResult> {
    if (command.args[0] !== "config") return super.execute(command);
    this.calls.push(command);
    let records: AerieCliRecord[];
    if (command.args[2] === "upsert") {
      const id = command.args[command.args.indexOf("--id") + 1]!;
      if (id === "knowloom") {
        // Consumer contract: the real store validates the retirement config
        // and persists it with replace semantics.
        await this.storeUpsert({
          repository_id: this.repositoryId,
          name: id,
          config: JSON.parse(command.stdin) as Record<string, unknown>,
          repository_root: this.storeRoot,
        });
      } else {
        this.configs.set(id, JSON.parse(command.stdin) as Record<string, unknown>);
      }
      records = [{ kind: "mcp_upsert", id, status: "upserted" }];
    } else {
      const privateIds = JSON.parse(command.args[command.args.indexOf("--run-scoped-ids-json") + 1]!) as string[];
      const servers = this.inventoryRows(privateIds);
      records = [{
        kind: "mcp_inventory",
        inventory: {
          schema_version: "flyclaw.runtime.mcp-inventory.v1",
          servers,
          total: servers.length,
          complete: true,
        },
      }];
    }
    for (const record of records) await command.onRecord?.(record);
    return { records, exitCode: 0, stderr: "" };
  }
}

async function legacyRetirementFixture(seedLegacyKnowloom: boolean, failRetirement = false) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-legacy-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite3"));
  cleanup.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Agent", instructions: "Answer", modelId: "fixture:model", knowloomKbs: ["kb_a"] });
  registry.createConnection({ connectionId: "c1", displayName: "D", clientId: "app-1", robotCode: "robot-1", secretRef: "dingtalk/c1", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: "g1", conversationKind: "group", displayName: "G", seenAt: 1 });
  const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
  const storePath = join(root, "coding", "mcp-integrations.json");
  mkdirSync(join(root, "coding"), { recursive: true });
  const legacyToken = "legacy-account-bearer-do-not-ship";
  const discovery = { protocol_version: "2025-06-18", server_info: { name: "fixture", version: "1.0" }, instructions: "", capabilities: { tools: {} }, tools: [] };
  const publicServer = (id: string, extra: Record<string, unknown> = {}) => ({
    id, label: id, enabled: true, timeout: 30, tool_prefix: id,
    default_risk_level: "medium", status: "connected", error: "", tools: [],
    resources: [], resource_templates: [], transport: "streamable_http",
    url: `http://127.0.0.1:8100/${id}/`, headers: {},
    discovery, discovery_digest: "", config_digest: "", probed_at: 1, ...extra,
  });
  writeFileSync(storePath, JSON.stringify({
    schema_version: "flyclaw.coding.mcp.v2",
    repositories: {
      "repo-actual-child": {
        servers: {
          project: publicServer("project"),
          // Exactly what the deleted persistAerieKnowloomMcp used to leave
          // behind in every repository that ever ran: an enabled public
          // server carrying the account-wide bearer in its headers.
          ...(seedLegacyKnowloom
            ? { knowloom: publicServer("knowloom", { label: "KnowLoom", headers: { Authorization: `Bearer ${legacyToken}` } }) }
            : {}),
        },
      },
    },
  }, null, 2));
  const modulePath = join(import.meta.dir, "../node_modules/@aerie/agent-core/src/rpc-server/mcp-integrations.ts");
  const { CodingMcpStore } = await import(modulePath) as {
    CodingMcpStore: new (path: string) => { upsert: StoreUpsert };
  };
  const process = new StoreBackedScopeProcess(storePath, root, (options) => {
    if (failRetirement && options.name === "knowloom") return Promise.reject(new Error("control lane unavailable"));
    // A fresh store per control call, like a fresh CLI process per invocation.
    return new CodingMcpStore(storePath).upsert(options);
  });
  const coordinator = await startup({ root, registry, connection: () => { throw new Error("must not read account token in host"); } });
  cleanup.push(() => coordinator.close());
  const runtime = new AerieCodingRuntime({ process, dataIdentity: root, dataDir: root, knowledgeScopes: coordinator });
  const task = input({ agentId: agent.agentId, installationId: installation.installationId, instructionRevision: agent.revision, knowloomKbs: ["kb_a"] });
  return { root, storePath, legacyToken, process, runtime, task, agent, installation };
}

function sessionRecord(
  approvalMode: "request_approval" | "full_access" = "full_access",
): AerieCliRecord {
  return {
    kind: "session_created",
    sourceRepositoryId: "repo-1",
    repositoryId: approvalMode === "full_access" ? "repo-worktree" : "repo-1",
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
    mcpScope: emptyScope,
    runId: "run-1",
    sessionId: "session-1",
    taskId: "task-1",
    clientRequestId: "voxloom:task-1",
  };
}

function replacementAcceptedRecord(): Extract<AerieCliRecord, { kind: "accepted" }> {
  return {
    kind: "accepted",
    mcpScope: emptyScope,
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
    mcpScope: emptyScope,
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
  test("new external runs know common builtins without receiving host paths or self-operation authority", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "private-host-identity", dataDir: "/private/host-data", knowledgeScopes: savedScopes() });
    await runtime.runCodingTask(input({ message: "inspect the requested change" }) as never);

    const prompt = process.calls[1]!.stdin;
    expect(prompt).toContain("inspect the requested change");
    // PR #4: external runs get the host boundary rules; the VoxLoom capability essay only on a product turn.
    expect(prompt).toContain("不会随任务消息传递");
    expect(prompt).not.toMatch(/定时任务|scheduled tasks/i);
    expect(prompt).toMatch(/技能|skill/i);
    expect(prompt).not.toContain("private-host-identity");
    expect(prompt).not.toContain("/private/host-data");
    expect(prompt).not.toContain("host_skills.load");
  });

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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
    expect(payload.message).toContain("不会随任务消息传递");
    expect(payload.message).not.toMatch(/定时任务|scheduled tasks/i);
    expect(payload.message).not.toContain("cGl4ZWxz");
    expect(command.args.join(" ")).not.toContain("cGl4ZWxz");
    expect(startedRun).toBe("run-1");
  });

  test("resumes an accepted image run without submitting its attachments again", async () => {
    const process = new ScriptedProcess([[{ ...terminalRecord(), command: "resume" }]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    await runtime.runCodingTask(input({
      existingSessionId: "session-1", existingRunId: "run-1",
      attachments: [{ mime: "image/png", filename: "screen.png", dataBase64: "cGl4ZWxz" }],
    }) as never);
    expect(process.calls[0]?.args).toEqual(["resume", "run-1", ...scopeArgs, "--jsonl", "--no-tui"]);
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
      "--client-request-id", "voxloom:task-1", ...scopeArgs, "--jsonl",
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

  test("private control binds actual session repository, preserves public tools and carries credentials only on control stdin", async () => {
    const f = await scopeFixture();
    f.process.configs.set("historical-private", {});
    await f.runtime.runCodingTask(f.task as never);
    expect(f.process.calls.map(call => call.args.slice(0, 3))).toEqual([
      ["session", "create", "--model"], ["config", "mcp", "inventory"], ["config", "mcp", "upsert"], ["config", "mcp", "upsert"], ["config", "mcp", "inventory"], ["run", "--session", "session-1"],
    ]);
    const controls = f.process.calls.filter(call => call.args[0] === "config");
    for (const command of controls) expect(command.args[command.args.indexOf("--repository") + 1]).toBe("repo-actual-child");
    expect(controls[0]!.args).toContain("[]"); expect(controls[0]!.stdin).toBe("");
    // The legacy public knowloom entry is retired on the same trusted lane,
    // disabled and header-less, before any scoped bearer exists.
    const retirement = controls[1]!;
    expect(retirement.args[retirement.args.indexOf("--id") + 1]).toBe("knowloom");
    expect(retirement.args).toContain("--config-stdin");
    expect(JSON.parse(retirement.stdin)).toMatchObject({ type: "http", enabled: false, headers: {} });
    expect(retirement.stdin).not.toContain("Authorization");
    const upsert = controls[2]!; const config = JSON.parse(upsert.stdin);
    expect(upsert.args).toContain("--config-stdin");
    expect(Object.keys(config).sort()).toEqual(["bearerToken", "enabled", "headers", "run_scoped", "timeout", "type", "url"]);
    expect(config.run_scoped).toBe(true);
    const privateId = upsert.args[upsert.args.indexOf("--id") + 1]!;
    expect(controls[3]!.args).toContain(JSON.stringify([privateId]));
    const run = f.process.calls.at(-1)!;
    expect(JSON.parse(run.args[run.args.indexOf("--mcp-scope-json") + 1]!)).toEqual({ ...emptyScope, server_ids: [privateId, "project"].sort() });
    const bearer = config.headers.Authorization;
    expect(bearer).toMatch(/^Bearer /);
    expect(config.bearerToken).toBe(bearer.slice(7));
    expect(config.headers["x-voxloom-knowledge-token"]).toBe(config.bearerToken);
    for (const command of f.process.calls) {
      expect(JSON.stringify([command.args, command.environment])).not.toContain(bearer);
      if (command !== upsert) expect(command.stdin).not.toContain(bearer);
      expect(JSON.stringify([command.args, command.environment])).not.toContain(config.bearerToken);
      if (command !== upsert) expect(command.stdin).not.toContain(config.bearerToken);
    }
    expect(run.stdin).toContain("KNOWLOOM"); expect(run.stdin).toContain("kb_a");
    expect(run.stdin).not.toContain("mcp_scope");
    expect(f.requests).toEqual([{ executor: "aerie", sessionScopeId: f.task.sessionScopeId, correlationId: f.task.correlationId, agentId: f.agent.agentId, revision: f.agent.revision, installationId: f.installation.installationId, requestedKbIds: ["kb_a"], webAccessEnabled: false }]);
    expect(existsSync(join(f.root, "coding", "mcp-integrations.json"))).toBe(false);
  });

  test("the first scoped prepare retires the legacy public knowloom bearer in the real store", async () => {
    const f = await legacyRetirementFixture(true);
    const result = await f.runtime.runCodingTask(f.task as never);
    expect(result.status).toBe("completed");
    const raw = readFileSync(f.storePath, "utf8");
    // The account-wide bearer written by the deleted persist path is gone from
    // public disk state, and the entry survives only disabled and header-less.
    expect(raw).not.toContain(f.legacyToken);
    expect(raw).not.toContain("Authorization");
    const payload = JSON.parse(raw) as {
      repositories: Record<string, { servers: Record<string, Record<string, unknown>> }>;
    };
    const servers = payload.repositories["repo-actual-child"]!.servers;
    expect(servers["knowloom"]).toMatchObject({ id: "knowloom", enabled: false, status: "disabled", headers: {} });
    // Replace semantics keep the sibling public server intact.
    expect(servers["project"]).toMatchObject({ id: "project", enabled: true, status: "connected" });
    // The retirement rode the trusted `config mcp upsert --config-stdin` lane
    // and happened before the scoped bearer was upserted.
    const upserts = f.process.calls.filter(call => call.args[0] === "config" && call.args[2] === "upsert");
    expect(upserts.length).toBeGreaterThanOrEqual(2);
    expect(upserts[0]!.args[upserts[0]!.args.indexOf("--id") + 1]).toBe("knowloom");
    expect(upserts[0]!.args).toContain("--config-stdin");
    expect(upserts[1]!.args[upserts[1]!.args.indexOf("--id") + 1]).not.toBe("knowloom");
    for (const call of f.process.calls) {
      expect(JSON.stringify([call.args, call.environment])).not.toContain(f.legacyToken);
    }
  });

  test("legacy retirement is one-shot per repository, not once per run", async () => {
    const f = await legacyRetirementFixture(true);
    expect((await f.runtime.runCodingTask(f.task as never)).status).toBe("completed");
    // A new session scope mints a new Run identity, so the scope lookup misses
    // and prepare (with its retirement step) runs again.
    const second = { ...f.task, sessionScopeId: "coding-task:task-2" };
    expect((await f.runtime.runCodingTask(second as never)).status).toBe("completed");
    // The retired row is disabled and header-less, so it must stop matching:
    // re-writing it on every run spends a control subprocess forever.
    const retirements = f.process.calls.filter(call =>
      call.args[0] === "config" && call.args[2] === "upsert"
      && call.args[call.args.indexOf("--id") + 1] === "knowloom");
    expect(retirements).toHaveLength(1);
  });

  test("a failed legacy retirement degrades to one bounded diagnostic and never strands the run", async () => {
    const stderr: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { stderr.push(String(chunk)); return true; }) as never);
    cleanup.push(() => spy.mockRestore());
    const f = await legacyRetirementFixture(true, true);
    expect((await f.runtime.runCodingTask(f.task as never)).status).toBe("completed");
    const second = { ...f.task, sessionScopeId: "coding-task:task-3" };
    expect((await f.runtime.runCodingTask(second as never)).status).toBe("completed");
    // Cleanup is hygiene, not a precondition: the scoped bearer is still issued
    // and the run still completes, and the untouched row is retried next run.
    const scoped = f.process.calls.filter(call =>
      call.args[0] === "config" && call.args[2] === "upsert"
      && call.args[call.args.indexOf("--id") + 1] !== "knowloom");
    expect(scoped.length).toBeGreaterThanOrEqual(2);
    const lines = stderr.filter(line => line.includes("legacy knowloom retirement"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(f.legacyToken);
    expect(lines[0]).not.toContain("control lane unavailable");
  });

  test("retirement never creates a public knowloom entry where none existed", async () => {
    const f = await legacyRetirementFixture(false);
    const result = await f.runtime.runCodingTask(f.task as never);
    expect(result.status).toBe("completed");
    const raw = readFileSync(f.storePath, "utf8");
    expect(raw).not.toContain("knowloom");
    const payload = JSON.parse(raw) as {
      repositories: Record<string, { servers: Record<string, unknown> }>;
    };
    expect(Object.keys(payload.repositories["repo-actual-child"]!.servers)).toEqual(["project"]);
    expect(f.process.calls.some(call =>
      call.args[0] === "config" && call.args[2] === "upsert" &&
      call.args[call.args.indexOf("--id") + 1] === "knowloom")).toBe(false);
  });

  test("discovers an existing session with list --all before preparing a new Run", async () => {
    const f = await scopeFixture();
    await f.runtime.runCodingTask({ ...f.task, existingSessionId: "session-1", existingChildRunIds: ["legacy-child"] } as never);
    expect(f.process.calls[0]!.args).toEqual(["session", "list", "--all", "--json"]);
    expect(f.process.calls.filter(call => call.args[0] === "config").every(call => call.args.includes("repo-actual-child"))).toBe(true);
    for (const sessions of [[], [{ sessionId: "session-1", repositoryId: "a" }, { sessionId: "session-1", repositoryId: "b" }]]) {
      const invalid = await scopeFixture(); invalid.process.sessions = sessions;
      await expect(invalid.runtime.runCodingTask({ ...invalid.task, existingSessionId: "session-1" } as never)).rejects.toThrow(/repository|session/);
      expect(invalid.process.calls).toHaveLength(1);
    }
  });

  test("missing capability preflight prevents private upsert, preparation and model execution", async () => {
    const f = await scopeFixture(); f.process.failure = "inventory";
    let caught: unknown;
    try { await f.runtime.runCodingTask(f.task as never); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error); expect(String(caught)).toContain("MCP control");
    expect(String(caught)).not.toMatch(/SECRET|http/); expect((caught as Error).cause).toBeUndefined();
    expect(f.process.calls.map(call => call.args[0])).toEqual(["session", "config"]);
    expect(f.process.configs.size).toBe(0); expect(f.requests).toHaveLength(0);
  });

  test("upsert and scoped execution failures never expose private transport diagnostics", async () => {
    for (const phase of ["upsert", "run"] as const) {
      const f = await scopeFixture(); f.process.failure = phase;
      let caught: unknown;
      try { await f.runtime.runCodingTask(f.task as never); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error); expect(String(caught)).not.toMatch(/SECRET|http/);
      expect((caught as Error).cause).toBeUndefined();
    }
  });

  test("prepared ACK-loss retry and resume use saved selection without refreshing control or authority", async () => {
    const f = await scopeFixture();
    await f.runtime.runCodingTask(f.task as never);
    const originalRun = f.process.calls.at(-1)!;
    f.process.calls.length = 0;
    f.registry.updateAgent(f.agent.agentId, f.agent.revision, { knowloomKbs: ["kb_b"] });
    f.process.configs.clear();
    for (const existingRunId of [undefined, "run-1"]) {
      await f.runtime.runCodingTask({ ...f.task, knowloomKbs: ["kb_b"], existingSessionId: "session-1", existingRunId } as never);
    }
    expect(f.requests).toHaveLength(1);
    expect(f.process.calls.map(call => call.args[0])).toEqual(["run", "resume"]);
    for (const command of f.process.calls) expect(command.args[command.args.indexOf("--mcp-scope-json") + 1]).toBe(originalRun.args[originalRun.args.indexOf("--mcp-scope-json") + 1]);
    expect(f.process.calls[1]!.stdin).toBe("");
  });

  test("activation resend replays the private saved selection and stable replacement ID without inventing evidence", async () => {
    for (const allowActivationResend of [false, true]) {
      const f = await scopeFixture();
      await f.runtime.runCodingTask(f.task as never);
      const scope = JSON.parse(f.process.calls.at(-1)!.args[f.process.calls.at(-1)!.args.indexOf("--mcp-scope-json") + 1]!);
      const incompatible: AerieRunTerminal = { ...terminalRecord("failed"), command: "error", state: "unavailable", exitCode: 69, data: { code: "run_activation_incompatible" } };
      delete incompatible.mcpScope;
      const replacement: AerieRunTerminal = { ...terminalRecord(), command: "resend", runId: "run-2", replacesRunId: "run-1", mcpScope: scope, codingResult: { ...terminalRecord().codingResult!, runId: "run-2" } };
      const accepted = { ...replacementAcceptedRecord(), mcpScope: scope };
      const process = new ScriptedProcess(allowActivationResend ? [[incompatible], [accepted, replacement], [incompatible], [accepted, replacement]] : [[incompatible]]);
      let checks = 0;
      const runtime = new AerieCodingRuntime({ process, dataIdentity: f.root, dataDir: f.root, knowledgeScopes: {
        ...f.coordinator,
        prepare: async () => { throw new Error("must not prepare on resend"); },
        assertReturned: (identity, run) => { checks++; return f.coordinator.assertReturned(identity, run); },
      } });
      const resumed = { ...f.task, existingSessionId: "session-1", existingRunId: "run-1", allowActivationResend };
      const result = await runtime.runCodingTask(resumed as never);
      expect(result.status).toBe(allowActivationResend ? "completed" : "waiting");
      expect(checks).toBe(allowActivationResend ? 2 : 0);
      if (allowActivationResend) {
        await runtime.runCodingTask(resumed as never);
        expect(process.calls[1]!.args).toEqual(process.calls[3]!.args);
        expect(process.calls[1]!.args).toContain("voxloom:task-1:resend:run-1");
      }
      for (const call of process.calls) {
        expect(call.args).toContain(JSON.stringify(scope));
        expect(call.stdin).toBe("");
      }
    }
  });

  test("missing accepted or resume scope evidence never falls back to a saved grant", async () => {
    for (const resume of [false, true]) {
      const accepted = acceptedRecord(); delete accepted.mcpScope;
      const terminal = terminalRecord(); delete terminal.mcpScope; terminal.command = "resume";
      const process = new ScriptedProcess(resume ? [[terminal]] : [[accepted]]);
      const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
      let started = false;
      await expect(runtime.runCodingTask(input({ existingSessionId: "session-1", ...(resume ? { existingRunId: "run-1" } : {}), onStarted: async () => { started = true; } }) as never)).rejects.toThrow(/scope/i);
      expect(started).toBe(false);
    }
  });

  test("no explicit CodingTask KB authority never inherits telemetry or current Agent bindings", async () => {
    const f = await scopeFixture();
    await f.runtime.runCodingTask({ ...f.task, agentId: undefined, installationId: undefined, knowloomKbs: undefined } as never);
    expect(f.requests).toEqual([{ executor: "aerie", sessionScopeId: f.task.sessionScopeId, correlationId: f.task.correlationId, webAccessEnabled: false }]);
    // The only control write is the header-less retirement of the legacy
    // public knowloom entry; without KB authority no scoped server is upserted.
    expect([...f.process.configs.keys()]).toEqual(["knowloom"]);
    expect(f.process.configs.get("knowloom")).toMatchObject({ enabled: false, headers: {} });
    expect(f.process.calls.filter(call => call.args.includes("inventory")).every(call => call.args.includes("[]"))).toBe(true);
    expect(f.process.calls.at(-1)!.args).toContain(JSON.stringify({ ...emptyScope, server_ids: ["project"] }));
  });

  test("unknown historical Runs cannot acquire today's grant or even attempt resume", async () => {
    for (const withCoordinator of [true, false]) {
      const f = await scopeFixture();
      const runtime = withCoordinator ? f.runtime : new AerieCodingRuntime({ process: f.process, dataIdentity: f.root, dataDir: f.root });
      await expect(runtime.runCodingTask({ ...f.task, existingSessionId: "session-1", existingRunId: "run-legacy", knowloomKbs: [] } as never)).rejects.toThrow(/saved|scope/i);
      expect(f.requests).toHaveLength(0); expect(f.process.calls).toHaveLength(0);
    }
  });

  test("scope mismatch or omission is rejected before onStarted and at terminal", async () => {
    for (const phase of ["accepted", "terminal"] as const) {
      for (const mismatch of [null, emptyScope, { ...emptyScope, server_ids: ["other-private"] }]) {
        const f = await scopeFixture(); let started = false;
        if (phase === "accepted") f.process.acceptedScope = mismatch; else f.process.terminalScope = mismatch;
        await expect(f.runtime.runCodingTask({ ...f.task, onStarted: async () => { started = true; } } as never)).rejects.toThrow(/scope/i);
        expect(started).toBe(phase === "terminal");
      }
    }
  });

  test("without coordinator KB requests fail closed and no-KB standalone calls send explicit denial", async () => {
    const process = new ScriptedProcess([]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data" });
    await expect(runtime.runCodingTask(input({ knowloomKbs: ["kb_a"] }) as never)).rejects.toThrow(/scope|coordinator/i);
    expect(process.calls).toHaveLength(0);
    const standalone = new ScopeProcess();
    await new AerieCodingRuntime({ process: standalone, dataIdentity: "identity-1", dataDir: "/aerie-data" }).runCodingTask(input() as never);
    expect(standalone.calls.at(-1)!.args).toEqual(expect.arrayContaining(scopeArgs));
  });

  test("creates a full-access direct-checkout session for write tasks", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("full_access")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    await runtime.runCodingTask(input({
      requiresWrite: true,
      limits: { max_wall_seconds: 90, max_effects: 12 },
    }) as never);
    expect(process.calls[1]?.args).toEqual(expect.arrayContaining([
      "--max-wall-seconds", "90", "--max-effects", "12",
    ]));
    expect(process.calls[1]?.timeoutMs).toBe(100_000);
  });

  test("follows an unbounded Run without an implicit process deadline", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    await runtime.runCodingTask(input() as never);

    expect(process.calls[1]?.timeoutMs).toBeNull();
    expect(process.calls[1]?.args).not.toContain("--max-wall-seconds");
    expect(process.calls[0]?.timeoutMs).toBeGreaterThan(0);
  });

  test("preserves a requested Run deadline longer than thirty minutes", async () => {
    const process = new ScriptedProcess([
      [sessionRecord("request_approval")],
      [acceptedRecord(), terminalRecord()],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    await runtime.runCodingTask(input({ limits: { max_wall_seconds: 3600 } }) as never);

    expect(process.calls[1]?.args).toEqual(expect.arrayContaining(["--max-wall-seconds", "3600"]));
    expect(process.calls[1]?.timeoutMs).toBe(3_610_000);
  });

  test("resumes an unbounded Run without an implicit process deadline", async () => {
    const process = new ScriptedProcess([[{ ...terminalRecord(), command: "resume" }]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    await runtime.runCodingTask(input({ existingSessionId: "session-1", existingRunId: "run-1" }) as never);

    expect(process.calls[0]?.timeoutMs).toBeNull();
  });

  test("recovers with an existing session or Run without duplicating durable work", async () => {
    const uncertain = new ScriptedProcess([[acceptedRecord(), terminalRecord("partial")]]);
    const runtime = new AerieCodingRuntime({ process: uncertain, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    const partial = await runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never);
    expect(uncertain.calls).toHaveLength(1);
    expect(uncertain.calls[0]?.args[0]).toBe("run");
    expect(uncertain.calls[0]?.args).toContain("voxloom:task-1");
    expect(partial).toMatchObject({ status: "completed", runtimeRunId: "run-1" });

    const resumedProcess = new ScriptedProcess([[
      { ...terminalRecord("waiting"), command: "resume" },
    ]]);
    const resumedRuntime = new AerieCodingRuntime({ process: resumedProcess, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    const waiting = await resumedRuntime.runCodingTask(input({
      existingSessionId: "session-1",
      existingRunId: "run-1",
      existingChildRunIds: ["repo-worktree"],
      allowActivationResend: true,
      requiresWrite: true,
    }) as never);
    expect(resumedProcess.calls[0]?.args).toEqual(["resume", "run-1", ...scopeArgs, "--jsonl", "--no-tui"]);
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    const result = await runtime.runCodingTask(input({
      requiresWrite: true,
      existingSessionId: "session-1",
      existingRunId: "run-1",
      existingChildRunIds: ["repo-worktree"],
      allowActivationResend: true,
      onStarted: async (value: { runtimeRunId: string }) => { started = value.runtimeRunId; },
    }) as never);

    expect(process.calls.map((call) => call.args)).toEqual([
      ["resume", "run-1", ...scopeArgs, "--jsonl", "--no-tui"],
      [
        "resend", "run-1",
        "--client-request-id", "voxloom:task-1:resend:run-1",
        ...scopeArgs,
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });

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
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });

    await expect(runtime.runCodingTask(input({
      onStarted: async () => { started = true; },
    }) as never)).rejects.toThrow("expected Run lineage");
    expect(started).toBe(false);
  });

  test("resumes a direct-checkout write task without discovering a worktree", async () => {
    const process = new ScriptedProcess([
      [{ ...terminalRecord(), command: "resume" }],
    ]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    const completed = await runtime.runCodingTask(input({
      requiresWrite: true,
      existingSessionId: "session-1",
      existingRunId: "run-1",
    }) as never);
    expect(process.calls.map((call) => call.args)).toEqual([
      ["resume", "run-1", ...scopeArgs, "--jsonl", "--no-tui"],
    ]);
    expect(completed.childRuns).toEqual([]);
  });

  test("cancels by durable Run ID", async () => {
    const cancelled = { ...terminalRecord("cancelled"), command: "cancel" as const };
    const process = new ScriptedProcess([[cancelled]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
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
              // Mirrors BunAerieProcessPort: an aborted follower dies with the
              // durable abort code, which must survive to the coordinator's
              // persisted failure detail instead of a generic message.
              reject(new AerieProcessError("aerie_process_aborted", "Aerie process was aborted"));
            }, { once: true });
          });
        }
        const cancelled = { ...terminalRecord("cancelled"), command: "cancel" as const };
        return { records: [cancelled], exitCode: 130, stderr: "" };
      },
    };
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    const running = runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never);
    await acceptedGate;
    await runtime.cancelCodingTask({ runtimeRunId: "run-1", operationId: "cancel-1" });
    expect(aborted).toBe(true);
    const caught = await running.then(() => null, (error: unknown) => error);
    expect(caught).toBeInstanceOf(AerieProcessError);
    expect((caught as AerieProcessError).code).toBe("aerie_process_aborted");
    expect((caught as Error).message).toBe("Aerie process was aborted");
  });

  test("process lifecycle failures keep their durable AerieProcessError code", async () => {
    for (const code of ["aerie_process_timeout", "aerie_process_aborted", "aerie_output_overflow"] as const) {
      const failure = new AerieProcessError(code, "fixed lifecycle diagnostic");
      const process: AerieProcessPort = {
        execute: async (command) => {
          if (command.args[0] === "session") {
            return { records: [sessionRecord("request_approval")], exitCode: 0, stderr: "" };
          }
          throw failure;
        },
      };
      const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
      const caught = await runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never)
        .then(() => null, (error: unknown) => error);
      // The exact instance survives: the coordinator persists error.message as
      // the durable failure detail, so timeouts, cancellations and overflows
      // must stay distinguishable from scope violations.
      expect(caught).toBe(failure);
      expect((caught as AerieProcessError).code).toBe(code);
    }
  });

  test("a CLI error envelope keeps its redacted detail as the durable failure message", async () => {
    const errorTerminal: AerieRunTerminal = {
      ...terminalRecord("failed"),
      command: "error",
      state: "failed",
      errorText: "gateway rejected token=SUPERSECRETVALUE while calling Bearer ANOTHERSECRETVALUE",
      data: { code: "upstream_failed", message: "gateway rejected", exit_code: 5 },
    };
    const process = new ScriptedProcess([[errorTerminal]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    const caught = await runtime.runCodingTask(input({ existingSessionId: "session-1", existingRunId: "run-1" }) as never)
      .then(() => null, (error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("Aerie scoped execution failed: ");
    expect(message).toContain("gateway rejected");
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain("SUPERSECRETVALUE");
    expect(message).not.toContain("ANOTHERSECRETVALUE");
  });

  test("keeps temporary executor outcomes retryable with the same durable identity", async () => {
    const temporary = { ...terminalRecord("failed"), state: "temporary" as const, exitCode: 75 };
    const process = new ScriptedProcess([[acceptedRecord(), temporary]]);
    const runtime = new AerieCodingRuntime({ process, dataIdentity: "identity-1", dataDir: "/aerie-data", knowledgeScopes: savedScopes() });
    await expect(runtime.runCodingTask(input({ existingSessionId: "session-1" }) as never))
      .rejects.toBeInstanceOf(AerieRetryableError);
  });
});
