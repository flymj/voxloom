import { describe, test, expect } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { fakeAgent } from "./support/app-harness.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { agentAssistantHash, parseRoute, routeHash } from "../../src/admin/console/client/core/routes.ts";
import { confirmText, describeChange, failureOf, lineDiff, summarizeKeys, type ChangeItem } from "../../src/admin/console/client/features/agent-assistant/model.ts";

const ID = "agent_fake_one";
const agent = (extra: Record<string, unknown> = {}) => fakeAgent({ agentId: ID, displayName: "客服助手", revision: 3, ...extra });
const kbItem: ChangeItem = { key: "knowloomKbs+:kb-sales", field: "knowloomKbs", tier: "confirm", before: null, after: "kb-sales" };
const modelItem: ChangeItem = { key: "modelId", field: "modelId", tier: "confirm", before: "fake-model", after: "fake-plain" };
const nameItem: ChangeItem = { key: "displayName", field: "displayName", tier: "direct", before: "客服助手", after: "销售助手" };
const instrItem: ChangeItem = { key: "instructions", field: "instructions", tier: "direct", before: "第一行\n第二行\n第三行", after: "第一行\n改过的第二行\n第三行\n第四行" };
const proposal = (items: ChangeItem[], extra: Record<string, unknown> = {}) => ({ reply: "已为您准备好修改。", revision: 3, proposal: { patch: { displayName: "销售助手", knowloomKbs: ["kb-sales"] }, rationale: "按您的要求调整名称并关联销售知识库", items, confirmKeys: items.filter(i => i.tier === "confirm").map(i => i.key), skipped: [], ...extra } });
const apiError = (status: number, code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { status, code, extra });
const revisions = [
  { revision: 3, createdAt: Date.UTC(2026, 9, 9, 3, 0, 0), changedKeys: ["displayName", "knowloomKbs+:kb-sales"], source: "assistant" },
  { revision: 2, createdAt: Date.UTC(2026, 9, 8, 3, 0, 0), changedKeys: ["limits.maxTaskRuntimeSeconds"], source: "console" },
  { revision: 1, createdAt: Date.UTC(2026, 9, 7, 3, 0, 0), changedKeys: [], source: "unknown" },
];
type Handler = (path: string, options: any) => unknown;
const changed: any[] = [];
async function open(handler?: Handler, current = agent()) {
  const h = await featureHarness("./features/agent-assistant/index.ts", "createAgentAssistantPage", async (path, options) => {
    const custom = handler?.(path, options); if (custom !== undefined) return custom;
    if (path === "/agents") return [current];
    if (path.startsWith(`/agents/${ID}/revisions?`)) return { revisions };
    if (path === `/agents/${ID}/revisions/2`) return agent({ revision: 2, displayName: "旧名字", instructions: "旧指令", limits: { maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: 300, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null } });
    return {};
  }, false, [ID, {}, { onAgentChanged: (value: any) => changed.push(value) }]);
  changed.length = 0;
  await h.page.refresh(); await flush(); return h;
}
const posts = (h: any, suffix: string) => h.calls.filter((c: any) => c.options?.method === "POST" && c.path.endsWith(suffix));
const text = (h: any) => h.page.node.textContent as string;
const say = async (h: any, message: string) => { h.input("assistant-input", message); h.button("发送").click(); await flush(); };
const box = (h: any, label: string, checked = true) => { const node = h.document.body.querySelectorAll("input").find((n: any) => n.getAttribute("aria-label") === label); expect(node, label).toBeDefined(); node.checked = checked; node.dispatch("change"); };
const byLabel = (h: any, label: string) => h.document.body.querySelectorAll("button").find((n: any) => n.getAttribute("aria-label") === label);
const kbLabel = "我确认为该 Agent 新增知识库 kb-sales", modelLabel = "我确认将使用的模型由 fake-model 改为 fake-plain";
const applyButton = (h: any) => h.button("应用修改");

describe("配置助手 header, history and wording", () => {
  test("the drawer content shows the Agent name and revision; history moved to the editor header and the page has no back button", async () => {
    const h = await open();
    const t = text(h);
    for (const part of ["配置助手 · 客服助手", "revision 3", "对话", "修改提议"]) expect(t).toContain(part);
    for (const gone of ["版本记录", "恢复到此版本", "返回 Agent 配置"]) expect(t).not.toContain(gone);
    expect(h.calls.some((c: any) => c.path.includes("/revisions"))).toBe(false);
    expect(h.document.body.querySelectorAll("button").some((b: any) => b.textContent === "返回 Agent 配置")).toBe(false);
    h.dispose();
  });
  test("confirmation text is generated from the item, not from model text", () => {
    expect(confirmText(kbItem)).toBe(kbLabel);
    expect(confirmText({ ...kbItem, key: "capabilityPacks+:coding", field: "capabilityPacks", after: "coding" })).toContain("新增能力 coding");
    expect(confirmText({ key: "limits.maxToolCallsPerTask", field: "limits", tier: "confirm", before: 10, after: null })).toBe("我确认调高「每任务工具调用次数」：10 → 继承默认");
    expect(confirmText({ key: "pzoneAccess", field: "pzoneAccess", tier: "confirm", before: "off", after: "public" })).toBe("我确认放宽聊天访问范围：仅自己 → 匿名访客");
    expect(summarizeKeys(["a", "b", "c", "d", "e"].map(k => "modelId"), 2)).toContain("等 5 项");
  });
  test("diff helpers: line diff, element and key diffs", () => {
    expect(lineDiff("a\nb", "a\nc").filter(l => l.kind !== "same")).toEqual([{ kind: "del", text: "b" }, { kind: "add", text: "c" }]);
    expect(describeChange({ key: "x", field: "x", tier: "direct", before: ["a", "b"], after: ["b", "c"] })).toEqual({ kind: "elements", added: ["c"], removed: ["a"] });
    expect(describeChange({ key: "serviceProfile", field: "serviceProfile", tier: "direct", before: { tagline: "旧", intro: "x" }, after: { tagline: "新", intro: "x" } })).toEqual({ kind: "keys", changes: [{ key: "tagline", before: "旧", after: "新" }] });
  });
  test("the route parses, round-trips and the console error layer keeps assistant error facts", () => {
    expect(parseRoute("#agents/" + ID + "/assistant")).toEqual({ page: "feature", root: "agents", key: "agentAssistant", id: ID });
    expect(routeHash(parseRoute("#agents/a%20b/assistant"))).toBe(agentAssistantHash("a b"));
    expect(parseRoute("#agents/new/assistant")).toEqual({ page: "not-found" });
    const error = responseError(409, { code: "confirmation_required", message: "SERVER TEXT", items: [kbItem] });
    expect(error.code).toBe("confirmation_required"); expect(error.message).not.toContain("SERVER"); expect(error.extra).toEqual({ items: [kbItem] });
    expect(responseError(502, { code: "assistant_failed" }).code).toBe("assistant_failed");
    expect(failureOf(error).items).toEqual([kbItem]);
  });
});

describe("对话与修改提议", () => {
  test("sending shows busy text, posts expectedRevision with history, then renders the proposal with items and badges", async () => {
    const gate = deferred<unknown>();
    const h = await open((path, options) => options?.method === "POST" && path.endsWith("/assistant/message") ? gate.promise : undefined);
    await say(h, "改名并关联销售知识库");
    expect(text(h)).toContain("助手正在思考…"); expect(h.button("发送").disabled).toBe(true);
    expect(posts(h, "/assistant/message")[0].options.body).toEqual({ expectedRevision: 3, messages: [], message: "改名并关联销售知识库" });
    gate.resolve(proposal([nameItem, kbItem, instrItem])); await flush();
    const t = text(h);
    for (const part of ["已为您准备好修改。", "按您的要求调整名称并关联销售知识库", "Agent 名称", "客服助手", "销售助手", "知识库", "+ 新增 kb-sales", "直接生效", "需要确认", "+ 改过的第二行", "- 第二行", "+ 第四行", kbLabel]) expect(t).toContain(part);
    expect(t).not.toContain("助手正在思考…");
    // The second message carries the earlier turns.
    await say(h, "再确认一下");
    expect(posts(h, "/assistant/message")[1].options.body.messages).toEqual([{ role: "user", text: "改名并关联销售知识库" }, { role: "assistant", text: "已为您准备好修改。" }]);
    h.dispose();
  });
  test("only the last 12 turns are sent; Enter sends and Shift+Enter does not", async () => {
    const h = await open((path, options) => options?.method === "POST" && path.endsWith("/assistant/message") ? { reply: "好的", revision: 3 } : undefined);
    const input = h.input("assistant-input", "第 0 条");
    input.dispatch("keydown", { key: "Enter", shiftKey: true }); await flush(); expect(posts(h, "/assistant/message")).toHaveLength(0);
    input.dispatch("keydown", { key: "Enter", shiftKey: false }); await flush(); expect(posts(h, "/assistant/message")).toHaveLength(1);
    for (let i = 1; i < 10; i++) await say(h, `第 ${i} 条`);
    const last = posts(h, "/assistant/message").at(-1).options.body;
    expect(last.messages).toHaveLength(12); expect(last.messages[0]).toEqual({ role: "user", text: "第 3 条" });
    h.dispose();
  });
  test("apply stays disabled until every confirm item is checked, then posts exactly the acknowledged keys and refreshes", async () => {
    let applied = false;
    const h = await open((path, options) => {
      if (path.endsWith("/assistant/message")) return proposal([nameItem, kbItem, modelItem]);
      if (path.endsWith("/assistant/apply")) { applied = true; return { agent: agent({ revision: 4, displayName: "销售助手" }), items: [nameItem, kbItem, modelItem] }; }
      if (applied && path.includes("/revisions?")) return { revisions: [{ revision: 4, createdAt: Date.UTC(2026, 9, 9, 4), changedKeys: ["displayName"], source: "assistant" }, ...revisions] };
      return undefined;
    });
    await say(h, "改");
    expect(applyButton(h).disabled).toBe(true);
    box(h, kbLabel); expect(applyButton(h).disabled).toBe(true);
    box(h, modelLabel); expect(applyButton(h).disabled).toBe(false);
    box(h, kbLabel, false); expect(applyButton(h).disabled).toBe(true);
    box(h, kbLabel);
    h.button("应用修改").click(); await flush();
    const call = posts(h, "/assistant/apply")[0];
    expect(call.options.body).toEqual({ expectedRevision: 3, patch: { displayName: "销售助手", knowloomKbs: ["kb-sales"] }, acknowledged: ["knowloomKbs+:kb-sales", "modelId"], source: "assistant" });
    expect(text(h)).toContain("已生成 revision 4"); expect(text(h)).toContain("revision 4");
    expect(h.document.body.querySelectorAll("button").some((b: any) => b.textContent === "应用修改")).toBe(false);
    expect(changed).toHaveLength(1); expect(changed[0].revision).toBe(4);
    // The next message uses the new revision.
    await say(h, "继续");
    expect(posts(h, "/assistant/message").at(-1).options.body.expectedRevision).toBe(4);
    h.dispose();
  });
  test("a proposal with only direct items can be applied at once; discard clears it", async () => {
    const h = await open((path) => path.endsWith("/assistant/message") ? proposal([nameItem]) : undefined);
    await say(h, "改名");
    expect(applyButton(h).disabled).toBe(false);
    h.button("放弃").click(); expect(h.document.body.querySelectorAll("button").some((b: any) => b.textContent === "应用修改")).toBe(false); expect(text(h)).toContain("已放弃这份提议"); expect(posts(h, "/assistant/apply")).toHaveLength(0);
    h.dispose();
  });
  test("skipped fields are listed as editor-only", async () => {
    const h = await open((path) => path.endsWith("/assistant/message") ? proposal([nameItem], { skipped: ["kind", "a2aCardUrl"] }) : undefined);
    await say(h, "改");
    expect(text(h)).toContain("类型：需在 Agent 编辑器中修改"); expect(text(h)).toContain("Agent Card 地址：需在 Agent 编辑器中修改");
    h.dispose();
  });
  test("409 confirmation_required re-renders the server's items and requires confirmation again", async () => {
    let first = true;
    const h = await open((path) => {
      if (path.endsWith("/assistant/message")) return proposal([nameItem]);
      if (path.endsWith("/assistant/apply")) {
        if (first) { first = false; throw apiError(409, "confirmation_required", { items: [nameItem, modelItem] }); }
        return { agent: agent({ revision: 4 }), items: [nameItem, modelItem] };
      }
      return undefined;
    });
    await say(h, "改");
    h.button("应用修改").click(); await flush();
    expect(text(h)).toContain("需要确认的项目有变化"); expect(text(h)).toContain(modelLabel);
    expect(applyButton(h).disabled).toBe(true);
    box(h, modelLabel);
    h.button("应用修改").click(); await flush();
    expect(posts(h, "/assistant/apply")[1].options.body.acknowledged).toEqual(["modelId"]);
    expect(text(h)).toContain("已生成 revision 4");
    h.dispose();
  });
  test("revision_conflict keeps the proposal and offers a reload; after reload it must be re-checked", async () => {
    let revision = 3;
    const h = await open((path) => {
      if (path === "/agents") return [agent({ revision })];
      if (path.endsWith("/assistant/message")) return proposal([nameItem]);
      if (path.endsWith("/assistant/apply")) { revision = 5; throw apiError(409, "revision_conflict"); }
      return undefined;
    });
    await say(h, "改名");
    h.button("应用修改").click(); await flush();
    expect(text(h)).toContain("Agent 已被修改"); expect(text(h)).toContain("销售助手");
    expect(applyButton(h).disabled).toBe(false); // still the same proposal; the next write is refused by the server until reloaded
    const reload = byLabel(h, "重新读取 Agent 最新版本"); expect(reload).toBeDefined();
    reload.click(); await flush();
    expect(text(h)).toContain("revision 5"); expect(text(h)).toContain("重新核对");
    expect(applyButton(h).disabled).toBe(true);
    box(h, "我已按最新版本重新核对此提议");
    expect(applyButton(h).disabled).toBe(false);
    h.dispose();
  });
  test.each([
    ["assistant_unavailable", "不可用"], ["assistant_model_unavailable", "不会改用其他模型"], ["assistant_failed", "调用模型失败"], ["revision_conflict", "重新读取"],
  ])("send error %s is rendered in Chinese", async (code, part) => {
    const h = await open((path) => { if (path.endsWith("/assistant/message")) throw apiError(code === "revision_conflict" ? 409 : 500, code); return undefined; });
    await say(h, "改");
    expect(text(h)).toContain(part); expect(text(h)).not.toContain(code);
    expect(!!byLabel(h, "重新读取 Agent 最新版本")).toBe(code === "revision_conflict");
    // errors never join the history sent next time
    h.dispose();
  });
  test("assistant_field_not_allowed on apply names the fields", async () => {
    const h = await open((path) => { if (path.endsWith("/assistant/message")) return proposal([nameItem]); if (path.endsWith("/assistant/apply")) throw apiError(400, "assistant_field_not_allowed", { fields: ["kind"] }); return undefined; });
    await say(h, "改"); h.button("应用修改").click(); await flush();
    expect(text(h)).toContain("不能改动的字段：类型");
    h.dispose();
  });
});

