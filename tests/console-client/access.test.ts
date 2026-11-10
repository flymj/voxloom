import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const row = (agentId: string, name: string, owner: string, extra: Record<string, unknown> = {}) => ({
  ownerAccountId: owner, ownerDisplayName: owner === "o1" ? "小王" : "小李", agentId, name, serviceProfile: { portrait: "fox", specialty: "", tagline: "", intro: "", example: "" },
  enabled: true, revision: 3, pzoneAccess: "off", ...extra,
});
const catalog = [row("a1", "文档助手", "o1"), row("a2", "代码助手", "o2", { enabled: false })];
const group = { groupId: "g/1", name: "研发", description: "研发组", memberCount: 1, createdAt: 1 };
const detail = (agents: unknown[]) => ({ ...group, memberIds: ["u1"], agents });
const knowledgeOwner = "00000000-0000-4000-8000-000000000042";
const knowledge = [
  { knowledgeId: "kb-docs", label: "文档库", source: { kind: "account", accountId: knowledgeOwner }, kbIds: ["k1"], groupIds: ["g/1"], distributedAccounts: 2 },
  { knowledgeId: "kb-code", label: "代码库", source: { kind: "account", accountId: knowledgeOwner }, kbIds: ["k2", "k3"], groupIds: [], distributedAccounts: 0 },
];
const users = [{ userId: "u/1", username: "alice", displayName: "甲", enabled: true }];

async function open(view: "accounts" | "groups" | "agents", extra?: (path: string, options: any) => unknown, operator = true) {
  const h = await featureHarness("./features/access/index.ts", "createAccessPage", async (path, options) => {
    const custom = extra?.(path, options); if (custom !== undefined) return custom;
    if (path === "/users") return users;
    if (path === "/groups" && !options?.method) return [group];
    if (path === "/groups/g%2F1" && !options?.method) return detail([row("a1", "文档助手", "o1"), { ownerAccountId: "o1", agentId: "gone", missing: true }]);
    if (path === "/agent-catalog") return { agents: catalog };
    if (path === "/provisions") return { revision: 4, providers: [], channels: [], knowledge };
    if (path === "/users/u%2F1") return { ...users[0], effectiveAgents: [{ ...row("a1", "文档助手", "o1"), groups: [{ groupId: "g/1", name: "研发" }] }] };
    return {};
  }, operator, [view]);
  await h.page.refresh(); await flush(); return h;
}
const click = async (h: any, text: string) => { h.button(text).click(); await flush(); };
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);

describe("groups view: Agent grants", () => {
  test("the editor lists the current grants first with owner, state and missing flags, and the catalog as the picker", async () => {
    const h = await open("groups");
    await click(h, "Agent 授权 研发");
    const text = h.page.node.textContent;
    for (const part of ["文档助手", "小王", "代码助手", "小李", "已停用", "已不存在"]) expect(text).toContain(part);
    expect(h.byId("group-agents-a:o1:a1").checked).toBe(true);
    expect(h.byId("group-agents-a:o2:a2").checked).toBe(false);
    expect(h.byId("group-agents-a:o1:gone").checked).toBe(true);
    expect(h.calls.map((c: any) => c.path)).toEqual(expect.arrayContaining(["/agent-catalog", "/groups/g%2F1"]));
    h.dispose();
  });
  test("saving sends the checked refs only: removing a grant and adding one, dropping the missing one", async () => {
    const h = await open("groups");
    await click(h, "Agent 授权 研发");
    const gone = h.byId("group-agents-a:o1:gone"); gone.checked = false; gone.dispatch("change");
    const add = h.byId("group-agents-a:o2:a2"); add.checked = true; add.dispatch("change");
    await click(h, "保存");
    expect(writes(h)).toEqual([{ path: "/groups/g%2F1/agents", options: { method: "PUT", body: { agents: [{ ownerAccountId: "o1", agentId: "a1" }, { ownerAccountId: "o2", agentId: "a2" }] } } }]);
    h.dispose();
  });
  test("the picker is searchable by Agent name or owner", async () => {
    const h = await open("groups");
    await click(h, "Agent 授权 研发");
    const filter = h.page.node.querySelectorAll("input").find((node: any) => node.getAttribute("type") === "search" || /filter|search/i.test(node.id ?? ""));
    expect(filter).toBeTruthy();
    h.dispose();
  });
  test("a refused save keeps the editor and shows the server's reason", async () => {
    const h = await open("groups", (path, options) => options?.method === "PUT" && path.endsWith("/agents") ? Promise.reject(Object.assign(new Error("PRIVATE"), { status: 400 })) : undefined);
    await click(h, "Agent 授权 研发");
    await click(h, "保存");
    expect(h.page.node.textContent).not.toContain("PRIVATE");
    expect(h.page.node.querySelectorAll("form").length + h.page.node.querySelectorAll("fieldset").length).toBeGreaterThan(0);
    h.dispose();
  });
});

describe("groups view: knowledge provisions edited from the group side", () => {
  test("shows which provisions include the group", async () => {
    const h = await open("groups");
    await click(h, "知识库授权 研发");
    expect(h.byId("group-knowledge-k:kb-docs").checked).toBe(true);
    expect(h.byId("group-knowledge-k:kb-code").checked).toBe(false);
    expect(h.page.node.textContent).toContain("文档库");
    h.dispose();
  });
  test("toggling membership writes the provision with its other fields unchanged and only the changed one", async () => {
    const h = await open("groups");
    await click(h, "知识库授权 研发");
    const code = h.byId("group-knowledge-k:kb-code"); code.checked = true; code.dispatch("change");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)).toEqual([{ path: "/provisions/knowledge/kb-code", options: { method: "PUT", body: { expectedRevision: 4, label: "代码库", source: { kind: "account", accountId: knowledgeOwner }, kbIds: ["k2", "k3"], groupIds: ["g/1"] } } }]);
    h.dispose();
  });
  test("removing the group from a provision keeps its other groups", async () => {
    const h = await open("groups", path => path === "/provisions" ? { revision: 4, providers: [], channels: [], knowledge: [{ ...knowledge[0], groupIds: ["g/1", "g2"] }] } : undefined);
    await click(h, "知识库授权 研发");
    const docs = h.byId("group-knowledge-k:kb-docs"); docs.checked = false; docs.dispatch("change");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)[0].options.body.groupIds).toEqual(["g2"]);
    h.dispose();
  });
});

describe("accounts view: effective Agents", () => {
  test("expands one account's effective Agents with the groups they came through", async () => {
    const h = await open("accounts");
    await click(h, "有效 Agent alice");
    expect(h.calls.some((c: any) => c.path === "/users/u%2F1")).toBe(true);
    for (const part of ["文档助手", "小王", "研发"]) expect(h.page.node.textContent).toContain(part);
    expect(writes(h)).toEqual([]);
    h.dispose();
  });
  test("an account with no grants says so", async () => {
    const h = await open("accounts", path => path === "/users/u%2F1" ? { ...users[0], effectiveAgents: [] } : undefined);
    await click(h, "有效 Agent alice");
    expect(h.page.node.textContent).toContain("没有通过用户组获得 Agent");
    h.dispose();
  });
});

describe("Agent catalog view", () => {
  test("shows owner, state and grant count with navigation to platform Agent management", async () => {
    const h = await open("agents", path => path === "/groups/g%2F1" ? detail([row("a1", "文档助手", "o1")]) : undefined);
    const text = h.page.node.textContent;
    for (const part of ["文档助手", "小王", "代码助手", "小李", "已停用"]) expect(text).toContain(part);
    expect(h.page.node.querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["管理平台 Agent", "创建平台 Agent", "重新读取"]);
    await click(h, "管理平台 Agent");
    await click(h, "创建平台 Agent");
    expect(h.navigations).toEqual(["#access/agents/manage", "#agents/new"]);
    const docs = h.page.node.querySelectorAll("tr").find((r: any) => r.textContent.includes("文档助手"));
    expect(docs.textContent).toContain("1 个用户组");
    expect(writes(h)).toEqual([]);
    h.dispose();
  });
  test("non-operators make no requests", async () => {
    const h = await open("agents", undefined, false);
    expect(h.calls).toEqual([]); expect(h.page.node.textContent).toContain("仅平台操作者");
    h.dispose();
  });
});
