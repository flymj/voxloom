// T5: the rehearsal banners and badges on Home, 我的任务 (list + detail) and 我的账号.
import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", other = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const ids = ["69e72947-4cc6-4ba9-a9ee-d9f6513906ae", "d3995b28-41da-4277-aa4b-ae7c2d6d11c3"];
const opId = "0b7c3a52-6f3e-4c1a-9a47-5d7c2f1e8b90", approvalId = "42f6a8ce-b9d9-4dab-9fb7-72cfed097928";
const BANNER = "演练模式";
const task = (id: string, status: string, extra: Record<string, unknown> = {}, input = "整理本周周报"): any => ({
  request: { requestId: id, userId: owner, source: { provider: "web", connectionScope: "web:x", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: other, agentId: "a-one", revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [{ provider: "dws", generation: null, identity: null }], createdAt: Date.now() - 5 * 60_000, revision: 5, revokedAt: null },
  input, status, approvals: [], title: input, attention: null, result: null, question: null, ...extra });
const agents = [{ ownerAccountId: other, agentId: "a-one", revision: 3, name: "周报助手", access: "use", serviceProfile: null }];
const op = (actionId: string, result: unknown) => ({ operationId: opId, actionId, outcome: "completed", result, truncated: false, completedAt: Date.now(), rehearsal: true });
const cls = (h: any, name: string) => h.page.node.querySelectorAll("." + name);
const text = (h: any) => h.page.node.textContent as string;

async function tasksPage(options: { rehearsal: boolean; tasks: any[]; detail?: any; taskId?: string }) {
  const handler = async (path: string) => {
    if (path === "/api/auth/v1/agents") return agents;
    if (path === "/api/auth/v1/personal-tasks/summary") return { all: options.tasks.length, attention: 0, running: 0, done: 0, ...(options.rehearsal ? { rehearsal: true } : {}) };
    if (path.startsWith("/api/auth/v1/personal-tasks?")) return options.tasks;
    const id = path.split("/").at(-1); const found = options.detail ?? options.tasks.find(t => t.request.requestId === id); if (found) return found;
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [options.taskId], owner);
  await h.page.refresh(); await flush();
  return h;
}

describe("我的任务", () => {
  test("a banner is shown on the list when the mode is on, and not otherwise", async () => {
    const on = await tasksPage({ rehearsal: true, tasks: [task(ids[0]!, "running")] });
    expect(cls(on, "rehearsal-banner")).toHaveLength(1);
    expect(cls(on, "rehearsal-banner")[0].textContent).toContain(BANNER);
    expect(cls(on, "rehearsal-banner")[0].textContent).toContain("不会连接 DWS");
    const off = await tasksPage({ rehearsal: false, tasks: [task(ids[0]!, "running")] });
    expect(cls(off, "rehearsal-banner")).toHaveLength(0);
    expect(text(off)).not.toContain(BANNER);
  });
  test("a rehearsal task has a 演练 badge in the list; a real task does not", async () => {
    const h = await tasksPage({ rehearsal: false, tasks: [task(ids[0]!, "running", { rehearsal: true }), task(ids[1]!, "running")] });
    const rows = cls(h, "vl-row");
    expect(rows[0].textContent).toContain("演练");
    expect(rows[1].textContent).not.toContain("演练");
    expect(rows[0].querySelectorAll(".rehearsal-badge")).toHaveLength(1);
  });
  test("the detail repeats the banner for a rehearsal task even when the mode flag is now off, and says it is a rehearsal", async () => {
    const h = await tasksPage({ rehearsal: false, taskId: ids[0]!, tasks: [task(ids[0]!, "running", { rehearsal: true })] });
    const detail = cls(h, "detail")[0];
    expect(detail.querySelectorAll(".rehearsal-badge").length).toBeGreaterThan(0);
    expect(detail.textContent).toContain("演练任务");
  });
  test("the detail shows the read notice and the write notice instead of 已创建", async () => {
    const result = { text: "完成", completedAt: Date.now() };
    const read = op("dws.doc.search", { rehearsal: true, notice: "演练数据，非真实结果", items: [{ title: "示例文档（演练）", url: "https://example.invalid/rehearsal" }] });
    const write = { ...op("dws.todo.self.create", { rehearsal: true, executed: false, notice: "演练：未执行任何真实操作" }), operationId: "5a1d8c3e-2b47-4e9f-8c6a-1f0e9d7b3a42" };
    const h = await tasksPage({ rehearsal: true, taskId: ids[0]!, tasks: [task(ids[0]!, "completed", { rehearsal: true, result, operations: [read, write] })] });
    const body = cls(h, "task-body")[0].textContent as string;
    expect(body).toContain("演练数据，非真实结果");
    expect(body).toContain("示例文档（演练）");
    expect(body).toContain("演练：未执行任何真实操作");
    expect(body).not.toContain("已创建");
  });
  test("a real task still shows 已创建 for a write", async () => {
    const write = op("dws.todo.self.create", { result: { id: "t-1" } }); delete (write as any).rehearsal;
    const h = await tasksPage({ rehearsal: false, taskId: ids[0]!, tasks: [task(ids[0]!, "completed", { result: { text: "完成", completedAt: Date.now() }, operations: [write] })] });
    expect(cls(h, "task-body")[0].textContent).toContain("已创建");
  });
  test("an approval with a null binding generation is accepted (rehearsal tasks pin no account)", async () => {
    const approval = { operationId: opId, requestId: ids[0], actionId: "dws.todo.self.create", digest: "b".repeat(64), provider: "dws", bindingGeneration: null, approvalClass: "caller_exact", targetSummary: "Exact destination", effectSummary: "Create the TODO", approvalId, operationRevision: 1, revision: 7, state: "pending", createdAt: 1700000000000, expiresAt: 1800000000000 };
    const h = await tasksPage({ rehearsal: true, taskId: ids[0]!, tasks: [task(ids[0]!, "waiting_for_approval", { rehearsal: true, attention: "confirm", approvals: [approval] })] });
    expect(cls(h, "action-needed")[0].textContent).toContain("待你确认一项操作");
    expect(cls(h, "action-needed")[0].textContent).toContain("演练");
  });
  test("a malformed rehearsal field is a read error, not a guess", async () => {
    const h = await tasksPage({ rehearsal: false, tasks: [task(ids[0]!, "running", { rehearsal: "yes" })] });
    expect(cls(h, "task-row")).toHaveLength(0);
  });
});

describe("首页", () => {
  async function home(rehearsal: boolean | Error, tasks: any[] = []) {
    const handler = async (path: string, options?: any) => {
      if (options?.method === "POST") return task(ids[0]!, "queued");
      if (path === "/api/auth/v1/agents") return agents;
      if (path === "/api/auth/v1/personal-tasks?limit=30") return tasks;
      if (path === "/api/auth/v1/personal-tasks?limit=20&filter=attention") return [];
      if (path === "/api/auth/v1/personal-tasks/summary") { if (rehearsal instanceof Error) throw rehearsal; return { all: 0, attention: 0, running: 0, done: 0, ...(rehearsal ? { rehearsal: true } : {}) }; }
      throw new Error("unexpected " + path);
    };
    const h = await featureHarness("./features/home/index.ts", "createHomePage", handler, false, [], owner);
    h.window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    await h.page.refresh(); await flush();
    return h;
  }
  test("the banner shows when the mode is on", async () => {
    const h = await home(true);
    expect(cls(h, "rehearsal-banner")).toHaveLength(1);
    expect(text(h)).toContain(BANNER);
  });
  test("no banner when off, or when the mode cannot be read", async () => {
    expect(cls(await home(false), "rehearsal-banner")).toHaveLength(0);
    expect(cls(await home(new Error("down")), "rehearsal-banner")).toHaveLength(0);
  });
  test("recent rehearsal tasks carry the badge", async () => {
    const h = await home(true, [task(ids[0]!, "running", { rehearsal: true }), task(ids[1]!, "running")]);
    expect(cls(h, "rehearsal-badge")).toHaveLength(1);
  });
});

describe("我的账号", () => {
  const account = (provider: string, extra: Record<string, unknown> = {}) => ({ provider, generation: 0, state: "not_connected", identity: null, checkedAt: null, capabilities: (provider === "a1" ? ["a1", "acode"] : ["dws"]).map(id => ({ id, ready: false, reason: null })), ...extra });
  async function page(rehearsal: boolean) {
    const h = await featureHarness("./features/personal-account/resources.ts", "createPersonalResourcesPage", async (path) => {
      if (path === "/integrations") return { qcaEndpoint: "https://qca.test", qcaTokenConfigured: true, exaApiKeyConfigured: true, braveApiKeyConfigured: false };
      if (path === "/api/auth/v1/tokens") return { tokens: [] };
      if (path === "/api/auth/v1/plugins") return [];
      if (path === "/api/auth/v1/dingtalk") return { challenge: null, bindings: [] };
      throw new Error("Unexpected request " + path);
    }, false);
    await h.page.refresh(); await flush();
    return h;
  }
  test("the resources page uses the plugin marketplace and does not infer rehearsal from legacy account rows", async () => {
    const h = await page(true);
    expect(cls(h, "rehearsal-banner")).toHaveLength(0);
    expect(text(h)).toContain("工作帐号"); expect(text(h)).not.toContain("插件市场");
    expect(text(h)).not.toContain("演练模式下无需连接 DWS");
    expect(h.page.node.querySelectorAll("button").some((b: any) => /连接/.test(b.textContent) && !/重新读取/.test(b.textContent))).toBe(false);
  });
  test("not rehearsal: no banner and the page is as before", async () => {
    const h = await page(false);
    expect(cls(h, "rehearsal-banner")).toHaveLength(0);
    expect(text(h)).not.toContain("演练模式下无需连接 DWS");
  });
  test("a malformed rehearsal flag on an account is a read error", async () => {
    const h = await featureHarness("./features/personal-account/resources.ts", "createPersonalResourcesPage", async (path) => {
      if (path === "/integrations") return { qcaEndpoint: "https://qca.test", qcaTokenConfigured: true, exaApiKeyConfigured: true, braveApiKeyConfigured: false };
      if (path === "/api/auth/v1/tokens") return { tokens: [] };
      if (path === "/api/auth/v1/personal-accounts") return ["a1", "dws"].map(p => account(p, { rehearsal: "yes" }));
      if (path === "/api/auth/v1/dingtalk") return { challenge: null, bindings: [] };
      throw new Error("Unexpected request " + path);
    }, false);
    await h.page.refresh(); await flush();
    expect(cls(h, "rehearsal-banner")).toHaveLength(0);
  });
});
