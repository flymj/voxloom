import { describe, test, expect } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { fakeAgent } from "./support/app-harness.ts";

const ID = "agent_fake_one";
const agent = (extra: Record<string, unknown> = {}) => fakeAgent({ agentId: ID, displayName: "客服助手", revision: 3, ...extra });
const kbItem = { key: "knowloomKbs+:kb-sales", field: "knowloomKbs", tier: "confirm", before: null, after: "kb-sales" };
const modelItem = { key: "modelId", field: "modelId", tier: "confirm", before: "fake-model", after: "fake-plain" };
const kbLabel = "我确认为该 Agent 新增知识库 kb-sales", modelLabel = "我确认将使用的模型由 fake-model 改为 fake-plain";
const apiError = (status: number, code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { status, code, extra });
const revisions = [
  { revision: 3, createdAt: Date.UTC(2026, 9, 9, 3, 0, 0), changedKeys: ["displayName", "knowloomKbs+:kb-sales"], source: "assistant" },
  { revision: 2, createdAt: Date.UTC(2026, 9, 8, 3, 0, 0), changedKeys: ["limits.maxTaskRuntimeSeconds"], source: "console" },
  { revision: 1, createdAt: Date.UTC(2026, 9, 7, 3, 0, 0), changedKeys: [], source: "unknown" },
];
const changed: Array<{ revision: number; note: string | undefined }> = [];
async function open(handler?: (path: string, options: any) => unknown) {
  changed.length = 0;
  const h = await featureHarness("./features/agent-assistant/history.ts", "createAgentHistory", async (path, options) => {
    const custom = handler?.(path, options); if (custom !== undefined) return custom;
    if (path.startsWith(`/agents/${ID}/revisions?`)) return { revisions };
    if (path === `/agents/${ID}/revisions/2`) return agent({ revision: 2, displayName: "旧名字", instructions: "旧指令", limits: { maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: 300, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null } });
    return {};
  }, false, [ID, { current: () => agent(), onAgentChanged: (value: any, note?: string) => changed.push({ revision: value.revision, note }) }]);
  return h;
}
const posts = (h: any, suffix: string) => h.calls.filter((c: any) => c.options?.method === "POST" && c.path.endsWith(suffix));
const body = (h: any) => h.document.body.textContent as string;
const byLabel = (h: any, label: string) => h.document.body.querySelectorAll("button").find((n: any) => n.getAttribute("aria-label") === label);
const box = (h: any, label: string, checked = true) => { const node = h.document.body.querySelectorAll("input").find((n: any) => n.getAttribute("aria-label") === label); expect(node, label).toBeDefined(); node.checked = checked; node.dispatch("change"); };

describe("历史 dropdown", () => {
  test("loads lazily on first open and lists source, time and Chinese key summaries", async () => {
    const h = await open();
    expect(h.calls).toHaveLength(0);
    h.button("历史").click(); await flush();
    expect(h.calls.map((c: any) => c.path)).toEqual([`/agents/${ID}/revisions?limit=50`]);
    for (const part of ["revision 3", "当前", "编辑器", "未知", "新增知识库 kb-sales", "单任务执行上限（秒）", new Date(revisions[0]!.createdAt).toLocaleString("zh-CN")]) expect(body(h)).toContain(part);
    expect(byLabel(h, "查看 revision 2 的配置")).toBeDefined();
    h.dispose();
  });
  test("a failed read says so in Chinese", async () => {
    const h = await open(path => { if (path.includes("/revisions?")) throw apiError(500, "assistant_failed"); return undefined; });
    h.button("历史").click(); await flush();
    expect(body(h)).toContain("版本记录读取失败"); h.dispose();
  });
  test("查看 shows the revision read-only; the current revision has no restore", async () => {
    const h = await open(); h.button("历史").click(); await flush();
    byLabel(h, "查看 revision 2 的配置").click(); await flush();
    for (const part of ["revision 2（只读）", "旧名字", "旧指令", "单任务执行上限（秒）：300"]) expect(body(h)).toContain(part);
    expect(byLabel(h, "恢复到 revision 2")).toBeDefined();
    h.button("关闭").click(); byLabel(h, "查看 revision 3 的配置").click(); await flush();
    expect(byLabel(h, "恢复到 revision 3")).toBeUndefined();
    h.dispose();
  });
  test("restore asks first, posts acknowledged [], reports the new revision and lists skipped fields", async () => {
    const h = await open(path => path.endsWith("/restore") ? { agent: agent({ revision: 4 }), items: [], skipped: ["enabled"] } : undefined);
    h.button("历史").click(); await flush(); byLabel(h, "查看 revision 2 的配置").click(); await flush();
    byLabel(h, "恢复到 revision 2").click(); await flush();
    expect(posts(h, "/restore")).toHaveLength(0);
    h.button("取消").click(); await flush(); expect(posts(h, "/restore")).toHaveLength(0);
    byLabel(h, "恢复到 revision 2").click(); await flush(); h.button("确认恢复").click(); await flush();
    expect(posts(h, "/restore")[0].options.body).toEqual({ revision: 2, expectedRevision: 3, acknowledged: [] });
    expect(changed).toHaveLength(1); expect(changed[0]!.revision).toBe(4); expect(changed[0]!.note).toContain("状态");
    h.dispose();
  });
  test("restore confirmation_required shows checkboxes and retries with the acknowledged keys", async () => {
    let tries = 0;
    const h = await open(path => {
      if (!path.endsWith("/restore")) return undefined;
      if (tries++ === 0) throw apiError(409, "confirmation_required", { items: [kbItem, modelItem] });
      return { agent: agent({ revision: 4 }), items: [kbItem, modelItem], skipped: [] };
    });
    h.button("历史").click(); await flush(); byLabel(h, "查看 revision 2 的配置").click(); await flush();
    byLabel(h, "恢复到 revision 2").click(); await flush(); h.button("确认恢复").click(); await flush();
    expect(body(h)).toContain("恢复到 revision 2 需要确认"); expect(body(h)).toContain(kbLabel);
    expect(h.button("确认并恢复").disabled).toBe(true);
    box(h, kbLabel); expect(h.button("确认并恢复").disabled).toBe(true);
    box(h, modelLabel); expect(h.button("确认并恢复").disabled).toBe(false);
    h.button("确认并恢复").click(); await flush();
    expect(posts(h, "/restore")[1].options.body).toEqual({ revision: 2, expectedRevision: 3, acknowledged: ["knowloomKbs+:kb-sales", "modelId"] });
    expect(changed.map(item => item.revision)).toEqual([4]);
    h.dispose();
  });
});
