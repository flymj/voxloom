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
    throw new Error("unexpected " + path);
  });
}
const order = (h: any, selectors: string[]) => {
  const nodes = h.page.node.querySelectorAll("*");
  return selectors.map(selector => nodes.indexOf(h.page.node.querySelector(selector)));
};

describe("我的账号 09 layout", () => {
  test("sections follow identity, Key, DingTalk, work accounts, advanced secrets", async () => {
    const h = await account(); await h.page.refresh(); await flush();
    const positions = order(h, [".account-identity", "#personal-access-keys", "#dingtalk-binding", "#personal-working-accounts", ".account-advanced"]);
    expect(positions.every(position => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(h.page.node.classList.contains("participant-account")).toBe(true);
    expect(h.page.node.querySelector(".account-identity").textContent).toContain("user_test");
    expect(h.page.node.textContent).toContain("绑定身份，按需授权。你的账号只用于你发起的任务。");
    expect(h.page.node.textContent).toContain("用到哪项，再连接哪项");
    h.dispose();
  });

  test("the advanced details opens when the integration form is dirty or shows an error", async () => {
    const dirty = await account(); await dirty.page.refresh(); await flush();
    const details = dirty.page.node.querySelector(".account-advanced"); expect(details.open).toBe(false);
    dirty.input("integrations-qcaEndpoint", "https://other.test"); expect(details.open).toBe(true); dirty.dispose();
    const failing = await account(); await failing.page.refresh(); await flush();
    const closed = failing.page.node.querySelector(".account-advanced"); expect(closed.open).toBe(false);
    failing.input("integrations-qcaEndpoint", "http://insecure.test"); closed.open = false; failing.button("保存").click(); await flush();
    expect(closed.open).toBe(true); expect(closed.textContent).toContain("QCA 地址必须使用 HTTPS"); failing.dispose();
  });
  test("integration secrets sit in a collapsed advanced details and still work", async () => {
    const h = await account(); await h.page.refresh(); await flush();
    const details = h.page.node.querySelector(".account-advanced"); expect(details.tagName).toBe("DETAILS");
    expect(details.open).toBe(false);
    expect(details.querySelector("summary").textContent).toBe("高级：个人集成密钥");
    expect(details.querySelector("#integrations")).toBeTruthy();
    expect(details.querySelectorAll("button").some((b: any) => b.textContent === "清除 Exa API Key")).toBe(true);
    expect(h.page.node.querySelector(".account-main").querySelector(".account-advanced")).toBe(details);
    h.input("integrations-qcaToken", "new-token"); h.button("保存").click(); await flush(); h.button("确认").click(); await flush();
    expect(h.calls.filter(call => call.options?.method)).toEqual([{ path: "/integrations", options: { method: "PATCH", body: { qcaEndpoint: "https://qca.test", qcaToken: "new-token" } } }]);
    h.dispose();
  });

  test("work account rows show Chinese state labels per provider", async () => {
    const who = { subjectId: "s1", displayName: "林舟", organizationId: "org" };
    const states: [string, string][] = [["not_connected", "未连接"], ["connected", "已连接"], ["expired", "已过期"], ["revoking", "撤销中"], ["unsupported", "暂不支持"]];
    for (const [state, label] of states) {
      const h = await account(() => [row("a1", state, state === "connected" ? who : null), row("dws", "not_connected")]); await h.page.refresh(); await flush();
      const rows = h.page.node.querySelectorAll(".account-row").filter((item: any) => item.closest("#personal-working-accounts"));
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain(label); expect(rows[0].textContent).toContain("a1"); expect(rows[1].textContent).toContain("未连接"); expect(rows[1].textContent).toContain("DWS");
      h.dispose();
    }
  });

  test("connect, update and disconnect stay visible but disabled with an honest note", async () => {
    const who = { subjectId: "s1", displayName: "林舟", organizationId: "org" };
    const h = await account(() => [row("a1", "connected", who), row("dws", "not_connected")]); await h.page.refresh(); await flush();
    const section = h.byId("personal-working-accounts"), buttons = section.querySelectorAll("button").filter((b: any) => ["连接账号", "更新", "断开"].includes(b.textContent));
    expect(buttons.map((b: any) => b.textContent)).toEqual(["更新", "断开", "连接账号"]);
    expect(buttons.every((b: any) => b.disabled)).toBe(true);
    expect(section.textContent).toContain("账号连接暂未开放，开放后在此一键连接。");
    expect(section.textContent).toContain("连接账号不会自动允许发送、修改或发布");
    for (const b of buttons) b.click(); await flush();
    expect(h.calls.filter(call => call.options?.method)).toEqual([]);
    expect(h.calls.filter(call => call.path.includes("authorize") || call.path.includes("revoke"))).toEqual([]);
    h.dispose();
  });

  test("回到任务 navigates to the task list", async () => {
    const h = await account(); await h.page.refresh(); await flush();
    h.button("回到任务").click(); expect(h.navigations).toEqual(["#tasks"]); h.dispose();
  });

  test("aside explains the three things and follows the main column", async () => {
    const h = await account(); await h.page.refresh(); await flush();
    const aside = h.page.node.querySelector(".account-aside");
    expect(aside.querySelector("h2").textContent).toBe("三件事，各司其职");
    for (const text of ["登录 / Key / 钉钉绑定", "识别你是谁", "用户组", "a1 / DWS"]) expect(aside.textContent).toContain(text);
    const [main, side] = order(h, [".account-main", ".account-aside"]);
    expect(main).toBeGreaterThanOrEqual(0); expect(side).toBeGreaterThan(main);
    expect(aside.parentNode).toBe(h.page.node.querySelector(".account-main").parentNode);
    h.dispose();
  });
});
