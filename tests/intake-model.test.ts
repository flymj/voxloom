import { describe, expect, test } from "bun:test";

import {
  effectiveIntakeHandling,
  INTAKE_CONFIDENCE_THRESHOLD,
  IntakeContractError,
  parseUnifiedIntakeDecision,
} from "../src/intake/intake-model.ts";

const codingDecision = {
  schemaVersion: "voxloom.intake-decision.v2",
  status: "ready",
  route: "coding_task",
  confidence: 0.96,
  requiresWrite: false,
  brief: {
    schemaVersion: "voxloom.coding-task-brief.v2",
    intention: "Inspect the bound repository and explain the relationship.",
    steps: ["Locate the integration boundary", "Trace the execution path"],
    deliverables: ["Source-grounded explanation"],
    assumptions: ["Inspect the current checkout first"],
    userVisibleScope: "Read-only inspection of the bound workspace",
    source: "model",
  },
  source: "model",
} as const;

describe("unified intake model", () => {
  test("v3 selects explicit repositories without accepting arbitrary roots or ambiguous defaults", () => {
    const scope = {
      ...codingDecision,
      schemaVersion: "voxloom.intake-decision.v3",
      defaultRepositoryId: "11111111-1111-4111-8111-111111111111",
      repositories: [
        { codingWorkspaceId: "11111111-1111-4111-8111-111111111111", accessMode: "read_only" },
        { codingWorkspaceId: "22222222-2222-4222-8222-222222222222", accessMode: "read_only" },
      ],
    };
    expect(parseUnifiedIntakeDecision(scope)).toMatchObject({ repositories: scope.repositories });
    expect(() => parseUnifiedIntakeDecision({ ...scope, repositories: [] })).toThrow();
    expect(() => parseUnifiedIntakeDecision({ ...scope, repositories: [scope.repositories[0], scope.repositories[0]] })).toThrow();
    expect(() => parseUnifiedIntakeDecision({ ...scope, defaultRepositoryId: "33333333-3333-4333-8333-333333333333" })).toThrow();
    expect(() => parseUnifiedIntakeDecision({ ...scope, repositories: [{ ...scope.repositories[0], rootPath: "/anywhere" }] })).toThrow();
    expect(() => parseUnifiedIntakeDecision({ ...scope, repositories: [{ ...scope.repositories[0], accessMode: "controlled_write" }] })).toThrow();
  });
  test("parses every supported branch", () => {
    expect(parseUnifiedIntakeDecision(codingDecision)).toMatchObject({
      route: "coding_task",
      requiresWrite: false,
      brief: {
        assumptions: ["Inspect the current checkout first"],
        userVisibleScope: "Read-only inspection of the bound workspace",
      },
    });
    expect(parseUnifiedIntakeDecision({
      schemaVersion: "voxloom.intake-decision.v1",
      status: "ready",
      route: "sync_answer",
      confidence: 0.93,
      source: "model",
    })).toMatchObject({ route: "sync_answer" });
    expect(parseUnifiedIntakeDecision({
      schemaVersion: "voxloom.intake-decision.v1",
      status: "clarification_required",
      question: "Which repository behavior should I inspect?",
      source: "model",
    })).toMatchObject({ status: "clarification_required" });
    expect(parseUnifiedIntakeDecision({
      schemaVersion: "voxloom.intake-decision.v1",
      status: "ready",
      route: "coding_task",
      confidence: 0.91,
      requiresWrite: false,
      brief: {
        schemaVersion: "voxloom.coding-task-brief.v1",
        intention: "Inspect the legacy task.",
        steps: ["Locate the boundary", "Summarize the result"],
        deliverables: [],
        source: "model",
      },
      source: "model",
    })).toMatchObject({
      schemaVersion: "voxloom.intake-decision.v1",
      brief: { schemaVersion: "voxloom.coding-task-brief.v1" },
    });
  });

  test("rejects unknown fields and incomplete or out-of-bounds decisions", () => {
    expect(() => parseUnifiedIntakeDecision({
      ...codingDecision,
      unexpected: true,
    })).toThrow();
    const { brief: _brief, ...withoutBrief } = codingDecision;
    expect(() => parseUnifiedIntakeDecision(withoutBrief)).toThrow();
    expect(() => parseUnifiedIntakeDecision({
      ...codingDecision,
      confidence: 1.01,
    })).toThrow();
    expect(() => parseUnifiedIntakeDecision({
      ...codingDecision,
      brief: { ...codingDecision.brief, steps: ["Only one step"] },
    })).toThrow();
    expect(() => parseUnifiedIntakeDecision({
      ...codingDecision,
      schemaVersion: "voxloom.intake-decision.v3",
    })).toThrow();
  });

  test("recovers a decision from fenced, wrapped, or chatty model text", () => {
    const verbose = {
      ...codingDecision,
      confidence: "0.96",
      reasoning: "the user asks about source behaviour",
      brief: {
        ...codingDecision.brief,
        intention: "解释 {VoxLoom} 与 Aerie 的关系",
        explanation: "checked the integration boundary",
      },
    };
    const parsed = parseUnifiedIntakeDecision(
      `我的判断如下:\n\`\`\`json\n${JSON.stringify(verbose)}\n\`\`\`\n完毕。`,
    );

    expect(parsed).toMatchObject({
      route: "coding_task",
      confidence: 0.96,
      brief: { intention: "解释 {VoxLoom} 与 Aerie 的关系" },
    });
    expect(parsed).not.toHaveProperty("reasoning");
  });

  test("keeps an optional spoken acknowledgement on a v2 coding brief", () => {
    const parsed = parseUnifiedIntakeDecision({
      schemaVersion: "voxloom.intake-decision.v2",
      status: "ready",
      route: "coding_task",
      confidence: 0.9,
      requiresWrite: false,
      brief: {
        schemaVersion: "voxloom.coding-task-brief.v2",
        intention: "在代码里定位这句话为什么出现",
        spoken: "我去代码里把这句话的出处找出来。",
        steps: ["定位文案", "核对入站路径"],
        deliverables: [],
        assumptions: [],
        userVisibleScope: "只读排查绑定仓库",
        source: "model",
      },
      source: "model",
    });
    expect(parsed).toMatchObject({
      route: "coding_task",
      brief: { spoken: "我去代码里把这句话的出处找出来。" },
    });
  });

  test("stops recovering text once the decision itself is out of contract", () => {
    expect(() => parseUnifiedIntakeDecision(
      JSON.stringify({ ...codingDecision, unexpected: true }),
    )).toThrow();
    expect(() => parseUnifiedIntakeDecision(
      `{"schemaVersion":"voxloom.intake-decision.v2","status":"ready"`,
    )).toThrow();
    expect(() => parseUnifiedIntakeDecision("我需要更多信息才能判断。")).toThrow(
      IntakeContractError,
    );
  });

  test("maps model routes through the Agent execution policy", () => {
    const syncDecision = parseUnifiedIntakeDecision({
      schemaVersion: "voxloom.intake-decision.v1",
      status: "ready",
      route: "sync_answer",
      confidence: INTAKE_CONFIDENCE_THRESHOLD,
      source: "model",
    });
    const parsedCoding = parseUnifiedIntakeDecision(codingDecision);
    const clarification = parseUnifiedIntakeDecision({
      schemaVersion: "voxloom.intake-decision.v1",
      status: "clarification_required",
      question: "What should I change?",
      source: "model",
    });

    expect(effectiveIntakeHandling(syncDecision, "background")).toBe("sync_answer");
    expect(effectiveIntakeHandling(parsedCoding, "background")).toBe("async_coding");
    expect(effectiveIntakeHandling(parsedCoding, "foreground")).toBe("foreground_coding");
    expect(effectiveIntakeHandling(clarification, "foreground")).toBe("clarification");
  });

  const remoteDelegateDecision = {
    schemaVersion: "voxloom.intake-decision.v2",
    status: "ready",
    route: "remote_delegate",
    confidence: 0.94,
    requiresWrite: false,
    delegateAgentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
    brief: codingDecision.brief,
    source: "model",
  } as const;

  test("parses a remote_delegate decision from clean, fenced, and chatty output", () => {
    const expected = {
      route: "remote_delegate",
      delegateAgentId: "3f2b1c9d-6a4e-4b7f-9c1a-8d5e2f0b7a63",
    };
    expect(parseUnifiedIntakeDecision(remoteDelegateDecision)).toMatchObject(expected);
    expect(parseUnifiedIntakeDecision(
      "```json\n" + JSON.stringify(remoteDelegateDecision) + "\n```",
    )).toMatchObject(expected);
    expect(parseUnifiedIntakeDecision(
      `我判断这件事应该交给远端执行者。${JSON.stringify(remoteDelegateDecision)} 以上就是我的判断。`,
    )).toMatchObject(expected);
  });

  test("keeps requiresWrite on a remote_delegate decision so a model copying the coding_task shape still parses", () => {
    expect(parseUnifiedIntakeDecision({
      ...remoteDelegateDecision,
      requiresWrite: true,
    })).toMatchObject({ route: "remote_delegate", requiresWrite: true });
  });

  test("rejects a v1 remote_delegate decision because the route has no v1 history", () => {
    expect(() => parseUnifiedIntakeDecision({
      ...remoteDelegateDecision,
      schemaVersion: "voxloom.intake-decision.v1",
    })).toThrow();
  });

  test("rejects a remote_delegate decision with no delegateAgentId", () => {
    const { delegateAgentId: _omitted, ...rest } = remoteDelegateDecision;
    expect(() => parseUnifiedIntakeDecision(rest)).toThrow();
  });

  test("rejects a remote_delegate decision carrying an extra field", () => {
    expect(() => parseUnifiedIntakeDecision({
      ...remoteDelegateDecision,
      delegateAgentVersion: 3,
    })).toThrow();
  });

  test("a remote_delegate decision is always background handling, whatever the facade's own mode says", () => {
    const decision = parseUnifiedIntakeDecision(remoteDelegateDecision);
    expect(effectiveIntakeHandling(decision, "foreground")).toBe("async_coding");
    expect(effectiveIntakeHandling(decision, "background")).toBe("async_coding");
  });
});
