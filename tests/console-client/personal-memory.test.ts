import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd";
const base = "/api/auth/v1/personal-memory";
const entry = (over: Record<string, unknown>): any => ({
  candidateId: "id-1", shortCode: "ABC234", title: "用 pnpm", excerpt: "我们用 pnpm 而不是 npm", kind: "convention", tier: "confirmed", use: "profile",
  status: "active", origin: "explicit_remember", createdAt: Date.now() - 3_600_000, expiresAt: null, revision: 1, ...over,
});
const rows = [
  entry({}),
  entry({ candidateId: "id-2", shortCode: "DEF567", title: "常在周一提交", tier: "observation", use: "retrieval", origin: "dream" }),
  entry({ candidateId: "id-3", shortCode: "GHJ789", title: "待定的事", tier: null, status: "pending" }),
  entry({ candidateId: "id-4", shortCode: "KMN234", title: "部署结果", kind: "outcome", tier: "observation", use: "retrieval", origin: "host_outcome" }),
  entry({ candidateId: "id-5", shortCode: "PQR345", title: "旧约定", status: "retired", revision: 4 }),
];
const metrics = { profile: 2, observation: 5, pending: 1, outcome: 3, injections7d: 12 };
function server(state: { entries?: any[] | Error; agents?: any[]; metrics?: unknown | Error; person?: any[] | Error; skills?: any[] | Error; post?: (path: string, body: any) => unknown } = {}) {
  const agents = state.agents ?? [{ ownerAccountId: owner, agentId: "helper", name: "Helper" }, { ownerAccountId: "someone", agentId: "foreign", name: "Foreign" }];
  return async (path: string, options?: any): Promise<unknown> => {
    if (path === "/api/auth/v1/agents") return agents;
    if (options?.method === "POST") { const reply = state.post?.(path, options.body); if (reply instanceof Error) throw reply; return reply ?? {}; }
    if (path === `${base}/helper/metrics`) { if (state.metrics instanceof Error) throw state.metrics; return state.metrics ?? metrics; }
    if (path.startsWith(`${base}?agentId=_person`)) { if (state.person instanceof Error) throw state.person; return { entries: state.person ?? [], forgetEpoch: 0 }; }
    if (path === `${base}/helper/skill-candidates`) { if (state.skills instanceof Error) throw state.skills; return { candidates: state.skills ?? [] }; }
    if (path.startsWith(base)) { if (state.entries instanceof Error) throw state.entries; return { entries: state.entries ?? rows, forgetEpoch: 0 }; }
    throw new Error("unexpected " + path);
  };
}
async function open(state: Parameters<typeof server>[0] = {}) {
  const h = await featureHarness("./features/personal-memory/index.ts", "createPersonalMemoryPage", server(state), false, [], owner);
  await h.page.refresh(); await flush(); return h;
}
const posts = (h: any) => h.calls.filter((c: any) => c.options?.method === "POST");
const sectionOf = (h: any, key: string) => h.page.node.querySelectorAll("section").find((s: any) => s.dataset.group === key);

test("lists the person's own Agents only and groups entries as 档案 / 观察 / 待确认 / 结果 / 已撤销", async () => {
  const h = await open();
  const select = h.byId("pm-agent");
  expect(select.options.map((o: any) => o.textContent)).toEqual(["Helper"]);
  expect(h.calls.find((c: any) => c.path.startsWith(base))!.path).toBe(`${base}?agentId=helper&status=all`);
  for (const [key, title] of [["profile", "用 pnpm"], ["observation", "常在周一提交"], ["pending", "待定的事"], ["outcome", "部署结果"], ["retired", "旧约定"]] as const) {
    expect(sectionOf(h, key).textContent).toContain(title);
  }
  expect(sectionOf(h, "profile").textContent).toContain("ABC234");
  expect(sectionOf(h, "profile").textContent).toContain("我们用 pnpm 而不是 npm");
  h.dispose();
});

test("the top line shows the metrics, and stays empty when they cannot be read", async () => {
  const h = await open();
  const line = () => h.page.node.querySelectorAll("p").find((p: any) => p.className.includes("pm-metrics")).textContent;
  expect(line()).toBe("档案 2 · 观察 5 · 待确认 1 · 结果 3 · 近 7 天注入 12 次");
  h.dispose();
  const broken = await open({ metrics: new Error("boom") });
  expect(broken.page.node.querySelectorAll("p").find((p: any) => p.className.includes("pm-metrics")).textContent).toBe("");
  expect(sectionOf(broken, "profile").textContent).toContain("用 pnpm");
  broken.dispose();
});

test("撤销 and 确认 and 恢复 post the entry's revision, then reload", async () => {
  const h = await open();
  const row = (id: string) => h.page.node.querySelectorAll("article").find((a: any) => a.dataset.candidate === id);
  row("id-1").querySelectorAll("button").find((b: any) => b.textContent === "撤销").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/helper/id-1/retire`, options: { body: { expectedRevision: 1 } } });
  row("id-3").querySelectorAll("button").find((b: any) => b.textContent === "确认").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/helper/id-3/confirm`, options: { body: { expectedRevision: 1 } } });
  row("id-5").querySelectorAll("button").find((b: any) => b.textContent === "恢复").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/helper/id-5/restore`, options: { body: {} } });
  expect(h.calls.filter((c: any) => c.path.startsWith(base) && !c.options?.method).length).toBeGreaterThanOrEqual(4);
  h.dispose();
});

test("忘记 needs a second, explicit click and says it is irreversible", async () => {
  const h = await open();
  const row = () => h.page.node.querySelectorAll("article").find((a: any) => a.dataset.candidate === "id-1");
  row().querySelectorAll("button").find((b: any) => b.textContent === "忘记").click(); await flush();
  expect(posts(h)).toHaveLength(0);
  expect(row().textContent).toContain("不能恢复");
  row().querySelectorAll("button").find((b: any) => b.textContent === "取消").click(); await flush();
  expect(row().textContent).not.toContain("不能恢复");
  row().querySelectorAll("button").find((b: any) => b.textContent === "忘记").click(); await flush();
  row().querySelectorAll("button").find((b: any) => b.textContent === "确认忘记").click(); await flush();
  expect(posts(h)).toHaveLength(1);
  expect(posts(h)[0]).toMatchObject({ path: `${base}/helper/id-1/forget`, options: { body: { expectedRevision: 1 } } });
  h.dispose();
});

test("「记住」 posts the text with an idempotency key and clears the box", async () => {
  const h = await open({ post: () => ({ kind: "entry", shortCode: "ZZZ234" }) });
  const box = h.byId("pm-text"); box.value = "周报用中文写";
  h.button("记住").click(); await flush();
  expect(posts(h)[0]).toMatchObject({ path: `${base}/helper/remember`, options: { body: { text: "周报用中文写" } } });
  expect(typeof posts(h)[0].options.body.idempotencyKey).toBe("string");
  expect(box.value).toBe("");
  expect(h.page.node.textContent).toContain("ZZZ234");
  h.dispose();
});

test("a refused action shows the server's wording and keeps the list; an empty account says so", async () => {
  const { ApiError } = await import("../../src/admin/console/client/core/errors.ts");
  const h = await open({ post: () => new ApiError(409, "memory_conflict", "这条记忆已经变化，请刷新后重试。") });
  h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "撤销").click(); await flush();
  expect(h.page.node.textContent).toContain("这条记忆已经变化");
  h.dispose();
  const none = await open({ agents: [{ ownerAccountId: "someone", agentId: "foreign", name: "Foreign" }] });
  expect(none.page.node.textContent).toContain("还没有自己的 Agent");
  none.dispose();
});

const personRows = [
  entry({ candidateId: "p-1", shortCode: "PPP234", title: "叫我小罗", excerpt: "用户希望被称呼为小罗", tier: "observation", use: "retrieval", origin: "extractor" }),
  entry({ candidateId: "p-2", shortCode: "PPQ234", title: "旧时区", excerpt: "用户在东京时区", status: "retired", revision: 3 }),
];

test("the 跨 Agent group lists the account's person layer, and its actions go through the _person route", async () => {
  const h = await open({ person: personRows });
  expect(h.calls.some((c: any) => c.path === `${base}?agentId=_person&status=all`)).toBe(true);
  expect(sectionOf(h, "person").textContent).toContain("叫我小罗");
  expect(sectionOf(h, "person").textContent).not.toContain("旧时区");
  expect(sectionOf(h, "retired").textContent).toContain("旧时区");
  const row = (id: string) => h.page.node.querySelectorAll("article").find((a: any) => a.dataset.candidate === id);
  expect(row("p-1").dataset.layer).toBe("person");
  row("p-1").querySelectorAll("button").find((b: any) => b.textContent === "撤销").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/_person/p-1/retire`, options: { body: { expectedRevision: 1 } } });
  row("p-2").querySelectorAll("button").find((b: any) => b.textContent === "恢复").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/_person/p-2/restore` });
  h.dispose();
});

test("an empty or unreadable person layer still shows the 跨 Agent group and never breaks the Agent list", async () => {
  const empty = await open();
  expect(sectionOf(empty, "person").textContent).toContain("还没有");
  empty.dispose();
  const broken = await open({ person: new Error("boom") });
  expect(sectionOf(broken, "profile").textContent).toContain("用 pnpm");
  expect(sectionOf(broken, "person").textContent).toContain("还没有");
  broken.dispose();
});

test("ticking 对所有 Agent 生效 remembers into the person layer with scope person", async () => {
  const h = await open({ post: () => ({ kind: "entry", shortCode: "QQQ234" }) });
  const box = h.byId("pm-text"); box.value = "请叫我小罗";
  h.byId("pm-person").checked = true;
  h.button("记住").click(); await flush();
  expect(posts(h)[0]).toMatchObject({ path: `${base}/_person/remember`, options: { body: { text: "请叫我小罗", scope: "person" } } });
  h.dispose();
});

const draft = (over: Record<string, unknown> = {}): any => ({
  candidateId: "sk-1", name: "memory-smoke-all", description: "你多次提到的做法：发布前先跑 smoke-all。", body: "# 发布前\n\n## 步骤\n\n1. 先跑 smoke-all\n",
  sources: ["ABC234", "DEF567", "GHJ789"], state: "pending", createdAt: Date.now() - 60_000, ...over,
});

test("P2-4 「技能候选」: shown only when Dream made a draft; 采纳 and 忽略 post to the skill routes and say nothing is enabled", async () => {
  const none = await open();
  expect(sectionOf(none, "skills")).toBeUndefined();
  none.dispose();
  const h = await open({ skills: [draft(), draft({ candidateId: "sk-2", name: "memory-done", state: "promoted" })] });
  const section = sectionOf(h, "skills");
  expect(section.textContent).toContain("技能候选（1）");
  expect(section.textContent).toContain("#ABC234");
  expect(section.textContent).toContain("先跑 smoke-all");
  expect(section.textContent).toContain("不会自动启用");
  const card = (id: string) => h.page.node.querySelectorAll("article").find((a: any) => a.dataset.skill === id);
  expect(card("sk-2").querySelectorAll("button")).toHaveLength(0);
  card("sk-1").querySelectorAll("button").find((b: any) => b.textContent === "采纳").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/helper/skill-candidates/sk-1/promote`, options: { body: {} } });
  expect(h.page.node.textContent).toContain("尚未启用到任何 Agent");
  card("sk-1").querySelectorAll("button").find((b: any) => b.textContent === "忽略").click(); await flush();
  expect(posts(h).at(-1)).toMatchObject({ path: `${base}/helper/skill-candidates/sk-1/dismiss` });
  h.dispose();
  const broken = await open({ skills: new Error("boom") });
  expect(sectionOf(broken, "skills")).toBeUndefined();
  expect(sectionOf(broken, "profile").textContent).toContain("用 pnpm");
  broken.dispose();
});
