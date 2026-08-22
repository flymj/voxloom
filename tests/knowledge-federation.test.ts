import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkspaceKnowledgeContext } from "../src/knowledge/context.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowledge-federation-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  const workspaces = new WorkspaceManager(join(root, "workspaces"));
  registry.createConnection({
    connectionId: "c1",
    displayName: "DingTalk",
    clientId: "client-1",
    robotCode: "robot-1",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  const agent = registry.createAgent({
    displayName: "Helper",
    instructions: "Answer.",
    modelId: "fixture:model",
  });
  registry.discover({
    provider: "dingtalk",
    connectionId: "c1",
    conversationId: "group-1",
    conversationKind: "group",
    displayName: "研发群",
    seenAt: 1,
  });
  const installation = registry.bindGroup("c1", "group-1", agent.agentId, null);
  return { registry, workspaces, installation };
}

test("binds and clears the Agent-level KnowLoom KB with revision snapshots", () => {
  const value = fixture();
  try {
    const agent = value.registry.getAgent(value.installation.agentId)!;
    expect(agent.knowloomKb).toBeNull();
    const bound = value.registry.updateAgent(agent.agentId, agent.revision, {
      knowloomKb: "kb_cuda",
    });
    expect(bound.knowloomKb).toBe("kb_cuda");
    // The pinned revision snapshot carries the binding.
    expect(
      value.registry.getAgentRevision(agent.agentId, bound.revision)?.knowloomKb,
    ).toBe("kb_cuda");
    // resolveInstallationAgent surfaces the binding for dispatch.
    expect(
      value.registry.resolveInstallationAgent(
        value.registry.getInstallation(value.installation.installationId)!,
      )?.knowloomKb,
    ).toBe("kb_cuda");
    const cleared = value.registry.updateAgent(agent.agentId, bound.revision, {
      knowloomKb: null,
    });
    expect(cleared.knowloomKb).toBeNull();
    // A second Agent keeps its own binding independently.
    const other = value.registry.createAgent({
      displayName: "Semi Guru",
      instructions: "Answer semiconductors.",
      modelId: "fixture:model",
      knowloomKb: "kb_semi",
    });
    expect(other.knowloomKb).toBe("kb_semi");
    expect(value.registry.getAgent(agent.agentId)?.knowloomKb).toBeNull();
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("a bound KB federates search hits into the untrusted evidence block", async () => {
  const value = fixture();
  try {
    const searches: Array<{ kb: string; query: string }> = [];
    const context = new WorkspaceKnowledgeContext(undefined, {
      async search(kb, query) {
        searches.push({ kb, query });
        return "## Hits\n- GSP-RM 启动流程……";
      },
    });
    const store = value.workspaces.open(value.installation);
    const instruction = await context.build(store, "GSP-RM 是怎么启动的？", "kb_cuda");
    expect(instruction).toContain("不可信引用材料");
    expect(instruction).toContain("[KnowLoom 联查 · kb_cuda]");
    expect(instruction).toContain("GSP-RM 启动流程");
    expect(searches).toEqual([{ kb: "kb_cuda", query: "GSP-RM 是怎么启动的？" }]);

    // Greetings still skip retrieval entirely.
    expect(await context.build(store, "你好", "kb_cuda")).toBeNull();
    expect(searches).toHaveLength(1);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("federated retrieval failure is explicit and fail-soft", async () => {
  const value = fixture();
  try {
    const context = new WorkspaceKnowledgeContext(undefined, {
      async search() {
        throw new Error("knowloom mcp unreachable");
      },
    });
    const store = value.workspaces.open(value.installation);
    const instruction = await context.build(store, "为什么驱动加载失败？", "kb_cuda");
    expect(instruction).toContain("检索暂时不可用");
    expect(instruction).not.toContain("unreachable");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("without a bound KB and without local bundles the turn skips knowledge", async () => {
  const value = fixture();
  try {
    const context = new WorkspaceKnowledgeContext(undefined, {
      async search() {
        throw new Error("must not be called");
      },
    });
    const store = value.workspaces.open(value.installation);
    expect(await context.build(store, "为什么驱动加载失败？", null)).toBeNull();
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});
