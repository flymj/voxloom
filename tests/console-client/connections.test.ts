import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const modulePath = "./features/connections/index.ts";
const pzoneValidAddresses = ["https://plaza.example:8443", "https://plaza.example/@pzone", "http://127.0.0.1:8140"];
const pzoneInvalidAddresses = ["not a URL", "ftp://plaza.example", "https://@plaza.example", "https://user:private-token@plaza.example", "https://plaza.example?token=private-token", "https://plaza.example#private-token", "https://plaza.example?", "https://plaza.example#", "https://plaza.example/@pzone?", "https://plaza.example/@pzone#"];
const pzoneInvalidHandles = ["@scout", "SCOUT", "a", "contains space", "a".repeat(21)];
const channel = (provider = "dingtalk") => ({ connectionId: "c1", provider, displayName: "Connection", clientId: provider === "pzone" ? "https://gateway.example" : "app", robotCode: "bot", enabled: true, revision: 4, secretGeneration: 2, healthState: "ready", healthCheckedAt: 0, healthStale: false, defaultAgentId: null, streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" });
const agents = [{ agentId: "a1", displayName: "Local", kind: "local", enabled: true }, { agentId: "remote", displayName: "Remote", kind: "qca", enabled: true }, { agentId: "disabled", displayName: "Disabled", kind: "local", enabled: false }];
function connectionResponse(provider: string, path: string, options: any) {
  const { expectedRevision, clientSecret: _secret, ...patch } = options.body;
  return { ...channel(provider), ...patch, revision: (expectedRevision ?? 0) + 1, ...(path.endsWith("/disable") ? { enabled: false } : path.endsWith("/enable") ? { enabled: true } : {}) };
}
async function setup(provider = "dingtalk", write?: (path: string, options: any) => Promise<unknown>) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/connections/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness(modulePath, "createConnectionsPage", async (path, options) => options?.method ? (write ? write(path, options) : connectionResponse(provider, path, options)) : path === "/channels" ? [channel(provider)] : path === "/agents" ? agents : [{ connectionId: "c1", conversationId: "g1", displayName: "Group", conversationKind: "group" }]);
}
const writes = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(c => c.options?.method);
for (const provider of ["dingtalk", "feishu", "workbench", "pzone"]) {
  test(provider + " creation uses actual channel schema and never sends", async () => {
    const h = await setup(provider); expect(h.calls).toHaveLength(0); await h.page.refresh();
    h.button("接入连接").click(); await flush(); h.input("connection-provider", provider, "change");
    h.input("connection-displayName", "New");
    if (provider !== "workbench") { h.input("connection-clientId", provider === "pzone" ? "https://gateway.example" : "appid"); h.input("connection-clientSecret", "new-secret"); }
    if (["pzone", "dingtalk"].includes(provider)) h.input("connection-robotCode", "bot");
    h.button("保存连接").click(); await flush();
    if (provider === "workbench") { expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("单例"); }
    else { expect(writes(h)[0]?.path).toBe("/channels"); expect(writes(h)[0]?.options.body).toEqual({ provider, displayName: "New", clientId: provider === "pzone" ? "https://gateway.example" : "appid", clientSecret: "new-secret", ...(provider === "feishu" ? {} : { robotCode: "bot" }) }); }
    expect(writes(h).some(c => c.path.endsWith("smoke"))).toBe(false); h.dispose();
  });
  test(provider + " patch preserves hidden fields and empty secret", async () => {
    const h = await setup(provider); await h.page.refresh(); h.button("设置").click(); await flush();
    expect(h.byId("connection-clientSecret").value).toBe(""); h.input("connection-displayName", "Edited");
    h.button("保存连接").click(); await flush();
    expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, displayName: "Edited", clientId: channel(provider).clientId, ...(provider === "dingtalk" || provider === "pzone" ? { robotCode: "bot" } : {}), streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" });
    if (provider === "pzone") expect(h.document.body.textContent).not.toContain("问答卡片模板 ID"); h.dispose();
  });
}
test("legacy PZone create/edit DOM keeps provider labels, native URL input and write-only token", async () => {
  const h = await setup("pzone"); await h.page.refresh(); h.button("接入连接").click(); await flush(); h.input("connection-provider", "pzone", "change");
  for (const text of ["PZone 网关地址", "Bot Handle", "Bot Token", "默认 Agent", "无需卡片模板"]) expect(h.page.node.textContent).toContain(text);
  expect(h.byId("connection-clientId").type).toBe("url"); expect(h.byId("connection-clientId").value).toBe(""); expect(h.byId("connection-clientSecret").type).toBe("password"); expect(h.byId("connection-clientSecret").required).toBe(true);
  expect(h.document.body.querySelector("#connection-streamingCardTemplateId")).toBeNull(); expect(h.page.node.textContent).not.toContain("AppKey"); expect(h.page.node.textContent).not.toContain("Robot Code");
  h.button("设置").click(); await flush(); expect(h.byId("connection-clientId").value).toBe("https://gateway.example"); expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.byId("connection-clientSecret").required).toBe(false); expect(h.page.node.textContent).toContain("留空保持现有凭据"); h.dispose();
});
for (const [index, address] of pzoneInvalidAddresses.entries()) test(`legacy PZone malformed URL ${index} is rejected in the rendered form without a write`, async () => {
  const h = await setup("pzone"); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-clientId", address); h.input("connection-robotCode", "scout_2"); h.input("connection-clientSecret", "private-token"); h.button("保存连接").click(); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.page.isDirty()).toBe(true); expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.page.node.textContent).not.toContain("private-token"); h.dispose();
});
for (const [index, handle] of pzoneInvalidHandles.entries()) test(`legacy PZone malformed handle ${index} is rejected before any request`, async () => {
  const h = await setup("pzone"); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-clientId", "http://127.0.0.1:8140"); h.input("connection-robotCode", handle); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("Bot Handle"); h.dispose();
});
for (const address of pzoneValidAddresses) test(`legacy PZone valid URL remains accepted: ${address}`, async () => {
  const h = await setup("pzone"); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-clientId", address); h.input("connection-robotCode", "scout_2"); h.button("保存连接").click(); await flush();
  expect(writes(h)[0]?.options.body).toMatchObject({ clientId: address, robotCode: "scout_2", streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" }); expect(writes(h)[0]?.options.body).not.toHaveProperty("clientSecret"); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("legacy hostile PZone server draft stays literal DOM data and never prefills its secret", async () => {
  const hostile = '\"><script>alert(1)</script>';
  const h = await featureHarness(modulePath, "createConnectionsPage", async path => path === "/channels" ? [{ ...channel("pzone"), clientId: hostile, displayName: hostile, clientSecret: "must-not-prefill" }] : []);
  await h.page.refresh(); h.button("设置").click(); await flush(); expect(h.byId("connection-clientId").value).toBe(hostile); expect(h.byId("connection-displayName").value).toBe(hostile); expect(h.document.body.querySelector("script")).toBeNull(); expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.page.node.textContent).not.toContain("must-not-prefill"); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("legacy presentation edits preserve hidden PZone values while replacing only an entered token", async () => {
  const h = await setup("pzone"); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "Renamed"); h.input("connection-clientSecret", "new-test-token"); h.button("保存连接").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, displayName: "Renamed", clientId: "https://gateway.example", robotCode: "bot", clientSecret: "new-test-token", streamingCardTemplateId: "qa", codingCardTemplateId: "code", streamingCardContentKey: "body", reactionEmoji: "processing" }); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("default Agent is separate, facade-only; enable/disable use CAS", async () => {
  const h = await setup(); await h.page.refresh(); h.button("默认 Agent").click(); await flush();
  expect(h.byId("connection-defaultAgentId").options.map(o => o.value)).toEqual(["", "a1"]);
  h.input("connection-defaultAgentId", "a1", "change"); h.button("保存默认 Agent").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, defaultAgentId: "a1" });
  h.button("停用").click(); await flush(); expect(writes(h)[1]).toEqual({ path: "/channels/c1/disable", options: { method: "POST", body: { expectedRevision: 4 } } }); h.dispose();
});
test("Feishu smoke requires exclusive target, consent, and handles uncertainty", async () => {
  const h = await setup("feishu", async () => { throw Error("https://secret.example?token=private"); }); await h.page.refresh();
  h.button("发送测试").click(); await flush(); expect(h.page.node.textContent).toContain("Open ID");
  h.input("connection-conversationId", "g1", "change"); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("connection-conversationId", "", "change"); h.button("授权发送测试").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ conversationId: null, userId: "ou_user", expectedRevision: 4, expectedSecretGeneration: 2 });
  expect(h.page.node.textContent).toContain("可能已经送达"); expect(h.page.node.textContent).not.toContain("secret.example"); h.dispose();
});
test("dirty navigation, provider switch, disposal and detached controls are safe", async () => {
  const h = await setup(); await h.page.refresh(); const old = h.button("停用"); h.button("接入连接").click(); await flush();
  h.input("connection-clientSecret", "private"); h.input("connection-provider", "feishu", "change"); expect(h.byId("connection-clientSecret").value).toBe("");
  h.input("connection-displayName", "Draft"); const leaving = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  h.dispose(); old.click(); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.byId("connection-clientSecret").value).toBe("");
});
test("late reads cannot publish after account change", async () => {
  const wait = deferred<unknown>(); const h = await featureHarness(modulePath, "createConnectionsPage", () => wait.promise);
  const refresh = h.page.refresh(); h.dispose(); wait.resolve([channel()]); await refresh; expect(h.page.node.textContent).not.toContain("Connection");
});
test("readonly session cannot mutate", async () => {
  const h = await setup(); h.context.session = { status: "ready", operator: false, user: null }; await h.page.refresh();
  const actions = h.page.node.querySelectorAll("button").filter((b: any) => ["设置", "接入连接", "停用", "发送测试"].includes(b.textContent));
  expect(actions.every((b: any) => b.disabled)).toBe(true); h.dispose();
});
test("row selection prompts dirty three-way navigation instead of becoming inert", async () => {
  const h = await setup(); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "Draft");
  h.button("默认 Agent").click(); await flush(); h.button("继续编辑").click(); await flush(); expect(h.byId("connection-displayName").value).toBe("Draft");
  h.button("默认 Agent").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.byId("connection-defaultAgentId").value).toBe(""); h.dispose();
});
test("save-and-switch uses the refreshed channel revision for the next action", async () => {
  let revision = 4;
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => options?.method ? { ...connectionResponse("dingtalk", path, options), revision: ++revision } : path === "/channels" ? [{ ...channel(), revision }] : path === "/agents" ? agents : []);
  await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "Draft"); h.button("默认 Agent").click(); await flush(); h.button("保存并离开").click(); await flush(); h.input("connection-defaultAgentId", "a1", "change"); h.button("保存默认 Agent").click(); await flush(); expect(writes(h)[1]?.options.body.expectedRevision).toBe(5); h.dispose();
});
test("workbench singleton creation, enable and DingTalk group smoke cover remaining actions", async () => {
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => options?.method ? connectionResponse("dingtalk", path, options) : path === "/channels" ? [{ ...channel(), enabled: false }] : path === "/agents" ? agents : [{ connectionId: "c1", conversationId: "g1", displayName: "Group", conversationKind: "group" }]);
  await h.page.refresh(); h.button("启用").click(); await flush(); expect(writes(h)[0]?.path).toBe("/channels/c1/enable");
  h.button("接入连接").click(); await flush(); h.input("connection-provider", "workbench", "change"); h.input("connection-displayName", "Workbench"); h.button("保存连接").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ provider: "workbench", displayName: "Workbench" });
  h.button("发送测试").click(); await flush(); h.input("connection-conversationId", "g1", "change"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[2]?.options.body).toEqual({ conversationId: "g1", userId: null, expectedRevision: 4, expectedSecretGeneration: 2 }); h.dispose();
});
test("successful smoke exposes the provider receipt without automatically sending again", async () => {
  const h = await setup("feishu", async () => ({ ok: true, via: "card", providerMessageId: "provider-message-id", target: { kind: "direct", userId: "ou_user" }, message: { text: "fixed smoke" } }));
  await h.page.refresh(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(h.page.node.textContent).toContain("provider-message-id"); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("smoke confirmation cannot authorize a now-readonly session", async () => {
  const h = await setup(); await h.page.refresh(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "user"); h.button("授权发送测试").click(); await flush();
  h.context.session = { status: "ready", operator: false, user: null }; h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("401 or 409 preserves dirty draft and cannot replay through reread or reselect", async () => {
  for (const status of [401, 409]) {
    const h = await setup("pzone", async () => { throw { status }; }); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "draft"); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush();
    expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.page.isDirty()).toBe(true); await h.page.refresh(); h.button("设置").click(); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.byId("connection-displayName").value).toBe("draft"); h.dispose();
  }
});
test("pre-conflict inflight read does not unlock acceptance", async () => {
  const wait = deferred<unknown>(); let read = 0;
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => { if (options?.method) throw { status: 409 }; return path === "/channels" ? ++read === 2 ? wait.promise : [channel()] : []; });
  await h.page.refresh(); const refresh = h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "Draft"); h.button("保存连接").click(); await flush(); wait.resolve([channel()]); await refresh; h.button("接受最新状态").click(); await flush(); expect(h.document.body.textContent).not.toContain("放弃草稿并接受"); h.dispose();
});
test("smoke leaves via stay/discard only, never navigation-triggered sending", async () => {
  const h = await setup(); await h.page.refresh(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "user");
  const leaving = h.page.beforeLeave(); await flush(); expect(h.document.body.textContent).not.toContain("保存并离开"); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  h.button("设置").click(); await flush(); expect(h.document.body.textContent).not.toContain("保存并离开"); h.button("放弃并离开").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.byId("connection-displayName").value).toBe("Connection"); h.dispose();
});
test("every smoke confirmation acknowledges duplicate risk after remount", async () => {
  for (let mount = 0; mount < 2; mount++) {
    const h = await setup("dingtalk", async () => { throw Error("network"); }); await h.page.refresh(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "user"); h.button("授权发送测试").click(); await flush();
    expect(h.document.body.textContent).toContain("之前结果未知"); expect(h.document.body.textContent).toContain("重复发送风险"); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
  }
});
test("smoke409 is known not sent and requires reread plus fresh confirmation", async () => {
  const h = await setup("feishu", async () => { throw { status: 409 }; }); await h.page.refresh(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(writes(h)[0]?.options.body).toMatchObject({ expectedRevision: 4, expectedSecretGeneration: 2 }); expect(h.page.node.textContent).toContain("本次未发送"); expect(h.page.node.textContent).not.toContain("可能已经送达");
  h.button("授权发送测试").click(); await flush(); expect(writes(h)).toHaveLength(1); await h.page.refresh(); h.button("接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "ou_user"); h.button("授权发送测试").click(); await flush(); expect(writes(h)).toHaveLength(1); h.button("取消").click(); h.dispose();
});
test("connections expose discovered conversations read-only with kind, binding and last seen", async () => {
  const h = await featureHarness(modulePath, "createConnectionsPage", async path => path === "/channels" ? [channel()] : path === "/installations" ? [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", state: "active" }] : path === "/conversations/discovered" ? [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Bound group", conversationKind: "group", lastSeenAt: 123 }, { provider: "feishu", connectionId: "c2", conversationId: "u1", displayName: "Unbound direct", conversationKind: "direct", lastSeenAt: 456 }, { provider: "chat", connectionId: "chat", conversationId: "chat", displayName: "Excluded chat", conversationKind: "direct", lastSeenAt: 789 }] : []);
  h.context.session = { status: "ready", operator: false, user: null }; await h.page.refresh(); const text = h.page.node.textContent;
  for (const value of ["已发现会话", "Bound group", "Unbound direct", "群聊", "单聊", "已绑定", "待绑定", "最近发现", new Date(123).toLocaleString("zh-CN", { hour12: false }), new Date(456).toLocaleString("zh-CN", { hour12: false })]) expect(text).toContain(value);
  expect(text).not.toContain("123"); expect(text).not.toContain("456"); expect(text).not.toContain("Excluded chat"); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("post-save delayed GET retains transition ownership through save-and-switch", async () => {
  const wait = deferred<unknown>(); let reads = 0;
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => options?.method ? connectionResponse("dingtalk", path, options) : path === "/channels" ? ++reads === 2 ? wait.promise : [channel()] : path === "/agents" ? agents : []);
  await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "Saved"); h.button("默认 Agent").click(); await flush(); h.button("保存并离开").click(); await flush();
  expect(h.page.isBusy()).toBe(true); h.button("接入连接").click(); await flush(); expect(h.document.body.querySelector("#connection-provider")).toBeNull();
  wait.resolve([{ ...channel(), revision: 5, displayName: "Saved" }]); await flush(); expect(h.page.isBusy()).toBe(false); expect(h.byId("connection-defaultAgentId").value).toBe(""); h.input("connection-defaultAgentId", "a1", "change"); expect(h.page.isDirty()).toBe(true); h.dispose();
});
for (const result of [{}, { ...channel(), revision: 5, connectionId: "wrong" }, { ...channel(), revision: Number.MAX_SAFE_INTEGER + 1 }, { ...channel(), revision: 4 }, { ...channel(), revision: 5, enabled: undefined }]) test("invalid successful channel response retains draft and requires reconciliation " + JSON.stringify(result), async () => {
  const h = await setup("dingtalk", async () => Object.keys(result).length ? { ...result, displayName: "Draft" } : result); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "Draft"); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush();
  expect(h.page.isDirty()).toBe(true); expect(h.byId("connection-displayName").value).toBe("Draft"); expect(h.byId("connection-clientSecret").value).toBe(""); h.button("保存连接").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("default-agent response must confirm the requested binding, not just any channel", async () => {
  const h = await setup("dingtalk", async () => ({ ...channel(), revision: 5 })); await h.page.refresh(); h.button("默认 Agent").click(); await flush(); h.input("connection-defaultAgentId", "a1", "change"); h.button("保存默认 Agent").click(); await flush(); expect(h.page.isDirty()).toBe(true); expect(h.byId("connection-defaultAgentId").value).toBe("a1"); h.dispose();
});
test("save before smoke resolves the newly displayed revision before authorization", async () => {
  let item = channel();
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => {
    if (!options?.method) return path === "/channels" ? [item] : [];
    if (path.endsWith("/smoke")) return { ok: true, via: "card", providerMessageId: "receipt" };
    item = { ...item, ...options.body, revision: item.revision + 1 }; return item;
  });
  await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-displayName", "New name"); h.button("发送测试").click(); await flush(); h.button("保存并离开").click(); await flush(); h.input("connection-userId", "user"); h.button("授权发送测试").click(); await flush(); expect(h.document.body.textContent).toContain("修订 5"); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[1]?.options.body.expectedRevision).toBe(5); h.dispose();
});
test("service-contract fixture rejects stale smoke CAS before its injected transport", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { AdminService } = await import("../../src/admin/admin-service.ts"), { Registry } = await import("../../src/storage/registry.ts"), { CredentialStore } = await import("../../src/secrets/credential-store.ts"), { WorkspaceManager } = await import("../../src/workspaces/workspace-manager.ts"), { resolvePaths } = await import("../../src/config/paths.ts");
  const root = mkdtempSync(join(tmpdir(), "vox-connections-contract-")), paths = resolvePaths(root), registry = Registry.open(paths.registryDb), workspaces = new WorkspaceManager(paths.workspacesDir);
  let deliveries = 0;
  const admin = new AdminService({ registry, workspaces, credentials: CredentialStore.open(paths.credentialsFile), dingTalkSmoke: async input => { deliveries++; return { ok: true, via: "card", providerMessageId: "fixture-delivery", target: input.target, message: { text: "fixture", format: "text" } }; } });
  let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
  try {
    for (const address of pzoneInvalidAddresses) {
      const before = admin.listChannels().length;
      let error: unknown;
      try { admin.createChannel({ provider: "pzone", displayName: "Rejected fixture", clientId: address, robotCode: "scout_2", clientSecret: "private-token" }); } catch (failure) { error = failure; }
      expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain("private-token"); expect(admin.listChannels()).toHaveLength(before);
    }
    for (const [index, address] of pzoneValidAddresses.entries()) {
      const fixture = admin.createChannel({ provider: "pzone", displayName: "PZone fixture " + index, clientId: address, robotCode: "scout_" + index, clientSecret: "not-a-real-token" });
      expect(fixture.clientId).toBe(address); expect(fixture).not.toHaveProperty("clientSecret");
    }
    const connection = admin.createChannel({ provider: "dingtalk", displayName: "Fixture", clientId: "fixture-app", robotCode: "fixture-bot", clientSecret: "not-a-real-secret" });
    const { parseConnectionMutation } = await import("../../src/admin/console/client/features/connections/model.ts");
    expect(parseConnectionMutation(connection, { provider: "dingtalk", fields: { displayName: "Fixture" } }).connectionId).toBe(connection.connectionId);
    h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => {
      if (!options?.method) return path === "/channels" ? admin.listChannels() : [];
      expect(options.body.expectedRevision).toBeNumber(); expect(options.body.expectedSecretGeneration).toBeNumber();
      try { return await admin.smokeTestChannel({ ...options.body, connectionId: connection.connectionId }); } catch (error) { if (error instanceof Error && error.message.includes("revision conflict")) throw { status: 409 }; throw error; }
    });
    await h.page.refresh(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "fixture-user"); h.button("授权发送测试").click(); await flush();
    const updated = admin.configureChannel({ connectionId: connection.connectionId, expectedRevision: connection.revision, displayName: "Changed", streamingCardTemplateId: null, codingCardTemplateId: null, streamingCardContentKey: "content", reactionEmoji: null });
    h.button("确认真实发送并接受重复风险").click(); await flush(); expect(deliveries).toBe(0); expect(h.page.node.textContent).toContain("本次未发送");
    await h.page.refresh(); h.button("接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush(); h.button("发送测试").click(); await flush(); h.input("connection-userId", "fixture-user"); h.button("授权发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
    expect(deliveries).toBe(1); expect(writes(h)[1]?.options.body).toMatchObject({ expectedRevision: updated.revision, expectedSecretGeneration: updated.secretGeneration });
    expect(parseConnectionMutation(updated, { provider: "dingtalk", connectionId: connection.connectionId, revision: connection.revision, fields: { displayName: "Changed" } }).revision).toBe(updated.revision);
    const agent = admin.createAgent({ displayName: "Fixture Agent", modelId: "fixture:model" });
    const assigned = admin.setChannelDefaultAgent({ connectionId: connection.connectionId, expectedRevision: updated.revision, defaultAgentId: agent.agentId });
    expect(parseConnectionMutation(assigned, { provider: "dingtalk", connectionId: connection.connectionId, revision: updated.revision, fields: { defaultAgentId: agent.agentId } }).defaultAgentId).toBe(agent.agentId);
  } finally { h?.dispose(); workspaces.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
});
test("stale write completion clears secrets without publishing", async () => {
  const wait = deferred<unknown>(); const h = await setup("dingtalk", () => wait.promise); await h.page.refresh(); h.button("设置").click(); await flush(); h.input("connection-clientSecret", "private"); h.button("保存连接").click(); await flush(); h.dispose(); wait.resolve(channel()); await flush(); expect(h.byId("connection-clientSecret").value).toBe(""); expect(h.notices).toHaveLength(0); expect(h.calls.filter(c => c.path === "/channels")).toHaveLength(1);
});

test("connection list does not repeat the page heading inside the feature", async () => {
  const h = await setup("dingtalk"); await h.page.refresh();
  // The shell owns the page H1; the feature must not add a second "连接"
  // heading of its own above the list.
  const sectionHeadings = [...h.page.node.querySelectorAll("h2,h3")].map(node => (node.textContent ?? "").trim());
  expect(sectionHeadings.filter(text => text === "连接")).toHaveLength(0);
  expect(sectionHeadings).toContain("已发现会话");
  h.dispose();
});

test("feishu identity line does not print the same identifier twice", async () => {
  const duplicated = { ...channel("feishu"), clientId: "cli_aab988e240b89cbd", robotCode: "cli_aab988e240b89cbd" };
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => options?.method
    ? connectionResponse("feishu", path, options)
    : path === "/channels" ? [duplicated] : path === "/agents" ? agents : []);
  await h.page.refresh();
  expect(h.page.node.textContent).not.toContain("cli_aab988e240b89cbd · cli_aab988e240b89cbd");
  expect(h.page.node.textContent).toContain("cli_aab988e240b89cbd");
  h.dispose();
});

test("discovered conversation recency is human readable, not raw epoch millis", async () => {
  const seenAt = 1790658900000;
  const h = await featureHarness(modulePath, "createConnectionsPage", async (path, options) => options?.method
    ? connectionResponse("dingtalk", path, options)
    : path === "/channels" ? [channel("dingtalk")] : path === "/agents" ? agents : [{ connectionId: "c1", conversationId: "g1", displayName: "Group", conversationKind: "group", lastSeenAt: seenAt }]);
  await h.page.refresh();
  const text = h.page.node.textContent ?? "";
  expect(text).not.toContain(String(seenAt));
  expect(text).toMatch(/\d{4}[\/-]\d{1,2}[\/-]\d{1,2}/);
  h.dispose();
});
