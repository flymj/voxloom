import { describe, expect, spyOn, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const agent = { agentId: "agent-a", displayName: "Assistant", enabled: true, kind: "local", capabilityPacks: ["assistant"] };
const candidate = { targetId: "bare-uuid", kind: "conversation", installationId: "room-uuid", displayName: "Team", conversationId: "conversation", conversationKind: "group", provider: "dingtalk", senderId: "sender" };
const robot = { targetId: "candidate-robot", kind: "robot", robotId: "robot-uuid", bindingId: "binding", displayName: "Robot" };
const item = { announcementId: "a1", agentId: agent.agentId, agentRevision: 2, agentDisplayName: "Assistant", prompt: "Prompt", body: "Draft body", status: "draft", revision: 3, targetCount: 2, deliveredCount: 0, failedCount: 0, origin: "operator", title: "Title", links: [], request: null, createdAt: 1, confirmedAt: null, updatedAt: 2, targets: [{ ...candidate, targetId: "record-conversation", status: "draft", ordinal: 0, attemptCount: 0, providerMessageId: "receipt-full", lastError: "" }, { ...robot, targetId: "record-robot", status: "draft", ordinal: 1, attemptCount: 0, providerMessageId: "", lastError: "" }] };
async function setup(handler?: (p: string, o: any) => any, operator = false) {
  return featureHarness("./features/announcements/index.ts", "createAnnouncementsPage", async (p, o) => {
    const result = await handler?.(p, o); if (result !== undefined) return result;
    if (p === "/agents") return [agent, { ...agent, agentId: "agent-b" }];
    if (p === "/announcements" || p.startsWith("/announcements?")) return [item];
    if (p.startsWith("/announcements/targets?")) return [candidate, robot];
    if (p === "/announcements/a1") return item;
    throw new Error("Unexpected " + p);
  }, operator);
}
async function open(h: Awaited<ReturnType<typeof setup>>) { await h.page.refresh(); h.button("查看广播 a1").click(); await flush(); }
async function draft(h: Awaited<ReturnType<typeof setup>>) { await h.page.refresh(); h.input("announcement-agent", "agent-a", "change"); await flush(); h.button("创建广播草稿").click(); await flush(); h.input("announcement-prompt", "Generate update"); }

describe("announcement complete lifecycle", () => {
  for (const cryptoMode of ["random-values", "no-methods", "no-crypto"] as const) test(`all command actions work without randomUUID: ${cryptoMode}`, async () => {
    const failed = { ...item, revision: 5, status: "failed", targets: [{ ...item.targets[1], status: "dead_letter", lastError: "outcome_unknown: response lost" }] };
    let retryCount = 0;
    const h = await setup((p, o) => p === "/announcements/drafts" ? item : p === "/announcements/a1" && o?.method === "PATCH" ? { ...item, body: o.body.body, revision: 4 } : p.endsWith("/confirm") ? failed : p.endsWith("/retry") ? (++retryCount === 1 ? failed : { ...failed, status: "queued", targets: [{ ...failed.targets[0], status: "pending" }] }) : undefined);
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
    let randomReads = 0;
    const fallbackCrypto = { getRandomValues(bytes: Uint8Array) { expect(this).toBe(fallbackCrypto); ++randomReads; return bytes.fill(randomReads); } };
    const now = spyOn(Date, "now").mockReturnValue(123456789), random = spyOn(Math, "random").mockReturnValue(0.5);
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: cryptoMode === "random-values" ? fallbackCrypto : cryptoMode === "no-methods" ? {} : undefined });
    try {
      await draft(h); h.byId("announcement-target-0").checked = true; h.byId("announcement-target-0").dispatch("change");
      // Saving on leave also verifies that an unavailable API does not lose the draft.
      const leave = h.page.beforeLeave(); await flush(); h.button("保存后离开").click(); expect(await leave).toBe(true);
      const create = h.calls.find(c => c.path === "/announcements/drafts")!;
      expect(create.options.body).toEqual({ commandId: expect.any(String), agentId: "agent-a", targets: ["installation:room-uuid"], prompt: "Generate update" });
      h.input("announcement-body", "Edited body"); h.button("保存草稿").click(); await flush();
      expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body).toEqual({ commandId: expect.any(String), expectedRevision: 3, body: "Edited body" });
      const confirm = h.button("确认排队发送"); confirm.click(); await flush(); h.button("返回核对").click(); await flush();
      expect(h.calls.some(c => c.path.endsWith("/confirm"))).toBe(false);
      h.button("确认排队发送").click(); await flush(); h.button("确认发送").click(); await flush();
      expect(h.calls.find(c => c.path.endsWith("/confirm"))?.options.body).toEqual({ commandId: expect.any(String), expectedRevision: 4 });
      for (let i = 0; i < 2; i++) { const retry = h.button("核对后重试 Robot"); retry.click(); await flush(); const yes = h.button("确认重试发送"); yes.click(); yes.click(); await flush(); retry.click(); await flush(); }
      const writes = h.calls.filter(c => c.options?.method);
      expect(writes.map(c => [c.options.method, c.path])).toEqual([["POST", "/announcements/drafts"], ["PATCH", "/announcements/a1"], ["POST", "/announcements/a1/confirm"], ["POST", "/announcements/a1/targets/record-robot/retry"], ["POST", "/announcements/a1/targets/record-robot/retry"]]);
      expect(writes.slice(-2).map(c => c.options.body)).toEqual([{ commandId: expect.any(String) }, { commandId: expect.any(String) }]);
      const ids = writes.map(c => c.options.body.commandId); expect(ids.every(id => id.length > 0)).toBe(true); expect(new Set(ids).size).toBe(5);
      if (cryptoMode === "random-values") expect(randomReads).toBeGreaterThanOrEqual(5);
    } finally { Object.defineProperty(globalThis, "crypto", descriptor); now.mockRestore(); random.mockRestore(); h.dispose(); }
  });
  for (const diagnostic of ["outcome_unknown: access_token=private-token SEC0123456789abcdef", "http:private-token", "HTTPS:private-token", "accessToken=private-token", "access-token=private-token", "SEC0123456789abcdef", "SECRET=private-token", "fingerprint=private-token", "notify-robot:private-token", "plain".repeat(260) + " access_token=private-token"]) test(`credential-looking robot diagnostics are hidden: ${diagnostic.slice(0, 45)}`, async () => {
    const h = await setup(p => p === "/announcements/a1" ? { ...item, status: "failed", targets: [{ ...item.targets[1], status: "dead_letter", lastError: "outcome_unknown: " + diagnostic, providerMessageId: diagnostic, leaseOwner: diagnostic }] } : undefined);
    try { await open(h); expect(h.page.node.textContent).toContain("详情已隐藏"); expect(h.page.node.textContent).toContain("可能已送达"); expect(h.page.node.textContent).not.toContain("private-token"); expect(h.page.node.textContent).not.toContain("SEC0123456789abcdef"); expect(h.calls.every(c => !c.options?.method)).toBe(true); } finally { h.dispose(); }
  });
  test("plain robot errors remain inert and are bounded to the legacy diagnostic limit", async () => {
    const plain = 'message_rejected: <img src=x onerror="bad()"> ' + "plain detail ".repeat(100);
    const h = await setup(p => p === "/announcements/a1" ? { ...item, status: "failed", targets: [{ ...item.targets[1], status: "dead_letter", lastError: plain }] } : undefined);
    try { await open(h); const row = h.page.node.querySelectorAll(".field").find((row: any) => row.children[0]?.textContent.includes("错误")); expect(row.children[0].textContent).toBe("错误摘要（最多 1000 字）"); expect(row.children[1].textContent).toBe(plain.slice(0, 1000)); expect(h.page.node.querySelectorAll("img")).toHaveLength(0); } finally { h.dispose(); }
  });
  test("announcement action failures do not echo robot credentials", async () => {
    const h = await setup(p => { if (p.endsWith("/confirm")) throw new Error("outcome_unknown: access_token=private-token SEC0123456789abcdef"); });
    try { await open(h); h.button("确认排队发送").click(); await flush(); h.button("确认发送").click(); await flush(); expect(h.page.node.textContent).toContain("详情已隐藏"); expect(h.page.node.textContent).not.toContain("private-token"); expect(h.button("确认排队发送").disabled).toBe(true); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1); } finally { h.dispose(); }
  });
  test("announcement acceptance survives ordinary reload reselect and refresh after 409", async () => {
    let sends = 0; const h = await setup(p => { if (p.endsWith("/confirm")) { if (++sends === 1) throw { status: 409 }; return { ...item, status: "queued", revision: 5 }; } if (p === "/announcements/a1") return { ...item, revision: sends ? 4 : 3 }; });
    await open(h); h.button("确认排队发送").click(); await flush(); h.button("确认发送").click(); await flush();
    h.button("重新读取广播").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(true);
    h.button("查看广播 a1").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(true);
    h.button("刷新广播").click(); await flush(); h.button("查看广播 a1").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(true); expect(sends).toBe(1);
    h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(false); h.button("确认排队发送").click(); await flush(); expect(sends).toBe(1); h.button("确认发送").click(); await flush(); expect(sends).toBe(2); expect(h.calls.filter(c => c.path.endsWith("/confirm"))[1]?.options.body.expectedRevision).toBe(4); h.dispose();
  });
  test("announcement acceptance follows only the conflicted object across selection and unknown outcomes", async () => {
    const h = await setup(p => { if (p === "/announcements") return [item, { ...item, announcementId: "a2" }]; if (p === "/announcements/a2") return { ...item, announcementId: "a2" }; if (p.endsWith("/confirm")) throw new Error("unconfirmed delivery outcome"); });
    await open(h); h.button("确认排队发送").click(); await flush(); h.button("确认发送").click(); await flush();
    h.button("查看广播 a2").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(false);
    h.button("查看广播 a1").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(true); h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(false); expect(h.calls.filter(c => c.path.endsWith("/confirm"))).toHaveLength(1); h.dispose();
    const next = await setup(); await open(next); expect(next.button("确认排队发送").disabled).toBe(false); next.dispose();
  });
  test("ordinary conflict reread retains unsaved body and requires acceptance before save", async () => {
    let writes = 0; const h = await setup((p, o) => { if (p === "/announcements/a1" && o?.method === "PATCH") { if (++writes === 1) throw { status: 409 }; return { ...item, body: o.body.body, revision: 5 }; } if (p === "/announcements/a1") return { ...item, revision: writes ? 4 : 3 }; });
    await open(h); h.input("announcement-body", "Retain unsaved body"); h.button("保存草稿").click(); await flush(); h.button("重新读取广播").click(); await flush();
    expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(h.byId("announcement-body").value).toBe("Retain unsaved body"); expect(h.button("保存草稿").disabled).toBe(true);
    h.button("查看广播 a1").click(); await flush(); expect(h.byId("announcement-body").value).toBe("Retain unsaved body"); h.button("接受最新修订并保留草稿").click(); await flush(); expect(writes).toBe(1); h.button("保存草稿").click(); await flush(); expect(writes).toBe(2); expect(h.calls.filter(c => c.options?.method === "PATCH")[1]?.options.body).toMatchObject({ expectedRevision: 4, body: "Retain unsaved body" }); h.dispose();
  });
  test("draft Agent selector only includes enabled local facade Agents", async () => {
    const h = await setup(p => p === "/agents" ? [agent, { ...agent, agentId: "remote", kind: "qca", displayName: "Unsupported remote" }, { ...agent, agentId: "off", enabled: false, displayName: "Disabled Agent" }] : undefined); await h.page.refresh(); expect(h.byId("announcement-agent").textContent).not.toContain("Unsupported remote"); expect(h.byId("announcement-agent").textContent).not.toContain("Disabled Agent"); h.dispose();
  });
  test("unknown generation outcome preserves prompt and requires list review before another generation", async () => {
    const h = await setup(p => { if (p === "/announcements/drafts") throw new Error("connection lost"); }); await draft(h); h.byId("announcement-target-0").checked = true; h.byId("announcement-target-0").dispatch("change"); h.button("生成草稿（不发送）").click(); await flush();
    h.button("核对生成结果").click(); await flush(); expect(h.byId("announcement-prompt").value).toBe("Generate update"); h.button("确认重新生成草稿").click(); await flush(); h.button("已核对，允许重新生成").click(); await flush(); expect(h.calls.filter(c => c.path === "/announcements/drafts")).toHaveLength(1); expect(h.button("生成草稿（不发送）").disabled).toBe(false); h.dispose();
  });
  test("late candidates from old Agent are discarded with no implicit selection", async () => {
    const wait = deferred<any>(); const h = await setup(p => p === "/announcements/targets?agentId=agent-a" ? wait.promise : undefined); await h.page.refresh(); h.input("announcement-agent", "agent-a", "change"); await flush(); h.input("announcement-agent", "agent-b", "change"); await flush(); wait.resolve([{ ...candidate, displayName: "OLD PRIVATE TARGET" }]); await flush(); h.button("创建广播草稿").click(); await flush(); expect(h.page.node.textContent).not.toContain("OLD PRIVATE TARGET"); expect(h.byId("announcement-target-0").checked).toBe(false); h.dispose();
  });
  test("confirm conflict requires reread acceptance and a separate send confirmation", async () => {
    let changed = false; const h = await setup((p, o) => { if (p.endsWith("/confirm")) { if (!changed) { changed = true; throw { status: 409 }; } return { ...item, status: "queued", revision: 5 }; } if (p === "/announcements/a1" && changed) return { ...item, revision: 4 }; });
    await open(h); h.button("确认排队发送").click(); await flush(); h.button("确认发送").click(); await flush(); expect(h.button("确认排队发送").disabled).toBe(true);
    h.button("读取最新修订").click(); await flush(); h.button("接受最新修订并保留草稿").click(); await flush(); expect(h.calls.filter(c => c.path.endsWith("/confirm"))).toHaveLength(1);
    h.button("确认排队发送").click(); await flush(); h.button("确认发送").click(); await flush(); expect(h.calls.filter(c => c.path.endsWith("/confirm"))[1]?.options.body.expectedRevision).toBe(4); h.dispose();
  });
  test("unknown announcement status never enables send and all hostile DTO text is inert", async () => {
    const h = await setup(p => p === "/announcements/a1" ? { ...item, status: "future", body: "<script>unsafe()</script>", title: "<img onerror=bad()>", targets: [{ ...item.targets[0], status: "future", lastError: "<iframe src=evil>" }] } : undefined);
    await open(h); expect(h.page.node.textContent).toContain("状态未知"); expect(h.page.node.querySelectorAll("script,img,iframe")).toHaveLength(0); expect(h.page.node.querySelectorAll("button").some((b: any) => b.textContent === "确认排队发送")).toBe(false); h.dispose();
  });
  test("dispose cancels dirty dialog and guarded late detail cannot update", async () => {
    const h = await setup(); await open(h); h.input("announcement-body", "Private draft"); const text = h.byId("announcement-body"); const leave = h.page.beforeLeave(); await flush(); h.page.dispose(); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(await leave).toBe(false); expect(text.value).toBe("");
    const wait = deferred<any>(); const h2 = await setup(p => p === "/announcements/a1" ? wait.promise : undefined); await h2.page.refresh(); h2.button("查看广播 a1").click(); await flush(); const before = h2.page.node.textContent; h2.context.guard = () => { throw new DOMException("account changed", "AbortError"); }; wait.resolve(item); await flush(); expect(h2.page.node.textContent).toBe(before); h2.dispose();
  });
  test("generation does not send; no implicit target; candidate ids canonicalized", async () => {
    const h = await setup((p, o) => p === "/announcements/drafts" ? item : p === "/announcements/a1" && o?.method === "PATCH" ? { ...item, body: o.body.body, revision: 4 } : p.endsWith("/confirm") ? { ...item, status: "queued", revision: 5 } : undefined);
    expect(h.calls).toHaveLength(0); await draft(h); expect(h.byId("announcement-target-0").checked).toBe(false); expect(h.byId("announcement-target-1").checked).toBe(false); expect(h.button("生成草稿（不发送）").disabled).toBe(true);
    h.byId("announcement-target-0").checked = true; h.byId("announcement-target-0").dispatch("change"); h.byId("announcement-target-1").checked = true; h.byId("announcement-target-1").dispatch("change");
    h.button("生成草稿（不发送）").click(); await flush(); const create = h.calls.find(c => c.path === "/announcements/drafts"); expect(create?.options.body).toMatchObject({ agentId: "agent-a", targets: ["installation:room-uuid", "robot:robot-uuid"], prompt: "Generate update" }); expect(typeof create?.options.body.commandId).toBe("string"); expect(h.calls.some(c => c.path.endsWith("/confirm"))).toBe(false);
    h.input("announcement-body", "Edited <script>bad()</script>"); h.button("保存草稿").click(); await flush(); expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body).toMatchObject({ expectedRevision: 3, body: "Edited <script>bad()</script>" });
    h.button("确认排队发送").click(); await flush(); expect(h.document.body.textContent).toContain("room-uuid"); h.button("确认发送").click(); await flush(); expect(h.calls.find(c => c.path.endsWith("/confirm"))?.options.body.expectedRevision).toBe(4); expect(h.notices.join()).toContain("排队"); expect(h.page.node.querySelectorAll("script")).toHaveLength(0); h.dispose();
  });
  test("agent changes clear selected candidates and invalidate old controls", async () => {
    const h = await setup(); await draft(h); const old = h.byId("announcement-target-0"); old.checked = true; old.dispatch("change");
    const leaving = h.page.beforeLeave(); await flush(); h.button("放弃修改").click(); expect(await leaving).toBe(true);
    h.input("announcement-agent", "agent-b", "change"); await flush(); h.button("创建广播草稿").click(); await flush(); expect(h.byId("announcement-target-0").checked).toBe(false); old.dispatch("change"); expect(h.byId("announcement-target-0").checked).toBe(false); h.dispose();
  });
  test("draft CAS conflict preserves body, requires explicit latest acceptance and another save", async () => {
    let revision = 3, writes = 0;
    const h = await setup((p, o) => { if (p !== "/announcements/a1") return; if (o?.method === "PATCH") { writes++; if (writes === 1) { revision = 4; throw { status: 409 }; } return { ...item, revision: 5, body: o.body.body }; } return { ...item, revision }; });
    await open(h); h.input("announcement-body", "Keep my text"); h.button("保存草稿").click(); await flush(); expect(h.byId("announcement-body").value).toBe("Keep my text"); expect(h.button("保存草稿").disabled).toBe(true);
    h.button("读取最新修订").click(); await flush(); h.button("接受最新修订并保留草稿").click(); await flush(); expect(writes).toBe(1); h.button("保存草稿").click(); await flush(); expect(h.calls.filter(c => c.options?.method === "PATCH")[1]?.options.body.expectedRevision).toBe(4); h.dispose();
  });
  test("operator cannot edit or confirm agent_request drafts", async () => {
    const h = await setup(p => p === "/announcements/a1" ? { ...item, origin: "agent_request", request: { displayName: "Creator", senderId: "creator", installationId: "room", confirmCode: "ABCD", expiresAt: 100, sourceKind: "conversation", sourceId: "source" } } : undefined, true);
    await open(h); expect(h.page.node.textContent).toContain("原会话"); expect(h.document.querySelector("#announcement-body")).toBeNull(); expect(h.page.node.querySelectorAll("button").some((b: any) => b.textContent === "确认排队发送")).toBe(false); h.dispose();
  });
  test("unknown robot delivery warns and retry uses durable target id exactly once", async () => {
    const unknown = { ...item, status: "failed", targets: [{ ...item.targets[1], status: "dead_letter", lastError: "outcome_unknown timeout", providerMessageId: "provider-receipt" }] };
    const h = await setup(p => p === "/announcements/a1" ? unknown : p.endsWith("/retry") ? { ...unknown, status: "queued", targets: [{ ...unknown.targets[0], status: "pending" }] } : undefined);
    await open(h); expect(h.page.node.textContent).toContain("可能已送达"); expect(h.page.node.textContent).toContain("provider-receipt"); h.button("核对后重试 Robot").click(); await flush(); expect(h.document.body.textContent).toContain("重复发送"); h.button("确认重试发送").click(); await flush(); expect(h.calls.filter(c => c.path.endsWith("/retry"))).toHaveLength(1); expect(h.calls.find(c => c.path.endsWith("/retry"))?.path).toBe("/announcements/a1/targets/record-robot/retry"); h.dispose();
  });
  test("dirty leave offers stay/save/discard and pending generation blocks leave", async () => {
    const pending = deferred<any>(); const h = await setup(p => p === "/announcements/drafts" ? pending.promise : undefined); await draft(h);
    const leave = h.page.beforeLeave(); await flush(); h.button("留在此页").click(); expect(await leave).toBe(false);
    h.byId("announcement-target-0").checked = true; h.byId("announcement-target-0").dispatch("change"); h.button("生成草稿（不发送）").click(); await flush(); expect(await h.page.beforeLeave()).toBe(false); pending.resolve(item); await flush(); h.dispose();
    const h2 = await setup((p, o) => p === "/announcements/a1" && o?.method === "PATCH" ? { ...item, body: o.body.body } : undefined); await open(h2); h2.input("announcement-body", "New text"); const saved = h2.page.beforeLeave(); await flush(); h2.button("保存后离开").click(); expect(await saved).toBe(true); h2.dispose();
  });
  test("late generation response and detached confirm cannot mutate after disposal", async () => {
    const pending = deferred<any>(); const h = await setup(p => p === "/announcements/drafts" ? pending.promise : undefined); await draft(h); h.byId("announcement-target-0").checked = true; h.byId("announcement-target-0").dispatch("change"); const old = h.button("生成草稿（不发送）"); old.click(); await flush(); h.dispose(); pending.resolve(item); await flush(); old.click(); await flush(); expect(h.page.node.textContent).toBe(""); expect(h.calls.filter(c => c.path === "/announcements/drafts")).toHaveLength(1);
  });
});
