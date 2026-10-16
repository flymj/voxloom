import { expect, test } from "bun:test";
import { fakeAgent, harness, tick } from "./support/app-harness.ts";
import { featureHarness, flush } from "./support/feature-harness.ts";
import type { Connection } from "../../src/admin/console/client/features/connections/model.ts";
import type { Conversation } from "../../src/admin/console/client/features/installations/model.ts";
import type { Routine } from "../../src/admin/console/client/features/routines/model.ts";

const agent = fakeAgent({ knowloomKbs: ["team-knowledge"], skills: [{ name: "review-code", digest: "a".repeat(64) }], capabilityPacks: ["assistant", "coding"] });
const connection: Connection = { connectionId: "connection_one", provider: "dingtalk", displayName: "研发协作入口", clientId: "app-fixture", robotCode: "robot-fixture", enabled: true, revision: 4, secretGeneration: 1, healthState: "connecting", healthStale: false, healthCheckedAt: 100, defaultAgentId: null, streamingCardTemplateId: null, codingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null };
const conversation: Conversation = { provider: "dingtalk", connectionId: connection.connectionId, conversationId: "group_one", displayName: "研发讨论群", conversationKind: "group", firstSeenAt: 100, lastSeenAt: 200 };
const routine: Routine = { routineId: "routine_one", agentId: agent.agentId, displayName: "团队例行总结", message: "Summarize", revision: 3, status: "paused", enabled: false, schedule: { kind: "daily", timezone: "Asia/Shanghai", time: "09:30" }, scheduleLabel: "每天 09:30", nextRunAt: null, delivery: { kind: "none" }, owner: { kind: "console" } };
const base = "/api/admin/v1";
const route = "#agents/" + agent.agentId;
const initialData = (): Record<string, any> => ({ "/knowledge/visible": { kbs: [{ ref: "team-knowledge", source: "self", name: "团队知识库" }] }, "/agents": [agent], "/channels": [connection], "/conversations/discovered": [conversation], "/installations": [], "/coding-workspaces": [], "/routines": [routine, { ...routine, routineId: "other", agentId: "other", displayName: "Other Agent schedule" }] });
test("an operator following an Agent workspace link opens its configuration without participant workspace reads", async () => {
  const h = await harness({ hash: route, stored: { "voxloom.console.token": "fixture-operator" }, transport: (path) =>
    path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : path.includes("/agent-catalog") ? Promise.resolve(Response.json({ agents: [] })) : path.endsWith("/groups") ? Promise.resolve(Response.json([])) : undefined });
  h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick();
  h.location.hash = route; await tick(); await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit");
  expect(h.byId("field-displayName").value).toBe(agent.displayName);
  expect(h.button("保存配置")).toBeTruthy();
  expect(h.root.querySelectorAll("*").some(node => node.getAttribute?.("data-feature") === "agentWorkspace")).toBe(false);
  expect(h.calls.some(c => /\/(installations|channels|workspaces)(\?|$)/.test(c.path))).toBe(false);
  expect(h.calls.filter(c => c.init.method && c.init.method !== "GET" && !c.path.endsWith("/logout"))).toEqual([]);
});

test("standalone factory reports unsupported overlay port without navigating; dead principal permits leave but no callbacks", async () => {
  expect(await Bun.file(import.meta.dir + "/../../src/admin/console/client/features/agents/workspace.ts").exists()).toBe(true);
  const data = initialData(); const h = await featureHarness("./features/agents/workspace.ts", "createAgentWorkspace", async path => data[path], false, [agent.agentId]);
  try {
    await h.page.refresh(); h.button("使用位置").click(); await flush(); h.button("添加钉钉连接").click(); await flush(); expect(h.page.node.textContent).toContain("不支持"); expect(h.navigations).toEqual([]);
    const old = h.button("添加钉钉连接"); h.context.session.user.userId = "another-user"; old.click(); await flush(); expect(await h.page.beforeLeave()).toBe(true); expect(h.navigations).toEqual([]);
  } finally { h.dispose(); }
});



test("the Agent detail link #agents/<id> opens the editor for a participant too (the detail page is gone)", async () => {
  const h = await harness({ hash: route, agents: [agent] });
  await h.login(); h.location.hash = route; await tick(); await tick();
  expect(h.location.hash).toBe(route + "/edit");
  expect(h.byId("field-displayName").value).toBe(agent.displayName);
  expect(h.root.querySelectorAll("*").some(node => node.getAttribute?.("data-feature") === "agentWorkspace")).toBe(false);
});
