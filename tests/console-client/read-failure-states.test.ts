import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { safeDiagnostic } from "../../src/admin/console/client/core/redact.ts";

const announcementsModule = "./features/announcements/index.ts";
const runsModule = "./features/runs/index.ts";
const robotsModule = "./features/robots/index.ts";

const announcement = {
  announcementId: "ann-1", agentId: "a1", agentDisplayName: "助手", status: "queued",
  body: "旧广播正文", targets: [], deliveredCount: 0, targetCount: 1, revision: 1, createdAt: 1, updatedAt: 1,
};

describe("failed reads never render as empty lists", () => {
  test("announcements first read failure says not-read-yet, never 暂无", async () => {
    const h = await featureHarness(announcementsModule, "createAnnouncementsPage", async path => {
      if (path === "/agents") return [{ agentId: "a1", displayName: "助手", enabled: true, kind: "local" }];
      throw new Error("boom");
    });
    await h.page.refresh(); await flush();
    expect(h.page.node.textContent).toContain("尚未读取广播记录，请点击刷新重试。");
    expect(h.page.node.textContent).not.toContain("暂无广播记录。");
    h.dispose();
  });

  test("announcements failed refresh keeps the previous rows beside the failure", async () => {
    let fail = false;
    const h = await featureHarness(announcementsModule, "createAnnouncementsPage", async path => {
      if (path === "/agents") return [{ agentId: "a1", displayName: "助手", enabled: true, kind: "local" }];
      if (path.startsWith("/announcements")) { if (fail) throw new Error("boom"); return [announcement]; }
      return [];
    });
    await h.page.refresh(); await flush();
    expect(h.page.node.textContent).toContain("旧广播正文");
    fail = true;
    h.button("刷新广播").click(); await flush();
    expect(h.page.node.textContent).toContain("旧广播正文");
    expect(h.page.node.textContent).not.toContain("暂无广播记录。");
    h.dispose();
  });

  test("runs first scoped read failure says not-read-yet, never 暂无", async () => {
    const h = await featureHarness(runsModule, "createRunsPage", async path => {
      if (path === "/installations") return [{ installationId: "i1", displayName: "会话一" }];
      if (path === "/tasks") return { total: 0, states: {} };
      throw new Error("boom");
    });
    await h.page.refresh(); await flush();
    const scope = h.byId("runs-installation"); scope.value = "i1"; scope.dispatch("change"); await flush();
    expect(h.page.node.textContent).toContain("尚未读取该范围任务，请点击刷新重试。");
    expect(h.page.node.textContent).not.toContain("此范围暂无任务。");
    h.dispose();
  });
  test("runs failed scoped read keeps rows and a first failure says not-read-yet", async () => {
    let fail = false;
    const task = { taskId: "t1", installationId: "i1", status: "completed", attemptCount: 1, requestDigest: "digest-1", integrationState: "none", notificationState: "none", admittedAt: 1, startedAt: null, completedAt: null, updatedAt: 1, revision: 1 };
    const h = await featureHarness(runsModule, "createRunsPage", async path => {
      if (path === "/installations") return [{ installationId: "i1", displayName: "会话一" }];
      if (path === "/tasks") { if (fail) throw new Error("boom"); return { total: 1, states: { completed: 1 } }; }
      if (path.startsWith("/tasks")) { if (fail) throw new Error("boom"); return { installationId: "i1", tasks: [task] }; }
      throw new Error("unexpected:" + path);
    });
    await h.page.refresh(); await flush();
    // Scope not chosen yet: the page asks for one instead of claiming empty.
    expect(h.page.node.textContent).toContain("请选择会话实例查看任务。");
    const scope = h.byId("runs-installation"); scope.value = "i1"; scope.dispatch("change"); await flush();
    expect(h.page.node.textContent).toContain("digest-1");
    fail = true;
    h.button("刷新记录").click(); await flush();
    expect(h.page.node.textContent).toContain("digest-1");
    expect(h.page.node.textContent).not.toContain("此范围暂无任务。");
    h.dispose();
  });
});

describe("a fenced write never strands navigation", () => {
  test("robots blocked with the server down can still leave through an explicit choice", async () => {
    let writes = 0;
    const gate = deferred<unknown>();
    gate.promise.catch(() => {}); // the feature awaits it, but keep the test's reject from escaping
    const h = await featureHarness(robotsModule, "createRobotsPage", async (path, options) => {
      if (options?.method) { writes++; return gate.promise; }
      if (path.startsWith("/robot-bindings/impact")) return { agentId: "a1", conversationCount: 1, autoBindingChannels: [], message: "都可以请求" };
      if (path === "/robots/r1") return { robot: { robotId: "r1", displayName: "群", provider: "dingtalk_robot", securityMode: "sign", credentialGeneration: 1, credentialStatus: "ok", ratePerMinute: 5, sendsLastMinute: 0, blockedUntil: 0, health: "unknown", lastError: "", enabled: true, revision: 5, aliases: [], createdAt: 1, updatedAt: 1 }, bindings: [] };
      if (path === "/robots") return [{ robotId: "r1", displayName: "群", provider: "dingtalk_robot", securityMode: "sign", credentialGeneration: 1, credentialStatus: "ok", ratePerMinute: 5, sendsLastMinute: 0, blockedUntil: 0, health: "unknown", lastError: "", enabled: true, revision: 5, aliases: [], createdAt: 1, updatedAt: 1 }];
      if (path === "/robot-bindings") return [];
      if (path === "/agents") return [];
      throw new Error("boom");
    });
    await h.page.refresh(); await flush();
    // A failed mutation fences the page (blocked) while the server stays down.
    h.button("移除机器人").click(); await flush();
    h.button("确认移除").click();
    gate.reject(new Error("server down")); await flush();
    // Leaving is possible, but only as an explicit choice that neither retries
    // nor accepts; staying keeps the fence.
    const leaving = h.page.beforeLeave();
    await flush();
    h.button("离开此页").click(); await flush();
    expect(await leaving).toBe(true);
    expect(writes).toBe(1);
    h.dispose();
  });
});

describe("transport diagnostics are redacted in run detail", () => {
  const LEAK = "outcome_unknown: POST https://oapi.dingtalk.com/robot/send?access_token=SECRET123 failed";
  test("the shared redactor hides credential-bearing diagnostics", () => {
    expect(safeDiagnostic(LEAK)).toBe("详情已隐藏；请核对凭据与安全设置。");
    expect(safeDiagnostic("SECabcdef secret fingerprint notify-robot:x")).toBe("详情已隐藏；请核对凭据与安全设置。");
    expect(safeDiagnostic("connection reset by peer")).toBe("connection reset by peer");
    // A real channel signing secret is still hidden...
    expect(safeDiagnostic("sign failed for SEC0123456789abcdef0123456789abcdef")).toBe("详情已隐藏；请核对凭据与安全设置。");
    // ...but the shape is anchored, so ordinary operator-facing text is not:
    // hiding these would cost more diagnostic value than it protects.
    for (const benign of ["retry in 5 seconds", "second attempt failed", "timeout after 30 seconds", "see section 3 of the runbook", "execution took 1.5 seconds", "insecure channel", "lease expired after 60 sec"]) {
      expect(safeDiagnostic(benign)).toBe(benign);
    }
  });
  test("run detail renders diagnostics redacted and agent output verbatim", async () => {
    const task = { taskId: "t1", installationId: "i1", status: "failed", attemptCount: 1, revision: 1, requestDigest: "digest-1", integrationState: "none", notificationState: "failed", admittedAt: 1, startedAt: 1, completedAt: 2, updatedAt: 2, actorId: "actor", actorDisplayName: "发起人", request: "用户要求", resultText: "完成 https://example.com/report", errorText: LEAK };
    const detail = { task, logicalTask: null, attempts: [{ attempt: { attemptId: "at1", revision: 1, status: "failed" }, authority: null, result: null, runs: [], deliveries: [{ lastError: LEAK, lastErrors: [LEAK, "connection reset by peer"], nested: { lastError: { detail: LEAK } } }] }], schedule: null, runs: [], events: [], notification: { lastError: LEAK }, messageEffects: [], incidentTimeline: {} };
    const h = await featureHarness(runsModule, "createRunsPage", async path => {
      if (path === "/installations") return [{ installationId: "i1", displayName: "会话一" }];
      if (path === "/tasks") return { total: 1, states: { failed: 1 } };
      if (path.startsWith("/tasks?")) return { installationId: "i1", tasks: [task] };
      if (path === "/tasks/t1") return detail;
      throw new Error("unexpected:" + path);
    });
    await h.page.refresh(); await flush();
    const scope = h.byId("runs-installation"); scope.value = "i1"; scope.dispatch("change"); await flush();
    h.button("查看任务 t1").click(); await flush();
    const text = h.page.node.textContent;
    expect(text).toContain("详情已隐藏");
    expect(text).not.toContain("SECRET123");
    expect(text).not.toContain("oapi.dingtalk.com");
    expect(text).toContain("完成 https://example.com/report");
    // A diagnostic key redacts its whole subtree: a secret that moves into an
    // array element or one level deeper is still a secret. A benign sibling in
    // the same array stays readable, so the flag is not a blanket redaction.
    expect(text).toContain("connection reset by peer");
    h.dispose();
  });
});
