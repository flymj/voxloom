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
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowledge-disclosure-"));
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

const KB_ROOT = "/home/someone/knowledge-center/rivet";
const SNAPSHOT = `${KB_ROOT}/builds/build_20260826_234325_a5f11b5a/normalized/rivet-kb-docs`;

function knowloom(markdown: string) {
  return { async search() { return markdown; } };
}

const QUERY = "Rivet 支持删除 review report 吗？";

test("a closed Agent keeps facts byte-identical to the undisclosed projection", async () => {
  const value = fixture();
  try {
    const markdown = [
      `是的，已支持。证据来自最新 KB 快照（${SNAPSHOT}/）：`,
      "- 02-cli-commands.md:93-103：新增 rivet delete，用法 rivet delete <run-id> [--yes]。",
      `- 详见 ${SNAPSHOT}/09-changelog.md:8-10。`,
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const closed = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const expected = await closed.build(store, QUERY, "kb_rivet");
    const explicit = await closed.build(store, QUERY, "kb_rivet", {
      discloseSources: false,
    });
    expect(explicit).toBe(expected);
    expect(expected).toContain("是的，已支持。");
    expect(expected).not.toContain("02-cli-commands.md");
    expect(expected).not.toContain("93-103");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("a disclosing Agent cites document names and line ranges only", async () => {
  const value = fixture();
  try {
    const markdown = [
      `是的，已支持。证据来自最新 KB 快照（${SNAPSHOT}/）：`,
      "- 02-cli-commands.md:93-103：新增 rivet delete，用法 rivet delete <run-id> [--yes]。",
      `- 详见 ${SNAPSHOT}/09-changelog.md:8-10。`,
      `- 来源: ${SNAPSHOT}/guides/deploy.md:12`,
      `- 来源: ${SNAPSHOT}/`,
      "## 检索结果",
      "- 无出处的结论 [K12]",
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const instruction = await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    });

    expect(instruction).not.toBeNull();
    const text = instruction!;
    expect(text).toContain("是的，已支持。");
    expect(text).toContain("02-cli-commands.md:93-103");
    expect(text).toContain("09-changelog.md:8-10");
    expect(text).toContain("guides/deploy.md:12");
    expect(text).toContain("无出处的结论");
    // The ceiling: no machine layout, no KB identity, no snapshot or build id.
    expect(text).not.toContain("/home/someone");
    expect(text).not.toContain("knowledge-center");
    expect(text).not.toContain("build_20260826");
    expect(text).not.toContain("normalized/");
    expect(text).not.toContain("rivet-kb-docs");
    expect(text).not.toContain("kb_rivet");
    expect(text).not.toContain("[K12]");
    expect(text).not.toContain("检索结果");
    // A provenance line that cites no document is dropped whole.
    expect(text).not.toContain("来源:");
    expect(text).not.toMatch(/(?:^|[\s(（])\//mu);
    // The permissive guard is what authorizes the citation.
    expect(text).toContain("本轮允许在确有依据时给出出处");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("federated document paths become exact per-run allowances", async () => {
  const value = fixture();
  try {
    const markdown = [
      "- 安装命令：`source /opt/red-zone/env.sh scripts/setup.sh`",
      `- 来源: ${SNAPSHOT}/guides/deploy.md:12`,
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const result = await context.buildForRun(store, QUERY, "kb_rivet", {
      discloseSources: true,
      discloseCodePaths: true,
    });

    expect(result.instruction).toContain("/opt/red-zone/env.sh");
    expect(result.instruction).toContain("scripts/setup.sh");
    expect(result.instruction).not.toContain(SNAPSHOT);
    expect(result.allowedPathLiterals).toContain("/opt/red-zone/env.sh");
    expect(result.allowedPathLiterals).toContain("scripts/setup.sh");
    expect(result.allowedPathLiterals).not.toContain(`${SNAPSHOT}/guides/deploy.md:12`);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("disclosure shortens source storage paths but preserves document content paths", async () => {
  const value = fixture();
  try {
    const markdown = [
      "- 配置 /etc/voxloom-tenant/users/acct-1/knowledge/static/b1/release/a.md:3",
      "- 日志 /var/log/rivet/run.log:88",
      "- 目录 /var/lib/voxloom/tenants/acct-1",
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const text = (await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    }))!;

    expect(text).toContain("a.md:3");
    expect(text).not.toContain("/etc/voxloom-tenant");
    expect(text).toContain("/var/log/rivet/run.log:88");
    expect(text).toContain("/var/lib/voxloom/tenants/acct-1");
    expect(text).not.toContain("本地文件");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("a deep tenant citation is capped to two screened segments", async () => {
  const value = fixture();
  try {
    const markdown = [
      `- 见 ${SNAPSHOT}/dingtalk/users/acct-77/guides/deploy.md:12`,
      `- 又见 ${KB_ROOT}/builds/build_20260826_234325_a5f11b5a/notes.md:7`,
      `- 还有 ${SNAPSHOT}/6f1c0f7e-0f3a-4b7c-9d2e-1a2b3c4d5e6f/faq.md:2`,
      `- 以及 kb_rivet.md 与 ${KB_ROOT}/ops/kb_rivet.md:3`,
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const text = (await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    }))!;

    // The document name and its immediate parent are the whole ceiling.
    expect(text).toContain("guides/deploy.md:12");
    expect(text).not.toContain("acct-77");
    expect(text).not.toContain("dingtalk/users");
    // A build directory is not a parent worth citing, so only the file stays.
    expect(text).toContain("notes.md:7");
    expect(text).not.toContain("build_20260826");
    expect(text).not.toContain("6f1c0f7e");
    expect(text).not.toContain("kb_rivet");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("provenance wording goes even after its label has been stripped", async () => {
  const value = fixture();
  try {
    const markdown = [
      `- 来源: ${SNAPSHOT}/guides/deploy.md:12（知识库 kb_rivet 快照）`,
      `- 来自知识库 kb_rivet 的最新快照 说明了步骤，见 ${SNAPSHOT}/faq.md:4`,
      "- 结论 (KB rivet, build_20260826_234325_a5f11b5a) 仍然成立",
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const text = (await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    }))!;

    expect(text).toContain("guides/deploy.md:12");
    expect(text).toContain("faq.md:4");
    expect(text).toContain("结论");
    expect(text).toContain("仍然成立");
    const facts = text.slice(text.indexOf("\n\n") + 2);
    expect(facts).not.toMatch(/知识库|快照|kb_rivet|build_|\bKB\b/iu);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("an encoded separator cannot smuggle a path past the ceiling", async () => {
  const value = fixture();
  try {
    const markdown = [
      "- 见 %2Fhome%2Fsomeone%2Fknowledge-center%2Fa.md:1",
      `- 又见 ${KB_ROOT}%2Fguides%2Fb.md:2`,
      "- 反斜杠 %5Cserver%5Cshare%5Cc.txt",
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const text = (await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    }))!;

    expect(text).not.toMatch(/%2f|%5c/iu);
    expect(text).not.toContain("knowledge-center");
    expect(text).not.toContain("a.md");
    expect(text).not.toContain("b.md");
    expect(text).not.toContain("c.txt");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("document paths stay verbatim while storage locators remain shortened", async () => {
  const value = fixture();
  try {
    const markdown = [
      `- 状态在 ${KB_ROOT}/state/registry.sqlite:9 与 /x/y/server.pem:2`,
      "- 相对引用 release/faq.md:3 与 guides/setup.md:1 必须原样保留",
      `- 粘合路径详见${KB_ROOT}/guides/deploy.md:12`,
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const text = (await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    }))!;

    expect(text).toContain(`${KB_ROOT}/state/registry.sqlite:9`);
    expect(text).toContain("/x/y/server.pem:2");
    expect(text).toContain("release/faq.md:3");
    expect(text).toContain("guides/setup.md:1");
    expect(text).not.toContain("releasefaq.md");
    expect(text).toContain("详见deploy.md:12");
    expect(text).not.toContain("build_20260826");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("shortening leaves a URL and its host intact", async () => {
  const value = fixture();
  try {
    const markdown = [
      "- 网址 https://example.com/a/doc.html 与 http://x.y/z 和 git@host:org/repo.git",
      `- 全角：${SNAPSHOT}/w.md:4`,
    ].join("\n");
    const store = value.workspaces.open(value.installation);
    const context = new WorkspaceKnowledgeContext(undefined, knowloom(markdown));
    const text = (await context.build(store, QUERY, "kb_rivet", {
      discloseSources: true,
    }))!;

    // The scheme colon must not read as the start of an absolute path, or the
    // authority is dropped and the citation becomes an unusable fragment.
    expect(text).toContain("https://example.com/a/doc.html");
    expect(text).toContain("http://x.y/z");
    expect(text).toContain("git@host:org/repo.git");
    expect(text).not.toContain("本地文件");
    // A fullwidth colon is ordinary prose, so the path after it still shortens.
    expect(text).toContain("w.md:4");
    expect(text).not.toContain("rivet-kb-docs");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("a disclosing Agent authorizes exact paths quoted by static knowledge", async () => {
  const quoted = "配置见 /home/someone/knowledge-center/rivet/guides/deploy.md";
  const context = () => new WorkspaceKnowledgeContext(
    () => ({
      search: () => ({
        hits: [{ text: quoted, sourceKind: "static" }],
      }),
    }) as never,
    null,
  );
  const store = { activeStaticDocumentCount: () => 1 } as never;

  const disclosed = await context().buildForRun(store, QUERY, null, {
    discloseSources: true,
    discloseCodePaths: true,
  });
  expect(disclosed.instruction).toContain(quoted);
  expect(disclosed.allowedPathLiterals).toEqual([
    "/home/someone/knowledge-center/rivet/guides/deploy.md",
  ]);

  const closed = await context().buildForRun(store, QUERY, null, {
    discloseCodePaths: false,
  });
  expect(closed.instruction).toContain(quoted);
  expect(closed.allowedPathLiterals).toEqual([]);
});

test("dynamic knowledge never authorizes a path literal", async () => {
  const context = new WorkspaceKnowledgeContext(
    () => ({
      search: () => ({
        hits: [{ text: "运行 scripts/private-tool.sh", sourceKind: "dynamic" }],
      }),
    }) as never,
    null,
  );
  const store = { activeStaticDocumentCount: () => 1 } as never;

  const result = await context.buildForRun(store, QUERY, null, {
    discloseCodePaths: true,
  });
  expect(result.instruction).toContain("scripts/private-tool.sh");
  expect(result.allowedPathLiterals).toEqual([]);
});
