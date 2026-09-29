import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const modulePath = "./features/robots/index.ts";
const robot = { robotId: "r1", provider: "dingtalk_robot", createdAt: 0, updatedAt: 0, lastError: "", sendsLastMinute: 0, displayName: "Local label", aliases: ["Alias"], enabled: true, revision: 5, securityMode: "sign", credentialStatus: "ok", credentialGeneration: 2, ratePerMinute: 15, health: "unknown", blockedUntil: 0, bindingCount: 1 };
const binding = { bindingId: "b1", createdAt: 0, updatedAt: 0, robotId: "r1", agentId: "a1", enabled: true, revision: 6, confirmMode: "always", requesterHourlyQuota: 8, dailyCap: 70 };
function robotResponse(path: string, options: any) {
  const { expectedRevision, accessToken: _token, secret: _secret, keyword: _keyword, ...patch } = options.body;
  if (path === "/robot-bindings") return { binding: { ...binding, ...patch, revision: 1 }, impact: { agentId: patch.agentId, conversationCount: 3, autoBindingChannels: ["Future channel"], message: "All members" } };
  if (path.startsWith("/robot-bindings/")) return { ...binding, ...patch, revision: expectedRevision + (path.endsWith("/unbind") ? 0 : 1) };
  if (path.endsWith("/remove")) return { robotId: "r1", removed: true };
  return { ...robot, ...patch, revision: (expectedRevision ?? 0) + 1, credentialGeneration: path.endsWith("/rotate") ? 3 : 2 };
}
async function setup(write?: (path: string, options: any) => Promise<unknown>) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/robots/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) return write ? write(path, options) : robotResponse(path, options);
    if (path === "/robots") return [robot]; if (path === "/robots/r1") return { robot, bindings: [binding] };
    if (path === "/robot-bindings") return [binding];
    if (path === "/agents") return [{ agentId: "a1", kind: "local", enabled: true, displayName: "Agent" }, { agentId: "a2", kind: "local", enabled: true, displayName: "Other" }];
    if (path.startsWith("/robot-bindings/impact?agentId=")) return { agentId: path.split("=")[1], conversationCount: 3, autoBindingChannels: ["Future channel"], message: "All members" };
    throw Error("unexpected route " + path);
  });
}
const writes = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(c => c.options?.method);
for (const mode of ["sign", "keyword"]) test(mode + " creates write-only credentials without test sends", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); h.button("添加群机器人").click(); await flush();
  h.input("robot-securityMode", mode, "change"); h.input("robot-displayName", "New robot"); h.input("robot-accessToken", "webhook-token"); h.input("robot-" + (mode === "sign" ? "secret" : "keyword"), "key"); h.button("保存机器人").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ displayName: "New robot", aliases: [], ratePerMinute: 15, securityMode: mode, accessToken: "webhook-token", [mode === "sign" ? "secret" : "keyword"]: "key" }); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("edit, rotate, enable and remove use actual routes and complete credentials", async () => {
  const h = await setup(); await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); expect(h.calls.some(c => c.path === "/robots/r1")).toBe(true);
  h.input("robot-displayName", "Edited"); h.input("robot-ratePerMinute", "12"); h.button("保存机器人").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 5, displayName: "Edited", aliases: ["Alias"], ratePerMinute: 12 });
  h.button("轮换凭据").click(); await flush(); h.button("保存凭据").click(); await flush(); expect(writes(h)).toHaveLength(1);
  h.input("robot-accessToken", "new-token"); h.input("robot-secret", "new-key"); h.button("保存凭据").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 5, securityMode: "sign", accessToken: "new-token", secret: "new-key" });
  h.button("停用机器人").click(); await flush(); h.button("确认停用").click(); await flush(); expect(writes(h)[2]?.options.body).toEqual({ expectedRevision: 5, enabled: false });
  h.button("移除机器人").click(); await flush(); expect(h.document.body.textContent).toContain("绑定"); h.button("确认移除").click(); await flush(); expect(writes(h)[3]?.path).toBe("/robots/r1/remove"); h.dispose();
});
test("binding policy reads complete Agent impact and always means every request confirmation", async () => {
  const h = await setup(); await h.page.refresh(); h.button("修改策略").click(); await flush();
  expect(h.byId("robot-binding-confirmMode").value).toBe("always"); expect(h.page.node.textContent).toContain("每次二次确认");
  h.input("robot-binding-dailyCap", "80"); h.button("保存推送策略").click(); await flush(); expect(writes(h)).toHaveLength(0);
  expect(h.calls.some(c => c.path === "/robot-bindings/impact?agentId=a1")).toBe(true); expect(h.document.body.textContent).toContain("Future channel");
  h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 6, confirmMode: "always", requesterHourlyQuota: 8, dailyCap: 80 });
  h.button("停用绑定").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 6, enabled: false });
  h.button("解绑推送目标").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[2]?.path).toBe("/robot-bindings/b1/unbind"); h.dispose();
});
test("new binding explicit selections and quotas", async () => {
  const h = await setup(); await h.page.refresh(); h.button("添加推送目标").click(); await flush();
  h.input("robot-binding-agentId", "a2", "change"); h.input("robot-binding-robotId", "r1", "change"); h.button("保存推送策略").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush();
  expect(writes(h)[0]?.options.body).toEqual({ agentId: "a2", robotId: "r1", confirmMode: "always", requesterHourlyQuota: 10, dailyCap: 100 }); h.dispose();
});
for (const action of ["test", "remove", "binding-create", "binding-edit", "binding-toggle", "binding-unbind"] as const) {
  for (const identity of ["account-change", "signed-out"] as const) test(`cutover confirmation ${action} after ${identity} performs zero writes`, async () => {
    const h = await setup();
    try {
      await h.page.refresh();
      if (action === "test") h.button("发送测试").click();
      else if (action === "remove") h.button("移除机器人").click();
      else if (action === "binding-toggle") h.button("停用绑定").click();
      else if (action === "binding-unbind") h.button("解绑推送目标").click();
      else {
        h.button(action === "binding-create" ? "添加推送目标" : "修改策略").click(); await flush();
        if (action === "binding-create") { h.input("robot-binding-agentId", "a2", "change"); h.input("robot-binding-robotId", "r1", "change"); }
        h.input("robot-binding-dailyCap", "80"); h.button("保存推送策略").click();
      }
      await flush();
      const confirm = h.button(action === "test" ? "确认真实发送并接受重复风险" : action === "remove" ? "确认移除" : "确认 Agent 全部会话影响");
      expect(writes(h)).toHaveLength(0); const before = h.calls.length;
      if (identity === "account-change") {
        h.context.session = { status: "ready", operator: false, busy: false, user: { userId: "different-account", username: "different", enabled: true } };
        h.context.isCurrent = () => false;
      } else h.context.session = { status: "signed_out", operator: false, busy: false, user: null };
      // Leave the dialog connected: exercise the controller's post-confirmation
      // identity guard rather than relying on the host to dismiss the dialog.
      confirm.click(); await flush();
      expect(h.calls).toHaveLength(before); expect(writes(h)).toHaveLength(0); expect(h.notices).toEqual([]);
    } finally { h.dispose(); }
  });
}
test("cutover in-flight robot test double-click and queued click produce one POST", async () => {
  const wait = deferred<unknown>(), h = await setup(() => wait.promise);
  try {
    await h.page.refresh(); const send = h.button("发送测试"); send.click(); send.click(); await flush();
    expect(h.document.body.querySelectorAll("dialog")).toHaveLength(1); expect(writes(h)).toHaveLength(0);
    const confirm = h.button("确认真实发送并接受重复风险"); confirm.click(); confirm.click(); await flush(); expect(h.page.isBusy()).toBe(true);
    send.click(); send.click(); send.dispatch("click"); await flush();
    expect(writes(h)).toEqual([{ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } }]);
    wait.resolve({ robotId: "r1", outcome: "delivered", message: "delivered", robot }); await flush();
    expect(h.page.isBusy()).toBe(false); expect(writes(h)).toHaveLength(1);
  } finally { wait.resolve({ outcome: "outcome_unknown" }); h.dispose(); }
});
for (const rejected of ["qca", "unsaved"] as const) test(`cutover ${rejected} Agent cannot form a robot binding`, async () => {
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) return robotResponse(path, options);
    if (path === "/robots") return [robot]; if (path === "/robot-bindings") return [];
    if (path === "/agents") return [{ agentId: "a1", kind: "local", enabled: true, displayName: "Saved local" }, { agentId: "qca", kind: "qca", enabled: true, displayName: "Remote" }, { agentId: "disabled", kind: "local", enabled: false, displayName: "Disabled" }];
    if (path === "/robot-bindings/impact?agentId=a1") return { agentId: "a1", conversationCount: 1, autoBindingChannels: [], message: "All members" };
    throw Error("Unexpected request " + path);
  });
  try {
    await h.page.refresh(); h.button("添加推送目标").click(); await flush();
    expect(h.byId("robot-binding-agentId").options.map(option => option.value)).toEqual(["", "a1"]);
    expect(h.byId("robot-binding-agentId").value).toBe(""); const before = h.calls.length;
    // Unsaved Agent definitions have no persisted ID in /agents. A blank or
    // fabricated draft ID must not become a binding even through a queued event.
    if (rejected === "unsaved") { h.button("保存推送策略").click(); await flush(); expect(h.calls).toHaveLength(before); }
    h.input("robot-binding-agentId", rejected === "qca" ? "qca" : "unsaved-draft", "change"); h.input("robot-binding-robotId", "r1", "change"); h.button("保存推送策略").click(); await flush();
    expect(h.calls).toHaveLength(before); expect(writes(h)).toHaveLength(0); expect(h.document.body.querySelector("dialog")).toBeNull();
    // The same controller still accepts an explicitly chosen persisted local Agent.
    h.input("robot-binding-agentId", "a1", "change"); h.input("robot-binding-robotId", "r1", "change"); h.button("保存推送策略").click(); await flush();
    expect(writes(h)).toHaveLength(0); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body.agentId).toBe("a1");
  } finally { h.dispose(); }
});
test("test freezes robot target, unknown never success; retries need duplicate-risk consent", async () => {
  const h = await setup(async () => ({ outcome: "unknown", message: "https://bad?access_token=secret" })); await h.page.refresh();
  h.button("发送测试").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).toContain("本地名称不是可信群名"); expect(h.document.body.textContent).toContain("r1");
  h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[0]).toEqual({ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } });
  expect(h.page.node.textContent).toContain("可能已经送达"); expect(h.page.node.textContent).not.toContain("access_token");
  h.button("发送测试").click(); await flush(); expect(h.document.body.textContent).toContain("重复发送风险"); expect(writes(h)).toHaveLength(1); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
});
test("test receipt updates returned robot health and shared rate usage", async () => {
  const h = await setup(async () => ({ outcome: "delivered", robot: { ...robot, health: "ready", sendsLastMinute: 2 } })); await h.page.refresh(); h.button("发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(h.page.node.textContent).toContain("健康 ready"); expect(h.page.node.textContent).toContain("最近一分钟 2 条"); h.dispose();
});
for (const [outcome, reason] of [["delivered", "已送达"], ["transient", "暂时失败"], ["throttled", "钉钉限流"], ["rate_limited", "每分钟限额"], ["blocked", "仍在冷却"], ["robot_rejected", "机器人被拒绝"], ["message_rejected", "消息被拒绝"], ["outcome_unknown", "可能已经送达"]] as const) test(`legacy robot outcome matrix: ${outcome}`, async () => {
  const h = await setup(async () => ({ robotId: robot.robotId, outcome, message: "<b>detail</b> access_token=private-token", robot: { ...robot, lastError: "access_token=private-token" } })); await h.page.refresh();
  h.button("发送测试").click(); await flush(); h.button("取消").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.button("发送测试").click(); await flush(); expect(h.document.body.textContent).toContain("重复发送风险"); h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } }]);
  const text = h.page.node.textContent; expect(text).toContain(reason); expect(text.includes("测试消息已送达")).toBe(outcome === "delivered"); if (outcome !== "delivered" && outcome !== "outcome_unknown") expect(text).toContain("未送达");
  expect(text).not.toContain("<b>detail</b>"); expect(text).not.toContain("private-token"); expect(h.document.body.querySelector("b")).toBeNull(); if (outcome === "outcome_unknown") expect(text).toContain("不会自动重试"); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("legacy robot list failure is recoverable, distinct from empty success and not a global disconnect", async () => {
  let fail = true;
  const h = await featureHarness(modulePath, "createRobotsPage", async path => { if (path === "/robots" && fail) throw { status: 503, message: "private failure" }; return []; });
  await h.page.refresh(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("还没有群机器人"); expect(h.page.node.textContent).not.toContain("private failure"); expect(h.context.session.status).toBe("ready");
  fail = false; h.button("重新读取").click(); await flush(); expect(h.page.node.textContent).not.toContain("读取失败"); expect(h.page.node.textContent).toContain("还没有群机器人"); h.button("添加群机器人").click(); await flush(); h.input("robot-displayName", "Unsubmitted intent"); expect(h.page.isDirty()).toBe(true); expect(writes(h)).toHaveLength(0); h.dispose();
});
test("legacy robot saved-but-list-failed retry preserves confirmed metadata without another mutation", async () => {
  let fail = false, saved = robot;
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) { const { expectedRevision, ...patch } = options.body; saved = { ...robot, ...patch, revision: expectedRevision + 1 }; fail = true; return saved; }
    if (path === "/robots") { if (fail) throw { status: 503 }; return [saved]; }
    if (path === "/robots/r1") return { robot: saved, bindings: [] }; return [];
  });
  await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); h.input("robot-displayName", "Confirmed intent"); h.button("保存机器人").click(); await flush(); expect(h.page.node.textContent).toContain("已保存"); expect(h.page.node.textContent).toContain("重新读取未完成"); expect(h.byId("robot-displayName").value).toBe("Confirmed intent");
  h.button("保存机器人").click(); await flush(); expect(writes(h)).toHaveLength(1); fail = false; h.button("重新读取").click(); await flush(); h.button("接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush(); h.button("编辑名称 / 速率").click(); await flush(); expect(h.byId("robot-displayName").value).toBe("Confirmed intent"); expect(writes(h)).toHaveLength(1); expect(h.calls.some(call => call.path.endsWith("/test"))).toBe(false); h.dispose();
});
for (const kind of ["new", "edit"] as const) for (const failure of ["http503", "wrong-agent", "missing-fields"] as const) test(`legacy impact retry preserves ${kind} intent after ${failure} without auto-send`, async () => {
  let fail = true, impactReads = 0;
  const agentId = kind === "new" ? "a2" : "a1";
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) return robotResponse(path, options);
    if (path.startsWith("/robot-bindings/impact?")) {
      impactReads++; if (fail) { if (failure === "http503") throw { status: 503, message: "private-token" }; return failure === "wrong-agent" ? { agentId: "wrong", conversationCount: 7, autoBindingChannels: ["自动渠道"], message: "wrong scope" } : { agentId }; }
      return { agentId, conversationCount: 7, autoBindingChannels: ["自动渠道"], message: "所有会话成员均可请求推送" };
    }
    return path === "/robots" ? [robot] : path === "/robot-bindings" ? [binding] : path === "/agents" ? [{ agentId, displayName: "Fixture Agent", kind: "local", enabled: true }] : [];
  });
  await h.page.refresh(); h.button(kind === "new" ? "添加推送目标" : "修改策略").click(); await flush(); if (kind === "new") { expect(h.byId("robot-binding-robotId").value).toBe(""); h.input("robot-binding-agentId", agentId, "change"); h.input("robot-binding-robotId", "r1", "change"); }
  h.input("robot-binding-confirmMode", "intent", "change"); h.input("robot-binding-requesterHourlyQuota", "12"); h.input("robot-binding-dailyCap", "120"); h.button("保存推送策略").click(); await flush();
  expect(impactReads).toBe(1); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).not.toContain("确认 Agent 全部会话影响"); expect(h.page.node.textContent).not.toContain("private-token"); expect(h.page.isDirty()).toBe(true);
  expect(h.byId("robot-binding-confirmMode").value).toBe("intent"); expect(h.byId("robot-binding-requesterHourlyQuota").value).toBe("12"); expect(h.byId("robot-binding-dailyCap").value).toBe("120");
  fail = false; h.button("保存推送策略").click(); await flush(); expect(impactReads).toBe(2); for (const text of ["7", "自动渠道", "所有", "Chat"]) expect(h.document.body.textContent).toContain(text); expect(writes(h)).toHaveLength(0); h.button("取消").click(); await flush(); expect(h.byId("robot-binding-confirmMode").value).toBe("intent");
  h.button("保存推送策略").click(); await flush(); expect(impactReads).toBe(3); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)).toEqual([{ path: kind === "new" ? "/robot-bindings" : "/robot-bindings/b1", options: { method: kind === "new" ? "POST" : "PATCH", body: { confirmMode: "intent", requesterHourlyQuota: 12, dailyCap: 120, ...(kind === "new" ? { agentId, robotId: "r1" } : { expectedRevision: 6 }) } } }]); expect(h.calls.some(call => call.path.endsWith("/test"))).toBe(false); expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("HTTP uncertainty and only delivered is success", async () => {
  for (const outcome of ["delivered", "transient", "http-error"]) {
    const h = await setup(async () => { if (outcome === "http-error") throw Error("secret URL"); return { outcome }; }); await h.page.refresh(); h.button("发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush();
    expect(h.page.node.textContent.includes("测试消息已送达")).toBe(outcome === "delivered"); if (outcome === "http-error") expect(h.page.node.textContent).toContain("可能已经送达"); h.dispose();
  }
});
test("switching security mode wipes credentials; disposed and readonly cannot write", async () => {
  const h = await setup(); await h.page.refresh(); const old = h.button("停用机器人"); h.button("添加群机器人").click(); await flush(); h.input("robot-accessToken", "private"); h.input("robot-secret", "SEC-private"); h.input("robot-securityMode", "keyword", "change"); expect(h.byId("robot-accessToken").value).toBe("");
  h.input("robot-accessToken", "new-private"); h.dispose(); old.click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.byId("robot-accessToken").value).toBe("");
  const ro = await setup(); ro.context.session = { status: "ready", operator: false, user: null }; await ro.page.refresh(); expect(ro.button("发送测试").disabled).toBe(true); ro.dispose();
});
test("late impact after disposal cannot confirm or send", async () => {
  const wait = deferred<unknown>(); const h = await featureHarness(modulePath, "createRobotsPage", async path => path === "/robots" ? [robot] : path === "/robot-bindings" ? [binding] : path === "/agents" ? [] : wait.promise);
  await h.page.refresh(); h.button("停用绑定").click(); await flush(); h.dispose(); wait.resolve({ agentId: "a1", conversationCount: 3, autoBindingChannels: [] }); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0); expect(h.document.body.textContent).not.toContain("确认 Agent 全部会话影响");
});
test("failed credential validation wipes partial secrets", async () => {
  const h = await setup(); await h.page.refresh(); h.button("添加群机器人").click(); await flush(); h.input("robot-accessToken", "private-token"); h.button("保存机器人").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.byId("robot-accessToken").value).toBe(""); h.dispose();
});
test("enabled robot and binding, keyword rotation, intent policy preserve actual payloads", async () => {
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => options?.method ? robotResponse(path, options) : path === "/robots" ? [{ ...robot, enabled: false }] : path === "/robots/r1" ? { robot: { ...robot, securityMode: "keyword" }, bindings: [binding] } : path === "/robot-bindings" ? [{ ...binding, enabled: false }] : path === "/agents" ? [] : { agentId: "a1", conversationCount: 2, autoBindingChannels: [], message: "all" });
  await h.page.refresh(); h.button("启用机器人").click(); await flush(); h.button("确认启用").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 5, enabled: true }); h.button("启用绑定").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 6, enabled: true });
  h.button("轮换凭据").click(); await flush(); h.input("robot-accessToken", "new-token"); h.input("robot-keyword", "new-keyword"); h.button("保存凭据").click(); await flush(); expect(writes(h)[2]?.options.body).toEqual({ expectedRevision: 5, securityMode: "keyword", accessToken: "new-token", keyword: "new-keyword" });
  h.button("修改策略").click(); await flush(); h.input("robot-binding-confirmMode", "intent", "change"); h.button("保存推送策略").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[3]?.options.body.confirmMode).toBe("intent"); h.dispose();
});
test("missing or mismatched impact never allows policy write", async () => {
  const h = await featureHarness(modulePath, "createRobotsPage", async path => path === "/robots" ? [robot] : path === "/robot-bindings" ? [binding] : path === "/agents" ? [] : { agentId: "wrong", conversationCount: 2, autoBindingChannels: [], message: "all" });
  await h.page.refresh(); h.button("停用绑定").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).not.toContain("确认 Agent 全部会话影响"); h.dispose();
});
test("401/409 require acceptance without reflecting credential error text", async () => {
  for (const status of [401, 409]) {
    const h = await setup(async () => { throw { status, message: "https://robot.example?access_token=private" }; }); await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); h.input("robot-displayName", "Draft"); h.button("保存机器人").click(); await flush(); expect(h.page.isDirty()).toBe(true);
    await h.page.refresh(); h.button("编辑名称 / 速率").click(); h.button("保存机器人").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).not.toContain("access_token"); h.dispose();
  }
});
test("save policy before toggle uses the freshly read binding revision", async () => {
  let revision = 6;
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => options?.method ? { ...robotResponse(path, options), revision: ++revision } : path === "/robots" ? [robot] : path === "/robot-bindings" ? [{ ...binding, revision }] : path === "/agents" ? [] : { agentId: "a1", conversationCount: 1, autoBindingChannels: [], message: "all" });
  await h.page.refresh(); h.button("修改策略").click(); await flush(); h.input("robot-binding-dailyCap", "90"); h.button("停用绑定").click(); await flush(); h.button("保存并离开").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(writes(h)[1]?.options.body.expectedRevision).toBe(7); h.dispose();
});
test("pre-conflict inflight read does not unlock robot acceptance", async () => {
  const wait = deferred<unknown>(); let read = 0;
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => { if (options?.method) throw { status: 409 }; return path === "/robots" ? ++read === 2 ? wait.promise : [robot] : path === "/robots/r1" ? { robot, bindings: [binding] } : []; });
  await h.page.refresh(); const refresh = h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); h.input("robot-displayName", "Draft"); h.button("保存机器人").click(); await flush(); wait.resolve([robot]); await refresh; h.button("接受最新状态").click(); await flush(); expect(h.document.body.textContent).not.toContain("放弃草稿并接受"); h.dispose();
});
test("test sends displayed CAS, never silently adopts a rotated target;409 is not sent", async () => {
  let revision = 5, deliveries = 0;
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) { if (options.body.expectedRevision !== revision || options.body.expectedSecretGeneration !== 3) throw { status: 409 }; deliveries++; return { outcome: "delivered" }; }
    return path === "/robots" ? [{ ...robot, revision, credentialGeneration: revision === 5 ? 2 : 3 }] : path === "/robots/r1" ? { robot: { ...robot, revision, credentialGeneration: 3 }, bindings: [binding] } : [];
  });
  await h.page.refresh(); h.button("发送测试").click(); await flush(); revision = 6; h.button("确认真实发送并接受重复风险").click(); await flush(); expect(deliveries).toBe(0); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 5, expectedSecretGeneration: 2 }); expect(h.page.node.textContent).toContain("本次未发送"); expect(h.page.node.textContent).not.toContain("可能已经送达");
  h.button("发送测试").click(); await flush(); expect(writes(h)).toHaveLength(1); await h.page.refresh(); h.button("接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush(); h.button("发送测试").click(); await flush(); expect(writes(h)).toHaveLength(1); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: 6, expectedSecretGeneration: 3 }); expect(deliveries).toBe(1); h.dispose();
});
test("every remounted robot test requires duplicate-risk acknowledgment", async () => {
  for (let mount = 0; mount < 2; mount++) {
    const h = await setup(async () => ({ outcome: "unknown" })); await h.page.refresh(); h.button("发送测试").click(); await flush(); expect(h.document.body.textContent).toContain("之前结果未知"); expect(h.document.body.textContent).toContain("重复发送风险"); expect(writes(h)).toHaveLength(0); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
  }
});
test("post-save delayed robot GET retains completion ownership until save-and-switch finishes", async () => {
  const wait = deferred<unknown>(); let reads = 0;
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => options?.method ? robotResponse(path, options) : path === "/robots" ? ++reads === 2 ? wait.promise : [robot] : path === "/robots/r1" ? { robot, bindings: [] } : []);
  await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); h.input("robot-displayName", "Saved"); h.button("添加群机器人").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(h.page.isBusy()).toBe(true); h.button("轮换凭据").click(); await flush();
  wait.resolve([{ ...robot, revision: 6, displayName: "Saved" }]); await flush(); expect(h.byId("robot-displayName").value).toBe(""); h.input("robot-displayName", "New draft"); expect(h.page.isDirty()).toBe(true); h.dispose();
});
for (const result of [{}, { ...robot, revision: 6, robotId: "wrong" }, { ...robot, revision: 6, credentialGeneration: 0 }, { ...robot, revision: 5 }, { ...robot, revision: 6, ratePerMinute: undefined }]) test("invalid robot success response keeps draft " + JSON.stringify(result), async () => {
  const h = await setup(async () => Object.keys(result).length ? { ...result, displayName: "Draft" } : result); await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); h.input("robot-displayName", "Draft"); h.button("保存机器人").click(); await flush(); expect(h.page.isDirty()).toBe(true); expect(h.byId("robot-displayName").value).toBe("Draft"); h.button("保存机器人").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("binding and remove acknowledgments cannot be substituted with robot views", async () => {
  const h = await setup(async () => ({ ...robot, revision: 7 })); await h.page.refresh(); h.button("修改策略").click(); await flush(); h.input("robot-binding-dailyCap", "90"); h.button("保存推送策略").click(); await flush(); h.button("确认 Agent 全部会话影响").click(); await flush(); expect(h.page.isDirty()).toBe(true); expect(h.byId("robot-binding-dailyCap").value).toBe("90"); h.dispose();
  const remove = await setup(async () => ({})); await remove.page.refresh(); remove.button("移除机器人").click(); await flush(); remove.button("确认移除").click(); await flush(); expect(remove.page.isDirty()).toBe(true); remove.button("移除机器人").click(); await flush(); expect(writes(remove)).toHaveLength(1); remove.dispose();
});
test("save before test resolves latest metadata before freezing the authorization target", async () => {
  let item = robot;
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (!options?.method) return path === "/robots" ? [item] : path === "/robots/r1" ? { robot: item, bindings: [] } : [];
    if (path.endsWith("/test")) return { outcome: "delivered", robot: item }; item = { ...item, ...options.body, revision: item.revision + 1 }; return item;
  });
  await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); h.input("robot-displayName", "Saved target"); h.button("发送测试").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(h.document.body.textContent).toContain("修订 6"); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(writes(h)[1]?.options.body.expectedRevision).toBe(6); h.dispose();
});
test("service-contract fixture fences robot rotation before fake transport and rate reservation", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { RobotAdmin } = await import("../../src/notify/robot-admin.ts"), { Registry } = await import("../../src/storage/registry.ts"), { CredentialStore } = await import("../../src/secrets/credential-store.ts"), { resolvePaths } = await import("../../src/config/paths.ts");
  const root = mkdtempSync(join(tmpdir(), "vox-robots-contract-")), paths = resolvePaths(root), registry = Registry.open(paths.registryDb), admin = new RobotAdmin(registry, CredentialStore.open(paths.credentialsFile)); let deliveries = 0;
  let h: Awaited<ReturnType<typeof featureHarness>> | undefined;
  try {
    const item = admin.add({ displayName: "Fixture", securityMode: "sign", accessToken: "fixturetoken0123456789", secret: "SECfixture0123456789" });
    h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
      if (!options?.method) return path === "/robots" ? admin.list() : [];
      expect(options.body.expectedRevision).toBeNumber(); expect(options.body.expectedSecretGeneration).toBeNumber();
      try { return await admin.test(item.robotId, { ...options.body, transport: async () => { deliveries++; return { status: 200, text: async () => '{"errcode":0,"errmsg":"ok"}' }; } }); }
      catch (error) { if (error instanceof Error && error.message.includes("revision conflict")) throw { status: 409 }; throw error; }
    });
    await h.page.refresh(); h.button("发送测试").click(); await flush(); const rotated = admin.rotate(item.robotId, item.revision, { accessToken: "fixturetokenrotated0123456789", secret: "SECfixturerotated0123456789" });
    h.button("确认真实发送并接受重复风险").click(); await flush(); expect(deliveries).toBe(0); expect(admin.get(item.robotId).sendsLastMinute).toBe(0); expect(h.page.node.textContent).toContain("本次未发送");
    await h.page.refresh(); h.button("接受最新状态").click(); await flush(); h.button("放弃草稿并接受").click(); await flush(); h.button("发送测试").click(); await flush(); h.button("确认真实发送并接受重复风险").click(); await flush(); expect(deliveries).toBe(1);
    expect(writes(h)[1]?.options.body).toEqual({ expectedRevision: rotated.revision, expectedSecretGeneration: rotated.credentialGeneration });
    const { parseRobotMutation, parseBindingMutation, parseRobotRemoval } = await import("../../src/admin/console/client/features/robots/model.ts");
    expect(parseRobotMutation(item, {}).robotId).toBe(item.robotId);
    expect(parseRobotMutation(rotated, { robotId: item.robotId, revision: item.revision, generation: item.credentialGeneration }).credentialGeneration).toBe(rotated.credentialGeneration);
    const agent = registry.createAgent({ displayName: "Fixture Agent", instructions: "Fixture", modelId: "fixture:model" });
    const bound = admin.bind({ agentId: agent.agentId, robotId: item.robotId, confirmMode: "always" });
    const scope = { bindingId: bound.binding.bindingId, agentId: agent.agentId, robotId: item.robotId };
    expect(parseBindingMutation(bound, { ...scope, created: true }).confirmMode).toBe("always");
    const changed = admin.updateBinding(bound.binding.bindingId, bound.binding.revision, { dailyCap: 50 });
    expect(parseBindingMutation(changed, { ...scope, revision: bound.binding.revision, fields: { dailyCap: 50 } }).dailyCap).toBe(50);
    expect(parseBindingMutation(admin.unbind(changed.bindingId, changed.revision), { ...scope, revision: changed.revision, removed: true }).revision).toBe(changed.revision);
    expect(parseRobotRemoval(admin.remove(item.robotId, admin.get(item.robotId).revision), item.robotId).removed).toBe(true);
  } finally { h?.dispose(); registry.close(); rmSync(root, { recursive: true, force: true }); }
});
test("detached controls, dirty save and disposal of an inflight credential write", async () => {
  const h = await setup(); await h.page.refresh(); h.button("编辑名称 / 速率").click(); await flush(); const old = h.button("保存机器人"); h.input("robot-displayName", "Draft"); h.button("添加群机器人").click(); await flush(); h.button("保存并离开").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.byId("robot-displayName").value).toBe(""); old.click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
  const wait = deferred<unknown>(); const late = await setup(() => wait.promise); await late.page.refresh(); late.button("轮换凭据").click(); await flush(); late.input("robot-accessToken", "private-token"); late.input("robot-secret", "private-secret"); late.button("保存凭据").click(); await flush(); late.dispose(); wait.resolve(robot); await flush(); expect(late.byId("robot-accessToken").value).toBe(""); expect(late.notices).toHaveLength(0); expect(late.calls.filter(c => c.path === "/robots")).toHaveLength(1);
});
// Legacy robot-console-ui:236 ("Escape clears credentials and cannot submit")
// was retired without an equivalent. ui/dialog.ts answers the native cancel
// event with preventDefault() + dismiss(), so an Escape must settle the
// question's fallback, drop the dialog node and issue no write.
test("Escape on the real-send authorization settles the fallback and cannot send", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("发送测试").click(); await flush();
  const dialog = h.document.body.querySelector("dialog");
  expect(dialog).toBeTruthy(); expect(dialog!.textContent).toContain("重复发送风险");
  // preventDefault() keeps the native dialog from closing behind dismiss().
  expect(dialog!.dispatch("cancel").defaultPrevented).toBe(true);
  await flush();
  expect(h.document.body.querySelector("dialog")).toBeNull();
  expect(writes(h)).toEqual([]);
  expect(h.calls.some(call => call.path === "/robots/r1/test")).toBe(false);
  expect(h.page.isBusy()).toBe(false);
  // The fallback ("no") really settled: the next explicit attempt asks again and
  // only its own confirmation sends.
  h.button("发送测试").click(); await flush();
  expect(h.document.body.querySelector("dialog")!.textContent).toContain("重复发送风险");
  h.button("确认真实发送并接受重复风险").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/robots/r1/test", options: { method: "POST", body: { expectedRevision: 5, expectedSecretGeneration: 2 } } }]);
  h.dispose();
});
test("Escape on the remove confirmation and on a dirty credential draft performs no write", async () => {
  const h = await setup(); await h.page.refresh();
  h.button("移除机器人").click(); await flush();
  expect(h.calls.filter(call => call.path === "/robots/r1")).toHaveLength(1);
  const remove = h.document.body.querySelector("dialog");
  expect(remove).toBeTruthy(); expect(remove!.textContent).toContain("将删除机器人记录、凭据及 1 个 Agent 绑定");
  expect(remove!.dispatch("cancel").defaultPrevented).toBe(true);
  await flush();
  expect(h.document.body.querySelector("dialog")).toBeNull();
  expect(writes(h)).toEqual([]);
  expect(h.page.isBusy()).toBe(false); expect(h.page.node.textContent).toContain("Local label");
  // A typed credential draft: Escape is 继续编辑, so nothing is submitted and the
  // draft is neither sent nor silently dropped.
  h.button("添加群机器人").click(); await flush();
  h.input("robot-displayName", "草稿名称"); h.input("robot-accessToken", "private-token"); h.input("robot-secret", "SEC-private");
  h.button("移除机器人").click(); await flush();
  const leave = h.document.body.querySelector("dialog");
  expect(leave).toBeTruthy(); expect(leave!.textContent).toContain("有未保存的更改");
  expect(leave!.dispatch("cancel").defaultPrevented).toBe(true);
  await flush();
  expect(h.document.body.querySelector("dialog")).toBeNull();
  expect(writes(h)).toEqual([]);
  expect(h.calls.filter(call => call.path === "/robots/r1")).toHaveLength(1);
  expect(h.byId("robot-accessToken").value).toBe("private-token");
  expect(h.byId("robot-secret").value).toBe("SEC-private");
  expect(h.page.isDirty()).toBe(true);
  h.dispose();
});
// Legacy robot-console-ui:103-104 pinned the rendered list-row tokens and the
// negative "unknown health must never render as normal".
test("a refreshed row renders every summary token and never shows unknown health as normal", async () => {
  const item = { ...robot, displayName: "运维群机器人", aliases: ["运维群", "ops"], sendsLastMinute: 3, blockedUntil: 1893456000000, bindingCount: 2, health: "unknown" };
  const h = await featureHarness(modulePath, "createRobotsPage", async (path, options) => {
    if (options?.method) return robotResponse(path, options);
    if (path === "/robots") return [item]; if (path === "/robots/r1") return { robot: item, bindings: [binding] };
    if (path === "/robot-bindings") return [binding];
    if (path === "/agents") return [{ agentId: "a1", kind: "local", enabled: true, displayName: "Fixture Agent" }];
    if (path.startsWith("/robot-bindings/impact?agentId=")) return { agentId: "a1", conversationCount: 3, autoBindingChannels: [], message: "All members" };
    throw Error("unexpected route " + path);
  });
  await h.page.refresh(); h.button("重新读取").click(); await flush();
  const row = h.page.node.querySelectorAll("article").find((node: any) => node.textContent.includes("本地别名"));
  expect(row).toBeTruthy();
  for (const token of ["运维群机器人", "本地别名：运维群、ops", "r1", "修订 5", "启用", "sign",
    "凭据 ok / 2", "健康 unknown", "每分钟 15 条", "最近一分钟 3 条", "冷却至 1893456000000", "2 个绑定"]) expect(row!.textContent).toContain(token);
  expect(row!.textContent).not.toContain("正常");
  expect(h.page.node.textContent).not.toContain("正常");
  expect(writes(h)).toEqual([]);
  h.dispose();
});
