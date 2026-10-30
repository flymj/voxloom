import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const root = "/api/auth/v1/dingtalk", tokensPath = "/api/auth/v1/tokens", agentsPath = "/api/auth/v1/agents";
const day = 86_400_000, created = Date.now(), tokenA = "42f6a8ce-b9d9-4dab-9fb7-72cfed097928", tokenB = "52f6a8ce-b9d9-4dab-9fb7-72cfed097928";
const key = (tokenId: string, extra: Record<string, unknown> = {}) => ({ tokenId, accountId: "user_test", audience: "https://voxloom.test", scope: "chat", createdAt: created, expiresAt: created + 14 * day, revoked: false, ...extra });
const identity = { clientId: "app:one", corpId: "corp:one", subjectKind: "staff", subjectId: "staff:one", displayName: "测试本人" };
const binding = () => ({ bindingId: "binding:one", identity: { ...identity }, createdAt: new Date().toISOString() });
async function harness(extra?: (path: string, options: any) => unknown, operator = false) {
  return featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path, options) => {
    const result = extra?.(path, options); if (result !== undefined) return result;
    if (path === tokensPath) return { tokens: [] };
    if (path === root) return { challenge: null, bindings: [] };
    if (path === agentsPath) return [];
    if (path === "/api/auth/v1/personal-digital-twin/config") return null;
    if (path === "/api/auth/v1/personal-digital-twin/groups" || path === "/api/auth/v1/personal-digital-twin/drafts") return [];
    if (path === "/api/auth/v1/personal-digital-twin/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    throw new Error("Unexpected request " + path);
  }, operator);
}
async function click(h: any, label: string) { h.button(label).click(); await flush(); }
const writes = (h: any) => h.calls.filter((call: any) => call.options?.method);
const drawerOf = (h: any) => h.document.body.querySelector(".vl-drawer");
const reload = async (h: any) => { h.page.node.querySelector(".vl-refresh").click(); await flush(); };

describe("我的账号 (V4)", () => {
  test("identity line is 名称 · 用户名 · 个人账号, the account id hides in a tooltip and nothing calls /integrations", async () => {
    const h = await harness();
    h.context.session.user.displayName = "小王"; h.context.session.user.username = "xiaowang";
    expect(h.calls).toEqual([]); await h.page.refresh(); await flush();
    const line = h.page.node.querySelector(".account-identity-line");
    expect(line.textContent).toBe("小王 · xiaowang · 个人账号");
    expect(line.title).toContain("user_test");
    expect(h.page.node.querySelector("h1").textContent).toBe("我的账号");
    for (const heading of h.page.node.querySelectorAll("h1,h2,h3")) expect(heading.textContent).not.toContain("user_test");
    expect(h.calls.map(call => call.path).sort()).toEqual([root, tokensPath, agentsPath, ...["config", "groups", "drafts", "status"].map(item => "/api/auth/v1/personal-digital-twin/" + item)].sort()); expect(writes(h)).toEqual([]);
    expect(h.page.node.dataset.design).toBe("v2");
    h.dispose();
  });

  test("the 个人集成 block, the static 三件事 column, password fields and clear buttons are gone", async () => {
    const h = await harness(path => path === tokensPath ? { tokens: [key(tokenA)] } : path === root ? { bindings: [binding()], robots: [] } : undefined);
    await h.page.refresh(); await flush();
    const text = h.page.node.textContent;
    for (const gone of ["个人集成", "三件事", "QCA", "Exa", "Brave", "高级"]) expect(text).not.toContain(gone);
    expect(h.page.node.querySelector(".account-aside")).toBeNull(); expect(h.page.node.querySelector("details")).toBeNull();
    expect(h.page.node.querySelectorAll("input").some((node: any) => node.type === "password")).toBe(false);
    expect(h.page.node.querySelectorAll("button").some((node: any) => /^清除/.test(node.textContent))).toBe(false);
    expect(h.page.node.querySelector("form")).toBeNull();
    expect(h.calls.some(call => call.path === "/integrations")).toBe(false);
    h.dispose();
  });

  test("访问 Key is a 类型 / 名称 / 到期 / 操作 table; the type select lives only in the create drawer", async () => {
    const h = await harness(path => path === tokensPath ? { tokens: [key(tokenA), key(tokenB, { revoked: true })] } : undefined);
    await h.page.refresh(); await flush();
    const table = h.byId("personal-access-keys").querySelector("table")!;
    expect(table.querySelectorAll("th").map((th: any) => th.textContent)).toEqual(["类型", "名称", "到期", "操作"]);
    const rows = table.querySelectorAll("tr").filter((row: any) => row.querySelectorAll("td").length > 0); expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("聊天"); expect(rows[0]!.textContent).toContain("有效"); expect(rows[1]!.textContent).toContain("已吊销");
    const revokes = rows.map((row: any) => row.querySelectorAll("button")[0]!);
    expect(revokes.map((button: any) => button.textContent)).toEqual(["吊销", "吊销"]);
    expect(revokes[0]!.disabled).toBe(false); expect(revokes[1]!.disabled).toBe(true);
    expect(h.page.node.querySelector("#personal-key-scope")).toBeNull();
    expect(drawerOf(h)).toBeNull();
    await click(h, "＋ 创建 Key");
    expect(drawerOf(h)).not.toBeNull(); expect(drawerOf(h).querySelector("#personal-key-scope")).not.toBeNull();
    expect(h.page.node.querySelector("#personal-key-scope")).toBeNull();
    h.dispose();
  });

  test("创建 Key issues a chat key once inside the drawer; closing the drawer clears the value", async () => {
    const token = "vlu_" + "x".repeat(43); let issued = false;
    const h = await harness((path, options) => {
      if (path === tokensPath && options?.method === "POST") { issued = true; return { token, tokenId: tokenA, expiresAt: created + 14 * day }; }
      if (path === tokensPath) return { tokens: issued ? [key(tokenA)] : [] };
      return undefined;
    });
    await h.page.refresh(); await flush();
    expect(h.page.node.textContent).toContain("还没有访问 Key");
    await click(h, "＋ 创建 Key"); await click(h, "创建");
    expect(writes(h)).toEqual([{ path: tokensPath, options: { method: "POST", body: {} } }]);
    const once = h.byId("personal-key-once"); expect(once.value).toBe(token); expect(once.hasAttribute("readonly")).toBe(true);
    expect(drawerOf(h).textContent).toContain("仅显示这一次");
    expect(h.page.node.textContent).not.toContain(token); expect(h.page.node.querySelectorAll("tr").filter((row: any) => row.querySelectorAll("td").length > 0)).toHaveLength(1);
    await click(h, "关闭"); expect(drawerOf(h)).toBeNull(); expect(once.value).toBe("");
    h.dispose();
  });

  test("an A2A key needs at least one published Agent and sends exactly the selection", async () => {
    const agent = { kind: "local", a2aPublished: true, ownerAccountId: "52f6a8ce-b9d9-4dab-9fb7-72cfed097928", agentId: "helper", name: "小助手" };
    const token = "vlu_" + "y".repeat(43);
    const h = await harness((path, options) => {
      if (path === agentsPath) return [agent, { ...agent, agentId: "hidden", a2aPublished: false }];
      if (path === tokensPath && options?.method === "POST") return { token, tokenId: tokenA, expiresAt: created + 14 * day };
      return undefined;
    });
    await h.page.refresh(); await flush();
    await click(h, "＋ 创建 Key"); h.input("personal-key-scope", "a2a", "change"); await flush();
    expect(drawerOf(h).textContent).toContain("小助手"); expect(drawerOf(h).textContent).not.toContain("hidden");
    await click(h, "创建"); expect(writes(h)).toEqual([]); expect(drawerOf(h).textContent).toContain("请先选择 1-32 个已发布的本地 Agent");
    const box = drawerOf(h).querySelectorAll("input").find((node: any) => node.type === "checkbox"); box.checked = true; box.dispatch("change");
    await click(h, "创建");
    expect(writes(h)).toEqual([{ path: tokensPath, options: { method: "POST", body: { scope: "a2a", agents: [{ ownerAccountId: agent.ownerAccountId, agentId: "helper" }] } } }]);
    h.dispose();
  });

  test("吊销 sends DELETE for that key only and rereads; a failed revoke locks until an explicit reread", async () => {
    let fail = false;
    const h = await harness((path, options) => {
      if (path === tokensPath && options?.method === "DELETE") return fail ? Promise.reject(new Error("PRIVATE_ERROR")) : {};
      if (path === tokensPath) return { tokens: [key(tokenA)] };
      return undefined;
    });
    await h.page.refresh(); await flush();
    fail = true; await click(h, "吊销");
    expect(writes(h)).toEqual([{ path: tokensPath + "/" + tokenA, options: { method: "DELETE" } }]);
    expect(h.page.node.textContent).toContain("结果未确认"); expect(h.page.node.textContent).not.toContain("PRIVATE_ERROR");
    expect(h.button("＋ 创建 Key").disabled).toBe(true);
    fail = false; await reload(h); expect(h.button("＋ 创建 Key").disabled).toBe(false);
    h.dispose();
  });

  test("钉钉身份 lists identities (no row/buttons when none): the link instruction, or rows with 解除 for non-auto ones", async () => {
    const unbound = await harness(); await unbound.page.refresh(); await flush();
    const none = unbound.byId("dingtalk-identities");
    expect(none.textContent).toContain("钉钉身份"); expect(none.textContent).toContain("关联已有帐号");
    expect(none.querySelectorAll("button")).toHaveLength(0);
    unbound.dispose();
    const bound = await harness(path => path === root ? { bindings: [{ ...binding(), kind: "linked" }] } : undefined); await bound.page.refresh(); await flush();
    const line = bound.byId("dingtalk-identities");
    expect(line.textContent).toContain("已关联"); expect(line.textContent).toContain("测试本人");
    expect(line.querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["解除"]);
    bound.dispose();
  });

  test("operator home shows the mode and safe logout guidance without any personal API or auth action", async () => {
    const h = await harness(undefined, true); await h.page.refresh(); await flush();
    expect(h.page.node.textContent).toContain("平台模式");
    expect(h.page.node.textContent).toContain("平台模式不能管理个人授权，请退出平台模式后使用个人账号登录");
    expect(h.page.node.querySelector("#personal-access-keys")).toBeNull(); expect(h.page.node.querySelector("#dingtalk-identities")).toBeNull();
    expect(h.calls).toEqual([]); expect(h.page.isBusy()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
    expect(h.navigations).toEqual([]); h.dispose();
  });

  test("回到任务 navigates to the task list", async () => {
    const h = await harness(); await h.page.refresh(); await flush();
    h.button("回到任务").click(); expect(h.navigations).toEqual(["#tasks"]); h.dispose();
  });

  test("a failed Key read is local, Chinese and recoverable; unsafe fields are never rendered", async () => {
    let fail = true;
    const h = await harness(path => path === tokensPath && fail ? Promise.reject(new Error("PRIVATE_ERROR")) : undefined);
    await h.page.refresh(); await flush();
    expect(h.page.node.textContent).toContain("Key 读取失败"); expect(h.page.node.textContent).not.toContain("PRIVATE_ERROR");
    expect(h.button("＋ 创建 Key").disabled).toBe(true);
    fail = false; await reload(h); expect(h.page.node.textContent).not.toContain("Key 读取失败"); h.dispose();
  });

  for (const invalidate of ["account", "operator", "dispose"] as const) test(`a late Key read cannot restore state after ${invalidate}`, async () => {
    const gate = deferred<unknown>(); let hold = true;
    const h = await harness(path => path === tokensPath && hold ? gate.promise : undefined);
    const pending = h.page.refresh(); await flush();
    expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
    const count = h.calls.length;
    if (invalidate === "account") h.context.session.user.userId = "other";
    else if (invalidate === "operator") h.context.session.operator = true;
    else h.dispose();
    hold = false; gate.resolve({ tokens: [key(tokenA)] }); await pending; await flush();
    expect(h.page.node.textContent).toBe(""); expect(h.calls).toHaveLength(count); expect(h.page.isBusy()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
    expect(h.notices).toEqual([]); h.dispose();
  });

  test("leaving with a freshly issued Key open scrubs it; dispose scrubs retained text", async () => {
    const token = "vlu_" + "z".repeat(43);
    const h = await harness((path, options) => path === tokensPath && options?.method === "POST" ? { token, tokenId: tokenA, expiresAt: created + 14 * day } : undefined);
    await h.page.refresh(); await flush(); await click(h, "＋ 创建 Key"); await click(h, "创建");
    const once = h.byId("personal-key-once"); expect(once.value).toBe(token);
    expect(await h.page.beforeLeave()).toBe(true); expect(once.value).toBe(""); expect(drawerOf(h)).toBeNull();
    const retained = h.document.createTextNode("PRIVATE_RETAINED_IDENTITY"); h.page.node.append(retained); h.dispose(); expect(retained.textContent).toBe("");
  });
});

describe("R2 帐号来源 and 设置密码", () => {
  const auto = (extra: Record<string, unknown> = {}) => (path: string) => path === root ? { bindings: [{ ...binding(), kind: "auto" }], accountOrigin: "dingtalk", hasPassword: false, ...extra } : undefined;
  test("a DingTalk-provisioned account shows its origin, 自动 identity and sets a first password once", async () => {
    const h = await harness((path, options) => path === "/api/auth/v1/password" ? (options?.method === "POST" ? { hasPassword: true } : undefined) : auto()(path));
    await h.page.refresh(); await flush();
    const text = h.page.node.textContent;
    expect(text).toContain("帐号来源：钉钉自动创建"); expect(text).toContain("测试本人 · 自动"); expect(text).toContain("设置密码（可选）");
    h.input("account-set-password", "short"); await click(h, "设置密码"); expect(writes(h)).toHaveLength(0);
    h.input("account-set-password", "a-long-enough-password"); await click(h, "设置密码");
    expect(writes(h).at(-1)).toEqual({ path: "/api/auth/v1/password", options: { method: "POST", body: { password: "a-long-enough-password" } } });
    expect(h.page.node.textContent).not.toContain("设置密码（可选）"); expect(h.page.node.textContent).toContain("帐号来源：钉钉自动创建");
    expect(h.page.node.textContent).not.toContain("a-long-enough-password");
    h.dispose();
  });
  test("a console account shows 控制台注册 and no password form; an older server shows neither", async () => {
    const consoleAccount = await harness(auto({ accountOrigin: "console", hasPassword: true }));
    await consoleAccount.page.refresh(); await flush();
    expect(consoleAccount.page.node.textContent).toContain("帐号来源：控制台注册"); expect(consoleAccount.page.node.textContent).not.toContain("设置密码");
    consoleAccount.dispose();
    const old = await harness(path => path === root ? { bindings: [binding()], robots: [] } : undefined);
    await old.page.refresh(); await flush();
    expect(old.page.node.textContent).not.toContain("帐号来源"); old.dispose();
  });
});
