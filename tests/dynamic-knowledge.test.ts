import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { WorkspaceKnowledgeContext } from "../src/knowledge/context.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function store(): WorkspaceStore {
  const root = mkdtempSync(join(tmpdir(), "voxloom-dynamic-"));
  roots.push(root);
  return WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  });
}

test("five completed turns create one pending, idempotent candidate", () => {
  const workspace = store();
  try {
    const service = new DynamicKnowledgeService(workspace);
    for (let index = 1; index <= 5; index += 1) {
      workspace.retainAssistantMessage({
        runtimeRunId: `run-${index}`,
        actorId: "agent",
        actorDisplayName: "Agent",
        text: `答案 ${index}`,
        recordedAt: index,
      });
      const candidate = service.observeCompletedTurn({
        sourceRuntimeRunId: `run-${index}`,
        question: `问题 ${index}`,
        answer: `答案 ${index}`,
        createdAt: index,
      });
      expect(candidate === null).toBe(index < 5);
    }
    expect(workspace.listDynamicCandidates()).toHaveLength(1);
    expect(workspace.listDynamicCandidates()[0]).toMatchObject({
      status: "pending",
      title: "问题 5",
      revision: 1,
    });
    expect(
      service.propose({
        sourceRuntimeRunId: "run-5",
        question: "问题 5",
        answer: "答案 5",
        createdAt: 6,
      }).candidateId,
    ).toBe(workspace.listDynamicCandidates()[0]!.candidateId);
  } finally {
    workspace.close();
  }
});

test("edit then explicit confirmation activates immediately for isolated retrieval", () => {
  const first = store();
  const second = store();
  try {
    const service = new DynamicKnowledgeService(first);
    const proposed = service.propose({
      sourceRuntimeRunId: "run-private",
      question: "部署暗号是什么",
      answer: "原答案",
      createdAt: 1,
    });
    const edited = service.edit(
      proposed.candidateId,
      proposed.revision,
      "部署暗号",
      "部署暗号是 copperfalcon。",
      2,
    );
    const active = service.confirm(edited.candidateId, edited.revision, 3);

    expect(active).toMatchObject({ status: "active", revision: 3 });
    expect(new KnowledgeRetriever(first).search("copperfalcon").hits[0]).toMatchObject({
      citation: "[K1]",
      bundleLabel: "会话积累",
      text: "部署暗号是 copperfalcon。",
    });
    expect(new WorkspaceKnowledgeContext().build(first, "部署暗号是什么")).toContain(
      "部署暗号是 copperfalcon。",
    );
    expect(new KnowledgeRetriever(second).search("copperfalcon").hits).toEqual([]);
    expect(() => service.edit(active.candidateId, 1, "stale", "stale", 4)).toThrow(
      "revision conflict",
    );
  } finally {
    first.close();
    second.close();
  }
});

test("rejection keeps a candidate out of retrieval", () => {
  const workspace = store();
  try {
    const service = new DynamicKnowledgeService(workspace);
    const proposed = service.propose({
      sourceRuntimeRunId: "run-reject",
      question: "不要保存",
      answer: "敏感答案 rejectneedle",
      createdAt: 1,
    });
    expect(service.reject(proposed.candidateId, proposed.revision, 2).status).toBe(
      "rejected",
    );
    expect(new KnowledgeRetriever(workspace).search("rejectneedle").hits).toEqual([]);
  } finally {
    workspace.close();
  }
});
