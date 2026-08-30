import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { IntakeDecisionCommandService } from "../src/intake/intake-events.ts";
import type {
  UnifiedIntakeDecision,
  UnifiedIntakeInput,
  UnifiedIntakePort,
} from "../src/intake/intake-model.ts";
import { DurableIntakeService } from "../src/intake/intake-service.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function commands() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-intake-service-"));
  roots.push(root);
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    now: () => 200,
  });
  return { store, commands: new IntakeDecisionCommandService(store, { now: () => 190 }) };
}

const input: UnifiedIntakeInput & { inboxId: string; agentId: string } = {
  inboxId: "inbox-1",
  agentId: "agent-1",
  correlationId: "correlation-1",
  sessionScopeId: "intake:inbox-1",
  workspaceId: "workspace-1",
  instructionRevision: 2,
  modelId: "model-1",
  message: "我想理解一下voxloom和aerie的关系",
  capabilityPacks: ["assistant", "coding"],
  codingWorkspace: { available: true, displayName: "VoxLoom" },
};

const codingDecision: UnifiedIntakeDecision = {
  schemaVersion: "voxloom.intake-decision.v1",
  status: "ready",
  route: "coding_task",
  confidence: 0.96,
  requiresWrite: false,
  brief: {
    schemaVersion: "voxloom.coding-task-brief.v1",
    intention: "解释两个组件的关系",
    steps: ["定位集成边界", "追踪调用路径"],
    deliverables: ["源码说明"],
    source: "model",
  },
  source: "model",
};

class FakePort implements UnifiedIntakePort {
  calls = 0;
  constructor(readonly result: unknown, readonly delay = false) {}

  async resolveIntake(): Promise<UnifiedIntakeDecision> {
    this.calls += 1;
    if (this.delay) return await new Promise<UnifiedIntakeDecision>(() => {});
    return this.result as UnifiedIntakeDecision;
  }
}

describe("durable intake service", () => {
  test("persists a valid decision and replays it without another model call", async () => {
    const fixture = commands();
    const port = new FakePort(codingDecision);
    const service = new DurableIntakeService(port, fixture.commands);

    const first = await service.resolve(input, {
      codingExecutionMode: "background",
      inboxAttemptNumber: 1,
    });
    const replay = await service.resolve(input, {
      codingExecutionMode: "background",
      inboxAttemptNumber: 2,
    });
    const duplicateReplay = await service.resolve(input, {
      codingExecutionMode: "background",
      inboxAttemptNumber: 2,
    });

    expect(first).toMatchObject({ state: "recorded", effectiveHandling: "async_coding" });
    expect(replay).toMatchObject({ state: "recorded", replayCount: 1 });
    expect(duplicateReplay).toMatchObject({ state: "recorded", replayCount: 1 });
    expect(port.calls).toBe(1);
    fixture.store.close();
  });

  test("fails closed for timeout, malformed contract, and low confidence", async () => {
    const cases = [
      {
        inboxId: "timeout",
        port: new FakePort(codingDecision, true),
        failureClass: "timeout",
      },
      {
        inboxId: "malformed",
        port: new FakePort({ ...codingDecision, brief: undefined }),
        failureClass: "invalid_contract",
      },
      {
        inboxId: "low-confidence",
        port: new FakePort({ ...codingDecision, confidence: 0.79 }),
        failureClass: "low_confidence",
      },
    ] as const;

    for (const value of cases) {
      const fixture = commands();
      const service = new DurableIntakeService(value.port, fixture.commands, {
        timeoutMs: 1,
        settlementMarginMs: 0,
      });
      const record = await service.resolve({ ...input, inboxId: value.inboxId }, {
        codingExecutionMode: "background",
        inboxAttemptNumber: 1,
      });
      expect(record).toMatchObject({
        state: "failed",
        failureClass: value.failureClass,
      });
      expect(fixture.store.domainEvents().readAggregate(
        "intake",
        `intake:${value.inboxId}`,
      )).toHaveLength(1);
      fixture.store.close();
    }
  });
});
