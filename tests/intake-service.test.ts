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
import {
  DurableIntakeService,
  IntakeDeferredError,
} from "../src/intake/intake-service.ts";
import { RuntimeHostError } from "../src/runtime/runtime-host.ts";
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
  readonly inputs: UnifiedIntakeInput[] = [];
  constructor(readonly result: unknown, readonly delay = false) {}

  async resolveIntake(input: UnifiedIntakeInput): Promise<UnifiedIntakeDecision> {
    this.calls += 1;
    this.inputs.push(input);
    if (this.delay) return await new Promise<UnifiedIntakeDecision>(() => {});
    return this.result as UnifiedIntakeDecision;
  }
}

describe("durable intake service", () => {
  test.each(["installation-1", undefined])("forwards known intake attribution without manufacturing coding identity (%s)", async (installationId) => {
    const fixture = commands();
    const port = new FakePort(codingDecision);
    const service = new DurableIntakeService(port, fixture.commands);
    try {
      await service.resolve({
        ...input,
        ...(installationId === undefined ? {} : { installationId }),
      }, {
        codingExecutionMode: "background", inboxAttemptNumber: 1, maxInboxAttempts: 3, sourceForgetEpoch: 0,
      });
      expect(port.inputs).toHaveLength(1);
      const received = port.inputs[0]!;
      expect(received.agentId).toBe(input.agentId);
      expect(received.inboxId).toBe(input.inboxId);
      expect(received.installationId).toBe(installationId);
      expect(received).not.toHaveProperty("taskId");
      expect(received).not.toHaveProperty("attemptId");
      expect(received).not.toHaveProperty("hostGrant");
    } finally {
      fixture.store.close();
    }
  });

  test("persists a valid decision and replays it without another model call", async () => {
    const fixture = commands();
    const port = new FakePort(codingDecision);
    const service = new DurableIntakeService(port, fixture.commands);

    const first = await service.resolve(input, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 1,
      maxInboxAttempts: 3,
    });
    const replay = await service.resolve(input, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 2,
      maxInboxAttempts: 3,
    });
    const duplicateReplay = await service.resolve(input, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 2,
      maxInboxAttempts: 3,
    });

    expect(first).toMatchObject({ state: "recorded", effectiveHandling: "async_coding" });
    expect(replay).toMatchObject({ state: "recorded", replayCount: 1 });
    expect(duplicateReplay).toMatchObject({ state: "recorded", replayCount: 1 });
    expect(port.calls).toBe(1);
    fixture.store.close();
  });

  test("records a timeout as deferred and accepts a later decision for the same inbox", async () => {
    const fixture = commands();
    let calls = 0;
    const port: UnifiedIntakePort = {
      async resolveIntake() {
        calls += 1;
        if (calls === 1) {
          return await new Promise<UnifiedIntakeDecision>(() => {});
        }
        return codingDecision;
      },
    };
    let wallClock = 100;
    const service = new DurableIntakeService(port, fixture.commands, {
      timeoutMs: 1,
      settlementMarginMs: 0,
      now: () => {
        wallClock += 10;
        return wallClock;
      },
    });

    await expect(service.resolve({ ...input, inboxId: "timeout" }, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 1,
      maxInboxAttempts: 3,
    })).rejects.toBeInstanceOf(IntakeDeferredError);
    expect(fixture.commands.resolveRecorded("timeout")).toBeNull();
    expect(fixture.store.domainEvents().readAggregate("intake", "intake:timeout"))
      .toMatchObject([{
        eventType: "IntakeDecisionDeferred",
        payload: {
          failureClass: "timeout",
          inboxAttemptNumber: 1,
          latencyMs: 10,
        },
      }]);

    const recovered = await service.resolve({ ...input, inboxId: "timeout" }, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 2,
      maxInboxAttempts: 3,
    });
    expect(recovered).toMatchObject({
      state: "recorded",
      effectiveHandling: "async_coding",
    });
    expect(fixture.store.domainEvents().readAggregate("intake", "intake:timeout")
      .map((event) => event.eventType)).toEqual([
        "IntakeDecisionDeferred",
        "IntakeDecisionRecorded",
      ]);
    fixture.store.close();
  });

  test("keeps malformed contracts terminal but does not reject a valid low-confidence route", async () => {
    const invalidFixture = commands();
    const invalid = await new DurableIntakeService(
      new FakePort({ ...codingDecision, brief: undefined }),
      invalidFixture.commands,
    ).resolve({ ...input, inboxId: "malformed" }, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 1,
      maxInboxAttempts: 3,
    });
    expect(invalid).toMatchObject({
      state: "failed",
      failureClass: "invalid_contract",
    });
    invalidFixture.store.close();

    const confidenceFixture = commands();
    const accepted = await new DurableIntakeService(
      new FakePort({ ...codingDecision, confidence: 0.42 }),
      confidenceFixture.commands,
    ).resolve({ ...input, inboxId: "medium-confidence" }, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 1,
      maxInboxAttempts: 3,
    });
    expect(accepted).toMatchObject({
      state: "recorded",
      decision: { confidence: 0.42 },
      effectiveHandling: "async_coding",
    });
    confidenceFixture.store.close();
  });

  test("defers transient Runtime failures until the final inbox attempt", async () => {
    const fixture = commands();
    const port: UnifiedIntakePort = {
      async resolveIntake() {
        throw new Error("temporary Runtime outage");
      },
    };
    const service = new DurableIntakeService(port, fixture.commands);

    await expect(service.resolve({ ...input, inboxId: "runtime-failed" }, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 1,
      maxInboxAttempts: 2,
    })).rejects.toBeInstanceOf(IntakeDeferredError);
    const terminal = await service.resolve({ ...input, inboxId: "runtime-failed" }, {
      codingExecutionMode: "background", sourceForgetEpoch: 0,
      inboxAttemptNumber: 2,
      maxInboxAttempts: 2,
    });

    expect(terminal).toMatchObject({
      state: "failed",
      failureClass: "runtime_failed",
    });
    expect(fixture.store.domainEvents().readAggregate(
      "intake",
      "intake:runtime-failed",
    ).map((event) => event.eventType)).toEqual([
      "IntakeDecisionDeferred",
      "IntakeDecisionFailed",
    ]);
    fixture.store.close();
  });

  test("does not retry a Runtime failure explicitly classified as deterministic", async () => {
    const fixture = commands();
    const port: UnifiedIntakePort = {
      async resolveIntake() {
        throw new RuntimeHostError(
          "runtime_contract_invalid",
          "unsupported intake contract",
          false,
        );
      },
    };
    const record = await new DurableIntakeService(port, fixture.commands).resolve(
      { ...input, inboxId: "deterministic-runtime-failure" },
      {
        codingExecutionMode: "background", sourceForgetEpoch: 0,
        inboxAttemptNumber: 1,
        maxInboxAttempts: 3,
      },
    );

    expect(record).toMatchObject({
      state: "failed",
      failureClass: "runtime_failed",
    });
    expect(fixture.store.domainEvents().readAggregate(
      "intake",
      "intake:deterministic-runtime-failure",
    ).map((event) => event.eventType)).toEqual(["IntakeDecisionFailed"]);
    fixture.store.close();
  });
});
