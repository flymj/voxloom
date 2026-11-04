// E1 Console: the owner's 导出给 operator drawer content, 我的导出, and the operator's Agent 导入 page.
import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const OWNER = "/api/auth/v1/agent-exports";
const view = (over: Record<string, unknown> = {}) => ({
  exportId: "11111111-1111-4111-8111-111111111111", ownerName: "mia", sourceAgentId: "a1", displayName: "我的助手", state: "submitted", note: "请看看", reason: "",
  createdAt: 1_700_000_000_000, platformAgentId: null, knowledgeShareId: null, readable: true,
  model: { modelId: "my-private-model", resolved: { kind: "model_missing" } },
  skills: [{ name: "shout", digest: "a".repeat(64), archived: true }],
  mcp: [{ serverId: "gitlab", label: "GitLab", url: "https://mcp.example.test/gitlab", authKind: "bearer", readOnly: true, credentialState: "credential_missing" }],
  knowledge: [], missing: [{ kind: "model", id: "my-private-model" }, { kind: "credential", id: "gitlab" }], ...over,
});
const preview = () => ({ preview: {
  agentId: "a1", displayName: "我的助手", instructions: "你是助手。", serviceProfile: { specialty: "客服", tagline: "", intro: "", example: "" },
  model: { modelId: "my-private-model", resolved: { kind: "model_missing" } }, thinkingEffort: "high", limits: { maxConcurrentTasks: 2, maxChildAgentsPerTask: null },
  skills: [{ name: "shout", digest: "a".repeat(64), available: true }],
  mcp: view().mcp, missing: view().missing, knowledgeBases: [{ kbId: "kb1", name: "手册" }, { kbId: "kb2", name: "FAQ" }], knowledgeAvailable: true,
} });

test("export panel lists the assembly, leaves every KB unchecked and exports without KBs when none is ticked", async () => {
  const posts: any[] = [];
  const h = await featureHarness("./features/agents/export-panel.ts", "createAgentExportPanel", async (path, options) => {
    if (options?.method === "POST") { posts.push(options.body); return { export: view() }; }
    if (path === `${OWNER}/preview/a1`) return preview();
    throw new Error("unexpected " + path);
  }, false, ["a1"]);
  await h.page.load(); await flush();
  const text = h.page.node.textContent;
  expect(h.page.node.querySelectorAll("textarea").some((n: any) => n.value === "你是助手。" && n.readOnly)).toBe(true);
  for (const part of ["客服", "my-private-model", "私有模型，不随导出", "思考强度：high", "并发任务数：2", "shout", "GitLab", "凭证不随导出", "缺凭据", "手册（kb1）", "FAQ（kb2）"]) expect(text).toContain(part);
  const boxes = h.page.node.querySelectorAll("input").filter((n: any) => n.type === "checkbox");
  expect(boxes).toHaveLength(2);
  expect(boxes.every((n: any) => n.checked === false)).toBe(true);
  h.input("agent-export-note", "  给你  ");
  h.button("导出给 operator").click(); await flush();
  expect(posts).toEqual([{ agentId: "a1", knowledgeKbIds: [], note: "给你" }]);
  expect(h.page.node.textContent).toContain("已提交给 operator");
  expect(h.page.node.textContent).toContain("缺模型（my-private-model）");
  h.dispose();
});

test("ticking a KB asks for confirmation and sends only the ticked ids", async () => {
  const posts: any[] = [];
  const h = await featureHarness("./features/agents/export-panel.ts", "createAgentExportPanel", async (path, options) => {
    if (options?.method === "POST") { posts.push(options.body); return { export: view({ knowledge: [{ kbId: "kb2", ref: "s:x/kb2" }] }) }; }
    return preview();
  }, false, ["a1"]);
  await h.page.load(); await flush();
  const box = h.page.node.querySelectorAll("input").find((n: any) => n.id === "export-kb-kb2");
  box.checked = true; box.dispatch("change");
  h.button("导出给 operator").click(); await flush();
  expect(h.document.body.querySelectorAll("dialog")).toHaveLength(1);
  expect(h.document.body.textContent).toContain("向平台开放 1 个知识库");
  h.button("取消").click(); await flush();
  expect(posts).toEqual([]);
  h.button("导出给 operator").click(); await flush();
  h.button("确认导出").click(); await flush();
  expect(posts).toEqual([{ agentId: "a1", knowledgeKbIds: ["kb2"] }]);
  h.dispose();
});

test("我的导出 lists states and withdraws a submitted export after confirmation", async () => {
  const posts: string[] = [];
  const rows = [view(), view({ exportId: "22222222-2222-4222-8222-222222222222", state: "imported", platformAgentId: "p9", missing: [] }),
    view({ exportId: "33333333-3333-4333-8333-333333333333", state: "rejected", reason: "缺说明", missing: [] })];
  const h = await featureHarness("./features/agents/my-exports.ts", "createMyExportsSection", async (path, options) => {
    if (options?.method === "POST") { posts.push(path); rows[0] = view({ state: "withdrawn" }); return { export: rows[0] }; }
    return { exports: rows };
  });
  await h.page.refresh(); await flush();
  const text = h.page.node.textContent;
  for (const part of ["待 operator 导入", "已导入", "平台 Agent p9", "已拒绝", "缺说明", "缺模型（my-private-model）"]) expect(text).toContain(part);
  expect(h.page.node.querySelectorAll("button").filter((b: any) => b.textContent === "撤回")).toHaveLength(1);
  h.button("撤回").click(); await flush();
  h.document.body.querySelectorAll("button").find((b: any) => b.textContent === "撤回" && b.ancestors().some((a: any) => a.tagName === "DIALOG")).click(); await flush();
  expect(posts).toEqual([`${OWNER}/11111111-1111-4111-8111-111111111111/withdraw`]);
  expect(h.page.node.textContent).toContain("已撤回");
  h.dispose();
});

test("operator import page: a model_missing export forces a platform model pick; the result shows credential gaps and the Agent link", async () => {
  const posts: Array<{ path: string; body: any }> = [];
  const h = await featureHarness("./features/agent-imports/index.ts", "createAgentImportsPage", async (path, options) => {
    if (options?.method === "POST") {
      posts.push({ path, body: options.body });
      return { export: view({ state: "imported", platformAgentId: "p1" }), agent: { agentId: "p1", displayName: "我的助手", modelId: "fixture:model" },
        mcp: [{ serverId: "gitlab", platformServerId: "gitlab", created: true, credentialState: "credential_missing" }] };
    }
    if (path === "/agent-exports/models") return { models: ["platform:default", "fixture:model"] };
    if (path === "/agent-exports") return { exports: [view()] };
    throw new Error("unexpected " + path);
  }, true);
  await h.page.refresh(); await flush();
  const row = h.page.node.textContent;
  for (const part of ["Agent 导入", "我的助手", "mia", "待 operator 导入", "缺模型 my-private-model", "缺凭据 gitlab"]) expect(row).toContain(part);
  h.button("导入").click(); await flush();
  expect(h.document.body.textContent).toContain("私有模型，必须另选平台模型");
  expect(h.document.body.textContent).toContain("缺凭据，导入后请到 MCP 页认证");
  h.button("导入为平台 Agent").click(); await flush();
  expect(posts).toEqual([]);
  expect(h.document.body.textContent).toContain("请先选一个平台模型");
  h.input("import-model", "fixture:model", "change");
  h.button("导入为平台 Agent").click(); await flush();
  expect(posts).toEqual([{ path: "/agent-exports/11111111-1111-4111-8111-111111111111/import", body: { modelId: "fixture:model" } }]);
  expect(h.document.body.textContent).toContain("缺凭据，请到 MCP 页认证");
  h.button("打开平台 Agent").click();
  expect(h.navigations).toEqual(["#agents/p1/edit"]);
  h.dispose();
});

test("operator reject sends the reason", async () => {
  const posts: Array<{ path: string; body: any }> = [];
  const h = await featureHarness("./features/agent-imports/index.ts", "createAgentImportsPage", async (path, options) => {
    if (options?.method === "POST") { posts.push({ path, body: options.body }); return { export: view({ state: "rejected" }) }; }
    return { exports: [view()] };
  }, true);
  await h.page.refresh(); await flush();
  h.button("拒绝").click(); await flush();
  h.input("reject-reason", " 先补充说明 ");
  h.document.body.querySelectorAll("button").filter((b: any) => b.textContent === "拒绝").pop().click(); await flush();
  expect(posts).toEqual([{ path: "/agent-exports/11111111-1111-4111-8111-111111111111/reject", body: { reason: "先补充说明" } }]);
  h.dispose();
});
