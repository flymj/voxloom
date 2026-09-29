// Plan 2's deliverable, observed live: a hand-created `executorKind: "qca"` coding
// task runs end to end through the real scheduler/router/executor against the
// live QCA platform and brings the remote answer home.
//
// Run: bun scripts/qca-task-run.ts [--agent <agent_id>] [--request "<text>"]
// Requires VOXLOOM_QCA_ENDPOINT and VOXLOOM_QCA_PAT. The token is never printed.
// Uses a throwaway data directory; one turn costs real credits.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodingTaskService } from "../src/coding/task-service.ts";
import { CodingTaskScheduler } from "../src/coding/task-scheduler.ts";
import { CodingTaskExecutorRouter } from "../src/coding/executor-router.ts";
import { QcaTaskExecutor } from "../src/qca/qca-task-executor.ts";
import { FetchQcaHttpPort } from "../src/qca/http-port.ts";
import { QcaClient } from "../src/qca/qca-client.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const WALL_BOUND_MS = 300_000;
const TICK_MS = 500;

function required(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`${name} must be set`);
  return value;
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

function emit(step: string, finding: unknown): void {
  process.stdout.write(`${JSON.stringify({ [step]: finding })}\n`);
}

const client = new QcaClient({
  port: new FetchQcaHttpPort({
    endpoint: required("VOXLOOM_QCA_ENDPOINT"),
    token: required("VOXLOOM_QCA_PAT"),
  }),
});

const agents = await client.listAgents();
const wantedAgent = argValue("--agent");
const remoteAgent = wantedAgent === undefined
  ? agents[0]
  : agents.find((agent) => agent.id === wantedAgent);
if (remoteAgent === undefined) throw new Error("no QCA agent is available");
const environments = await client.listEnvironments();
const environment = environments[0];
emit("resolved", {
  agent: { id: remoteAgent.id, name: remoteAgent.name, version: remoteAgent.version },
  environmentId: environment?.id ?? "",
});

const root = mkdtempSync(join(tmpdir(), "voxloom-qca-task-run-"));
let exitCode = 0;
try {
  const registry = Registry.open(join(root, "registry.sqlite"));
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  const facade = registry.createAgent({
    displayName: "Facade",
    instructions: "Delegate remote questions.",
    modelId: "live:unused",
    capabilityPacks: ["assistant", "coding"],
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
  });
  registry.createConnection({
    connectionId: "c1",
    displayName: "Live run",
    clientId: `qca-run-${crypto.randomUUID()}`,
    robotCode: "robot",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "c1",
    conversationId: "qca-live",
    conversationKind: "group",
    displayName: "qca-live",
    seenAt: Date.now(),
  });
  const installation = registry.bindGroup("c1", "qca-live", facade.agentId, null);
  const request = argValue("--request") ??
    "请用一句话回答：你是谁，你运行在哪个平台上？";
  const accepted = registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "c1",
    transportEventId: `qca-live-${Date.now()}`,
    conversationId: "qca-live",
    conversationKind: "group",
    conversationTitle: "qca-live",
    senderId: "operator",
    senderDisplayName: "Operator",
    mentioned: true,
    messageType: "text",
    text: request,
    occurredAt: Date.now(),
    receivedAt: Date.now(),
  });

  // L8: this probe has no intake step; its input is frozen right here, when
  // the request above was accepted, so the admission carries that epoch
  // (never an epoch read after the task produced output).
  const inputForgetEpoch = workspaces.open(installation).memory().forgetEpoch();
  const service = new CodingTaskService(registry, workspaces);
  const record = service.admitDelegated({
    installation,
    inbox: registry.getInbox(accepted.inboxId)!,
    agent: facade,
    sourceForgetEpoch: inputForgetEpoch,
    delegate: {
      agentId: facade.agentId,
      displayName: remoteAgent.name,
      agentRevision: 1,
      qcaAgentId: remoteAgent.id,
      qcaAgentVersion: remoteAgent.version,
      qcaEnvironmentId: environment?.id ?? "",
      qcaSessionId: "",
    },
    admittedAt: Date.now(),
  });
  emit("admitted", { taskId: record.taskId, executorKind: record.executorKind });

  const scheduler = new CodingTaskScheduler({
    registry,
    workspaces,
    executor: new CodingTaskExecutorRouter({
      runtime: {
        identity: "runtime",
        executor: {
          execute: async () => {
            throw new Error("runtime executor must not run a qca task");
          },
        },
      },
      qca: {
        identity: "qca",
        executor: new QcaTaskExecutor({ workspaces, client }),
      },
    }),
    workerId: "qca-live-run",
    leaseMs: 60_000,
    pollMs: TICK_MS,
  });

  const store = workspaces.open(installation);
  const startedAt = Date.now();
  let lastStatus = "";
  let settled = false;
  while (Date.now() - startedAt < WALL_BOUND_MS) {
    await scheduler.tick();
    const current = store.getCodingTask(record.taskId);
    if (current !== null && current.status !== lastStatus) {
      lastStatus = current.status;
      emit("status", {
        status: current.status,
        qcaSessionId: current.delegate?.qcaSessionId ?? "",
      });
    }
    if (
      current !== null &&
      ["completed", "failed", "cancelled"].includes(current.status)
    ) {
      emit("outcome", {
        status: current.status,
        resultText: current.resultText,
        errorText: current.errorText,
      });
      exitCode = current.status === "completed" ? 0 : 1;
      settled = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  }
  await scheduler.stop();
  if (!settled) {
    throw new Error(`the delegated task did not finish within ${WALL_BOUND_MS}ms`);
  }
  registry.close();
  workspaces.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
// Set rather than `process.exit()`: exiting from inside the `try` above would
// skip the cleanup, leaking a temp directory on every live run.
process.exitCode = exitCode;
