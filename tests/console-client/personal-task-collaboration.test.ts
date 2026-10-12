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

async function open(status: string, extra: Record<string, unknown> = {}, answers: Record<string, unknown> = { [collabPath(id)]: detail }, pageArgs: unknown[] = [id], hashes?: string[]) {
  const handler = async (path: string, options?: any) => {
    if (options?.method) { const value = answers[options.method + " " + path]; if (value instanceof Error) throw value; return value; }
    if (path === "/api/auth/v1/agents") return [];
    if (path === "/api/auth/v1/personal-tasks/summary") return { all: 1, attention: 0, running: 0, done: 0 };
    if (path.startsWith("/api/auth/v1/personal-tasks?")) return [task(status, extra)];
    if (path in answers) { const value = answers[path]; if (value instanceof Error) throw value; return value; }
    if (path === "/api/auth/v1/personal-tasks/" + id) return task(status, extra);
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, pageArgs, owner);
  if (hashes) h.context.replaceSubviewHash = (hash: string) => { hashes.push(hash); };
  await h.page.refresh(); await flush();
  return h;
}
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);
const tab = (h: any, name: string) => cls(h, "detail-tabs")[0].querySelectorAll("button").find((b: any) => b.textContent === name);
const withCollab = { collaboration: summary([{ callId: callA, childRequestId: childId, state: "completed" }, { callId: callB, childRequestId: null, state: "input_required" }]) };

describe("协作", () => {
  test("an unbounded call shows no deadline without an invalid or far-future date", async () => {
    const unbounded = { ...detail, calls: [call(callA, { deadlineAt: null })] };
    const h = await open("completed", withCollab, { [collabPath(id)]: unbounded });
    tab(h, "协作").click(); await flush();
    const calls = cls(h, "collab-call");
    expect(calls).toHaveLength(1);
    expect(calls[0].textContent).toContain("不限时");
    expect(calls[0].textContent).not.toContain("截止");
    h.dispose();
  });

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

const pending = (childRequestId: string, state: string, callId: string) => call(callId, { counterpartRequestId: childRequestId, state, targetAgentId: "member-" + state });
const child1 = "31e72947-4cc6-4ba9-a9ee-d9f6513906ae", child2 = "32e72947-4cc6-4ba9-a9ee-d9f6513906ae", child3 = "33e72947-4cc6-4ba9-a9ee-d9f6513906ae";
const approval = (approvalId: string, extra: Record<string, unknown> = {}) => ({ approvalId, operationId: "aaaaaaaa-0000-4000-8000-0000000000aa", requestId: child2, digest: "a".repeat(64), bindingGeneration: 1, approvalClass: "caller_exact", operationRevision: 1, createdAt: 1, revision: 7, actionId: "dws.doc.search", provider: "dws", targetSummary: "文档库", effectSummary: "搜索文档", state: "pending", expiresAt: Date.now() + 60_000, ...extra });
const pendingDetail = { calls: [pending(child1, "input_required", callA), pending(child2, "auth_required", callB), pending(child3, "auth_required", callC)], messages: [], artifacts: [], evidence: [] };
const childPath = (childRequestId: string, suffix = "") => "/api/auth/v1/personal-tasks/" + childRequestId + suffix;
const childAnswers = (extra: Record<string, unknown> = {}) => ({
  [collabPath(id)]: pendingDetail,
  [childPath(child1)]: task("waiting_for_input", { question: "要哪个时间段？", attention: "reply" }, child1),
  [childPath(child2)]: task("waiting_for_approval", { approvals: [approval("bbbbbbbb-1111-4000-8000-000000000001")], attention: "confirm" }, child2),
  [childPath(child3)]: task("waiting_for_account", { attention: "account" }, child3),
  ...extra,
});
const withPending = { collaboration: summary([{ callId: callA, childRequestId: child1, state: "input_required" }, { callId: callB, childRequestId: child2, state: "auth_required" }, { callId: callC, childRequestId: child3, state: "auth_required" }]) };
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method === "POST");

describe("协作：深链接与子任务操作", () => {
  test("the collab tab opens straight from the route and tab changes update the hash", async () => {
    const hashes: string[] = [];
    const h = await open("running", withCollab, { [collabPath(id)]: detail }, [id, "collab"], hashes);
    expect(tab(h, "协作").className).toBe("active"); expect(cls(h, "collab-panel")).toHaveLength(1);
    expect(h.calls.filter((c: any) => c.path.endsWith("/collaboration"))).toHaveLength(1);
    tab(h, "执行过程").click(); tab(h, "协作").click();
    expect(hashes).toEqual(["#tasks/" + id, "#tasks/" + id + "/collab"]);
    h.dispose();
  });
  test("a route asking for collab on a task without collaboration falls back to the result tab", async () => {
    const h = await open("completed", { result: { text: "完成", completedAt: Date.now() } }, undefined, [id, "collab"]);
    expect(tab(h, "任务与结果").className).toBe("active"); h.dispose();
  });
  test("a child waiting for input shows its kind and replies through the CHILD endpoint with the child's revision", async () => {
    const h = await open("running", withPending, childAnswers({ ["POST " + childPath(child1, "/reply")]: {} }));
    tab(h, "协作").click(); await flush();
    expect(cls(h, "collab-pending")).toHaveLength(3); expect(cls(h, "collab-pending")[0].textContent).toContain("待你回复");
    const box = cls(h, "collab-pending")[0], area = box.querySelector("textarea");
    box.querySelectorAll("button").find((b: any) => b.textContent === "回复").click(); await flush();
    expect(writes(h)).toHaveLength(0); expect(box.textContent).toContain("请输入回复内容");
    area.value = " 上周 "; box.querySelectorAll("button").find((b: any) => b.textContent === "回复").click(); await flush();
    expect(writes(h).map((c: any) => [c.path, c.options.body])).toEqual([[childPath(child1, "/reply"), { expectedRevision: 5, message: "上周" }]]);
    expect(writes(h).some((c: any) => c.path.includes(id))).toBe(false);
    h.dispose();
  });
  test("a child waiting for approval decides its own approval; account waits link to the account page", async () => {
    const approvalId = "bbbbbbbb-1111-4000-8000-000000000001";
    const h = await open("running", withPending, childAnswers({ ["POST " + childPath(child2, "/approvals/" + approvalId)]: {} }));
    tab(h, "协作").click(); await flush();
    const boxes = cls(h, "collab-pending");
    expect(boxes[1].textContent).toContain("搜索文档");
    expect(boxes[2].querySelectorAll("a").some((a: any) => a.getAttribute("href") === "#personal/accounts")).toBe(true);
    boxes[2].querySelectorAll("a").find((a: any) => a.getAttribute("href") === "#personal/accounts").click();
    expect(h.navigations).toEqual(["#personal/accounts"]);
    boxes[1].querySelectorAll("button").find((b: any) => b.textContent === "批准").click(); await flush();
    expect(writes(h).map((c: any) => [c.path, c.options.body])).toEqual([[childPath(child2, "/approvals/" + approvalId), { expectedRevision: 7, decision: "approve" }]]);
    h.dispose();
  });
  test("reject goes to the same approvals route with the reject decision", async () => {
    const approvalId = "bbbbbbbb-1111-4000-8000-000000000001";
    const h = await open("running", withPending, childAnswers({ ["POST " + childPath(child2, "/approvals/" + approvalId)]: {} }));
    tab(h, "协作").click(); await flush();
    cls(h, "collab-pending")[1].querySelectorAll("button").find((b: any) => b.textContent === "拒绝").click(); await flush();
    expect(writes(h)[0].options.body).toEqual({ expectedRevision: 7, decision: "reject" }); h.dispose();
  });
  test("取消子任务 asks, then posts to the child's cancel route", async () => {
    const h = await open("running", withPending, childAnswers({ ["POST " + childPath(child1, "/cancel")]: {} }));
    tab(h, "协作").click(); await flush();
    const cancel = () => cls(h, "collab-pending")[0].querySelectorAll("button").find((b: any) => b.textContent === "取消子任务");
    cancel().click(); await flush(); h.button("返回").click(); await flush(); expect(writes(h)).toHaveLength(0);
    cancel().click(); await flush(); h.button("确认取消").click(); await flush();
    expect(writes(h).map((c: any) => [c.path, c.options.body])).toEqual([[childPath(child1, "/cancel"), {}]]);
    h.dispose();
  });
  test("a stale child answers 409 and the row says so without touching the root task", async () => {
    const h = await open("running", withPending, childAnswers({ ["POST " + childPath(child1, "/reply")]: Object.assign(new Error("stale"), { status: 409, code: "revision_conflict" }) }));
    tab(h, "协作").click(); await flush();
    const box = cls(h, "collab-pending")[0]; box.querySelector("textarea").value = "好";
    box.querySelectorAll("button").find((b: any) => b.textContent === "回复").click(); await flush();
    expect(box.textContent).toContain("子任务状态已变化"); expect(writes(h).every((c: any) => c.path.startsWith(childPath(child1)))).toBe(true);
    h.dispose();
  });
  test("a root task whose attention comes from a member sub-task names it", async () => {
    const h = await open("running", { ...withPending, attention: "confirm", attentionSource: { taskId: child2, agentName: "研究员", depth: 1 } }, childAnswers());
    expect(h.page.node.textContent).toContain("待处理项来自成员子任务「研究员」");
    tab(h, "协作").click(); await flush();
    expect(cls(h, "collab-attention-source")[0].textContent).toContain("研究员"); h.dispose();
  });
  test("rows that are not waiting, and A2A children, get no owner actions", async () => {
    const h = await open("completed", withCollab, { [collabPath(id)]: detail });
    tab(h, "协作").click(); await flush(); expect(cls(h, "collab-pending")).toHaveLength(0); h.dispose();
  });
});
