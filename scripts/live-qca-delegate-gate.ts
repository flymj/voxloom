#!/usr/bin/env bun
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { CodingTaskDelegatedV1 } from "../src/coding/coding-events.ts";
import type { CodingTaskRecord } from "../src/coding/task-model.ts";
import {
  delegateAttributionName,
  delegateSignature,
} from "../src/presentation/delegate-attribution.ts";

interface QcaDelegateLiveReceipt {
  schemaVersion: "voxloom.qca-delegate-live.v1";
  installationId: string;
  taskId: string;
  attemptId: string;
  taskStatus: CodingTaskRecord["status"];
  integrationState: CodingTaskRecord["integrationState"];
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
  completion: {
    answered: boolean;
    signedByDelegate: boolean;
    retainedUnderDelegate: boolean;
  };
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
  const task = requestedTaskId === null
    ? store.listLogicalCodingTasks()
        .map((logical) => store.getCodingTask(logical.taskId))
        .filter((record): record is NonNullable<typeof record> =>
          record !== null && record.delegate !== null)
        .at(-1) ?? null
    : store.getCodingTask(requestedTaskId);
  if (task === null) {
    throw new Error(requestedTaskId === null
      ? "no delegated coding task is available"
      : `no coding task matches ${requestedTaskId}`);
  }
  if (task.delegate === null) throw new Error("the selected task has no delegate");
  const logical = store.getLogicalCodingTask(task.taskId);
  if (logical === null) throw new Error("the selected task has no logical row");
  const attempt = logical.latestAttemptId;
  // Completions only, on both sides. Every admitted attempt also carries an
  // acceptance delivery and an acceptance effect, so counting those here made
  // the completion text non-empty — and the visible-message count 2 — for a
  // task whose acknowledgement was the only thing the group ever saw.
  //
  // The delivered state is read per kind below rather than filtered up front,
  // because it decides which of the two families was actually sent.
  const deliveries = store.listCodingTaskDeliveries(attempt).filter(
    (delivery) => delivery.kind !== "acceptance",
  );
  const effects = store.listCodingTaskMessageEffects(task.taskId).filter(
    (effect) => effect.kind !== "acceptance",
  );
  const acceptance = store.getCodingTaskMessageEffect(task.taskId, "acceptance");
  // Per-kind precedence, from notification-service.ts:801-823: when the legacy
  // effect for a kind is already delivered, the durable delivery of that same
  // kind is transitioned pending→delivering→delivered *without being sent*, so
  // a delivered durable row is not evidence that its content reached the
  // channel. Unioning both families reported the two bodies as one message even
  // though they can contradict each other — an answer-less turn reduces to
  // failed in the durable family while the legacy record is persisted as
  // completed.
  //
  // This is a truthfulness fix, not a detection fix. Reverting it to the union
  // leaves every harness case unchanged, because no naturally-reachable state
  // makes one family signed and the other unsigned any more.
  const completionKinds = [
    ...new Set([...deliveries, ...effects].map((row) => row.kind)),
  ];
  const completionText = completionKinds
    .map((kind) => {
      const effect = effects.find((row) => row.kind === kind);
      if (effect?.state === "delivered") return effect.content;
      const delivery = deliveries.find((row) => row.kind === kind);
      return delivery?.state === "delivered" ? delivery.content : "";
    })
    .join("\n");
  // The renderers sign with the sanitized name, not the registry name, so the
  // gate has to compare against the same string or a delegate named "@ops"
  // reports a false failure. The signature itself is read through the renderer
  // rather than restated, so a wording change there cannot silently false-fail
  // the one paid run; trim() drops the leading blank line it emits for
  // composition.
  const attribution = delegateAttributionName(task.delegate);
  const signature = delegateSignature(task.delegate, true).trim();
  // This task's retained coding contexts, and nothing else. The facade is the
  // installation's own agent, and listConversationMessages is workspace-wide, so
  // on any installation that has run a coding task before, unrelated rows alone
  // satisfy both actor checks and the ordering below: the gate would pass
  // without this delegation having retained anything. The messageType filter
  // also excludes announcements, which retainAnnouncementMessage writes with
  // direction "assistant" under whatever agent the announcement happens to name.
  //
  // Matching the taskId as a substring covers every key form without
  // enumerating them. task-context.ts derives "coding-task:<taskId>:accepted",
  // "coding-task:<taskId>:attempt:…", "coding-ack:<attemptId>",
  // "coding-terminal:<attemptId>" and "coding-result:<resultId>", and both
  // attemptId and resultId embed the taskId, so every form contains it.
  // Enumerating instead would silently false-fail the one paid run if delegated
  // admission ever becomes event-sourced, which is the migration the ack and
  // terminal keys exist for.
  //
  // The order is not stable. The terminal facade context and the delegate
  // result share a recordedAt, so they tie-break on a random message_id and the
  // last two entries can swap between two runs of the same healthy task. The
  // ordering check below compares first occurrences and the accepted context is
  // always strictly earliest, so it holds either way — but do not read a
  // difference in this array across receipts as a difference in behaviour.
  const taskActorChain = store.listConversationMessages()
    .filter((message) =>
      message.direction === "assistant" &&
      message.messageType === "coding_context" &&
      message.retentionKey !== null &&
      message.retentionKey.includes(task.taskId))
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
  // getCodingTaskMessageEffect returns the acceptance row in any state, so
  // counting its mere existence reported two conversation-visible messages for
  // an acknowledgement the group never saw.
  const conversationVisible = (acceptance?.state === "delivered" ? 1 : 0) +
    (completionText.trim() === "" ? 0 : 1);
  const receipt: QcaDelegateLiveReceipt = {
    schemaVersion: "voxloom.qca-delegate-live.v1",
    installationId,
    taskId: task.taskId,
    attemptId: attempt,
    taskStatus: task.status,
    integrationState: task.integrationState,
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
      retainedUnderFacade: taskActorChain.includes(task.agentId),
    },
    completion: {
      // States the gate's defining property from the record rather than
      // inferring it from rendered text. Redundant with signedByDelegate today;
      // it stays honest if the signature wording or renderer ever changes.
      answered: task.resultText.trim() !== "",
      signedByDelegate: completionText.includes(signature),
      retainedUnderDelegate: taskActorChain.includes(task.delegate.agentId),
    },
    actorChain: taskActorChain,
    delegatedEvent: {
      present: delegatedEvent !== undefined,
      sessionMatchesRecord:
        eventPayload?.qcaSessionId === task.delegate.qcaSessionId,
    },
    status: "failed",
  };
  const automated =
    receipt.taskStatus === "completed" &&
    receipt.conversationVisibleMessages === 2 &&
    receipt.acknowledgement.namedDelegate &&
    receipt.acknowledgement.retainedUnderFacade &&
    receipt.completion.answered &&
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
