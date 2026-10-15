import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const PATH = "/api/auth/v1/capability-shares";
const shares = () => [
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
test("lists each share with group, agent, mode, plugins or tools tagged read/write, last change and recent use", async () => {
  const h = await open({ list: shares }); const text = h.page.node.textContent;
  for (const part of ["销售群", "销售助手", "选定 MCP 能力", "get_deal", "update_deal", "管理员", "u-9", "crm/update_deal", "成功", "运营群", "账号能力", "calendar"]) expect(text).toContain(part);
  const tags = h.page.node.querySelectorAll(".tag").map((n: any) => n.textContent);
  expect(tags).toEqual(["读", "写"]); h.dispose();
});
test("an empty list says nobody is using the account's capabilities", async () => {
  const h = await open({ list: () => [] }); expect(h.page.node.textContent).toContain("目前没有群在使用你的能力"); h.dispose();
});
test("withdraw asks first; declining posts nothing, confirming posts and reloads", async () => {
  let rows = shares(); const posted: string[] = [];
  const h = await open({ list: () => rows, post: path => { posted.push(path); rows = rows.filter(r => !path.includes(r.installationId)); } });
  h.button("撤回").click(); await flush(); h.button("取消").click(); await flush();
  expect(posted).toEqual([]);
  const reads = () => h.calls.filter((c: any) => c.path === PATH).length, before = reads();
  h.button("撤回").click(); await flush(); h.button("确认撤回").click(); await flush();
  expect(posted).toEqual([`${PATH}/i-mcp/withdraw`]); expect(reads()).toBeGreaterThan(before);
  expect(h.page.node.textContent).not.toContain("销售群"); expect(h.page.node.textContent).toContain("运营群"); h.dispose();
});
test("a failed withdraw says so and reloads", async () => {
  const h = await open({ list: shares, post: () => new Error("nope") });
  h.button("撤回").click(); await flush(); h.button("确认撤回").click(); await flush();
  expect(h.page.node.textContent).toContain("撤回失败"); h.dispose();
});

const GRANTS = "/api/auth/v1/grants";
const grants = () => [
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
test("skill grants are listed (mcp grants and revoked ones are not) and withdrawn with the expected revision", async () => {
  let rows = grants(); const posted: Array<{ path: string; body: unknown }> = [];
  const h = await openWithGrants({ grants: () => rows, post: (path, options) => { posted.push({ path, body: options.body }); rows = rows.filter(r => !path.includes(r.grantId)); } });
  const text = h.page.node.textContent;
  for (const part of ["共享给群的 Skill", "销售群", "Skill：weekly-report、faq", "生效", "i-2", "整个 Skill 库", "已暂停"]) expect(text).toContain(part);
  expect(text).not.toContain("别的群");
  h.button("撤回此 Skill 共享").click(); await flush(); h.button("取消").click(); await flush(); expect(posted).toEqual([]);
  h.button("撤回此 Skill 共享").click(); await flush(); h.button("确认撤回").click(); await flush();
  expect(posted).toEqual([{ path: `${GRANTS}/gr-1/withdraw`, body: { expectedRevision: 4 } }]);
  expect(h.page.node.textContent).not.toContain("销售群"); expect(h.page.node.textContent).toContain("i-2"); h.dispose();
});
test("no skill grants means no skill section; a failing grants read leaves the page working", async () => {
  const none = await openWithGrants({ grants: () => [] }); expect(none.page.node.textContent).not.toContain("共享给群的 Skill"); none.dispose();
  const h = await featureHarness("./features/capability-shares/index.ts", "createCapabilitySharesPage", async path => {
    if (path === PATH) return { shares: [] }; throw new Error("down");
  });
  await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("目前没有群在使用你的能力"); h.dispose();
});
