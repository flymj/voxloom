import { describe, expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { withFeatures } from "../src/config/features.ts";
import { IntakeRouter } from "../src/dispatch/intake-router.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import type { UnifiedIntakeDecision } from "../src/intake/intake-model.ts";
import type { QcaDelegateProbe } from "../src/qca/delegate-roster.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const QCA_AGENT_ID = "agent_00o8tennlspa8gg24bn9";
const QCA_ENVIRONMENT_ID = "env_00o8t90v62cxtaibrvv3";
const UNKNOWN_AGENT_ID = "00000000-0000-4000-8000-000000000000";

function delegateDecision(delegateAgentId: string, requiresWrite = false) {
  return {
    schemaVersion: "voxloom.intake-decision.v2",
    status: "ready",
    route: "remote_delegate",
    confidence: 0.93,
    requiresWrite,
    delegateAgentId,
    brief: {
      schemaVersion: "voxloom.coding-task-brief.v2",
      intention: "核对这个开源库的许可证是否允许商用",
      spoken: "我去核对一下许可证。",
      steps: ["读取许可证全文", "对照商用条款给出结论"],
      deliverables: ["一条可执行的结论"],
      assumptions: ["以仓库当前版本的 LICENSE 为准"],
      userVisibleScope: "只读许可证核对",
      source: "model",
    },
    source: "model",
  } as const satisfies UnifiedIntakeDecision;
}

function probeWith(
  agents: Array<{ id: string; version: number }>,
  environments: string[],
): QcaDelegateProbe {
  return {
    listAgents: async () =>
      agents.map((agent) => ({
        id: agent.id,
        name: "remote",
        description: "",
        version: agent.version,
      })),
    listEnvironments: async () =>
      environments.map((id) => ({ id, name: "env" })),
  };
}

const healthyProbe = (): QcaDelegateProbe =>
  probeWith([{ id: QCA_AGENT_ID, version: 7 }], [QCA_ENVIRONMENT_ID]);

function harness(
  decision: (ids: { delegateAgentId: string; facadeAgentId: string }) => UnifiedIntakeDecision,
  probe: QcaDelegateProbe | undefined,
) {
  const fixture = makeDispatchFixture(
    probe === undefined ? {} : { qcaDelegateProbe: probe },
  );
  // bind() deliberately attaches no coding workspace. That is the condition for
  // the CODING_WORKSPACE_UNAVAILABLE refusal, which a delegation must never reach.
  const installation = fixture.bind("group-a", "门面", "你是团队门面。");
  const delegate = fixture.createQcaDelegateAgent();
  fixture.runtime.intakeDecision = decision({
    delegateAgentId: delegate.agentId,
    facadeAgentId: installation.agentId,
  });
  return {
    fixture,
    installation,
    delegateAgentId: delegate.agentId,
    dispatcher: new Dispatcher({ ...fixture.dependencies }),
  };
}

type Harness = ReturnType<typeof harness>;

async function drive(context: Harness, transportEventId = "event-delegate") {
  const inboxId = context.fixture.acceptText(
    "group-a",
    transportEventId,
    true,
    "帮我核对许可证",
  );
  await context.dispatcher.tick(1_000);
  return inboxId;
}

function sentTexts(context: Harness): string[] {
  return context.fixture.channel.sent.map((item) => item.message.text);
}

function tasksOf(context: Harness) {
  return context.fixture.workspaceManager
    .open(context.installation)
    .listLogicalCodingTasks();
}

// The facade grants "assistant", so a degrade lands on the assistant route and
// the Runtime runs. Asserting only "no task was created" would also pass today,
// where the request is blanket-refused for having no coding workspace; the
// Runtime call is what distinguishes a targeted degrade from that refusal.
function expectDegradedToAssistant(context: Harness) {
  expect(tasksOf(context)).toHaveLength(0);
  expect(context.fixture.runtime.calls.length).toBeGreaterThan(0);
  expect(sentTexts(context).join("\n")).not.toContain("还没有绑定可用的代码工作区");
}

describe("remote delegate routing", () => {
  test("offers the roster to the intake model and admits a delegated task", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    await drive(context);

    // Without the roster the prompt has nothing to offer, so this is the edge
    // that makes delegation reachable at all.
    expect(context.fixture.runtime.intakeCalls[0]?.remoteDelegates).toEqual([
      {
        agentId: context.delegateAgentId,
        displayName: "远端专家",
        summary: "在云端沙箱里执行独立的调研与验证任务。",
      },
    ]);

    expect(sentTexts(context)[0]).toContain("好，我交给远端专家处理：");
    expect(sentTexts(context)[0]).toContain("完成后我会回复你最初的这条消息。");
    expect(tasksOf(context)).toHaveLength(1);
  });

  test("records the delegate freeze and forces requiresWrite false", async () => {
    const context = harness(
      ({ delegateAgentId }) => delegateDecision(delegateAgentId, true),
      healthyProbe(),
    );
    await drive(context);

    const store = context.fixture.workspaceManager.open(context.installation);
    const logical = store.listLogicalCodingTasks();
    expect(logical).toHaveLength(1);
    const record = store.getCodingTask(logical[0]!.taskId)!;
    expect(record.executorKind).toBe("qca");
    // The model asked for a write; admitDelegated records false regardless
    // because a remote delegate has no repository to write to.
    expect(record.authoritySnapshot.requiresWrite).toBe(false);
    expect(record.delegate).toEqual({
      agentId: context.delegateAgentId,
      displayName: "远端专家",
      agentRevision: 1,
      qcaAgentId: QCA_AGENT_ID,
      qcaAgentVersion: 7,
      qcaEnvironmentId: QCA_ENVIRONMENT_ID,
      qcaSessionId: "",
    });
    expect(record.codingWorkspaceId).toBe("");
    expect(record.executionMode).toBe("background");
    // An acknowledgement is what selects protocol v2 (task-service.ts:581-582),
    // which is what makes both completion families fire in Task 5.
    expect(record.messageProtocolVersion).toBe(2);
  });

  test("degrades to the assistant route when the delegate identifier is unknown", async () => {
    const context = harness(() => delegateDecision(UNKNOWN_AGENT_ID), healthyProbe());
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the platform does not list the referenced remote agent", async () => {
    const context = harness(
      ({ delegateAgentId }) => delegateDecision(delegateAgentId),
      probeWith([], [QCA_ENVIRONMENT_ID]),
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the platform does not list the referenced environment", async () => {
    const context = harness(
      ({ delegateAgentId }) => delegateDecision(delegateAgentId),
      probeWith([{ id: QCA_AGENT_ID, version: 7 }], []),
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the probe throws instead of failing the request", async () => {
    const failing: QcaDelegateProbe = {
      listAgents: async () => {
        throw new Error("qca unreachable");
      },
      listEnvironments: async () => [],
    };
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), failing);
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when no probe is configured at all", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), undefined);
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the referenced remote Agent has been disabled", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    const delegate = context.fixture.registry.getAgent(context.delegateAgentId)!;
    context.fixture.registry.setAgentEnabled(
      delegate.agentId,
      false,
      delegate.revision,
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("degrades when the referenced Agent is local rather than remote", async () => {
    // The bound facade is real and enabled, but kind "local": naming it must
    // not turn a local Agent into its own delegate.
    const context = harness(
      ({ facadeAgentId }) => delegateDecision(facadeAgentId),
      healthyProbe(),
    );
    await drive(context);
    expectDegradedToAssistant(context);
  });

  test("does not refuse a delegated task for having no coding workspace", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    await drive(context);
    expect(sentTexts(context).join("\n")).not.toContain("还没有绑定可用的代码工作区");
    expect(tasksOf(context)).toHaveLength(1);
  });

  test("keeps the delegate's name when an existing delegated task is re-acknowledged", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    const inboxId = await drive(context);
    expect(sentTexts(context)[0]).toContain("好，我交给远端专家处理：");
    expect(tasksOf(context)).toHaveLength(1);

    // A retry of the same inbox is the only way to reach the existing-task
    // branch: existingForInbox derives the task id from the inbox id, so a
    // second group message is a second inbox and a second task. But on a retry
    // every delivery mechanism is idempotent — the durable acceptance effect
    // per task, conversation_messages per runtime run, enqueueOutbound per
    // inbound transport event — so the re-acknowledgement never reaches the
    // channel or the retained history again. Its observable is the route
    // message, which is why this drives the router directly. A delegate name
    // dropped there would leave the route claiming work the facade handed away.
    const inbox = context.fixture.registry.getInbox(inboxId);
    const agent = context.fixture.registry.getAgent(context.installation.agentId);
    if (inbox === null || agent === null) {
      throw new Error("fixture lost the inbox or the facade agent");
    }
    const route = await new IntakeRouter(
      context.fixture.registry,
      context.fixture.runtime,
      new CodingTaskService(
        context.fixture.registry,
        context.fixture.workspaceManager,
      ),
      { workerId: "fixture-worker", leaseMs: 100 },
      { maxInboxAttempts: 3 },
      healthyProbe(),
    ).route({ sourceForgetEpoch: 0,
      installation: context.installation,
      inbox,
      agent,
      workspace: context.fixture.workspaceManager.open(context.installation),
      now: 2_000,
    });

    // The existing-task branch returns before the model is called, so intake
    // still ran exactly once, in the drive above. If this were 2 the router
    // re-admitted instead and the assertion below would not cover the
    // re-acknowledgement site.
    expect(context.fixture.runtime.intakeCalls).toHaveLength(1);
    expect(tasksOf(context)).toHaveLength(1);
    if (route.kind !== "coding") {
      throw new Error(`expected a coding route, got ${route.kind}`);
    }
    expect(route.ownership).toBe("background_queued");
    expect(route.message).toContain("好，我交给远端专家处理：");
    expect(route.task.delegate?.displayName).toBe("远端专家");
  });
  test("with the coding-pipeline feature off the router yields the assistant route without asking the model", async () => {
    const context = harness(({ delegateAgentId }) => delegateDecision(delegateAgentId), healthyProbe());
    const inboxId = context.fixture.acceptMention("group-a", "event-off", "请远端专家总结现状");
    const inbox = context.fixture.registry.getInbox(inboxId)!;
    const agent = context.fixture.registry.getAgent(context.installation.agentId)!;
    const route = await withFeatures([], () => new IntakeRouter(
      context.fixture.registry,
      context.fixture.runtime,
      new CodingTaskService(context.fixture.registry, context.fixture.workspaceManager),
      { workerId: "fixture-worker", leaseMs: 100 },
      { maxInboxAttempts: 3 },
      healthyProbe(),
    ).route({ sourceForgetEpoch: 0,
      installation: context.installation,
      inbox,
      agent,
      workspace: context.fixture.workspaceManager.open(context.installation),
      now: 2_000,
    }));
    expect(route).toEqual({ kind: "assistant" });
    expect(context.fixture.runtime.intakeCalls).toHaveLength(0);
    expect(tasksOf(context)).toHaveLength(0);
  });
});
