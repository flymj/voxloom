import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";

const base = "/api/auth/v1/personal-digital-twin";
test("each group clearly requests optional access to the owner's work environment", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const group = { id, name: "团队", enabled: false, replyMode: "approval", hostExecutionAuthorized: false, triggerAliases: [], revision: 1, share: { skills: [], plugins: [], mcp: [] } };
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/drafts") return [];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/groups") return [group];
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  expect(h.byId("twin-host-access-" + id).checked).toBe(false);
  expect(h.page.node.textContent).toContain("本人可访问的工作环境");
  expect(h.page.node.textContent).toContain("可能访问其中的凭据");
  expect(h.byId("twin-aliases-" + id).value).toBe("");
  h.dispose();
});
test("the group limit has a specific user-facing error", () => {
  const error=responseError(409,{code:"twin_group_limit"});
  expect(error.code).toBe("twin_group_limit");expect(error.message).toContain("最多选择 500 个群");
});
test("pending delivery explains that a busy account will resume automatically", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/groups") return [];
    if (path === base + "/config") return null;
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/drafts") return [{ id, kind: "task", taskId: id, groupName: "团队", text: "答复", digest: "a".repeat(64), revision: 1, status: "pending", createdAt: 1, updatedAt: 1, expiresAt: 2 }, { id: "bbbbbbbb-1111-4111-8111-111111111111", kind: "task", taskId: id, groupName: "团队", text: "答复", digest: "a".repeat(64), revision: 1, status: "sending", createdAt: 1, updatedAt: 1, expiresAt: 2 }];
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  expect(h.page.node.textContent).toContain("等待发送；帐号忙时将在空闲后自动继续");
  expect(h.page.node.textContent).toContain("发送中或状态待确认");
  h.dispose();
});
test("search displays a single candidate without selecting it and reports accepted receipt accurately", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", digest = "a".repeat(64);
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: "user_test", agentId: "own", name: "我的 Agent", kind: "local" }, { ownerAccountId: "other", agentId: "other", name: "别人的 Agent", kind: "local" }];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/status") return { state: "degraded", reason: "cleanup_pending", coverage: "uncertain", history: [{ reason: "expired", recordedAt: 1 }], resourceIssues: [] };
    if (path === base + "/groups") return [];
    if (path === base + "/drafts") return [{ id, kind: "task", taskId: id, groupName: "团队", text: "答复", digest, revision: 1, status: "accepted", createdAt: 1, updatedAt: 1, expiresAt: 2 }];
    if (path === base + "/group-search" && options?.method === "POST") return { candidates: [{ id, name: "团队", hint: "1234", expiresAt: 9999999999999 }], complete: false };
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  expect(h.page.node.textContent).toContain("已提交发送，送达未确认");
  expect(h.page.node.textContent).toContain("监听清理未完成");
  expect(h.page.node.textContent).toContain("覆盖范围不确定");
  expect(h.page.node.textContent).not.toContain("别人的 Agent");
  h.input("twin-search", "团队"); h.button("搜索群").click(); await flush();
  expect(h.page.node.textContent).toContain("结果可能不完整");
  expect(h.byId("twin-candidate-" + id).checked).toBe(false);
  expect(h.calls.filter(call => call.path === base + "/groups" && call.options?.method === "POST")).toHaveLength(0);
  h.dispose();
});
test("group resource expansion shows a server plan and requires a separate confirmation", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", calls: string[] = [];
  const group = { id, name: "团队", enabled: false, replyMode: "approval", hostExecutionAuthorized: false, triggerAliases: [], revision: 1, share: { skills: [], plugins: [], mcp: [] } };
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: "user_test", agentId: "own", name: "我的 Agent", kind: "local" }];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/groups") return [group];
    if (path === base + "/drafts") return [];
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/resources") return { skills: [], plugins: [{ id: "dws", name: "钉钉" }], mcp: [] };
    if (path === base + "/groups/" + id + "/share-plan") { calls.push("plan"); return { token: id, preview: ["插件 钉钉 · write"], expiresAt: 9999999999999 }; }
    if (path === base + "/groups/" + id + "/share-confirm") { calls.push("confirm"); return group; }
    throw Error("unexpected");
  });
  await h.page.refresh(); await flush(); h.button("配置共享资源").click(); await flush();
  expect(h.page.node.textContent).toContain("MCP 写工具仍需独立审批");
  h.input("twin-share-plugin-dws", "write", "change"); h.button("预览共享").click(); await flush();
  expect(calls).toEqual(["plan"]); expect(h.page.node.textContent).toContain("插件 钉钉 · write");
  h.button("确认共享").click(); await flush(); expect(calls).toEqual(["plan", "confirm"]);
  h.dispose();
});
test("a search contract failure is shown beside the search box and keeps the typed group name", async () => {
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/groups" || path === base + "/drafts") return [];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/group-search") throw new h.window.testApiError(503, "twin_contract_unavailable", "钉钉 DWS 版本不匹配：缺少数字分身所需的命令，请更新或重连 DWS。");
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  h.input("twin-search", "团队"); h.button("搜索群").click(); await flush();
  expect(h.byId("twin-search-message").textContent).toContain("版本不匹配");
  expect(h.byId("twin-search").value).toBe("团队");
  expect(h.page.node.textContent).not.toContain("操作未确认，请重新读取并检查账号授权后再试");
  h.dispose();
});
