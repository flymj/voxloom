// 协作: call tree, message timeline, artifacts and report evidence of a task in the Console.
import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", other = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const id = "69e72947-4cc6-4ba9-a9ee-d9f6513906ae", childId = "11e72947-4cc6-4ba9-a9ee-d9f6513906ae", grandId = "22e72947-4cc6-4ba9-a9ee-d9f6513906ae";
const callA = "aaaaaaaa-0000-4000-8000-000000000001", callB = "aaaaaaaa-0000-4000-8000-000000000002", callC = "aaaaaaaa-0000-4000-8000-000000000003";
const revReport = "bbbbbbbb-0000-4000-8000-000000000001", revRaw = "bbbbbbbb-0000-4000-8000-000000000002", revGhost = "bbbbbbbb-0000-4000-8000-000000000003";
const art = "cccccccc-0000-4000-8000-000000000001", art2 = "cccccccc-0000-4000-8000-000000000002";
const task = (status: string, extra: Record<string, unknown> = {}, taskId = id): any => ({
  request: { requestId: taskId, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: other, agentId: "a-one", revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [], createdAt: Date.now() - 60_000, revision: 5, revokedAt: null },
  input: "做一份诊断报告", status, approvals: [], title: "做一份诊断报告", attention: null, result: null, question: null, ...extra });
const summary = (children: Array<{ callId: string; childRequestId: string | null; state: string }>) => ({ parent: null, children: children.map(c => ({ ...c, targetAgentId: "diag", targetOwnerAccountId: other, depth: 1 })), artifacts: [] });
const call = (callId: string, extra: Record<string, unknown> = {}) => ({ callId, direction: "child", counterpartRequestId: childId, targetAgentId: "collect", targetOwnerAccountId: other, childKind: "personal", state: "completed", depth: 1, deadlineAt: 1_800_000_000_000, reason: null, createdAt: 1, updatedAt: 2, externalRefs: [], ...extra });
const detail = {
  calls: [call(callA), call(callB, { targetAgentId: "remote-peer", counterpartRequestId: null, childKind: "a2a", state: "input_required", remoteTaskId: "rt-1", externalRefs: [{ id: "x", name: "raw.bin", mediaType: "application/octet-stream", sizeBytes: 9 }] })],
  messages: [
    { messageId: "dddddddd-0000-4000-8000-000000000001", callId: callA, direction: "to_child", purpose: "request", seq: 1, createdAt: 1_700_000_000_000,
      parts: [{ kind: "text", text: "请采集样本" }, { kind: "data", data: { ticket: "T-42" } }, { kind: "artifact_ref", revision_id: revRaw, name: "样本", artifact_kind: "json" }] },
    { messageId: "dddddddd-0000-4000-8000-000000000002", callId: callA, direction: "from_child", purpose: "result", seq: 2, createdAt: 1_700_000_001_000,
      parts: [{ kind: "text", text: "采集完成" }, { kind: "artifact_ref", revision_id: revGhost, name: "旧版" }] },
    { messageId: "dddddddd-0000-4000-8000-000000000003", callId: callB, direction: "from_child", purpose: "question", seq: 1, createdAt: 1_700_000_002_000, parts: [{ kind: "text", text: "要哪个时间段？" }] },
  ],
  artifacts: [
    { artifactId: art, revisionId: revReport, kind: "text", name: "诊断报告.md", description: "", mediaType: "text/markdown", sizeBytes: 2048, sha256: "e".repeat(64), origin: "self", state: "available", createdAt: 3, supersedesRevisionId: revRaw, derivedFromRevisionId: null, source: null },
    { artifactId: art2, revisionId: revRaw, kind: "json", name: "样本", description: "", mediaType: "application/json", sizeBytes: 12, sha256: "f".repeat(64), origin: "child", state: "available", createdAt: 2, supersedesRevisionId: null, derivedFromRevisionId: null, source: null },
  ],
  evidence: [{ revisionId: revRaw, available: true, name: "样本" }, { revisionId: revGhost, available: false }],
};
const collabPath = (taskId: string) => "/api/auth/v1/personal-tasks/" + taskId + "/collaboration";

async function open(status: string, extra: Record<string, unknown> = {}, answers: Record<string, unknown> = { [collabPath(id)]: detail }) {
  const handler = async (path: string, options?: any) => {
    if (options?.method) return undefined;
    if (path === "/api/auth/v1/agents") return [];
    if (path === "/api/auth/v1/personal-tasks/summary") return { all: 1, attention: 0, running: 0, done: 0 };
    if (path.startsWith("/api/auth/v1/personal-tasks?")) return [task(status, extra)];
    if (path in answers) { const value = answers[path]; if (value instanceof Error) throw value; return value; }
    if (path === "/api/auth/v1/personal-tasks/" + id) return task(status, extra);
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [id], owner);
  await h.page.refresh(); await flush();
  return h;
}
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);
const tab = (h: any, name: string) => cls(h, "detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === name);
const withCollab = { collaboration: summary([{ callId: callA, childRequestId: childId, state: "completed" }, { callId: callB, childRequestId: null, state: "input_required" }]) };

describe("协作", () => {
  test("a task without collaboration has no tab", async () => {
    const h = await open("completed", { result: { text: "完成", completedAt: Date.now() } });
    expect(tab(h, "协作")).toBeUndefined();
    h.dispose();
  });

  test("the tab is read only when opened and shows the tree, timeline, artifacts and evidence", async () => {
    const h = await open("completed", { ...withCollab, result: { text: "报告见 revision_id=" + revReport, completedAt: Date.now() } });
    expect(h.calls.filter((c: any) => c.path.endsWith("/collaboration"))).toHaveLength(0);
    tab(h, "协作").click(); await flush();
    expect(h.calls.filter((c: any) => c.path.endsWith("/collaboration")).map((c: any) => c.path)).toEqual([collabPath(id)]);
    // 调用树
    const calls = cls(h, "collab-call");
    expect(calls).toHaveLength(2);
    expect(calls[0].textContent).toContain("collect");
    expect(calls[0].textContent).toContain("已完成");
    expect(calls[0].textContent).toContain("深度 1");
    expect(calls[1].textContent).toContain("等待补充信息");
    expect(calls[1].textContent).toContain("外部 Agent");
    expect(calls[1].textContent).toContain("远端任务 rt-1");
    expect(calls[1].textContent).toContain("外部引用 1 项");
    // a local child links to its task page; an external one has no link
    const link = calls[0].querySelectorAll("a")[0]; link.dispatch("click"); expect(h.navigations).toEqual(["#tasks/" + childId]);
    expect(calls[1].querySelectorAll("a")).toHaveLength(0);
    // 消息时间线: text, collapsed data, chips
    const messages = cls(h, "collab-message");
    expect(messages).toHaveLength(3);
    expect(messages[0].textContent).toContain("→ 请求");
    expect(messages[0].textContent).toContain("请采集样本");
    expect(messages[0].querySelectorAll("pre")[0].textContent).toContain('"ticket": "T-42"');
    expect(messages[0].querySelectorAll("details")).toHaveLength(1);
    expect(messages[1].textContent).toContain("← 结果");
    expect(cls(h, "chip")).toHaveLength(2);
    expect(cls(h, "unavailable")).toHaveLength(1);
    expect(cls(h, "unavailable")[0].textContent).toContain("不可访问");
    // 产物列表
    const artifacts = cls(h, "collab-artifact");
    expect(artifacts).toHaveLength(2);
    expect(artifacts[0].textContent).toContain("诊断报告.md");
    expect(artifacts[0].textContent).toContain("text/markdown · 2.0 KB");
    expect(artifacts[0].textContent).toContain("自己");
    expect(artifacts[0].textContent).toContain(revReport.slice(0, 8));
    expect(artifacts[0].textContent).toContain("替代 " + revRaw.slice(0, 8));
    expect(artifacts[1].textContent).toContain("子任务");
    const download = artifacts[0].querySelectorAll("a")[0];
    expect(download.getAttribute("href")).toBe("/api/auth/v1/personal-tasks/" + id + "/artifacts/" + revReport);
    expect(download.hasAttribute("download")).toBe(true);
    // 报告证据
    const evidence = cls(h, "collab-evidence-item");
    expect(evidence).toHaveLength(2);
    expect(evidence[0].textContent).toContain("可用");
    expect(evidence[1].textContent).toContain("不可访问");
    // a chip and an evidence button reveal the artifact row
    cls(h, "chip").find((c: any) => c.tagName === "BUTTON").click();
    expect(artifacts[1].className).toContain("highlight");
    h.button("查看产物").click();
    h.dispose();
  });

  test("a revision token in the result text opens the tab and reveals its row; the tab is read once", async () => {
    const h = await open("completed", { ...withCollab, result: { text: "结论见 revision_id=" + revReport + " 以及更多", completedAt: Date.now() } });
    const links = cls(h, "rev-link");
    expect(links).toHaveLength(1);
    expect(links[0].textContent).toBe("revision_id=" + revReport);
    expect(cls(h, "result-text")[0].textContent).toBe("结论见 revision_id=" + revReport + " 以及更多");
    links[0].click(); await flush();
    expect(cls(h, "collab-artifact")).toHaveLength(2);
    expect(cls(h, "collab-artifact")[0].className).toContain("highlight");
    expect(h.calls.filter((c: any) => c.path.endsWith("/collaboration"))).toHaveLength(1);
    h.dispose();
  });

  test("a local child expands into its own calls with a second read", async () => {
    const grand = { ...detail, calls: [call(callC, { targetAgentId: "deep", counterpartRequestId: grandId })], messages: [], artifacts: [], evidence: [] };
    const h = await open("completed", withCollab, { [collabPath(id)]: detail, [collabPath(childId)]: grand });
    tab(h, "协作").click(); await flush();
    h.button("展开下级调用").click(); await flush();
    expect(h.calls.filter((c: any) => c.path.endsWith("/collaboration")).map((c: any) => c.path)).toEqual([collabPath(id), collabPath(childId)]);
    expect(cls(h, "collab-call")).toHaveLength(3);
    expect(cls(h, "collab-sub")[0].textContent).toContain("deep");
    h.button("收起下级调用").click();
    expect(cls(h, "collab-call")).toHaveLength(2);
    h.dispose();
  });

  test("a malformed answer is an error, never a guess; empty collaboration says so", async () => {
    const bad = await open("completed", withCollab, { [collabPath(id)]: { ...detail, calls: [{ ...detail.calls[0], state: "exploded" }] } });
    tab(bad, "协作").click(); await flush();
    expect(bad.page.node.textContent).toContain("协作信息读取失败");
    expect(cls(bad, "collab-call")).toHaveLength(0);
    bad.dispose();
    const empty = await open("completed", { collaboration: summary([]) }, { [collabPath(id)]: { calls: [], messages: [], artifacts: [], evidence: [] } });
    tab(empty, "协作").click(); await flush();
    expect(empty.page.node.textContent).toContain("没有调用其他 Agent");
    expect(empty.page.node.textContent).toContain("还没有往来消息");
    expect(empty.page.node.textContent).toContain("没有可读取的产物");
    expect(empty.page.node.textContent).toContain("没有引用产物版本");
    empty.dispose();
  });

  test("the list marks a task with an unfinished child as 协作中 and can filter to it", async () => {
    const h = await open("running", withCollab);
    expect(cls(h, "collab-badge")).toHaveLength(1);
    expect(cls(h, "collab-badge")[0].textContent).toBe("协作中");
    h.dispose();
    const done = await open("running", { collaboration: summary([{ callId: callA, childRequestId: childId, state: "completed" }]) });
    expect(cls(done, "collab-badge")).toHaveLength(0);
    const facet = done.byId("task-filter-collab"); facet.value = "1"; facet.dispatch("change");
    expect(cls(done, "task-row")).toHaveLength(0);
    done.dispose();
  });
});
