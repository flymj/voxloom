import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const endpoint = "/api/auth/v1/personal-accounts";
const row = (provider: string, state: string, identity: unknown = null) => ({ provider, generation: 2, state, identity, checkedAt: null, capabilities: (provider === "a1" ? ["a1", "acode"] : ["dws"]).map(id => ({ id, ready: false, reason: null })) });
async function account(rows: () => unknown[] = () => [row("a1", "not_connected"), row("dws", "not_connected")], extra?: (path: string, options: any) => unknown) {
  return featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === "/integrations") return { qcaEndpoint: "https://qca.test", qcaTokenConfigured: true, exaApiKeyConfigured: false, braveApiKeyConfigured: false };
    if (path === "/api/auth/v1/tokens") return { tokens: [] };
    if (path === endpoint) return rows();
    if (path === "/api/auth/v1/dingtalk") return { challenge: null, bindings: [] };
    if (path === "/api/auth/v1/agents") return [];
    if (path === "/api/auth/v1/personal-digital-twin/config") return null;
    if (path === "/api/auth/v1/personal-digital-twin/groups" || path === "/api/auth/v1/personal-digital-twin/drafts") return [];
    if (path === "/api/auth/v1/personal-digital-twin/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    throw new Error("unexpected " + path);
  });
}
const order = (h: any, selectors: string[]) => {
  const nodes = h.page.node.querySelectorAll("*");
  return selectors.map(selector => nodes.indexOf(h.page.node.querySelector(selector)));
};

describe("我的账号 09 layout", () => {
  test("sections follow identity, Key, DingTalk and nothing else", async () => {
    const h = await account(); await h.page.refresh(); await flush();
    const positions = order(h, [".account-identity", "#personal-access-keys", "#dingtalk-identities"]);
    expect(positions.every(position => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(h.page.node.classList.contains("participant-account")).toBe(true);
    expect(h.page.node.querySelector(".account-identity").textContent).toContain("个人账号");
    expect(h.page.node.querySelector(".vl-page-subtitle").textContent).toContain("用户组决定可用的 Agent");
    expect(h.page.node.querySelector("#personal-working-accounts")).toBeNull();
    expect(h.page.node.querySelector(".account-advanced")).toBeNull(); expect(h.page.node.querySelector(".account-aside")).toBeNull();
    expect(h.page.node.querySelector("#integrations")).toBeNull();
    h.dispose();
  });

  test("the page head uses the shared shell: refresh icon, 回到任务, and a refresh rereads Keys and the binding", async () => {
    const h = await account(); await h.page.refresh(); await flush();
    expect(h.page.node.querySelector(".vl-page-head")).not.toBeNull();
    const count = h.calls.length; h.page.node.querySelector(".vl-refresh").click(); await flush();
    expect(h.calls.slice(count).map(call => call.path).sort()).toEqual(["/api/auth/v1/dingtalk", "/api/auth/v1/tokens", "/api/auth/v1/agents", ...["config", "groups", "drafts", "status"].map(item => "/api/auth/v1/personal-digital-twin/" + item)].sort());
    h.button("回到任务").click(); expect(h.navigations).toEqual(["#tasks"]); h.dispose();
  });
});

test("工作帐号 is one page: shell header, table rows, detail with configuration only inside management", async () => {
  const {plugin, catalogPath, pluginRows} = await import("./support/plugin-fixtures.ts"); const item = plugin(); item.configFields = [{type: "text", key: "tenant", label: "Tenant", required: false}];
  const h = await featureHarness("./features/personal-account/resources.ts", "createPersonalResourcesPage", async path => path === catalogPath ? [item] : item);
  try { await h.page.refresh(); await flush(); expect(h.page.node.classList.contains("personal-resources")).toBe(true); expect(h.page.node.querySelector(".vl-page-head")).not.toBeNull(); expect(h.page.node.querySelector(".plugin-tabs")).toBeNull(); expect(pluginRows(h)).toHaveLength(1); expect(h.page.node.querySelector("form")).toBeNull();
    pluginRows(h)[0].click(); await flush(); h.button("连接账号"); expect(h.page.node.querySelector(".plugin-config")).not.toBeNull(); } finally { h.dispose(); }
});
