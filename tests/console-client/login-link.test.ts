import { describe, expect, test } from "bun:test";
import { harness, tick } from "./support/app-harness.ts";

const LID = "0f8f9a2e-3b0c-4c8e-9a53-1d2c3b4a5f60";
const STATUS = `/api/auth/v1/dingtalk/link-existing?linkId=${LID}`;

describe("R4 Console login page and link-existing screen", () => {
  test("the login form says how to sign in through the DingTalk robot", async () => {
    const h = await harness();
    expect(h.root.textContent).toContain("用钉钉机器人登录：私聊机器人发送「登录」即可收到一次性链接");
    // the line sits with the account modes, not in the operator-token form
    h.button("操作者令牌").click(); await tick();
    expect(h.root.textContent).not.toContain("用钉钉机器人登录");
  });

  test("#account/link?lid= shows the banner and the login form, and never starts the session controller", async () => {
    const h = await harness({ hash: `#account/link?lid=${LID}` });
    expect(h.root.textContent).toContain("用你已有帐号的密码登录，即可把当前钉钉身份关联到它");
    h.byId("auth-username"); h.byId("auth-password");
    expect(h.calls.map(c => c.path)).toEqual([STATUS]); // only binding status; no session controller
    expect(h.root.textContent).not.toContain("注册帐号");
  });

  test("a successful password login asks the server to link the identity, then leaves for the Console", async () => {
    const h = await harness({ hash: `#account/link?lid=${LID}`, transport: path => {
      if (path === "/api/auth/v1/login") return Promise.resolve(Response.json({ user: { userId: "user_existing", username: "alice", enabled: true } }));
      if (path === "/api/auth/v1/dingtalk/link-existing") return Promise.resolve(Response.json({ linked: true, userId: "user_existing" }));
      return undefined;
    } });
    const left: string[] = []; (h.location as { replace?: (url: string) => void }).replace = url => { left.push(url); };
    h.input("auth-username", "alice"); h.input("auth-password", "Alice-password-123"); h.byId("auth-form").dispatch("submit"); await tick();
    expect(h.calls.map(c => c.path)).toEqual([STATUS, "/api/auth/v1/login", "/api/auth/v1/dingtalk/link-existing"]);
    expect(h.calls[1]!.body).toEqual({ username: "alice", password: "Alice-password-123" });
    expect(h.calls[2]!.body).toEqual({ linkId: LID });
    expect(h.calls[2]!.init.headers["x-voxloom-account-id"]).toBe("user_existing");
    expect(left).toEqual(["/?via=link#home"]);
    expect(h.byId("auth-password").value).toBe("");
  });

  test("a wrong password stays on the screen without calling link-existing", async () => {
    const h = await harness({ hash: `#account/link?lid=${LID}`, transport: path => path === "/api/auth/v1/login" ? Promise.resolve(Response.json({ code: "INVALID_CREDENTIALS" }, { status: 401 })) : undefined });
    h.input("auth-username", "alice"); h.input("auth-password", "wrong-password-12"); h.byId("auth-form").dispatch("submit"); await tick();
    expect(h.calls.map(c => c.path)).toEqual([STATUS, "/api/auth/v1/login"]);
    expect(h.root.textContent).toContain("用户名或密码不正确");
  });

  test("the 409 'auto account has data' sentence from the server is shown as is", async () => {
    const h = await harness({ hash: `#account/link?lid=${LID}`, transport: path => {
      if (path === "/api/auth/v1/login") return Promise.resolve(Response.json({ user: { userId: "user_existing" } }));
      if (path === "/api/auth/v1/dingtalk/link-existing") return Promise.resolve(Response.json({ code: "AUTO_ACCOUNT_HAS_DATA", message: "自动创建的帐号已有数据，请联系管理员合并" }, { status: 409 }));
      return undefined;
    } });
    h.input("auth-username", "alice"); h.input("auth-password", "Alice-password-123"); h.byId("auth-form").dispatch("submit"); await tick();
    expect(h.root.textContent).toContain("自动创建的帐号已有数据，请联系管理员合并");
  });

  test("other hashes keep the normal Console", async () => {
    const h = await harness({ hash: "#account/linked" });
    expect(h.root.textContent).toContain("进入控制台");
    expect(h.root.textContent).not.toContain("关联已有帐号");
  });
});

test("a newcomer without an existing password account can continue using the auto-created session", async () => {
  const h = await harness({ hash: `#account/link?lid=${LID}` });
  const left: string[] = []; (h.location as { replace?: (url: string) => void }).replace = url => { left.push(url); };
  h.button("没有已有帐号，直接使用").click(); await tick();
  expect(left).toEqual(["/?via=link#home"]);
  expect(h.calls.map(c => c.path)).toEqual([STATUS]);
});

test("an already linked page clearly confirms the account and offers entry without another password form", async () => {
  const h = await harness({ hash: `#account/link?lid=${LID}`, transport: path => path.startsWith("/api/auth/v1/dingtalk/link-existing?") ? Promise.resolve(Response.json({ linked: true, username: "JenniferWu" })) : undefined });
  expect(h.root.textContent).toContain("已绑定");
  expect(h.root.textContent).toContain("JenniferWu");
  expect(h.root.textContent).not.toContain("登录并关联");
  expect(h.root.textContent).not.toContain("链接已失效");
  const left: string[] = []; (h.location as { replace?: (url: string) => void }).replace = url => { left.push(url); };
  h.button("进入管理台").click(); await tick();
  expect(left).toEqual(["/?via=link#home"]);
});

test("password login to an already linked account replaces the expired-link form with a confirmation", async () => {
  const h = await harness({ hash: `#account/link?lid=${LID}`, transport: path => {
    if (path === "/api/auth/v1/login") return Promise.resolve(Response.json({ user: { userId: "existing" } }));
    if (path === "/api/auth/v1/dingtalk/link-existing") return Promise.resolve(Response.json({ linked: true, alreadyLinked: true, username: "JenniferWu" }));
    return undefined;
  } });
  h.input("auth-username", "JenniferWu"); h.input("auth-password", "password-12345"); h.byId("auth-form").dispatch("submit"); await tick();
  expect(h.root.textContent).toContain("已绑定");
  expect(h.root.textContent).toContain("JenniferWu");
  expect(h.root.textContent).not.toContain("登录并关联");
  h.button("进入管理台");
});

test("a delayed initial status cannot replace the result after a different password login", async () => {
  let resolveStatus!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { resolveStatus = resolve; });
  const h = await harness({ hash: `#account/link?lid=${LID}`, transport: path => {
    if (path === STATUS) return pending;
    if (path === "/api/auth/v1/login") return Promise.resolve(Response.json({ user: { userId: "new-account" } }));
    if (path === "/api/auth/v1/dingtalk/link-existing") return Promise.resolve(Response.json({ linked: true, alreadyLinked: true, username: "current-account" }));
    return undefined;
  } });
  h.input("auth-username", "current-account"); h.input("auth-password", "password-12345"); h.byId("auth-form").dispatch("submit"); await tick();
  resolveStatus(Response.json({ linked: true, username: "old-account" })); await tick();
  expect(h.root.textContent).toContain("current-account");
  expect(h.root.textContent).not.toContain("old-account");
});
