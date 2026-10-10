import { describe, expect, test } from "bun:test";
import { NodeStub, deferred, fakeAgent, fakeCatalog, fakeQcaCatalog, harness, tick } from "./support/app-harness.ts";

describe("real Console app bundle", () => {
  for (const operator of [false, true]) test(`My account placement follows the shell: operator topbar, participant nav (operator=${operator})`, async () => {
    const h = await harness(operator ? { stored: { "voxloom.console.token": "fixture-operator" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : undefined } : {});
    if (operator) { h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); }
    else await h.login("home");
    expect(h.location.hash).toBe(operator ? "#health" : "#home");
    const nav = h.root.querySelectorAll("nav").find(node => node.getAttribute("aria-label") === "主要导航")!;
    const labels = nav.querySelectorAll("button").map(node => node.textContent.replace(/\d+$/, ""));
    expect(labels).toEqual(operator ? ["用户与授权", "供给", "群接入", "运行与健康"] : ["首页", "我的任务", "个人资源", "我的账号"]);
    expect(h.root.querySelectorAll("nav").some(node => node.getAttribute("aria-label") === "平台管理")).toBe(false);
    expect(new Set(labels).size).toBe(labels.length);
    if (operator) {
      // The operator has no account of their own to manage: the top bar offers the switch instead.
      expect(h.root.querySelectorAll("button").some(node => node.textContent === "我的账号")).toBe(false);
      expect(h.button("切换到个人账号").ancestors().some(node => node.className === "topbar")).toBe(true);
      return;
    }
    const account = h.button("我的账号");
    const agents = h.button(operator ? "Agents" : "首页"), before = h.calls.length;
    account.click(); await tick();
    expect(h.location.hash).toBe("#account");
    expect(h.root.querySelectorAll("*").some(node => node.getAttribute("data-feature") === "account")).toBe(true);
    expect(h.button("我的账号")).toBe(account); expect(h.button(operator ? "Agents" : "首页")).toBe(agents);
    expect(account.getAttribute("aria-current")).toBe("page");
    if (operator) {
      expect(h.root.textContent).toContain("平台模式不能管理个人授权，请退出平台模式后使用个人账号登录");
      expect(h.root.textContent).toContain("当前模式：平台模式");
      expect(h.calls.slice(before)).toEqual([]);
      h.button("退出登录").click(); await tick(); expect(h.root.textContent).toContain("进入控制台");
    }
  });

  test("direct account route reads independent personal metadata for the session identity", async () => {
    const h = await harness({ hash: "#account", stored: { "voxloom.console.auth-mode": "" }, agents: [fakeAgent({ ownerUserId: "not-the-session", displayName: "Not my identity" })], transport: path => {
      if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: false, user: { userId: "user_fake", username: "fake-user", displayName: "Current person", enabled: true } }));
      if (path === "/api/admin/v1/integrations") return Promise.resolve(Response.json({ qcaEndpoint: "https://qca.test", qcaTokenConfigured: true }));
      if (path === "/api/auth/v1/dingtalk") return Promise.resolve(Response.json({ challenge: null, bindings: [] }));
      return undefined;
    } });
    expect(h.location.hash).toBe("#account");
    const page = h.root.querySelectorAll("*").find(node => node.getAttribute("data-feature") === "account")!;
    expect(page?.textContent).toContain("Current person"); expect(page.textContent).not.toContain("Not my identity");
    expect(h.byId("dingtalk-binding").isConnected).toBe(true); expect(h.byId("integrations-qcaEndpoint").value).toBe("https://qca.test");
    expect(h.calls.filter(call => call.path === "/api/admin/v1/integrations" || call.path === "/api/auth/v1/dingtalk").map(call => [call.path, call.init.method])).toEqual([["/api/admin/v1/integrations", "GET"], ["/api/auth/v1/dingtalk", "GET"]]);
    expect(h.calls.every(call => call.init.method === "GET")).toBe(true);
  });

  test("topbar account navigation uses the unchanged Agent draft guard", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Keep Agent draft"); const account = h.button("我的账号");
    account.click(); await tick(); h.button("继续编辑").click(); await tick();
    expect(h.location.hash).toBe("#agents/new"); expect(h.byId("field-displayName").value).toBe("Keep Agent draft");
    account.click(); await tick(); h.button("放弃并离开").click(); await tick(); expect(h.location.hash).toBe("#account");
    expect(h.calls.some(call => call.path.endsWith("/agents") && call.init.method === "POST")).toBe(false);
  });

  test("settings account action asks the host before discarding model drafts", async () => {
    const h = await harness({ catalog: { providers: { p: { label: "Provider" } }, catalog: {} } });
    await h.login(); h.location.hash = "#settings"; await tick(); h.button("编辑供应商 p").click(); await tick();
    const secret = h.input("provider-apiKey", "unsaved-key"), name = h.input("provider-label", "Keep model draft");
    const page = h.root.querySelectorAll("*").find(node => node.getAttribute("data-feature") === "settings")!;
    const link = page.querySelectorAll("button").find(node => node.textContent === "我的账号")!;
    expect(link).toBeTruthy(); link.click(); await tick();
    expect(secret.value).toBe("unsaved-key"); h.button("继续编辑").click(); await tick();
    expect(h.location.hash).toBe("#resources/models"); expect(h.byId("provider-label")).toBe(name);
    link.click(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe("#account"); expect(secret.value).toBe(""); expect(name.value).toBe("");
    expect(h.calls.some(call => call.init.method === "PUT")).toBe(false);
  });

  test("account writes block navigation and logout, then a session reset scrubs the old form and late completion", async () => {
    const gate = deferred<Response>(); let accountId = "user_first";
    const h = await harness({ transport: (path, init) => {
      if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: false, user: { userId: accountId, username: accountId, enabled: true } }));
      if (path.endsWith("/login")) return Promise.resolve(Response.json({ userId: accountId }));
      if (path === "/api/admin/v1/integrations") return init.method === "PATCH" ? gate.promise : Promise.resolve(Response.json({ qcaEndpoint: "https://qca.test" }));
      if (path === "/api/auth/v1/dingtalk") return Promise.resolve(Response.json({ challenge: null, bindings: [] }));
      return undefined;
    } });
    await h.login(); h.button("我的账号").click(); await tick();
    const secret = h.input("integrations-qcaToken", "old-private-key"), endpoint = h.byId("integrations-qcaEndpoint");
    h.button("保存").click(); await tick(); h.button("确认").click(); await tick();
    expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
    h.button("首页").click(); await tick(); h.button("退出登录").click(); await tick();
    expect(h.location.hash).toBe("#account"); expect(h.root.textContent).toContain("当前页面有进行中的操作");
    const count = h.calls.length; expect(h.calls.some(call => call.path.endsWith("/logout"))).toBe(false);
    h.store.set("voxloom.console.logout-epoch", "another-account"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    expect(secret.value).toBe(""); expect(endpoint.value).toBe(""); expect(h.document.getElementById("integrations")).toBeNull();
    accountId = "user_second"; await h.login(); h.button("我的账号").click(); await tick();
    h.input("integrations-qcaToken", "new-account-draft"); const before = h.calls.length;
    gate.resolve(Response.json({ qcaEndpoint: "https://obsolete.test", qcaToken: "old-private-key" })); await tick();
    expect(h.calls.length).toBe(before); expect(before).toBeGreaterThan(count);
    expect(h.byId("integrations-qcaToken").value).toBe("new-account-draft"); expect(h.root.textContent).not.toContain("old-private-key");
    expect(h.root.textContent).toContain("user_second");
    expect(h.calls.filter(call => call.init.method === "PATCH")).toHaveLength(1);
  });

  test.each(["首页", "重新读取"])("reset during an account dirty-leave question for %s cannot reject into or navigate the new session", async action => {
    const h = await harness({ transport: path => path === "/api/admin/v1/integrations" ? Promise.resolve(Response.json({ qcaEndpoint: "https://qca.test" })) : path === "/api/auth/v1/dingtalk" ? Promise.resolve(Response.json({ challenge: null, bindings: [] })) : undefined });
    await h.login(); h.button("我的账号").click(); await tick();
    const secret = h.input("integrations-qcaToken", "old-draft"); h.button(action).click(); await tick();
    const question = h.document.body.querySelector("dialog")!; expect(question).toBeTruthy();
    h.store.set("voxloom.console.logout-epoch", "reset-question"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    expect(secret.value).toBe(""); expect(h.document.body.querySelector("dialog")).toBeNull();
    await h.login(); question.dispatch("close"); await tick();
    expect(h.location.hash).toBe("#agents"); expect(h.calls.some(call => call.init.method === "PATCH")).toBe(false);
  });

  test("all personal management routes mount their feature without operator reads", async () => {
    const pages = [
      ["connections", "入站连接", "/channels", "connections"], ["installations", "Agent 会话", "/conversations/discovered", "destinations"],
      ["robots", "推送机器人", "/robots", "delivery-robots"], ["knowledge", "群知识", "/knowloom/kbs", "conversation-knowledge"],
      ["workspaces", "代码仓库", "/workspace-root", "repositories"], ["extensions", "技能", "/agents", "skills"],
      ["settings", "模型与运行", "/models", "models"],
    ];
    const h = await harness({ transport: path => /\/(channels|installations|robots|robot-bindings|coding-workspaces|conversations\/discovered|knowloom\/kbs)$/.test(path) ? Promise.resolve(Response.json([])) : undefined });
    await h.login(); h.button("资源").click(); await tick();
    for (const [key, label, path, view] of pages) {
      if (key !== "robots") { h.button("创建与配置 Agent").click(); await tick(); }
      h.button(key === "robots" ? "个人资源" : "资源").click(); await tick();
      const before = h.calls.length; h.button(label!).click(); await tick();
      expect(h.location.hash).toBe((key === "robots" ? "#personal/" : "#resources/") + view);
      expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === key)).toBe(true);
      expect(h.calls.slice(before).some(call => call.path === "/api/admin/v1" + path)).toBe(true);
    }
    expect(h.calls.some(call => /\/(users|invitations|provisions)$/.test(call.path))).toBe(false);
    expect(h.root.querySelectorAll("button").some((node: NodeStub) => ["帐号管理", "用户组", "平台供给"].includes(node.textContent))).toBe(false);
  });

  test.each(["accounts", "groups", "provisions"])("personal direct #%s route denies before mounting or fetching", async key => {
    const h = await harness(); await h.login(); const before = h.calls.length;
    h.location.hash = "#" + key; await tick();
    expect(h.root.textContent).toContain("此页面仅供平台操作者使用");
    expect(h.calls.slice(before).map(call => call.path)).toEqual(["/api/auth/v1/personal-tasks/summary"]);
    expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === key)).toBe(false);
    h.button("返回首页").click(); await tick(); expect(h.location.hash).toBe("#home");
  });

  test("operator routes load platform APIs and are destroyed on identity reset", async () => {
    const pending = deferred<Response>();
    const h = await harness({ stored: { "voxloom.console.token": "fake-operator-only" }, transport: path => {
      if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: true, user: null }));
      if (path.endsWith("/users") || path.endsWith("/invitations")) return Promise.resolve(Response.json([]));
      if (path.endsWith("/provisions")) return pending.promise;
      return undefined;
    } });
    h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick();
    h.button("用户与授权").click(); await tick();
    expect(h.calls.some(call => call.path.endsWith("/users"))).toBe(true);
    expect(h.calls.some(call => call.path.endsWith("/invitations"))).toBe(true);
    h.button("供给").click(); await tick();
    expect(h.calls.some(call => call.path.endsWith("/provisions"))).toBe(true);
    h.store.set("voxloom.console.logout-epoch", "other-login"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    pending.resolve(Response.json({ revision: 1, providers: [{ providerId: "private-provider", label: "Obsolete platform record" }], channels: [] })); await tick();
    expect(h.root.textContent).not.toContain("Obsolete platform record");
    expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === "provisions")).toBe(false);
  });

  test("feature Save-and-leave waits for delayed Back restoration before pushing", async () => {
    const gate = deferred<Response>();
    const h = await harness({ catalog: { ...fakeCatalog, providers: { p: { label: "Provider", base_url: "", api_format: "openai", credential_status: "available" } } }, transport: (path, init) => path.endsWith("/models/providers/p") && init.method === "PUT" ? gate.promise : undefined });
    await h.login(); h.location.hash = "#settings"; await tick(); h.button("编辑供应商 p").click(); await tick(); h.input("provider-label", "Edited provider");
    h.button("Agents").click(); await tick(); h.button("保存并离开").click(); await tick();
    expect(h.calls.filter(call => call.init.method === "PUT")).toHaveLength(1);
    h.history.pauseGo(); h.history.back(); h.history.flushGo(); await tick();
    expect(h.history.index).toBe(0); expect(h.history.pendingGoCount).toBe(1);
    gate.resolve(Response.json({})); await tick();
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/models"]);
    h.history.flushGo(); await tick();
    expect(h.location.hash).toBe("#agents");
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#resources/models", "#agents"]);
    h.location.hash = "#settings"; await tick(); expect(h.location.hash).toBe("#resources/models");
  });

  test("explicit login after logout failure invalidates the old retry control", async () => {
    const h = await harness({ transport: path => path.endsWith("/logout") ? Promise.resolve(Response.json({ code: "request_failed" }, { status: 500 })) : undefined });
    await h.login(); h.button("退出登录").click(); await tick();
    const retry = h.button("重试退出");
    h.button("帐号登录").click(); await tick(); await h.login();
    expect(h.root.textContent).toContain("Fake Agent");
    const logoutCalls = h.calls.filter(call => call.path.endsWith("/logout")).length;
    retry.click(); await tick();
    expect(h.calls.filter(call => call.path.endsWith("/logout"))).toHaveLength(logoutCalls);
    expect(h.root.textContent).toContain("Fake Agent");
  });

  test("personal knowledge management mounts its authenticated gateway without automatic writes", async () => {
    const h = await harness({ transport: path => path.includes("/knowledge/manage/") ? Promise.resolve(Response.json({ code: "managed_supervisor_unavailable" }, { status: 503 })) : undefined });
    await h.login(); h.button("资源").click(); await tick();
    expect(h.location.hash).toBe("#resources/libraries");
    expect(h.root.querySelectorAll("*").some(node => node.getAttribute("data-feature") === "library")).toBe(true);
    expect(h.calls.some(call => call.path === "/api/admin/v1/knowledge/manage/capabilities")).toBe(true);
    expect(h.calls.some(call => call.path.includes("/knowledge/manage/") && call.init.method !== "GET")).toBe(false);
  });

  test("operator identity cannot load personal knowledge management data", async () => {
    const h = await harness({ stored: { "voxloom.console.token": "fixture-operator" }, transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : undefined });
    h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick();
    h.location.hash = "#resources/libraries"; await tick();
    expect(h.root.textContent).toContain("未找到页面");
    expect(h.calls.some(call => call.path.includes("/knowledge/manage/"))).toBe(false);
  });

  test("operations overview uses the existing service and next-action Agent navigation", async () => {
    const h = await harness({ transport: path => path.endsWith("/overview") ? Promise.resolve(Response.json({
      agents: { total: 0, enabled: 0 }, channels: { total: 0, enabled: 0, ready: 0, stale: 0, stopped: 0, connecting: 0, degraded: 0, needsAttention: 0 },
      installations: { total: 0, active: 0 }, tasks: { total: 0, states: {} }, notificationFailures: 0, nextAction: "create_agent",
    })) : undefined });
    await h.login(); h.location.hash = "#overview"; await tick();
    expect(h.calls.some(call => call.path === "/api/admin/v1/overview")).toBe(true);
    h.button("创建 Agent").click(); await tick(); expect(h.location.hash).toBe("#agents/new");
    expect(h.calls.some(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toBe(false);
  });

  test("telemetry mounts the scoped API and read loading never blocks navigation or unload", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: path => path.includes("/telemetry/overview?") ? pending.promise : undefined });
    await h.login(); h.location.hash = "#telemetry"; await tick();
    expect(h.location.hash).toBe("#tasks/diagnostics");
    expect(h.calls.some(call => call.path.includes("/api/admin/v1/telemetry/overview?"))).toBe(true);
    expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(false);
    h.button("创建与配置 Agent").click(); await tick(); expect(h.location.hash).toBe("#agents");
    pending.resolve(Response.json({ schemaVersion: "voxloom.telemetry.v1", availability: "unavailable", reason: "not_collected", data: null })); await tick();
    expect(h.root.textContent).not.toContain("遥测尚未采集");
  });

  test("full navigation mounts real routines and protects dirty cross-page drafts", async () => {
    const h = await harness({ transport: path => path.endsWith("/routines") ? Promise.resolve(Response.json([])) : undefined });
    await h.login(); h.location.hash = "#routines"; await tick();
    expect(h.calls.some(call => call.path === "/api/admin/v1/routines")).toBe(true);
    expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === "routines")).toBe(true);
    h.button("创建定时任务").click(); await tick(); h.input("routine-name", "Private plan draft");
    expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true);
    h.button("创建与配置 Agent").click(); await tick(); h.button("留在此页").click(); await tick();
    expect(h.byId("routine-name").value).toBe("Private plan draft");
    h.button("创建与配置 Agent").click(); await tick(); h.button("放弃修改").click(); await tick();
    expect(h.location.hash).toBe("#agents"); expect(h.root.textContent).not.toContain("Private plan draft");
  });

  test("feature disposal and account reset prevent late page data and side effects", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: path => path.endsWith("/routines") ? pending.promise : undefined });
    await h.login(); h.location.hash = "#routines"; await tick(); h.button("创建与配置 Agent").click(); await tick();
    pending.resolve(Response.json([{ routineId: "old-plan", displayName: "Obsolete private plan", agentId: "agent_fake_one", message: "old", enabled: true, revision: 1, status: "active", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, scheduleLabel: "daily", nextRunAt: 0, delivery: { kind: "none" } }])); await tick();
    expect(h.root.textContent).not.toContain("Obsolete private plan");
    h.location.hash = "#routines"; await tick();
    h.store.set("voxloom.console.logout-epoch", "new-account"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    expect(h.root.textContent).not.toContain("Obsolete private plan"); expect(h.byId("auth-password").value).toBe("");
  });

  test("run records and announcements use their own real APIs rather than legacy links", async () => {
    const h = await harness({ transport: path => path.endsWith("/installations") || path.endsWith("/announcements") ? Promise.resolve(Response.json([])) : path.endsWith("/tasks") ? Promise.resolve(Response.json({ total: 0, states: {} })) : undefined });
    await h.login(); h.location.hash = "#tasks/history"; await tick();
    expect(h.byId("runs-installation").value).toBe(""); expect(h.calls.some(call => call.path.endsWith("/tasks"))).toBe(true);
    h.location.hash = "#tasks/announcements"; await tick();
    expect(h.byId("announcement-agent").value).toBe(""); expect(h.calls.some(call => call.path.endsWith("/announcements"))).toBe(true);
    expect(h.button("创建广播草稿").disabled).toBe(true);
  });

  test("signed out offers working native login and never loads private data", async () => {
    const h = await harness();
    expect(h.calls).toEqual([]);
    expect(h.byId("auth-password").type).toBe("password");
    const input = h.input("auth-username", "fake-user"); input.focus(); h.input("auth-username", "fake-user-longer");
    expect(h.byId("auth-username")).toBe(input);
    await h.login();
    expect(h.calls.map(call => call.path)).toContain("/api/admin/v1/agents");
    expect(h.root.textContent).toContain("Fake Agent");
  });

  test("creates via real controller, keeps cross-section draft, no automatic model", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick();
    expect(h.byId("field-modelId").value).toBe("");
    h.input("field-displayName", "Fake created"); h.button("指令").click();
    h.button("基本信息").click(); expect(h.byId("field-displayName").value).toBe("Fake created");
    h.button("模型与思考强度").click(); h.input("field-modelId", "fake-model", "change");
    h.button("保存配置").click(); await tick();
    const saved = h.calls.find(call => call.path.endsWith("/agents") && call.init.method === "POST");
    expect(saved?.body.displayName).toBe("Fake created"); expect(saved?.body.modelId).toBe("fake-model");
    expect(saved?.body).not.toHaveProperty("instructions");
    expect(h.root.textContent).toContain("已保存");
  });

  test("edits using CAS changed fields only; retains knowledge and skill bindings", async () => {
    const skills = [{ name: "fake-skill", digest: "a".repeat(64) }];
    const h = await harness({ agents: [fakeAgent({ skills, knowloomKbs: ["fake-kb"] })] }); await h.login();
    h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    const field = h.input("field-displayName", "Fake revised"); field.focus(); h.input("field-displayName", "Fake revised twice"); expect(h.byId("field-displayName")).toBe(field);
    h.button("知识与技能").click(); expect(h.root.textContent).toContain("fake-skill"); expect(h.byId("field-knowloomKbs").value).toBe("fake-kb");
    h.button("保存配置").click(); await tick();
    const patch = h.calls.find(call => call.init.method === "PATCH");
    expect(patch?.body).toEqual({ expectedRevision: 3, displayName: "Fake revised twice" });
  });

  test("dirty hash navigation supports stay, discard, save and beforeunload is pure", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Fake draft");
    const count = h.calls.length; expect(h.window.dispatch("beforeunload").defaultPrevented).toBe(true); expect(h.calls.length).toBe(count);
    h.location.hash = "#agents"; h.window.dispatch("hashchange"); await tick();
    h.button("继续编辑").click(); await tick(); expect(h.byId("field-displayName").value).toBe("Fake draft"); expect(h.location.hash).toBe("#agents/new");
    h.button("返回列表").click(); await tick(); h.button("放弃并离开").click(); await tick(); expect(h.location.hash).toBe("#agents");
    h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake save leave"); h.input("field-modelId", "fake-model", "change");
    h.button("返回列表").click(); await tick(); h.button("保存并离开").click(); await tick(); expect(h.location.hash).toBe("#agents");
    expect(h.calls.some(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toBe(true);
  });

  test("empty catalog provides guidance and preserves absent existing model/effort", async () => {
    const h = await harness({ catalog: { catalog: {} }, agents: [fakeAgent({ thinkingEffort: "high" })] }); await h.login();
    h.button("Fake Agent").click(); h.button("完整配置").click(); await tick(); h.button("模型与思考强度").click();
    expect(h.byId("field-modelId").value).toBe("fake-model"); expect(h.root.textContent).toContain("当前模型，目录未返回");
    expect(h.root.textContent).toContain("设置"); expect(h.root.textContent).toContain("手动填写模型标识");
    h.button("返回列表").click(); await tick(); h.button("创建 Agent").click(); await tick(); expect(h.byId("field-modelId").value).toBe("");
  });

  test("model changes clear incompatible effort explicitly; qca requires user IDs", async () => {
    const h = await harness({ agents: [fakeAgent({ thinkingEffort: "high" })] }); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    expect(h.byId("field-thinkingEffort").children.map(node => node.value)).toEqual(["", "auto", "low", "high"]);
    h.input("field-modelId", "fake-plain", "change"); expect(h.byId("field-thinkingEffort").value).toBe(""); expect(h.root.textContent).toContain("已清除");
    h.button("返回列表").click(); await tick(); h.button("放弃并离开").click(); await tick(); h.button("创建 Agent").click(); await tick();
    h.input("field-kind", "qca", "change"); expect(h.byId("field-qcaAgentId").value).toBe(""); expect(h.byId("field-qcaEnvironmentId").value).toBe("");
  });

  test("session storage reset synchronously purges form and rejects old list completion", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: path => path.endsWith("/agents") ? pending.promise : undefined }); await h.login();
    h.store.set("voxloom.console.logout-epoch", "fake-other-window"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    expect(h.root.textContent).not.toContain("Fake Agent");
    pending.resolve(Response.json([fakeAgent({ displayName: "Fake obsolete private" })])); await tick();
    expect(h.root.textContent).not.toContain("Fake obsolete private"); expect(h.byId("auth-password").value).toBe("");
  });

  test("late dialog close cannot dismiss a newer dialog; public save must confirm", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Fake public"); h.input("field-modelId", "fake-model", "change"); h.input("field-pzoneAccess", "public", "change");
    h.button("返回列表").click(); await tick(); const old = h.document.body.querySelectorAll("dialog")[0];
    h.button("保存并离开").click(); await tick(); old.dispatch("close");
    expect(h.calls.some(call => call.path.endsWith("/agents") && call.init.method === "POST")).toBe(false);
    h.button("确认公开并保存").click(); await tick(); expect(h.calls.some(call => call.body?.pzoneAccess === "public")).toBe(true);
  });

  test("XSS text is inert; enable/disable targets frozen selection and revision", async () => {
    const evil = '<img src=x onerror="fakeXss()">';
    const h = await harness({ agents: [fakeAgent({ displayName: evil })] }); await h.login(); h.button(evil).click();
    expect(h.document.body.querySelectorAll("img")).toHaveLength(0);
    h.button("停用 Agent").click(); await tick(); expect(h.calls.filter(call => call.path.endsWith("/disable"))).toHaveLength(0);
    h.button("确认停用").click(); await tick(); expect(h.calls.find(call => call.path.endsWith("/disable"))?.body).toEqual({ expectedRevision: 3 });
  });

  test("conflict preserves draft and reload requires explicit discard", async () => {
    const h = await harness({ transport: (_path, init) => init.method === "PATCH" ? Promise.resolve(Response.json({ error: "revision_conflict" }, { status: 409 })) : undefined });
    await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick(); h.input("field-displayName", "Fake conflict draft");
    h.button("保存配置").click(); await tick(); expect(h.byId("field-displayName").value).toBe("Fake conflict draft");
    h.button("重新读取最新配置").click(); await tick(); h.button("继续编辑").click(); await tick(); expect(h.byId("field-displayName").value).toBe("Fake conflict draft");
    h.button("重新读取最新配置").click(); await tick(); h.button("放弃草稿并重新读取").click(); await tick(); expect(h.byId("field-displayName").value).toBe("Fake Agent");
  });

  test("late model catalog updates current editor options without replacing focused draft", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: path => path.endsWith("/models") ? pending.promise : undefined }); await h.login();
    h.button("创建 Agent").click(); await tick(); const field = h.input("field-displayName", "Fake pending catalog"); field.focus();
    pending.resolve(Response.json(fakeCatalog)); await tick();
    expect(h.byId("field-modelId").children.map(node => node.value)).toContain("fake-model");
    expect(h.byId("field-modelId").value).toBe(""); expect(h.byId("field-displayName")).toBe(field); expect(h.document.activeElement).toBe(field);
  });

  test("stale detached controls after save cannot overwrite the next revision", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    const oldField = h.input("field-displayName", "Fake saved"); h.button("保存配置").click(); await tick();
    oldField.value = "Fake stale control"; oldField.dispatch("input");
    h.button("模型与思考强度").click(); h.input("field-modelId", "fake-plain", "change"); h.button("保存配置").click(); await tick();
    const bodies = h.calls.filter(call => call.init.method === "PATCH").map(call => call.body);
    expect(bodies[1]).toEqual({ expectedRevision: 4, modelId: "fake-plain" });
  });

  test("in-flight save cannot fill another account's new editor or reopen a dialog", async () => {
    const pending = deferred<Response>(); let accountId = "user_fake_first";
    const h = await harness({ transport: (path, init) => {
      if (path.endsWith("/session")) return Promise.resolve(Response.json({ operator: false, user: { userId: accountId, username: "fake-user", enabled: true } }));
      if (path.endsWith("/login")) return Promise.resolve(Response.json({ userId: accountId }));
      return init.method === "PATCH" ? pending.promise : undefined;
    } }); await h.login();
    h.button("Fake Agent").click(); h.button("完整配置").click(); await tick(); h.input("field-displayName", "Fake obsolete save"); h.button("保存配置").click(); await tick();
    h.store.set("voxloom.console.logout-epoch", "fake-new-account"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    expect(h.document.getElementById("field-displayName")).toBeNull();
    accountId = "user_fake_second";
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake next account draft");
    pending.resolve(Response.json(fakeAgent({ displayName: "Fake obsolete response", revision: 4 }))); await tick();
    expect(h.byId("field-displayName").value).toBe("Fake next account draft"); expect(h.root.textContent).not.toContain("Fake obsolete response");
  });

  test("production navigation has no legacy escape and filters survive guarded edit return", async () => {
    const h = await harness(); await h.login(); h.input("agent-search", "Fake"); h.input("agent-kind-filter", "local", "change");
    expect(h.root.textContent).not.toContain("其余页面正在迁移");
    const anchors = h.document.body.querySelectorAll("a") as Array<{ href: string }>;
    expect(anchors.some(anchor => anchor.href === "/legacy")).toBe(false);
    h.button("Fake Agent").click(); h.button("完整配置").click(); await tick(); h.input("field-displayName", "Fake dirty navigation");
    h.button("返回列表").click(); await tick(); h.button("继续编辑").click(); await tick();
    expect(h.byId("field-displayName").value).toBe("Fake dirty navigation"); expect(h.location.assigned).toBeUndefined();
    h.button("返回列表").click(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(h.byId("agent-search").value).toBe("Fake"); expect(h.byId("agent-kind-filter").value).toBe("local");
  });

  test("registration needs no invitation and uses native constraints and real session body", async () => {
    const h = await harness(); h.button("注册帐号").click();
    expect((h.byId("auth-password") as any).minLength).toBe(10);
    expect(h.document.getElementById("auth-invitation")).toBeNull();
    expect(h.root.textContent).not.toContain("邀请码");
    h.input("auth-username", "fake-registration"); h.input("auth-password", "fake-password-only"); h.input("auth-displayName", "Fake display");
    h.byId("auth-form").dispatch("submit"); await tick();
    expect(h.calls.find(call => call.path.endsWith("/register"))?.body).toEqual({ username: "fake-registration", password: "fake-password-only", displayName: "Fake display" });
  });

  test("logout failure hides private UI and retries only the original account", async () => {
    let attempts = 0;
    const h = await harness({ transport: path => path.endsWith("/logout") && attempts++ === 0 ? Promise.resolve(Response.json({}, { status: 503 })) : undefined }); await h.login();
    h.button("退出登录").click(); await tick(); expect(h.root.textContent).not.toContain("Fake Agent"); expect(h.root.textContent).toContain("退出尚未确认");
    h.button("重试退出").click(); await tick();
    expect(h.calls.filter(call => call.path.endsWith("/logout"))).toHaveLength(2);
    expect(h.calls.filter(call => call.path.endsWith("/logout")).every(call => call.init.headers.get("x-voxloom-account-id") === "user_fake")).toBe(true);
    expect(h.byId("auth-password").value).toBe("");
  });

  test("saved operator is explicit and URL token is stripped before any request", async () => {
    const operator = (path: string) => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : undefined;
    const h = await harness({ stored: { "voxloom.console.token": "fake-saved-operator" }, transport: operator });
    expect(h.calls).toHaveLength(0); h.button("操作者令牌").click(); expect(h.byId("auth-token").value).toBe("");
    h.button("使用本机已保存令牌").click(); await tick();
    expect(h.calls[0]?.init.headers.get("Authorization")).toBe("Bearer fake-saved-operator"); expect(h.root.textContent).not.toContain("fake-saved-operator");
    const fragment = await harness({ hash: "#token=fake-fragment-operator", transport: operator });
    expect(fragment.calls[0]?.init.headers.get("Authorization")).toBe("Bearer fake-fragment-operator");
    expect(fragment.calls.every(call => !call.hash.includes("fake-fragment-operator"))).toBe(true); expect(fragment.location.hash).not.toContain("fake-fragment-operator");
  });

  test("the shell and operator navigation stay closed until the fragment session verifies", async () => {
    const gate = deferred<Response>();
    const h = await harness({ hash: "#token=fake-fragment-operator", transport: path => path.endsWith("/session") ? gate.promise : undefined });
    // Only the session probe has left: no private read, no shell, no navigation.
    expect(h.calls.map(call => call.path)).toEqual(["/api/admin/v1/session"]);
    expect(h.calls[0]!.init.headers.get("Authorization")).toBe("Bearer fake-fragment-operator");
    expect(h.root.getAttribute("aria-busy")).toBe("true");
    expect(h.location.hash).not.toContain("fake-fragment-operator");
    expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature"))).toBe(false);
    for (const label of ["用户与授权", "运行与健康", "平台操作者", "退出登录", "Fake Agent"]) expect(h.root.textContent).not.toContain(label);
    expect(h.root.textContent).not.toContain("fake-fragment-operator");
    gate.resolve(Response.json({ operator: true, user: null }));
    await tick();
    // Platform navigation and private reads appear only after verification.
    expect(h.root.getAttribute("aria-busy")).toBe("false");
    for (const label of ["用户与授权", "供给", "退出登录", "平台操作者"]) expect(h.root.textContent).toContain(label);
    h.button("用户与授权").click(); await tick(); h.button("用户组").click(); await tick();
    expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === "accessGroups")).toBe(true);
    expect(h.root.textContent).not.toContain("fake-fragment-operator");
  });

  test("a redundant storage event cannot wipe an in-progress login form", async () => {
    const h = await harness();
    h.button("注册帐号").click(); await tick();
    h.input("auth-username", "fake-in-progress");
    h.input("auth-password", "fake-typed-secret");
    h.input("auth-displayName", "Fake in-progress display");
    h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    await tick();
    expect(h.byId("auth-username").value).toBe("fake-in-progress");
    expect(h.byId("auth-password").value).toBe("fake-typed-secret");
    expect(h.byId("auth-displayName").value).toBe("Fake in-progress display");
    expect(h.calls).toEqual([]);
    // The same event path still clears the form when another window really did
    // change the saved login, so the assertions above are not vacuous.
    h.store.set("voxloom.console.logout-epoch", "fake-other-window");
    h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    await tick();
    expect(h.byId("auth-password").value).toBe("");
    expect(h.root.textContent).toContain("其他窗口");
  });

  test("persistence warning is visible after verified login without exposing credentials", async () => {
    const h = await harness({ failStorageWrites: true }); await h.login();
    expect(h.root.textContent).toContain("无法确认本机登录方式已保存"); expect(h.root.textContent).toContain("Fake Agent");
    expect(h.root.textContent).not.toContain("fake-password-only");
  });

  test("chat openness explains invocation authority, owner cost and tool limits before public save", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Public chat agent"); h.input("field-modelId", "fake-model", "change");
    h.button("权限与限制").click();
    expect(h.byId("field-pzoneAccess").children.map(node => node.textContent)).toEqual(["仅自己可调用", "已登录用户可调用", "匿名访客也可调用"]);
    h.input("field-pzoneAccess", "public", "change"); h.button("保存配置").click(); await tick();
    const text = h.document.body.querySelector("dialog").textContent;
    for (const expected of ["匿名访客", "消耗所有者", "文件", "命令", "项目", "知识库", "MCP", "后台任务"]) expect(text).toContain(expected);
    expect(h.calls.some(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toBe(false);
  });

  test("instruction reset uses the scoped dialog and only changes the current draft", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    h.button("指令").click(); h.input("field-instructions", "Keep this instruction draft");
    h.button("恢复内置指令").click(); await tick(); h.button("保留当前指令").click(); await tick();
    expect(h.byId("field-instructions").value).toBe("Keep this instruction draft");
    h.button("恢复内置指令").click(); await tick(); h.button("确认替换指令").click(); await tick();
    expect(h.byId("field-instructions").value).toContain("你是一个面向团队协作的专业助手");
    expect(h.calls.some(call => call.init.method === "PATCH")).toBe(false);
  });

  test("ready QCA catalog is usable while the unrelated local model read is still pending", async () => {
    const local = deferred<Response>();
    const h = await harness({ transport: path => path.endsWith("/models") ? local.promise : undefined });
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-kind", "qca", "change");
    expect(h.byId("field-qcaAgentId").children.some(node => node.value === "agent_fake_remote")).toBe(true);
    local.resolve(Response.json(fakeCatalog)); await tick();
  });

  test("save-and-leave applies current QCA selection authorization rather than only field syntax", async () => {
    let removed = false;
    const h = await harness({ transport: path => path.endsWith("/qca/catalog") ? Promise.resolve(Response.json(removed ? { ...fakeQcaCatalog, agents: [], environments: [] } : fakeQcaCatalog)) : undefined });
    await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Remote draft"); h.input("field-kind", "qca", "change");
    h.input("field-qcaAgentId", "agent_fake_remote", "change"); h.input("field-qcaEnvironmentId", "env_fake_remote", "change");
    removed = true; h.button("模型与思考强度").click(); h.button("重新读取模型目录").click(); await tick();
    h.button("返回列表").click(); await tick(); h.button("保存并离开").click(); await tick();
    expect(h.calls.some(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toBe(false);
    expect(h.location.hash).toBe("#agents/new");
  });

  test("Agent list distinguishes remote Agents and shows what each one points at", async () => {
    const h = await harness({ agents: [fakeAgent(), fakeAgent({ agentId: "agent_remote_definition", displayName: "Remote coder", kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"], qcaAgentId: "agent_archived_target", qcaEnvironmentId: "env_archived_target" })] });
    await h.login();
    const rows = h.root.querySelector("tbody")!.children;
    expect(rows[0]!.children[2]!.textContent).toBe("fake-model");
    expect(rows[1]!.children[1]!.textContent).toContain("QCA");
    expect(rows[1]!.children[2]!.textContent).toContain("agent_archived_target");
    expect(rows[1]!.children[2]!.textContent).toContain("env_archived_target");
    expect(rows[1]!.children[2]!.textContent).not.toContain("qca:remote");
    expect(h.root.querySelector("thead")!.textContent).toContain("模型 / 远端目标");
  });

  test("selected QCA summary shows persisted remote target and environment while local summary keeps its model", async () => {
    const h = await harness({ agents: [fakeAgent(), fakeAgent({ agentId: "agent_remote_definition", displayName: "Remote coder", kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"], qcaAgentId: "agent_archived_target", qcaEnvironmentId: "env_archived_target" })] });
    await h.login(); h.button("Remote coder").click();
    const properties = () => {
      const detail = h.root.querySelectorAll("aside").find(node => node.getAttribute("aria-label") === "选中 Agent 详情")!;
      const nodes = detail.querySelector("dl")!.children;
      return Object.fromEntries(nodes.filter((_, index) => index % 2 === 0).map((node, index) => [node.textContent, nodes[index * 2 + 1]!.textContent]));
    };
    expect(properties()).toMatchObject({ "执行位置": "QCA Agent", "远端 Agent": "agent_archived_target", "远端环境": "env_archived_target" });
    expect(Object.values(properties())).not.toContain("qca:remote");
    h.button("关闭详情").click(); h.button("Fake Agent").click();
    expect(properties()).toMatchObject({ "执行位置": "本地 Agent", "模型": "fake-model" });
    expect(properties()).not.toHaveProperty("远端 Agent"); expect(properties()).not.toHaveProperty("远端环境");
  });

  test("QCA creation uses catalog identities and remote coding semantics without local models", async () => {
    const h = await harness({ catalog: { catalog: {} } }); await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Fake QCA"); h.input("field-kind", "qca", "change");
    expect(h.byId("field-qcaAgentId").tagName).toBe("SELECT");
    h.input("field-qcaAgentId", "agent_fake_remote", "change"); h.input("field-qcaEnvironmentId", "env_fake_remote", "change");
    h.input("field-knowloomKbs", "fake-kb-one\nfake-kb-two");
    h.byId("field-discloseCodePaths").checked = true; h.byId("field-discloseCodePaths").dispatch("change");
    h.input("field-maxTaskRuntimeSeconds", "42"); h.input("field-dreamTime", "08:30"); h.input("field-codingExecutionMode", "foreground", "change");
    h.button("保存配置").click(); await tick();
    const body = h.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))?.body;
    expect(body).toMatchObject({ kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"], skills: [], qcaAgentId: "agent_fake_remote", qcaEnvironmentId: "env_fake_remote", thinkingEffort: null, knowloomKbs: ["fake-kb-one", "fake-kb-two"], discloseKnowledgeSources: false, discloseCodePaths: true, dreamTime: "08:30", codingExecutionMode: "foreground", limits: { maxTaskRuntimeSeconds: 42 } });
    expect(h.byId("field-kind").disabled).toBe(false);
  });

  test("QCA catalog errors leave local editing available; model errors leave QCA creation available", async () => {
    const local = await harness({ transport: path => path.endsWith("/qca/catalog") ? Promise.resolve(Response.json({}, { status: 503 })) : undefined });
    await local.login(); local.button("创建 Agent").click(); await tick();
    expect(local.byId("field-kind").children.find(node => node.value === "qca")?.disabled).toBe(true);
    local.input("field-displayName", "Local during QCA outage"); local.input("field-modelId", "fake-model", "change"); local.button("保存配置").click(); await tick();
    expect(local.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))?.body.kind).toBe("local");
    const remote = await harness({ transport: path => path.endsWith("/models") ? Promise.resolve(Response.json({}, { status: 503 })) : undefined });
    await remote.login(); remote.button("创建 Agent").click(); await tick();
    remote.input("field-displayName", "Remote during model outage"); remote.input("field-kind", "qca", "change");
    remote.input("field-qcaAgentId", "agent_fake_remote", "change"); remote.input("field-qcaEnvironmentId", "env_fake_remote", "change");
    remote.button("保存配置").click(); await tick();
    expect(remote.calls.find(call => call.init.method === "POST" && call.path.endsWith("/agents"))?.body).toMatchObject({ kind: "qca", modelId: "qca:remote", capabilityPacks: ["coding"] });
  });

  test("late QCA catalog preserves archived selection and focused draft without upgrading hidden fields", async () => {
    const pending = deferred<Response>();
    const h = await harness({ agents: [fakeAgent({ kind: "qca", modelId: "legacy:remote", qcaAgentId: "agent_archived", qcaEnvironmentId: "env_archived" })], transport: path => path.endsWith("/qca/catalog") ? pending.promise : undefined });
    await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    const name = h.input("field-displayName", "Renamed archived"); name.focus();
    pending.resolve(Response.json(fakeQcaCatalog)); await tick();
    expect(h.byId("field-qcaAgentId").value).toBe("agent_archived"); expect(h.byId("field-qcaAgentId").textContent).toContain("不在目录中");
    expect(h.byId("field-displayName")).toBe(name); expect(h.document.activeElement).toBe(name);
    h.button("保存配置").click(); await tick();
    expect(h.calls.find(call => call.init.method === "PATCH")?.body).toEqual({ expectedRevision: 3, displayName: "Renamed archived" });
  });

  test("late QCA catalog from a prior session cannot populate a new session editor", async () => {
    const pending = deferred<Response>(); let catalogs = 0;
    const h = await harness({ transport: path => path.endsWith("/qca/catalog") && ++catalogs === 1 ? pending.promise : undefined });
    await h.login(); h.button("退出登录").click(); await tick(); await h.login(); h.button("创建 Agent").click(); await tick();
    const name = h.input("field-displayName", "Current account draft"); name.focus();
    pending.resolve(Response.json({ ...fakeQcaCatalog, agents: [{ id: "agent_old_account", name: "Prior account only", version: 1 }] })); await tick();
    expect(h.byId("field-qcaAgentId").textContent).not.toContain("Prior account only"); expect(h.byId("field-qcaAgentId").textContent).toContain("Fake remote");
    expect(h.byId("field-displayName")).toBe(name); expect(name.value).toBe("Current account draft");
  });

  test("invalid limits and malformed HTTP 200 preserve draft and never announce saved", async () => {
    const h = await harness({ transport: (_path, init) => init.method === "PATCH" ? Promise.resolve(Response.json({ accepted: true })) : undefined }); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    h.input("field-maxConcurrentTasks", "1.5"); h.button("保存配置").click(); await tick();
    expect(h.calls.some(call => call.init.method === "PATCH")).toBe(false); expect(h.root.textContent).toContain("正整数");
    h.input("field-maxConcurrentTasks", "2"); h.button("保存配置").click(); await tick();
    expect(h.byId("field-maxConcurrentTasks").value).toBe("2"); expect(h.root.textContent).not.toContain("已保存配置");
    expect(h.root.textContent).toContain("Agent 数据格式异常");
  });

  test("selection focuses detail and close restores the row's keyboard target", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click();
    expect(h.document.activeElement?.getAttribute("aria-label")).toBe("选中 Agent 详情");
    h.button("关闭详情").click(); expect(h.document.activeElement?.textContent).toBe("Fake Agent");
  });

  test("incomplete numeric input is invalid, not silently changed to inherited limits", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    h.input("field-displayName", "Fake numeric edit");
    const limit = h.byId("field-maxConcurrentTasks"); limit.validity.badInput = true; limit.value = ""; limit.dispatch("input");
    h.button("保存配置").click(); await tick();
    expect(h.calls.some(call => call.init.method === "PATCH")).toBe(false); expect(h.root.textContent).toContain("正整数");
    // Cross-section validation is controller-owned: native validation must not
    // try to focus required fields inside a hidden config section on Enter.
    expect((h.byId("agent-form") as any).noValidate).toBe(true);
  });

  test("detached list selection cannot rewrite an open editor route", async () => {
    const h = await harness(); await h.login(); const stale = h.button("Fake Agent");
    stale.click(); h.button("完整配置").click(); await tick(); h.input("field-displayName", "Fake current draft");
    const hash = h.location.hash; stale.click(); expect(h.location.hash).toBe(hash);
    expect(h.byId("field-displayName").value).toBe("Fake current draft");
  });

  test("Back cancel preserves both history entries and a second Back reaches the original list", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click();
    const list = h.location.hash; h.button("完整配置").click(); await tick();
    const edit = h.location.hash; h.input("field-displayName", "Fake Back draft");
    h.history.back(); await tick(); h.button("继续编辑").click(); await tick();
    expect(h.history.entries.map(entry => entry.hash)).toEqual([list, edit]); expect(h.history.index).toBe(1);
    expect(h.byId("field-displayName").value).toBe("Fake Back draft");
    h.history.back(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(h.location.hash).toBe(list); expect(h.history.index).toBe(0);
    expect(h.history.entries.map(entry => entry.hash)).toEqual([list, edit]);
    expect(h.document.getElementById("field-displayName")).toBeNull();
  });

  test("Forward cancel restores the source pointer and Forward discard keeps the original stack", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    h.button("返回列表").click(); await tick(); const stack = h.history.entries.map(entry => entry.hash);
    h.history.back(); await tick(); h.input("field-displayName", "Fake Forward draft");
    expect(h.history.index).toBe(1);
    h.history.forward(); await tick(); h.button("继续编辑").click(); await tick();
    expect(h.history.index).toBe(1); expect(h.history.entries.map(entry => entry.hash)).toEqual(stack);
    expect(h.byId("field-displayName").value).toBe("Fake Forward draft");
    h.history.forward(); await tick(); h.button("放弃并离开").click(); await tick();
    expect(h.history.index).toBe(2); expect(h.history.entries.map(entry => entry.hash)).toEqual(stack);
    expect(h.document.getElementById("field-displayName")).toBeNull();
  });

  test("Back save updates only the source new-agent entry and preserves the target list", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick();
    h.input("field-displayName", "Fake history create"); h.input("field-modelId", "fake-model", "change");
    h.history.back(); await tick(); h.button("保存并离开").click(); await tick();
    expect(h.history.index).toBe(0); expect(h.location.hash).toBe("#agents");
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#agents/agent_fake_created/edit"]);
    expect(h.calls.filter(call => call.init.method === "POST" && call.path.endsWith("/agents"))).toHaveLength(1);
    h.history.forward(); await tick(); expect(h.history.index).toBe(1); expect(h.byId("field-displayName").value).toBe("Fake history create");
  });

  test("Forward save preserves the destination pointer and original CAS revision", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click(); h.button("完整配置").click(); await tick();
    h.button("返回列表").click(); await tick(); const stack = h.history.entries.map(entry => entry.hash);
    h.history.back(); await tick(); h.input("field-displayName", "Fake forward saved");
    h.history.forward(); await tick(); h.button("保存并离开").click(); await tick();
    expect(h.history.index).toBe(2); expect(h.history.entries.map(entry => entry.hash)).toEqual(stack);
    expect(h.calls.find(call => call.init.method === "PATCH")?.body).toEqual({ expectedRevision: 3, displayName: "Fake forward saved" });
    h.history.back(); await tick(); expect(h.byId("field-displayName").value).toBe("Fake forward saved");
  });

  test("manual hash cancel restores the source without overwriting its appended target", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake hash draft");
    h.location.hash = "#agents"; await tick(); h.button("继续编辑").click(); await tick();
    expect(h.history.index).toBe(1); expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#agents/new", "#agents"]);
    expect(h.byId("field-displayName").value).toBe("Fake hash draft");
    h.history.forward(); await tick(); h.button("放弃并离开").click(); await tick(); expect(h.history.index).toBe(2);
    expect(h.location.hash).toBe("#agents"); expect(h.document.getElementById("field-displayName")).toBeNull();
  });

  test("same-hash popstate moves the logical position even without hashchange", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick(); h.button("返回列表").click(); await tick();
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#agents/new", "#agents"]);
    h.history.go(-2); await tick(); expect(h.history.index).toBe(0);
    h.button("创建 Agent").click(); await tick(); expect(h.history.index).toBe(1);
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#agents/new"]);
    h.input("field-displayName", "Fake equal-hash draft"); h.history.back(); await tick(); h.button("继续编辑").click(); await tick(); expect(h.history.index).toBe(1);
  });

  test("session reset cancels a history question without replaying it into the next account", async () => {
    const h = await harness(); await h.login(); h.button("Fake Agent").click(); const list = h.location.hash;
    h.button("完整配置").click(); await tick(); h.input("field-displayName", "Fake old history draft");
    h.history.back(); await tick(); const oldDialog = h.document.body.querySelectorAll("dialog")[0];
    h.store.set("voxloom.console.logout-epoch", "fake-history-reset"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    expect(h.history.index).toBe(1); expect(h.history.entries[0]?.hash).toBe(list); expect(h.location.hash).toBe("#agents");
    expect(h.document.getElementById("field-displayName")).toBeNull();
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake next history draft");
    oldDialog.dispatch("close"); await tick(); expect(h.history.index).toBe(2); expect(h.byId("field-displayName").value).toBe("Fake next history draft");
  });

  test("failed Back save stays at the source and does not consume its previous list entry", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake invalid history draft");
    h.history.back(); await tick(); h.button("保存并离开").click(); await tick();
    expect(h.history.index).toBe(1); expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#agents/new"]);
    expect(h.byId("field-displayName").value).toBe("Fake invalid history draft");
    h.history.back(); await tick(); h.button("放弃并离开").click(); await tick(); expect(h.history.index).toBe(0);
  });

  test("a blocked browser Back during button Save-and-leave does not cancel that save transaction", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: (path, init) => path.endsWith("/agents") && init.method === "POST" ? pending.promise : undefined });
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake pending history save"); h.input("field-modelId", "fake-model", "change");
    h.button("返回列表").click(); await tick(); h.button("保存并离开").click(); await tick();
    h.history.back(); await tick(); expect(h.history.index).toBe(1);
    pending.resolve(Response.json(fakeAgent({ agentId: "agent_fake_created", displayName: "Fake pending history save", revision: 1 })));
    await tick(); expect(h.history.index).toBe(2); expect(h.location.hash).toBe("#agents");
    expect(h.document.getElementById("field-displayName")).toBeNull();
    expect(h.history.entries.map(entry => entry.hash)).toEqual(["#agents", "#agents/agent_fake_created/edit", "#agents"]);
  });

  test("session reset during queued pointer restoration cannot replay the old route", async () => {
    const h = await harness(); await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake queued restoration");
    let reset = false;
    h.window.addEventListener("popstate", () => {
      if (reset) return; reset = true;
      h.store.set("voxloom.console.logout-epoch", "fake-reset-during-go"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" });
    });
    h.history.back(); await tick();
    expect(h.history.index).toBe(0); expect(h.location.hash).toBe("#agents"); expect(h.document.body.querySelectorAll("dialog")).toHaveLength(0);
    expect(h.document.getElementById("field-displayName")).toBeNull();
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake new queued account");
    expect(h.history.index).toBe(1); expect(h.byId("field-displayName").value).toBe("Fake new queued account");
  });

  for (const leave of [false, true]) test(`save response before delayed restoration never rewrites the list entry (leave=${leave})`, async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: (path, init) => path.endsWith("/agents") && init.method === "POST" ? pending.promise : undefined });
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake delayed save"); h.input("field-modelId", "fake-model", "change");
    const listEntryBytes = JSON.stringify(h.history.entries[0]); const sourcePosition = h.history.entries[1]!.state.voxloomConsolePosition;
    if (leave) { h.button("返回列表").click(); await tick(); h.button("保存并离开").click(); }
    else h.button("保存配置").click();
    await tick(); h.history.pauseGo(); h.history.back(); h.history.flushGo(); await tick();
    expect(h.history.index).toBe(0); expect(h.history.pendingGoCount).toBe(1);
    pending.resolve(Response.json(fakeAgent({ agentId: "agent_fake_created", displayName: "Fake delayed save", revision: 1 })));
    await tick();
    expect(JSON.stringify(h.history.entries[0])).toBe(listEntryBytes);
    expect(h.history.index).toBe(0); expect(h.history.entries[1]!.hash).toBe("#agents/new");
    h.history.flushGo(); await tick();
    expect(JSON.stringify(h.history.entries[0])).toBe(listEntryBytes);
    expect(h.history.entries[1]).toEqual({ hash: "#agents/agent_fake_created/edit", state: { voxloomConsolePosition: sourcePosition } });
    expect(h.history.index).toBe(leave ? 2 : 1); expect(h.location.hash).toBe(leave ? "#agents" : "#agents/agent_fake_created/edit");
    expect(h.history.length).toBe(leave ? 3 : 2); expect(h.history.pendingGoCount).toBe(0);
  });

  test("reset while saved source URL waits for go cannot write into the next account's entry", async () => {
    const pending = deferred<Response>();
    const h = await harness({ transport: (path, init) => path.endsWith("/agents") && init.method === "POST" ? pending.promise : undefined });
    await h.login(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake stale URL save"); h.input("field-modelId", "fake-model", "change");
    h.button("保存配置").click(); await tick(); h.history.pauseGo(); h.history.back(); h.history.flushGo(); await tick();
    pending.resolve(Response.json(fakeAgent({ agentId: "agent_fake_obsolete", displayName: "Fake stale URL save", revision: 1 }))); await tick();
    h.store.set("voxloom.console.logout-epoch", "fake-reset-delayed-save"); h.window.dispatch("storage", { key: "voxloom.console.logout-epoch" }); await tick();
    await h.login("home"); const nextEntryBytes = JSON.stringify(h.history.entries[0]);
    h.history.flushGo(); await tick(); h.history.flushGo(); await tick();
    expect(JSON.stringify(h.history.entries[0])).toBe(nextEntryBytes); expect(h.history.index).toBe(0);
    expect(h.location.hash).toBe("#home"); expect(h.root.textContent).not.toContain("Fake stale URL save");
    expect(h.history.entries.some(entry => entry.hash.includes("agent_fake_obsolete"))).toBe(false);
    h.button("创建与配置 Agent").click(); await tick(); h.button("创建 Agent").click(); await tick(); h.input("field-displayName", "Fake next delayed editor");
    expect(h.byId("field-displayName").value).toBe("Fake next delayed editor");
  });

  test("first list failure reports unread data rather than claiming there are zero Agents", async () => {
    let failed = false;
    const h = await harness({ agents: [], transport: (path, init) => {
      if (path === "/api/admin/v1/agents" && init.method === "GET" && !failed) { failed = true; return Promise.resolve(Response.json({}, { status: 503 })); }
      return undefined;
    } });
    await h.login();
    expect(h.root.textContent).toContain("尚未读取"); expect(h.root.textContent).not.toContain("还没有 Agent"); expect(h.root.textContent).not.toContain("显示 0 / 0");
    h.button("重新加载").click(); await tick(); expect(h.root.textContent).toContain("还没有 Agent"); expect(h.root.textContent).toContain("显示 0 / 0");
  });

  test("every rendered agents-table sits inside a table-scroll wrapper", async () => {
    // ui/dom.ts owns tableScroll(); agents/view.ts and telemetry/view.ts still
    // hand-roll `el("div", "table-scroll")`. Whichever spelling is used, the
    // mounted DOM must keep the single invariant: no wide table escapes its
    // horizontal scroll wrapper.
    const quantity = { value: null, knownMinimum: null, coverage: "unavailable", overflow: false };
    const totals = {
      publicRunCount: 0, physicalStreamCount: 0,
      usage: { eventCount: 0, inputTokens: quantity, outputTokens: quantity, normalizedInputTokens: quantity, normalizedTotalTokens: quantity,
        reportedTotalTokens: quantity, cacheReadTokens: quantity, cacheWriteTokens: quantity, reasoningTokens: quantity,
        reportedCostMicrounits: { ...quantity, provenance: "reported", currency: null } },
      model: { providerAttemptCount: 0, startedFallbackCount: 0, missingUsageAttemptCount: 0, uncorrelatedUsageEventCount: 0, identityCoverage: "unavailable", countsCoverage: "unavailable" },
      summary: { coverage: "observed", eventCount: 0, scannedEventCount: 0, eventScanLimit: 1000, truncated: false, pendingRunCount: 0,
        unavailableRunCount: 0, partialRunCount: 0, gapRunCount: 0, unsupportedContractEventCount: 0, contractVersions: [], gapReasons: [],
        diagnosticsTruncated: false, delivery: "unavailable" },
    };
    const h = await harness({ transport: path => {
      if (!path.startsWith("/api/admin/v1/telemetry/overview?")) return undefined;
      const query = new URL(path, "https://console.invalid").searchParams;
      return Promise.resolve(Response.json({ schemaVersion: "voxloom.telemetry.v1", availability: "available",
        data: { ...totals, window: { from: Number(query.get("from")), to: Number(query.get("to")) },
          agents: [{ ...totals, agentId: null }], agentGroupLimit: 100, agentGroupsTruncated: false } }));
    } });
    await h.login();
    const tables = () => h.root.querySelectorAll("table")
      .filter((node: NodeStub) => String(node.className).split(/\s+/).includes("agents-table"));
    const assertWrapped = (label: string) => {
      const rendered = tables();
      expect(rendered.length, label + " renders at least one agents-table").toBeGreaterThan(0);
      for (const table of rendered) {
        expect(table.parentNode?.tagName, label + " wrapper element").toBe("DIV");
        expect(String(table.parentNode?.className ?? "").split(/\s+/), label + " wrapper class").toContain("table-scroll");
      }
    };
    expect(h.location.hash).toBe("#agents");
    assertWrapped("agents list");
    h.location.hash = "#telemetry"; await tick();
    expect(h.location.hash).toBe("#tasks/diagnostics");
    expect(h.calls.some(call => call.path.startsWith("/api/admin/v1/telemetry/overview?"))).toBe(true);
    assertWrapped("telemetry");
  });
});

test("a fragment credential arriving in an already-open console document is consumed, not routed away", async () => {
  const h = await harness({
    stored: { "voxloom.console.auth-mode": "signed_out", "voxloom.console.logout-epoch": "previous-logout" },
    transport: path => path.endsWith("/session") ? Promise.resolve(Response.json({ operator: true, user: null })) : undefined,
  });
  await tick();
  expect(h.root.textContent).toContain("进入控制台");
  // Same-document arrival: the console document is already live at this origin.
  h.location.hash = "#token=fake-operator-only-credential";
  await tick();
  expect(h.root.textContent).toContain("用户与授权");
  expect(h.location.hash).not.toContain("token=");
  expect(h.calls.some(call => call.path.endsWith("/session") && new Headers(call.init.headers).get("authorization") === "Bearer fake-operator-only-credential")).toBe(true);
  expect(h.store.get("voxloom.console.token")).toBe("fake-operator-only-credential");
  // The arrival appended a real entry, so it must carry its own position label.
  // Two entries sharing one label make the next Back press match `observed` and
  // do nothing at all.
  const positions = h.history.entries.map(entry => Object.values(entry.state as Record<string, number>)[0]);
  expect(positions).toHaveLength(2);
  expect(new Set(positions).size).toBe(2);
});

test("a fragment too short to be a credential is never consumed as one", async () => {
  const h = await harness({ stored: { "voxloom.console.auth-mode": "signed_out" } });
  await tick();
  expect(h.root.textContent).toContain("进入控制台");
  h.location.hash = "#token=short";
  await tick();
  // It stays a route, not a login: nothing is persisted and no bearer is sent.
  expect(h.root.textContent).toContain("进入控制台");
  expect(h.store.get("voxloom.console.token")).toBeUndefined();
  expect(h.calls.some(call => new Headers(call.init?.headers ?? {}).get("authorization") === "Bearer short")).toBe(false);
});

test("a history traversal that never fires an event recovers through the watchdog", async () => {
  const h = await harness();
  await h.login(); await tick();
  h.button("创建 Agent").click(); await tick();
  h.input("field-displayName", "草稿");
  expect(h.location.hash).toBe("#agents/new");
  // Hold every history.go so the restore traversal can never observe an event.
  h.history.pauseGo();
  h.location.hash = "#settings";
  await tick();
  await new Promise(resolve => setTimeout(resolve, 1700));
  expect(h.history.pendingGoCount).toBeGreaterThan(0);
  // The watchdog re-anchored instead of stranding: the editor is still live and
  // a new navigation asks the dirty question instead of dying silently.
  // Do not flush the held go(): the watchdog already re-anchored, and flushing
  // would queue a second held traversal. Recovery means the console answers.
  // The URL follows the route on screen rather than the destination the console
  // never rendered, and the draft survives the re-render.
  expect(h.location.hash).toBe("#agents/new");
  expect(h.byId("field-displayName").value).toBe("草稿");
  expect(h.root.textContent).toContain("浏览器历史未归位，本次返回已取消；请重试。");
  h.button("创建与配置 Agent").click(); await tick();
  expect(h.root.textContent).toContain("有未保存的更改");
  expect(h.location.hash).not.toBe("#agents");
  h.button("放弃并离开").click(); await tick();
  expect(h.location.hash).toBe("#agents");
  h.button("资源").click(); await tick();
  expect(h.location.hash).toBe("#resources/libraries");
  h.button("个人资源").click(); await tick(); h.button("推送机器人").click(); await tick();
  expect(h.location.hash).toBe("#personal/delivery-robots");
});

test("a navigation refused by an in-flight platform action says why instead of dying silently", async () => {
  const gate = deferred<Response>();
  const h = await harness({ transport: (path, init) => path.endsWith("/disable") && init.method === "POST" ? gate.promise : undefined });
  await h.login(); await tick();
  h.button("Fake Agent").click(); await tick();
  h.button("停用 Agent").click(); await tick();
  h.button("确认停用").click(); await tick();
  expect(h.calls.some(call => call.path.endsWith("/disable"))).toBe(true);
  h.button("资源").click(); await tick();
  expect(h.root.textContent).toContain("当前有操作正在进行，请等待完成后再切换。");
  expect(h.location.hash).toBe("#agents?selected=agent_fake_one");
  gate.resolve(Response.json(fakeAgent({ enabled: false, revision: 4 }))); await tick();
  // The action reported its own outcome, so the stale "please wait" copy is gone.
  expect(h.root.textContent).not.toContain("当前有操作正在进行，请等待完成后再切换。");
  expect(h.root.textContent).toContain("已保存启用状态。");
});

test("a traversal abandoned after its page was already left rebuilds a live page, not a husk", async () => {
  const h = await harness({ catalog: { ...fakeCatalog, providers: { p: { label: "Provider", base_url: "", api_format: "openai", credential_status: "available" } } } });
  await h.login(); await tick();
  h.location.hash = "#settings"; await tick();
  h.button("编辑供应商 p").click(); await tick();
  h.input("provider-label", "Edited provider");
  expect(h.location.hash).toBe("#resources/models");
  // Hold every history.go: the source restore is released by hand so the
  // traversal reaches the point where the page has been left and only the
  // destination move is still outstanding.
  h.history.pauseGo();
  h.location.hash = "#robots";
  await tick();
  h.history.flushGo(); await tick();
  h.button("放弃并离开").click(); await tick();
  expect(h.history.pendingGoCount).toBe(1);
  const readsBefore = h.calls.filter(call => call.path.endsWith("/models")).length;
  await new Promise(resolve => setTimeout(resolve, 1700));
  // The watchdog re-anchored and re-rendered: a disposed feature leaves its
  // section behind (dispose clears children, not the node), so without the
  // render the operator would be looking at an inert husk whose handlers no-op.
  expect(h.location.hash).toBe("#resources/models");
  expect(h.root.textContent).toContain("浏览器历史未归位，本次切换已取消；请重试。");
  expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === "settings")).toBe(true);
  expect(h.calls.filter(call => call.path.endsWith("/models")).length).toBeGreaterThan(readsBefore);
  // The discarded draft is gone and the rebuilt page answers again.
  expect(h.root.textContent).not.toContain("Edited provider");
  h.history.flushGo(); await tick();
});

test("a traversal refused by an in-flight platform action restores the cursor and says why", async () => {
  const gate = deferred<Response>();
  const h = await harness({ transport: (path, init) => path.endsWith("/disable") && init.method === "POST" ? gate.promise : undefined });
  await h.login(); await tick();
  h.location.hash = "#settings"; await tick();
  h.button("Agents").click(); await tick();
  h.button("Fake Agent").click(); await tick();
  h.button("停用 Agent").click(); await tick();
  h.button("确认停用").click(); await tick();
  expect(h.location.hash).toBe("#agents?selected=agent_fake_one");
  h.history.back(); await tick();
  // Back during a shell action must not render the destination, and must not
  // leave the browser's cursor there while the console still shows the list.
  expect(h.root.textContent).toContain("当前有操作正在进行，请等待完成后再返回。");
  expect(h.location.hash).toBe("#agents?selected=agent_fake_one");
  expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === "settings")).toBe(false);
  gate.resolve(Response.json(fakeAgent({ enabled: false, revision: 4 }))); await tick();
});

test("a fenced page refuses a traversal out loud and keeps URL and view on the same page", async () => {
  const robot = { robotId: "r1", displayName: "群", provider: "dingtalk_robot", securityMode: "sign", credentialGeneration: 1, credentialStatus: "ok", ratePerMinute: 5, sendsLastMinute: 0, blockedUntil: 0, health: "unknown", lastError: "", enabled: true, revision: 5, aliases: [], bindingCount: 0, createdAt: 1, updatedAt: 1 };
  const h = await harness({ transport: (path, init) => {
    // Only the robot write fails; login and every read stay on the fake server.
    if (init.method && init.method !== "GET" && path.includes("/robots")) return Promise.resolve(Response.json({ error: "server down" }, { status: 500 }));
    if (path.endsWith("/robots")) return Promise.resolve(Response.json([robot]));
    if (path.endsWith("/robots/r1")) return Promise.resolve(Response.json({ robot, bindings: [] }));
    if (path.endsWith("/robot-bindings")) return Promise.resolve(Response.json([]));
    return undefined;
  } });
  await h.login(); await tick();
  h.location.hash = "#robots"; await tick();
  expect(h.location.hash).toBe("#personal/delivery-robots");
  // A failed removal fences the page. The fence counts as dirty, so the
  // traversal restores the source cursor before asking and must also say why it
  // declined: a silent refusal reads as a dead Back button.
  h.button("移除机器人").click(); await tick();
  h.button("确认移除").click(); await tick();
  expect(h.root.textContent).toContain("操作未完成；未自动重发。");
  h.history.back(); await tick();
  expect(h.root.textContent).toContain("离开此页");
  h.button("留在此页核对").click(); await tick();
  expect(h.root.textContent).toContain("当前页面有未处理的操作或草稿，请先处理后再返回。");
  expect(h.location.hash).toBe("#personal/delivery-robots");
  expect(h.root.querySelectorAll("*").some((node: NodeStub) => node.getAttribute("data-feature") === "robots")).toBe(true);
  // Refusal copy belongs to the declined navigation. Once a route renders, the
  // old complaint must not sit on top of the new page.
  h.history.back(); await tick();
  h.button("离开此页").click(); await tick();
  expect(h.location.hash).toBe("#agents");
  expect(h.root.textContent).not.toContain("请先处理后再返回");
});
