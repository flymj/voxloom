import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  intakeEventProjector,
  IntakeDecisionCommandService,
} from "../src/intake/intake-events.ts";
import type { UnifiedIntakeDecision } from "../src/intake/intake-model.ts";
import { rebuildIntakeTelemetry } from "../src/intake/intake-telemetry.ts";
import type { DomainEventEnvelope } from "../src/events/domain-event.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-intake-events-"));
  roots.push(root);
  return WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    now: () => 200,
  });
}

const decision: UnifiedIntakeDecision = {
  schemaVersion: "voxloom.intake-decision.v1",
  status: "ready",
  route: "coding_task",
  confidence: 0.95,
  requiresWrite: false,
  brief: {
    schemaVersion: "voxloom.coding-task-brief.v1",
    intention: "Explain the integration relationship.",
    steps: ["Locate the boundary", "Trace the call path"],
    deliverables: ["Source-grounded explanation"],
    source: "model",
  },
  source: "model",
};

describe("intake decision events", () => {
  test("records one terminal decision idempotently and rebuilds its projection", () => {
    const store = workspace();
    const commands = new IntakeDecisionCommandService(store, { now: () => 190 });
    const input = {
      inboxId: "inbox-1",
      correlationId: "correlation-1",
      agentId: "agent-1",
      decision,
      effectiveHandling: "async_coding" as const,
      modelId: "model-1",
      latencyMs: 900,
      sourceForgetEpoch: 0,
    };

    const first = commands.recordSuccess(input);
    const second = commands.recordSuccess(input);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.record).toEqual(first.record);
    expect(store.domainEvents().readAggregate("intake", "intake:inbox-1"))
      .toHaveLength(1);
    const before = store.projectionDigest(intakeEventProjector);
    store.projectionRunner().rebuild(intakeEventProjector);
    expect(store.projectionDigest(intakeEventProjector)).toBe(before);
    store.close();
  });

  test("records a safe failure without retaining the original prompt", () => {
    const store = workspace();
    const commands = new IntakeDecisionCommandService(store, { now: () => 190 });
    const secretPrompt = "inspect /Users/private/repository and token-secret";

    const result = commands.recordFailure({
      inboxId: "inbox-2",
      correlationId: "correlation-2",
      agentId: "agent-1",
      failureClass: "invalid_contract",
      modelId: "model-1",
      latencyMs: 12,
    });
    const serialized = JSON.stringify({
      result,
      events: store.domainEvents().readAggregate("intake", "intake:inbox-2"),
    });

    expect(result.record).toMatchObject({
      state: "failed",
      failureClass: "invalid_contract",
    });
    expect(serialized).not.toContain(secretPrompt);
    expect(serialized).not.toContain("/Users/private/repository");
    store.close();
  });

  test("records each inbox replay attempt once without changing the terminal decision", () => {
    const store = workspace();
    const commands = new IntakeDecisionCommandService(store, { now: () => 190 });
    commands.recordSuccess({ sourceForgetEpoch: 0,
      inboxId: "inbox-3",
      correlationId: "correlation-3",
      agentId: "agent-1",
      decision,
      effectiveHandling: "async_coding",
      modelId: "model-1",
      latencyMs: 20,
    });

    const firstReplay = commands.recordReplay({
      inboxId: "inbox-3",
      correlationId: "correlation-3",
      agentId: "agent-1",
      inboxAttemptNumber: 2,
    });
    const duplicateReplay = commands.recordReplay({
      inboxId: "inbox-3",
      correlationId: "correlation-3",
      agentId: "agent-1",
      inboxAttemptNumber: 2,
    });
    const laterReplay = commands.recordReplay({
      inboxId: "inbox-3",
      correlationId: "correlation-3",
      agentId: "agent-1",
      inboxAttemptNumber: 3,
    });

    expect(firstReplay.replayed).toBe(false);
    expect(duplicateReplay.replayed).toBe(true);
    expect(laterReplay.replayed).toBe(false);
    expect(laterReplay.record).toMatchObject({
      state: "recorded",
      decision,
      replayCount: 2,
    });
    expect(store.domainEvents().readAggregate("intake", "intake:inbox-3"))
      .toHaveLength(3);
    store.close();
  });

  test("rejects a deferred command replay whose payload changes", () => {
    const store = workspace();
    const commands = new IntakeDecisionCommandService(store, { now: () => 190 });
    const base = {
      inboxId: "inbox-deferred",
      correlationId: "correlation-deferred",
      agentId: "agent-1",
      inboxAttemptNumber: 1,
      modelId: "model-1",
      latencyMs: 35_000,
    } as const;
    commands.recordDeferred({ ...base, failureClass: "timeout" });

    expect(() => commands.recordDeferred({
      ...base,
      failureClass: "runtime_failed",
    })).toThrow("domain command idempotency collision");
    expect(store.domainEvents().readAggregate("intake", "intake:inbox-deferred"))
      .toHaveLength(1);
    store.close();
  });

  test("rebuilds telemetry without retaining prompts or paths", () => {
    const handling = [
      "sync_answer",
      "async_coding",
      "foreground_coding",
      "clarification",
    ] as const;
    const rawEvents: Array<Record<string, unknown>> = handling.map((effectiveHandling, index) => ({
      aggregateType: "intake",
      eventSchemaVersion: 1,
      eventType: "IntakeDecisionRecorded",
      payload: {
        effectiveHandling,
        latencyMs: index === 3 ? 900 : 100 + index,
      },
    }));
    rawEvents.push({
      aggregateType: "intake",
      eventSchemaVersion: 1,
      eventType: "IntakeDecisionDeferred",
      payload: {
        failureClass: "timeout",
        inboxAttemptNumber: 1,
        latencyMs: 350,
      },
    }, {
      aggregateType: "intake",
      eventSchemaVersion: 1,
      eventType: "IntakeDecisionFailed",
      payload: { failureClass: "runtime_failed", latencyMs: 400 },
    }, {
      aggregateType: "intake",
      eventSchemaVersion: 1,
      eventType: "IntakeDecisionReplayed",
      payload: { inboxAttemptNumber: 2 },
    });
    const events = rawEvents as unknown as DomainEventEnvelope[];

    const telemetry = rebuildIntakeTelemetry(events);
    expect(telemetry).toEqual({
      schemaVersion: "voxloom.intake-routing-telemetry.v1",
      recordedCount: 5,
      syncAnswerCount: 1,
      asyncCodingCount: 1,
      foregroundCodingCount: 1,
      clarificationCount: 1,
      deferredCount: 1,
      failedCount: 1,
      replayCount: 1,
      latencyMs: { count: 6, maximum: 900 },
    });
    expect(JSON.stringify(telemetry)).not.toContain("/Users/private");
    expect(JSON.stringify(telemetry)).not.toContain("original prompt");
  });
});
