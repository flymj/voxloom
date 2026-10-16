import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { harness } from "./support/app-harness.ts";
import { featureHarness, flush } from "./support/feature-harness.ts";

/**
 * Participant screen structure, shared visual tokens and responsive workspace behavior.
 */
const owner = "c59e39d3-9e1a-4fd4-9fb3-23c9d2399cdd", other = "7a1c1f0e-5e3b-4a39-8f5d-3a3a2c2c9b11";
const ids = ["69e72947-4cc6-4ba9-a9ee-d9f6513906ae", "d3995b28-41da-4277-aa4b-ae7c2d6d11c3", "0b7c3a52-6f3e-4c1a-9a47-5d7c2f1e8b90"];
const profile = { portrait: "engineering", specialty: "工程协作", tagline: "代码与流水线", intro: "帮你查需求、看流水线。", example: "帮我看看这条流水线为什么失败" };
const agentList = [{ ownerAccountId: other, agentId: "a-one", revision: 3, name: "周报助手", access: "use", serviceProfile: profile }];
const approval = { operationId: ids[1], requestId: ids[0], actionId: "dws.todo.self.create", digest: "b".repeat(64), provider: "dws", bindingGeneration: 3, approvalClass: "caller_exact", targetSummary: "Exact destination", effectSummary: "Create the TODO", approvalId: ids[1], operationRevision: 1, revision: 7, state: "pending", createdAt: 1700000000000, expiresAt: 1800000000000 };
const task = (id: string, status: string, extra: Record<string, unknown> = {}, input = "整理本周周报"): any => ({
  request: { requestId: id, userId: owner, source: { provider: "web", connectionScope: "private", conversationId: "c", messageId: "m" }, agent: { ownerAccountId: other, agentId: "a-one", revision: 3 }, policy: { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }, inputDigest: "a".repeat(64), audience: "private", accountPins: [{ provider: "dws", generation: 3, identity: { subjectId: "external-person", displayName: "Selected worker", organizationId: "selected-org" } }], createdAt: Date.now() - 5 * 60_000, revision: 5, revokedAt: null },
  input, status, approvals: [], title: input.split("\n")[0], attention: null, result: null, question: null, ...extra });

const byClass = (root: any, name: string): any[] => root.querySelectorAll("*").filter((node: any) => node.className.split(/\s+/).includes(name));
const first = (root: any, name: string): any => { const node = byClass(root, name)[0]; expect(node, "missing ." + name).toBeTruthy(); return node; };
const hasClass = (node: any, name: string) => !!node && node.className.split(/\s+/).includes(name);
const childOf = (node: any, parentClass: string) => hasClass(node.parentNode, parentClass);
const within = (node: any, ancestorClass: string) => node.ancestors().some((a: any) => hasClass(a, ancestorClass));

describe("participant shell structure", () => {
  test("app.participant-shell > aside.sidebar > nav.nav > button > .nav-count, with brand, help and person", async () => {
    const h = await harness({ transport: path => path.endsWith("/personal-tasks/summary") ? Promise.resolve(Response.json({ all: 9, attention: 2, running: 1, done: 4 })) : undefined });
    await h.login("home");
    const app = first(h.root, "participant-shell");
    expect(hasClass(app, "app")).toBe(true);
    const sidebar = first(app, "sidebar");
    expect(sidebar.tagName.toLowerCase()).toBe("aside"); expect(sidebar.parentNode).toBe(app);
    const nav = first(sidebar, "nav");
    expect(nav.tagName.toLowerCase()).toBe("nav"); expect(nav.parentNode).toBe(sidebar);
    const counts = byClass(nav, "nav-count");
    expect(counts.length).toBeGreaterThan(0);
    for (const count of counts) expect(count.parentNode.tagName.toLowerCase()).toBe("button");
    expect(counts.some((count: any) => count.parentNode.parentNode === nav && count.parentNode.textContent.startsWith("我的任务") && count.textContent === "2，2 件待处理")).toBe(true);
    for (const name of ["brand", "workspace-label", "rail-help", "rail-person"]) expect(within(first(sidebar, name), "sidebar"), name).toBe(true);
    expect(first(sidebar, "brand").querySelectorAll("*").filter((n: any) => hasClass(n.parentNode, "brand-symbol")).length).toBe(3);
    expect(within(first(sidebar, "avatar"), "rail-person")).toBe(true);
    expect(byClass(h.root, "topbar").length).toBe(1);
    expect(byClass(first(h.root, "topbar"), "breadcrumbs").length).toBe(1);
  });
});

describe("home structure", () => {
  test("page > page head + compose row(select, textarea, 开始) + body(需要你处理 | 最近任务 > recent-list > recent-row)", async () => {
    const handler = async (path: string) => {
      if (path === "/api/auth/v1/agents") return agentList;
      if (path === "/api/auth/v1/personal-tasks?limit=30") return [task(ids[0]!, "completed", { result: { text: "r", completedAt: Date.now() } }), task(ids[1]!, "waiting_for_input", { attention: "reply", question: "Q?" })];
      if (path === "/api/auth/v1/personal-tasks?limit=20&filter=attention") return [task(ids[1]!, "waiting_for_input", { attention: "reply", question: "Q?" })];
      throw new Error("unexpected " + path);
    };
    const h = await featureHarness("./features/home/index.ts", "createHomePage", handler, false, [], owner);
    await h.page.refresh(); await flush();
    const page = h.page.node;
    expect(hasClass(page, "vl-page") && hasClass(page, "participant-home")).toBe(true);
    expect(childOf(first(page, "vl-page-head"), "vl-page")).toBe(true);
    expect(first(page, "vl-page-head").querySelectorAll("h1").length).toBe(1);
    const compose = first(page, "vh-compose"), row = first(compose, "vh-composer");
    expect(row.children.map((n: any) => n.tagName.toLowerCase())).toEqual(["select", "textarea", "button"]);
    expect(page.children.indexOf(compose)).toBeLessThan(page.children.indexOf(first(page, "vh-body")));
    const body = first(page, "vh-body");
    expect(childOf(first(body, "vh-needs"), "vh-body")).toBe(true); expect(childOf(first(body, "vh-recent"), "vh-body")).toBe(true);
    const need = first(first(body, "vh-needs"), "vh-need-row");
    for (const part of ["vh-need-copy", "vh-need-actions"]) expect(childOf(first(need, part), "vh-need-row"), part).toBe(true);
    const recent = first(body, "vh-recent");
    expect(childOf(first(recent, "recent-list"), "vh-recent")).toBe(true);
    const item = first(recent, "recent-row"); expect(childOf(item, "recent-list")).toBe(true);
    for (const part of ["recent-title", "vl-badge", "recent-time"]) expect(childOf(first(item, part), "recent-row"), part).toBe(true);
    expect(byClass(page, "pick-service").length).toBe(0);
  });
});

async function openTasks(tasks: any[], taskId?: string) {
  const summary = { all: tasks.length, attention: tasks.filter(t => t.attention).length, running: 0, done: 0 };
  const handler = async (path: string, options?: any) => {
    if (options?.method) return undefined;
    if (path === "/api/auth/v1/agents") return agentList;
    if (path === "/api/auth/v1/personal-tasks/summary") return summary;
    if (path.startsWith("/api/auth/v1/personal-tasks?")) return tasks;
    const found = tasks.find(t => t.request.requestId === path.split("/").at(-1)); if (found) return found;
    throw new Error("unexpected " + path);
  };
  const h = await featureHarness("./features/personal-tasks/index.ts", "createPersonalTasksPage", handler, false, [taskId], owner);
  await h.page.refresh(); await flush();
  return h;
}

describe("tasks structure", () => {
  test("page head, then master-detail: table(filter bar + sticky head + rows) in the list pane, detail in its own scrolling pane", async () => {
    const h = await openTasks([task(ids[0]!, "waiting_for_input", { attention: "reply", question: "Which project?" }), task(ids[2]!, "completed", { result: { text: "结果正文", completedAt: Date.now() } })], ids[0]);
    const page = h.page.node;
    expect(hasClass(page, "vl-page") && hasClass(page, "participant-tasks")).toBe(true);
    expect(childOf(first(page, "vl-page-head"), "vl-page")).toBe(true);
    const md = first(page, "vl-md"); expect(md.parentNode).toBe(page);
    const listPane = first(md, "vl-md-list"), detailPane = first(md, "vl-md-detail");
    expect(md.children.indexOf(listPane)).toBeLessThan(md.children.indexOf(detailPane));
    expect(hasClass(detailPane, "vl-scroll")).toBe(true);
    const table = first(listPane, "vl-table"), bar = first(table, "vl-filterbar");
    expect(childOf(bar, "vl-table")).toBe(true);
    expect(bar.querySelectorAll("select").length).toBe(3); expect(bar.querySelectorAll("input").length).toBe(1);
    expect(hasClass(first(table, "vl-table-scroll"), "vl-scroll")).toBe(true);
    expect(first(table, "vl-thead-sticky").tagName.toLowerCase()).toBe("thead");
    const rows = byClass(table, "vl-row"); expect(rows.length).toBe(2);
    for (const row of rows) { expect(row.querySelectorAll("td").length).toBe(5); expect(row.querySelectorAll(".vl-badge").length).toBe(1); }
    expect(rows.filter((row: any) => hasClass(row, "selected")).length).toBe(1);
    const detail = first(detailPane, "detail");
    expect(childOf(first(detail, "detail-top"), "detail")).toBe(true);
    expect(within(first(first(detail, "detail-top"), "badge"), "detail-top")).toBe(true);
    const attention = byClass(first(detail, "detail-top"), "vl-badge-warn"); expect(attention.map((n: any) => n.textContent)).toContain("需要你处理");
    const tabs = first(detail, "detail-tabs"); expect(tabs.tagName.toLowerCase()).toBe("div"); expect(tabs.getAttribute("role")).toBe("tablist");
    expect(tabs.querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["任务与结果", "执行过程", "Telemetry"]);
    expect(hasClass(tabs.querySelectorAll("button")[0], "active")).toBe(true);
    const body = first(detail, "task-body"); expect(childOf(body, "detail")).toBe(true);
    expect(detail.children.indexOf(tabs)).toBeLessThan(detail.children.indexOf(body));
    const request = first(body, "request"); expect(request.tagName.toLowerCase()).toBe("details");
    expect(request.children[0].tagName.toLowerCase()).toBe("summary");
  });
  test("action-needed variants (reply, confirm, account) sit in the task body with an amber heading card", async () => {
    const variants: Array<[any, string]> = [
      [task(ids[0]!, "waiting_for_input", { attention: "reply", question: "Which project?" }), "textarea"],
      [task(ids[0]!, "waiting_for_approval", { attention: "confirm", approvals: [approval] }), "dl"],
      [task(ids[0]!, "waiting_for_account", { attention: "account" }), "a"],
    ];
    for (const [value, inner] of variants) {
      const h = await openTasks([value], ids[0]);
      const card = first(h.page.node, "action-needed");
      expect(childOf(card, "task-body")).toBe(true);
      expect(card.children[0].tagName.toLowerCase()).toBe("h3");
      expect(card.querySelectorAll(inner).length).toBeGreaterThan(0);
      expect(byClass(h.page.node, "action-needed").length).toBe(1);
    }
  });
  test("result card: result-label above the text; running and empty states use their own classes", async () => {
    const h = await openTasks([task(ids[2]!, "completed", { result: { text: "结果正文\n第二行", completedAt: Date.now() } })], ids[2]);
    const result = first(h.page.node, "result");
    expect(childOf(result, "task-body")).toBe(true);
    expect(childOf(first(result, "result-label"), "result")).toBe(true);
    expect(first(result, "result-text").textContent).toContain("结果正文");
    const running = await openTasks([task(ids[1]!, "running")], ids[1]);
    expect(childOf(first(running.page.node, "running"), "task-body")).toBe(true);
    const empty = await openTasks([]);
    expect(byClass(empty.page.node, "vl-empty").length + byClass(empty.page.node, "list-empty").length).toBeGreaterThan(0);
    expect(byClass(empty.page.node, "vl-row").length).toBe(0);
  });
});

describe("account structure", () => {
  test("page > shell head + identity line + Key table section + one DingTalk row (no layout columns, no advanced block)", async () => {
    const h = await featureHarness("./features/personal-account/index.ts", "createPersonalAccountPage", async (path: string) => {
      if (path === "/api/auth/v1/tokens") return { tokens: [] };
      if (path === "/api/auth/v1/dingtalk") return { challenge: null, bindings: [] };
      throw new Error("unexpected " + path);
    });
    await h.page.refresh(); await flush();
    const page = h.page.node;
    expect(hasClass(page, "page") && hasClass(page, "participant-account")).toBe(true);
    expect(childOf(first(page, "vl-page-head"), "page")).toBe(true);
    const identity = first(page, "account-identity");
    expect(childOf(identity, "page")).toBe(true); expect(within(first(identity, "avatar"), "account-identity")).toBe(true);
    const keys = h.byId("personal-access-keys"), binding = h.byId("dingtalk-binding");
    expect(page.children.indexOf(identity)).toBeLessThan(page.children.indexOf(keys));
    expect(byClass(binding, "acct-dingtalk-row")).toHaveLength(1);
    // the old owner-account layout is gone
    for (const dead of ["account-layout", "account-main", "account-aside", "account-advanced", "personal-account-layout"]) expect(byClass(page, dead).length).toBe(0);
  });
});

const layoutCss = readFileSync(new URL("../../src/admin/console/client/styles/layout.css", import.meta.url), "utf8");
const tokensCss = readFileSync(new URL("../../src/admin/console/client/styles/tokens.css", import.meta.url), "utf8");
const css = layoutCss.replace(/\/\*[\s\S]*?\*\//g, "");
/** Declarations of every rule whose selector list contains `selector` exactly (media rules included, flattened). */
function declarations(selector: string): string {
  const out: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(",").map(part => part.trim().replace(/^@media[^{]*\{\s*/, "").trim());
    if (selectors.includes(selector)) out.push(match[2]!);
  }
  expect(out.length, "no rule for " + selector).toBeGreaterThan(0);
  return out.join(";");
}
const has = (selector: string, declaration: string) => expect(declarations(selector).replace(/\s+/g, " ")).toContain(declaration);

describe("participant CSS matches the 09 prototype values", () => {
  test("tokens", () => {
    expect(tokensCss).toContain("--amber-bg: #faf5ea");
    expect(tokensCss).toContain("--warning: #98601b");
    expect(tokensCss).toContain("--violet: #74618b");
    expect(tokensCss).toContain("--accent: #166f75");
    expect(tokensCss).toContain("--rail: 176px");
    expect(tokensCss).toContain("--line: #d9e2e8");
    expect(tokensCss).toMatch(/h1 \{[^}]*font-size: 22px;[^}]*font-weight: 620/);
    expect(tokensCss).toMatch(/h2 \{[^}]*font-size: 16px/);
    expect(tokensCss).toMatch(/body \{[^}]*font: 13px\/1\.5/);
  });
  test("3px panels and badges, 5px buttons", () => {
    for (const selector of [".badge", ".composer", ".recent-list", ".task-workspace", ".participant-shell .panel", ".participant-tasks .notice", ".participant-tasks .search", ".participant-tasks .filters button"]) has(selector, "border-radius: 3px");
    expect(css).toMatch(/\.badge\.wait \{[^}]*background: var\(--amber-bg\)/);
    has(".nav a", "border-radius: 5px");
    expect(readFileSync(new URL("../../src/admin/console/client/styles/components.css", import.meta.url), "utf8")).toMatch(/\.button \{[^}]*border-radius: 5px/);
  });
  test("page rhythm: main padding 22x24, page-head margin 18, scoped to the participant shell", () => {
    has(".participant-shell .page", "padding: 22px 24px 20px");
    has(".participant-shell .page", "max-width: 1600px");
    has(".participant-shell .page-head", "margin-bottom: 18px");
    has(".topbar", "height: 54px");
    has(".participant-shell .sidebar", "padding: 22px 12px 14px");
    has(".participant-shell .nav button", "padding: 10px");
    has(".participant-shell .nav-count", "color: var(--warning)");
    // the shell padding override only applies above the 800px breakpoint, so narrow screens keep the shared compact padding
    expect(css).toMatch(/@media \(min-width: 801px\) \{[^@]*\.participant-shell \.page \{/);
  });
  test("tasks keep a bounded workspace with independent list and detail scrolling", () => {
    expect(declarations(".task-workspace")).toContain("height: clamp(");
    has(".task-workspace", "min-height: 0");
    has(".task-rows", "overflow: auto");
    has(".task-body", "overflow: auto");
    has(".task-row.active", "box-shadow: inset 2px 0 var(--accent)");
    has(".task-row.active", "background: #edf4f5");
    has(".participant-tasks .notice", "background: #fbf8f1");
    has(".participant-tasks .notice", "border: 1px solid #e6dcc7");
    has(".action-needed", "border-left: 2px solid #c6a262");
    has(".action-needed", "background: #faf7ef");
    has(".account-layout", "grid-template-columns: minmax(0, 1fr) 210px");
    // Denser than the 09 prototype on purpose (user feedback 2026-10-07: the Account page wasted space).
    has(".account-row", "padding: 11px 0");
    has(".account-aside", "border-left: 1px solid var(--line)");
  });
  test("narrow screens stack the task list and detail and allow horizontal row scrolling", () => {
    expect(css).toMatch(/@media \(max-width: 800px\) \{[^@]*\.task-workspace \{[^}]*grid-template-columns: minmax\(0, 1fr\);[^}]*grid-template-rows:/);
    has(".task-list", "overflow-x: auto");
    expect(css).toMatch(/@media \(max-width: 800px\) \{[^@]*\.home-grid \{ grid-template-columns: minmax\(0, 1fr\)/);
    expect(css).toMatch(/@media \(max-width: 1100px\) \{ \.account-layout \{ grid-template-columns: minmax\(0, 1fr\)/);
    expect(css).toMatch(/@media \(max-width: 620px\) \{ \.account-row \{ grid-template-columns: 31px minmax\(0, 1fr\)/);
  });
  test("dead owner-account rules stay removed", () => {
    for (const dead of [".personal-task-link", ".personal-facts", ".personal-account-layout", ".personal-account-main", ".personal-account-aside", ".personal-task-detail", ".personal-icon"]) expect(layoutCss).not.toContain(dead);
  });
});
