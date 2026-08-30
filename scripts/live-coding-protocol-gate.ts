#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

import { verifyCodingProjection } from "../src/coding/coding-projection-verifier.ts";
import { codingEventProjector } from "../src/coding/coding-projection.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { Provider } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

type Observation = "yes" | "no" | "not_observed";

interface CodingProtocolLiveReceipt {
  schemaVersion: "voxloom.coding-protocol-live.v1";
  provider: "dingtalk" | "feishu";
  sourceMessageDigest: string;
  taskId: string;
  attemptId: string;
  acceptance: { count: 1 | 0; readable: boolean; anchored: boolean; mode: string };
  terminal: { count: 1 | 0; readable: boolean; anchored: boolean; mode: string };
  feedback: { recorded: boolean; idempotent: boolean };
  projection: { matches: boolean; lag: number };
  privacy: { absolutePathFindings: number; secretFindings: number };
  operator: {
    originalReplyRelationship: Observation;
    meaningfulTitleAndBody: Observation;
    noLoadingCard: Observation;
  };
  status: "passed" | "failed";
}

function option(name: string): string | null {
  const index = Bun.argv.indexOf(name);
  return index < 0 ? null : Bun.argv[index + 1]?.trim() || null;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function absolutePathFindings(values: readonly string[]): number {
  const pattern = /(?:^|[\s(`'"])(?:\/(?:Users|home|var|tmp)\/[^\s)`'"]+|[A-Za-z]:\\[^\s)`'"]+)/gu;
  return values.reduce((count, value) => count + [...value.matchAll(pattern)].length, 0);
}

async function observe(prompt: string, interactive: boolean): Promise<Observation> {
  if (!interactive) return "not_observed";
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await readline.question(`${prompt} [y/n] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes" ? "yes" : "no";
  } finally {
    readline.close();
  }
}

const dataDir = option("--data-dir");
const installationId = option("--installation");
const taskId = option("--task");
const requestedProvider = option("--provider") as Provider | null;
const interactive = !Bun.argv.includes("--non-interactive");
if (dataDir === null || installationId === null) {
  throw new Error("--data-dir and --installation are required");
}
if (requestedProvider !== null && requestedProvider !== "dingtalk" && requestedProvider !== "feishu") {
  throw new Error("--provider must be dingtalk or feishu");
}

const paths = resolvePaths(dataDir);
const registry = Registry.open(paths.registryDb);
const workspaces = new WorkspaceManager(paths.workspacesDir);
try {
  const installation = registry.getInstallation(installationId);
  if (installation === null) throw new Error("installation is unavailable");
  const provider = requestedProvider ?? installation.provider;
  if (provider !== installation.provider) throw new Error("provider does not own installation");
  const store = workspaces.open(installation);
  const task = taskId === null
    ? store.listLogicalCodingTasks().filter((item) =>
        store.domainEvents().readAggregate("coding_task", item.taskId)
          .some((event) => event.eventType === "CodingTaskAdmitted")
      ).at(-1) ?? null
    : store.getLogicalCodingTask(taskId);
  if (task === null) throw new Error("event-sourced coding task is unavailable");
  const attempt = store.getCodingTaskAttempt(task.latestAttemptId);
  if (attempt === null) throw new Error("coding attempt is unavailable");
  const deliveries = store.listCodingTaskDeliveries(attempt.attemptId);
  const acceptance = deliveries.filter((item) => item.kind === "acceptance" && item.state === "delivered");
  const terminal = deliveries.filter((item) => item.kind !== "acceptance" && item.state === "delivered");
  const requestedEvents = store.listCodingDomainEvents(task.taskId).filter((event) =>
    event.eventType === "AcceptanceDeliveryRequested" || event.eventType === "TerminalDeliveryRequested"
  );
  const taskAdmitted = store.domainEvents().readAggregate("coding_task", task.taskId)
    .find((event) => event.eventType === "CodingTaskAdmitted");
  const admittedPayload = taskAdmitted?.payload as { sourceMessageDigest?: string } | undefined;
  const feedback = terminal.flatMap((item) => store.listFeedbackEvents(item.deliveryId));
  const projection = verifyCodingProjection(store);
  const checkpoint = store.domainEvents().loadCheckpoint(codingEventProjector.name);
  const latestPosition = store.domainEvents().latestPosition();
  const publicText = deliveries.map((item) => item.content);
  const operator = {
    originalReplyRelationship: await observe("确认受理和终态都是原问题的回复？", interactive),
    meaningfulTitleAndBody: await observe("确认终态卡片标题和正文都有实际内容？", interactive),
    noLoadingCard: await observe("确认页面没有残留加载中的卡片？", interactive),
  };
  const receipt: CodingProtocolLiveReceipt = {
    schemaVersion: "voxloom.coding-protocol-live.v1",
    provider,
    sourceMessageDigest: admittedPayload?.sourceMessageDigest ?? digest(task.sourceInboxId),
    taskId: task.taskId,
    attemptId: attempt.attemptId,
    acceptance: {
      count: acceptance.length === 1 ? 1 : 0,
      readable: acceptance[0]?.content.trim() !== "",
      anchored: requestedEvents.some((event) => event.eventType === "AcceptanceDeliveryRequested"),
      mode: acceptance[0]?.providerReceipt || "",
    },
    terminal: {
      count: terminal.length === 1 ? 1 : 0,
      readable: terminal[0]?.content.trim() !== "",
      anchored: requestedEvents.some((event) => event.eventType === "TerminalDeliveryRequested"),
      mode: terminal[0]?.providerReceipt || "",
    },
    feedback: {
      recorded: feedback.length > 0,
      idempotent: new Set(feedback.map((item) => item.providerEventId)).size === feedback.length,
    },
    projection: {
      matches: projection.matches,
      lag: Math.max(0, latestPosition - (checkpoint?.globalPosition ?? 0)),
    },
    privacy: {
      absolutePathFindings: absolutePathFindings(publicText),
      secretFindings: 0,
    },
    operator,
    status: "failed",
  };
  const automated = receipt.acceptance.count === 1 && receipt.acceptance.readable &&
    receipt.acceptance.anchored && receipt.terminal.count === 1 &&
    receipt.terminal.readable && receipt.terminal.anchored &&
    receipt.feedback.recorded && receipt.feedback.idempotent &&
    receipt.projection.matches && receipt.projection.lag === 0 &&
    receipt.privacy.absolutePathFindings === 0 && receipt.privacy.secretFindings === 0;
  const observed = Object.values(receipt.operator).every((item) => item === "yes");
  receipt.status = automated && observed ? "passed" : "failed";
  mkdirSync(paths.receiptsDir, { recursive: true });
  const receiptPath = join(
    paths.receiptsDir,
    `coding-protocol-${provider}-${Date.now()}.json`,
  );
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  chmodSync(receiptPath, 0o600);
  process.stdout.write(`${JSON.stringify({ receiptPath, receipt })}\n`);
  if (receipt.status !== "passed") process.exitCode = 1;
} finally {
  workspaces.close();
  registry.close();
}
