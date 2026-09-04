#!/usr/bin/env bun
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { CodingTaskDelegatedV1 } from "../src/coding/coding-events.ts";
import { delegateAttributionName } from "../src/presentation/delegate-attribution.ts";

interface QcaDelegateLiveReceipt {
  schemaVersion: "voxloom.qca-delegate-live.v1";
  installationId: string;
  taskId: string;
  attemptId: string;
  facadeAgentId: string;
  delegate: {
    agentId: string;
    displayName: string;
    qcaAgentId: string;
    qcaAgentVersion: number;
    qcaEnvironmentId: string;
    qcaSessionId: string;
  };
  conversationVisibleMessages: number;
  acknowledgement: { namedDelegate: boolean; retainedUnderFacade: boolean };
  completion: { signedByDelegate: boolean; retainedUnderDelegate: boolean };
  actorChain: string[];
  delegatedEvent: { present: boolean; sessionMatchesRecord: boolean };
  status: "passed" | "failed";
}

function option(name: string): string | null {
  const index = Bun.argv.indexOf(name);
  return index < 0 ? null : Bun.argv[index + 1]?.trim() || null;
}

const dataDir = option("--data-dir");
const installationId = option("--installation");
const requestedTaskId = option("--task");
if (dataDir === null || installationId === null) {
  throw new Error("--data-dir and --installation are required");
}

const paths = resolvePaths(dataDir);
const registry = Registry.open(paths.registryDb);
const workspaces = new WorkspaceManager(paths.workspacesDir);
try {
  const installation = registry.getInstallation(installationId);
  if (installation === null) throw new Error("installation is unavailable");
  const store = workspaces.open(installation);
  const delegated = store.listLogicalCodingTasks()
    .map((task) => store.getCodingTask(task.taskId))
    .filter((task): task is NonNullable<typeof task> => task !== null && task.delegate !== null);
  const task = requestedTaskId === null
    ? delegated.at(-1) ?? null
    : store.getCodingTask(requestedTaskId);
  if (task === null) throw new Error("no delegated coding task is available");
  if (task.delegate === null) throw new Error("the selected task has no delegate");
  // The renderers sign with the sanitized name, not the registry name, so the
  // gate has to compare against the same string or a delegate named "@ops"
  // reports a false failure.
  const attribution = delegateAttributionName(task.delegate);
  const attempt = store.getLogicalCodingTask(task.taskId)?.latestAttemptId ?? "";
  const deliveries = store.listCodingTaskDeliveries(attempt).filter(
    (delivery) => delivery.state === "delivered",
  );
  const effects = store.listCodingTaskMessageEffects(task.taskId).filter(
    (effect) => effect.kind !== "acceptance" && effect.state === "delivered",
  );
  const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance");
  const completionText = [
    ...deliveries.map((delivery) => delivery.content),
    ...effects.map((effect) => effect.content),
  ].join("\n");
  const signature = `由 ${attribution} 执行并回复。`;
  // Coding contexts only. listConversationMessages returns every retained
  // message, and retainAnnouncementMessage also writes direction "assistant"
  // under whatever agent the announcement happens to name — so without this
  // filter an unrelated announcement satisfies both the facade-retention check
  // and the ordering check below with no acknowledgement present at all.
  const facadeChain = store.listConversationMessages()
    .filter((message) =>
      message.direction === "assistant" && message.messageType === "coding_context")
    .map((message) => message.actorId);
  const delegatedEvent = store.domainEvents()
    .readAggregate("coding_task", task.taskId)
    .find((event) => event.eventType === "CodingTaskDelegated");
  // The payload is flat, not nested under a delegate key, so it is read through
  // the real event type: a shape change then breaks typecheck rather than
  // leaving sessionMatchesRecord silently false on every run.
  const eventPayload = delegatedEvent?.payload as
    | Partial<CodingTaskDelegatedV1>
    | undefined;
  const conversationVisible = (acceptance === null ? 0 : 1) +
    (completionText.trim() === "" ? 0 : 1);
  const receipt: QcaDelegateLiveReceipt = {
    schemaVersion: "voxloom.qca-delegate-live.v1",
    installationId,
    taskId: task.taskId,
    attemptId: attempt,
    facadeAgentId: task.agentId,
    delegate: {
      agentId: task.delegate.agentId,
      displayName: task.delegate.displayName,
      qcaAgentId: task.delegate.qcaAgentId,
      qcaAgentVersion: task.delegate.qcaAgentVersion,
      qcaEnvironmentId: task.delegate.qcaEnvironmentId,
      qcaSessionId: task.delegate.qcaSessionId,
    },
    conversationVisibleMessages: conversationVisible,
    acknowledgement: {
      namedDelegate: (acceptance?.content ?? "").includes(attribution),
      retainedUnderFacade: facadeChain.includes(task.agentId),
    },
    completion: {
      signedByDelegate: completionText.includes(signature),
      retainedUnderDelegate: facadeChain.includes(task.delegate.agentId),
    },
    actorChain: facadeChain,
    delegatedEvent: {
      present: delegatedEvent !== undefined,
      sessionMatchesRecord:
        eventPayload?.qcaSessionId === task.delegate.qcaSessionId,
    },
    status: "failed",
  };
  const automated =
    receipt.conversationVisibleMessages === 2 &&
    receipt.acknowledgement.namedDelegate &&
    receipt.acknowledgement.retainedUnderFacade &&
    receipt.completion.signedByDelegate &&
    receipt.completion.retainedUnderDelegate &&
    receipt.delegatedEvent.present &&
    receipt.delegatedEvent.sessionMatchesRecord &&
    receipt.delegate.qcaSessionId.startsWith("sess_") &&
    receipt.delegate.qcaAgentVersion >= 1 &&
    receipt.actorChain.indexOf(task.agentId) <
      receipt.actorChain.indexOf(task.delegate.agentId);
  receipt.status = automated ? "passed" : "failed";
  mkdirSync(paths.receiptsDir, { recursive: true });
  const receiptPath = join(paths.receiptsDir, `qca-delegate-${Date.now()}.json`);
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  chmodSync(receiptPath, 0o600);
  process.stdout.write(`${JSON.stringify({ receiptPath, receipt })}\n`);
  if (receipt.status !== "passed") process.exitCode = 1;
} finally {
  workspaces.close();
  registry.close();
}
