import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const PATH = "/api/auth/v1/capability-shares";
const shares = (): any[] => [
  { installationId: "i-mcp", conversationName: "销售群", agentName: "销售助手", mode: "mcp", pluginIds: [], sharedMcp: [{ serverId: "crm", tools: [{ name: "get_deal", access: "read" }, { name: "update_deal", access: "write" }] }], lastChange: { by: "operator", at: 1_700_000_000_000 }, recentUse: [{ auditId: "a1", createdAt: 1_700_000_100_000, senderId: "u-9", serverId: "crm", tool: "update_deal", outcome: "ok" }] },
  { installationId: "i-acc", conversationName: "运营群", agentName: "运营助手", mode: "account", pluginIds: ["calendar"], sharedMcp: [], lastChange: null, recentUse: [] },
];
async function open(state: { list: () => unknown; post?: (path: string) => unknown }) {
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async (path, options) => {
    if (options?.method === "POST") { const r = state.post?.(path); if (r instanceof Error) throw r; return {}; }
    if (path === PATH) return { shares: state.list() };
    throw new Error("unexpected " + path);
  });
  await h.page.refresh(); await flush(); return h;
}
const withdrawFirst = async (h: any) => { h.button("…").click(); h.button("撤回").click(); await flush(); };
test("one table: 类型 | 群 | 内容 | 最近使用, MCP tools and plugins listed with levels", async () => {
  const h = await open({ list: shares }); const node = h.page.node;
  expect(node.querySelector("h1").textContent).toBe("共享给群");
  expect(node.querySelectorAll("th").map((n: any) => n.textContent).filter(Boolean)).toEqual(["类型", "群", "内容", "最近使用"]);
  const text = node.textContent;
  for (const part of ["MCP", "销售群", "crm/get_deal", "crm/update_deal", "插件", "运营群", "calendar", "2 个群正在使用你的能力"]) expect(text).toContain(part);
  expect(node.querySelectorAll(".vl-level").map((n: any) => n.textContent)).toEqual(["读", "写"]);
  expect(text).not.toContain("Agent"); h.dispose();
});
test("plugin shares (R6-3) show the plugin's display name with its level; a pending plugin raise and the delegated calls use the name too", async () => {
  const rows = shares();
  rows[1] = { ...rows[1], plugins: [{ pluginId: "calendar", name: "日历", level: "read", requestedLevel: "write" }, { pluginId: "mail", name: "邮箱", level: "write", requestedLevel: "write" }], pluginIds: ["calendar", "mail"],
    pending: [{ item: "plugin:calendar", level: "write", confirmedLevel: "read" }],
    confirmations: [{ item: "plugin:mail", level: "write", confirmedBy: { kind: "account", id: "a" }, confirmedAt: 1_700_000_000_000 }],
    recentUse: [{ auditId: "p1", createdAt: 1_700_000_300_000, senderId: "staff-9", serverId: "mail", tool: "mail.send", outcome: "approved", kind: "plugin", level: "write" }] };
  const h = await open({ list: () => rows });
  const row = h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("运营群"));
  for (const part of ["插件", "插件 日历", "插件 邮箱", "待你确认"]) expect(row.textContent).toContain(part);
  expect(row.querySelectorAll(".vl-level").map((n: any) => n.textContent)).toEqual(["读", "写"]);
  row.click(); await flush();
  const text = h.page.node.textContent;
  for (const part of ["插件 日历 · 写", "插件 邮箱 · 写", "插件 邮箱/mail.send", "已确认", "staff-9"]) expect(text).toContain(part);
  expect(text).not.toContain("plugin:calendar"); h.dispose();
});
test("high-risk recent use is highlighted with a 高 badge in the table and in the detail list", async () => {
  const rows = shares(); rows[0].sharedMcp[0].tools.push({ name: "delete_deal", access: "high" }); rows[0].recentUse.push({ auditId: "a2", createdAt: 1_700_000_200_000, senderId: "u-1", serverId: "crm", tool: "delete_deal", outcome: "approved" });
  const h = await open({ list: () => rows }); const use = h.page.node.querySelectorAll(".vs-use")[0];
  expect(use.querySelector(".vl-level-high").textContent).toBe("高"); expect(use.textContent).not.toBe("暂无使用记录");
  h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("销售群")).click(); await flush();
  expect(h.page.node.querySelectorAll(".vc-item").filter((n: any) => n.classList.contains("vs-high"))).toHaveLength(1); expect(h.page.node.textContent).toContain("已确认"); h.dispose();
});
test("selecting a row shows last change (who/when) and the recent use list", async () => {
  const h = await open({ list: shares }); expect(h.page.node.textContent).not.toContain("u-9");
  h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("销售群")).click(); await flush();
  for (const part of ["管理员", "u-9", "crm/update_deal", "成功", "最近变更"]) expect(h.page.node.textContent).toContain(part);
  h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("运营群")).click(); await flush();
  expect(h.page.node.textContent).toContain("暂无使用记录"); h.dispose();
});
test("an empty list says nobody is using the account's capabilities and offers no empty head", async () => {
  const h = await open({ list: () => [] }); expect(h.page.node.textContent).toContain("目前没有群在使用你的能力"); expect(h.page.node.textContent).toContain("0 个群正在使用你的能力"); h.dispose();
});
test("withdraw asks first; declining posts nothing, confirming posts and reloads", async () => {
  let rows = shares(); const posted: string[] = [];
  const h = await open({ list: () => rows, post: path => { posted.push(path); rows = rows.filter(r => !path.includes(r.installationId)); } });
  await withdrawFirst(h); h.button("取消").click(); await flush();
  expect(posted).toEqual([]);
  const reads = () => h.calls.filter((c: any) => c.path === PATH).length, before = reads();
  await withdrawFirst(h); h.button("确认撤回").click(); await flush();
  expect(posted).toEqual([`${PATH}/i-mcp/withdraw`]); expect(reads()).toBeGreaterThan(before);
  expect(h.page.node.textContent).not.toContain("销售群"); expect(h.page.node.textContent).toContain("运营群"); h.dispose();
});
test("a failed withdraw says so in Chinese (never the English exception) and reloads", async () => {
  const h = await open({ list: shares, post: () => new Error("nope") });
  await withdrawFirst(h); h.button("确认撤回").click(); await flush();
  expect(h.document.body.textContent).toContain("撤回失败"); expect(h.document.body.textContent).not.toContain("nope"); h.dispose();
});
test("a failed list read shows an error bar with retry, not an empty state", async () => {
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async () => { throw new Error("boom"); });
  await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("boom"); expect(h.button("重试")).toBeTruthy(); h.dispose();
});

const GRANTS = "/api/auth/v1/grants";
const grants = (): any[] => [
  { grantId: "gr-1", family: "skill", status: "active", revision: 4, audienceName: "销售群", audience: { ref: "i-1" }, items: [{ kind: "skill", name: "weekly-report" }, { kind: "skill", name: "faq" }] },
  { grantId: "gr-2", family: "skill", status: "suspended", revision: 1, audienceName: null, audience: { ref: "i-2" }, items: [{ kind: "skill_library", all: true }] },
  { grantId: "gr-3", family: "mcp", status: "active", revision: 1, audienceName: "别的群", audience: { ref: "i-3" }, items: [{ kind: "mcp_tool", serverId: "s", tool: "t", access: "read" }] },
];
async function openWithGrants(state: { grants: () => unknown[]; post?: (path: string, options: any) => unknown }) {
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async (path, options) => {
    if (options?.method === "POST") { const r = state.post?.(path, options); if (r instanceof Error) throw r; return {}; }
    if (path === PATH) return { shares: [] };
    if (path === GRANTS) return { grants: state.grants() };
    throw new Error("unexpected " + path);
  });
  await h.page.refresh(); await flush(); return h;
}
test("skill grants join the same table as Skill rows with a level badge and are withdrawn with the expected revision", async () => {
  let rows = grants(); rows[0].policy = { maxLevel: "read" }; const posted: Array<{ path: string; body: unknown }> = [];
  const h = await openWithGrants({ grants: () => rows, post: (path, options) => { posted.push({ path, body: options.body }); rows = rows.filter(r => !path.includes(r.grantId)); } });
  const text = h.page.node.textContent;
  for (const part of ["Skill", "销售群", "weekly-report、faq", "i-2", "整个 Skill 库", "已暂停"]) expect(text).toContain(part);
  expect(text).not.toContain("别的群");
  expect(h.page.node.querySelectorAll(".vl-level").map((n: any) => n.textContent)).toEqual(["读", "写"]);
  await withdrawFirst(h); h.button("取消").click(); await flush(); expect(posted).toEqual([]);
  await withdrawFirst(h); h.button("确认撤回").click(); await flush();
  expect(posted).toEqual([{ path: `${GRANTS}/gr-1/withdraw`, body: { expectedRevision: 4 } }]);
  expect(h.page.node.textContent).not.toContain("销售群"); expect(h.page.node.textContent).toContain("i-2"); h.dispose();
});
test("a failing grants read leaves MCP and plugin shares working", async () => {
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async path => {
    if (path === PATH) return { shares: shares() }; throw new Error("down");
  });
  await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("销售群"); expect(h.page.node.textContent).not.toContain("Skill"); h.dispose();
});

// R6-1: 待确认 block with 同意 / 拒绝 per item.
const pendingShare = (): any[] => [{
  installationId: "i-p", conversationName: "财务群", agentName: "财务助手", mode: "mcp", pluginIds: [],
  sharedMcp: [{ serverId: "erp", tools: [{ name: "list_invoices", access: "read", requestedLevel: "read" }, { name: "pay_invoice", access: "read", requestedLevel: "write" }, { name: "void_invoice", access: "write", requestedLevel: "write" }] }],
  pending: [{ item: "mcp:erp/pay_invoice", level: "write", confirmedLevel: "read" }],
  confirmations: [{ item: "mcp:erp/void_invoice", level: "write", confirmedBy: { kind: "account", id: "me" }, confirmedAt: 1_700_000_000_000, fingerprint: "f" }],
  lastChange: null, recentUse: [],
}];
// the row button and the dialog button share a label; the dialog is appended last
const dialogButton = (h: any, text: string) => h.document.body.querySelectorAll("button").filter((n: any) => n.textContent === text).pop();
async function openPending(post: (path: string, body: any) => void = () => {}) {
  let rows = pendingShare();
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async (path, options) => {
    if (options?.method === "POST") { post(path, options.body); rows = []; return {}; }
    if (path === PATH) return { shares: rows };
    throw new Error("unexpected " + path);
  });
  await h.page.refresh(); await flush();
  h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("财务群")).click(); await flush();
  return h;
}
test("a 待确认 block lists each pending item with the §9.1 wording and the confirmed write items below", async () => {
  const h = await openPending(); const text = h.page.node.textContent;
  expect(text).toContain("待确认"); expect(text).toContain("erp/pay_invoice"); expect(text).toContain("同意后群里任何成员都能以你的身份执行这些写操作，不会再逐次询问你");
  expect(text).toContain("1 项待你确认"); expect(text).toContain("已确认的写操作"); expect(text).toContain("erp/void_invoice");
  expect(h.page.node.querySelectorAll("button").map((b: any) => b.textContent)).toEqual(expect.arrayContaining(["同意", "拒绝"]));
  h.dispose();
});
test("同意 asks first with the wording, then posts confirm with the item, its level and the acknowledgement", async () => {
  const posted: Array<[string, any]> = [];
  const h = await openPending((path, body) => posted.push([path, body]));
  h.button("同意").click(); await flush();
  expect(h.document.body.textContent).toContain("同意后群里任何成员都能以你的身份执行这些写操作，不会再逐次询问你");
  dialogButton(h, "取消").click(); await flush(); expect(posted).toEqual([]);
  h.button("同意").click(); await flush(); dialogButton(h, "同意").click(); await flush();
  expect(posted).toEqual([[`${PATH}/i-p/confirm`, { items: [{ item: "mcp:erp/pay_invoice", level: "write" }], acknowledged: ["share_write"] }]]);
  h.dispose();
});
test("拒绝 posts decline with just the item", async () => {
  const posted: Array<[string, any]> = [];
  const h = await openPending((path, body) => posted.push([path, body]));
  h.button("拒绝").click(); await flush(); dialogButton(h, "拒绝").click(); await flush();
  expect(posted).toEqual([[`${PATH}/i-p/decline`, { items: [{ item: "mcp:erp/pay_invoice" }] }]]);
  h.dispose();
});

test("a source account can see and withdraw its shared-only group", async () => {
  const rows = [shares()[0]]; rows[0].mode = "mcp_shared_only";
  const posted: string[] = [];
  const h = await open({ list: () => rows, post: path => { posted.push(path); rows.splice(0); } });
  expect(h.page.node.textContent).toContain("销售群");
  await withdrawFirst(h); h.button("确认撤回").click(); await flush();
  expect(posted).toEqual([`${PATH}/i-mcp/withdraw`]);
  expect(h.page.node.textContent).not.toContain("销售群"); h.dispose();
});

// K2: a knowledge grant takes effect when the operator saves, so it is listed read-only and a legacy pending/knowledge row is never confirmable.
test("a knowledge grant is listed read-only while only the write item stays confirmable", async () => {
  const posted: Array<[string, any]> = [];
  const rows: any[] = [
    { installationId: "i-k", conversationName: "产品群", agentName: "产品助手", mode: "mcp", pluginIds: [], sharedMcp: [], plugins: [],
      knowledge: [{ accountId: "u-1", kbIds: ["kb_docs"], shareId: "sh-1", confirmedAt: 7 }], pending: [{ item: "knowledge:kb_docs", level: "write", confirmedLevel: "write" }], confirmations: [], lastChange: null, recentUse: [] },
    { installationId: "i-w", conversationName: "写群", agentName: "写助手", mode: "mcp", pluginIds: [], sharedMcp: [{ serverId: "crm", tools: [{ name: "update_deal", access: "write" }] }], plugins: [],
      knowledge: [], pending: [{ item: "mcp:crm/update_deal", level: "write", confirmedLevel: "write" }], confirmations: [], lastChange: null, recentUse: [] },
  ];
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async (path, options) => {
    if (options?.method === "POST") { posted.push([path, options.body]); return {}; }
    if (path === PATH) return { shares: rows };
    throw new Error("unexpected " + path);
  });
  await h.page.refresh(); await flush();
  const listed = () => h.page.node.querySelectorAll("tr").map((tr: any) => tr.textContent);
  // A group that only reads the account's KBs still gets a row: its knowledge share is what it uses.
  expect(listed().some((text: string) => text.includes("产品群"))).toBe(true);
  expect(listed().some((text: string) => text.includes("群知识库"))).toBe(true);
  expect(listed().some((text: string) => text.includes("写群"))).toBe(true);
  expect(h.page.node.textContent).toContain("知识库 kb_docs");
  // The legacy knowledge item is dropped by name (its level is "write", so no level rule could hide it): the grant needs no confirmation.
  h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("产品群")).click(); await flush();
  expect(h.page.node.textContent).toContain("群可读你的知识库");
  expect(h.page.node.textContent).not.toContain("待确认");
  expect(h.page.node.querySelectorAll("button").map((b: any) => b.textContent)).not.toContain("同意");
  h.page.node.querySelectorAll("tr").find((tr: any) => tr.textContent.includes("写群")).click(); await flush();
  expect(h.page.node.textContent).toContain("1 项待你确认");
  expect(h.page.node.textContent).toContain("crm/update_deal · 写");
  // The selected group's detail never mentions the other group's knowledge.
  expect(h.page.node.querySelector(".vc-detail")!.textContent).not.toContain("kb_docs");
  expect(posted).toEqual([]);
  h.dispose();
});
