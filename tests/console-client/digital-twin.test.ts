import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { catalogPath, connected, plugin } from "./support/plugin-fixtures.ts";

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
  expect(h.byId("twin-trigger-" + id).value).toBe("mention");
  expect(h.document.getElementById("twin-aliases-" + id)).toBeNull();
  h.dispose();
});
test("the group limit has a specific user-facing error", () => {
  const error=responseError(409,{code:"twin_group_limit"});
  expect(error.code).toBe("twin_group_limit");expect(error.message).toContain("最多选择 500 个群");
});
test("an unsatisfied DWS contract names the version mismatch instead of a generic outage", async () => {
  let h!: Awaited<ReturnType<typeof featureHarness>>;
  h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents" || path === base + "/groups" || path === base + "/drafts") return [];
    if (path === base + "/config") return { agentId: "own", enabled: true, revision: 1 };
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/group-search" && options?.method === "POST") throw new h.window.testApiError(503, "twin_contract_unavailable", "钉钉 DWS 版本不匹配：缺少数字分身所需的命令。");
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  h.input("twin-search", "团队"); h.button("搜索群").click(); await flush();
  expect(h.page.node.textContent).toContain("DWS 版本不匹配");
  expect(h.page.node.textContent).not.toContain("数字分身服务暂不可用");
  h.dispose();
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

test("the page shows the DWS state and keeps group search disabled until an Agent is saved", async () => {
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/groups" || path === base + "/drafts") return [];
    if (path === catalogPath) return [{ ...plugin("dws"), account: connected("dws") }];
    if (path === base + "/config") return null;
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    throw Error("unexpected request " + path);
  });
  await h.page.refresh(); await flush();
  const text = h.page.node.textContent;
  expect(text).toContain("第 1 步 · 连接钉钉 DWS");
  expect(text).toContain("第 2 步 · 选择 Agent 并启用");
  expect(text).toContain("第 3 步 · 搜索并添加群");
  expect(text.indexOf("第 1 步")).toBeLessThan(text.indexOf("第 2 步"));
  expect(text.indexOf("第 2 步")).toBeLessThan(text.indexOf("第 3 步"));
  expect(text).toContain("当前状态：已连接");
  expect(text).toContain("先在第 2 步选择并保存 Agent，群搜索才能使用");
  expect(h.byId("twin-search").disabled).toBe(true);
  h.dispose();
});
test("a trigger mode is chosen explicitly and the alias mode requires a name", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", patches: any[] = [];
  const group = { id, name: "团队", enabled: true, replyMode: "approval", hostExecutionAuthorized: false, triggerAliases: [], revision: 1, share: { skills: [], plugins: [], mcp: [] } };
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: "user_test", agentId: "own", name: "我的 Agent", kind: "local" }];
    if (path === catalogPath) return [plugin("dws")];
    if (path === base + "/config") return { agentId: "own", enabled: true, revision: 1 };
    if (path === base + "/groups") return [group];
    if (path === base + "/groups/" + id && options?.method === "PATCH") { patches.push(options.body); return group; }
    if (path === base + "/drafts") return [];
    if (path === base + "/status") return { state: "ready", reason: null, coverage: null, history: [], resourceIssues: [] };
    throw Error("unexpected request " + path);
  });
  await h.page.refresh(); await flush();
  expect(h.byId("twin-search").disabled).toBe(false);
  expect(h.byId("twin-trigger-" + id).value).toBe("mention");
  expect(h.document.getElementById("twin-aliases-" + id)).toBeNull();
  h.input("twin-trigger-" + id, "alias", "change"); await flush();
  expect(h.document.getElementById("twin-aliases-" + id)).not.toBeNull();
  h.button("保存群设置").click(); await flush();
  expect(patches).toHaveLength(0);
  expect(h.page.node.textContent).toContain("请填写至少一个触发名");
  h.input("twin-aliases-" + id, "lark"); h.button("保存群设置").click(); await flush();
  expect(patches).toEqual([{ expectedRevision: 1, enabled: true, replyMode: "approval", hostExecutionAuthorized: false, triggerAliases: ["lark"] }]);
  h.dispose();
});
