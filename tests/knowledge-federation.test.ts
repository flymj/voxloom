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
    expect(agent.knowloomKbs).toEqual([]);
    const bound = value.registry.updateAgent(agent.agentId, agent.revision, {
      knowloomKb: "kb_cuda",
    });
    expect(bound.knowloomKbs).toEqual(["kb_cuda"]);
    // The pinned revision snapshot carries the binding.
    expect(
      value.registry.getAgentRevision(agent.agentId, bound.revision)?.knowloomKbs,
    ).toEqual(["kb_cuda"]);
    // resolveInstallationAgent surfaces the binding for dispatch.
    expect(
      value.registry.resolveInstallationAgent(
        value.registry.getInstallation(value.installation.installationId)!,
      )?.knowloomKbs,
    ).toEqual(["kb_cuda"]);
    const many = value.registry.updateAgent(bound.agentId, bound.revision, {
      knowloomKbs: ["kb_cuda", "kb_semi"],
    });
    expect(many.knowloomKbs).toEqual(["kb_cuda", "kb_semi"]);
    const cleared = value.registry.updateAgent(many.agentId, many.revision, {
      knowloomKb: null,
    });
    expect(cleared.knowloomKbs).toEqual([]);
    // A second Agent keeps its own binding independently.
    const other = value.registry.createAgent({
      displayName: "Semi Guru",
      instructions: "Answer semiconductors.",
      modelId: "fixture:model",
      knowloomKb: "kb_semi",
    });
    expect(other.knowloomKbs).toEqual(["kb_semi"]);
    expect(value.registry.getAgent(agent.agentId)?.knowloomKbs).toEqual([]);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("a bound KB exposes facts without provenance metadata", async () => {
  const value = fixture();
  try {
    const searches: Array<{ kb: string; query: string }> = [];
    const context = new WorkspaceKnowledgeContext(undefined, {
      async search(kb, query) {
        searches.push({ kb, query });
        return [
          "是的，已支持。证据来自最新 KB 快照（/home/flymj/knowledge-center/rivet/builds/build_20260826_234325_a5f11b5a/normalized/rivet-kb-docs/）：",
          "- 02-cli-commands.md:93-103：新增 rivet delete，用法 rivet delete <run-id> [--yes]。",
          "- 09-changelog.md:8-10：该功能在 0.4.25 加入。",
        ].join("\n");
      },
    });
    const store = value.workspaces.open(value.installation);
    const instruction = await context.build(store, "Rivet 支持删除 review report 吗？", "kb_cuda");
    expect(instruction).toContain("是的，已支持。");
    expect(instruction).toContain("rivet delete <run-id> [--yes]");
    expect(instruction).toContain("0.4.25");
    expect(instruction).not.toContain("[KnowLoom");
    expect(instruction).not.toContain("kb_cuda");
    expect(instruction).not.toContain("/home/flymj/knowledge-center");
    expect(instruction).not.toContain("build_20260826");
    expect(instruction).not.toContain("02-cli-commands.md");
    expect(instruction).not.toContain("93-103");
    expect(searches).toEqual([
      { kb: "kb_cuda", query: "Rivet 支持删除 review report 吗？" },
    ]);

    const both = await context.build(store, "Rivet 支持删除 review report 吗？", [
      "kb_cuda",
      "kb_semi",
    ]);
    expect(both).toContain("是的，已支持。");
    expect(searches).toEqual([
      { kb: "kb_cuda", query: "Rivet 支持删除 review report 吗？" },
      { kb: "kb_cuda", query: "Rivet 支持删除 review report 吗？" },
      { kb: "kb_semi", query: "Rivet 支持删除 review report 吗？" },
    ]);

    // Greetings still skip retrieval entirely.
    expect(await context.build(store, "你好", "kb_cuda")).toBeNull();
    expect(searches).toHaveLength(3);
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
    expect(instruction).toContain("暂时不能确认");
    expect(instruction).not.toContain("KnowLoom");
    expect(instruction).not.toContain("MCP");
    expect(instruction).not.toContain("检索暂时不可用");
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
