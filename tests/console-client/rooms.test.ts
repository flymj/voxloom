import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { harness, tick } from "./support/app-harness.ts";

const pending = (id: string, name: string, accountId = "u1", accountName = "甲账号", lastSeenAt = 1_700_000_100_000) => ({
  accountId, accountDisplayName: accountName, channelKey: "shared", connectionId: "c1", conversationId: id, displayName: name, conversationKind: "group", firstSeenAt: 1_700_000_000_000, lastSeenAt });
const active = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  accountId: "u2", accountDisplayName: "乙账号", channelKey: "shared", installationId: "i-" + id, conversationId: id, displayName: name,
  agent: { agentId: "a1", name: "助手甲", enabled: true }, state: "active", replyMode: "mention_only", taskMode: "conversation", revisionPolicy: "follow_latest", revision: 3, ...extra });
const rooms = (extra: Record<string, unknown> = {}) => ({ generatedAt: 1, pending: [pending("g1", "待分配群一"), pending("g2", "待分配群二", "u2", "乙账号")], active: [active("g3", "已接入群"), active("g4", "停用助手群", { agent: { agentId: "a2", name: "助手乙", enabled: false }, state: "paused", replyMode: "adaptive", taskMode: "private_task", revisionPolicy: "pinned" })], unknown: [], truncated: false, ...extra });
async function open(data: unknown = rooms(), operator = true) {
  const h = await featureHarness("./features/rooms/index.ts", "createRoomsPage", async path => { if (path === "/platform/rooms") { if (data instanceof Error) throw data; return data; } return {}; }, operator);
  await h.page.refresh(); await flush(); return h;
}
const text = (h: any) => h.page.node.textContent;

describe("群接入 page", () => {
  test("pending rooms come first, then active ones, with the columns the operator needs", async () => {
    const h = await open();
    for (const part of ["待分配群一", "甲账号", "待分配群二", "乙账号", "shared", "已接入群", "助手甲", "助手乙"]) expect(text(h)).toContain(part);
    expect(text(h).indexOf("待分配群一")).toBeLessThan(text(h).indexOf("已接入群"));
    const stopped = h.page.node.querySelectorAll("tr").find((row: any) => row.textContent.includes("停用助手群"));
    for (const part of ["已停用", "已暂停", "自适应", "私人任务", "固定版本"]) expect(stopped.textContent).toContain(part);
    const normal = h.page.node.querySelectorAll("tr").find((row: any) => row.textContent.includes("已接入群"));
    for (const part of ["运行中", "仅提及", "群内会话", "跟随最新"]) expect(normal.textContent).toContain(part);
    h.dispose();
  });
  test("states that assignment happens on the owning account for now", async () => {
    const h = await open();
    expect(text(h)).toContain("目前在所属帐号内分配");
    expect(h.page.node.querySelectorAll("button").map((b: any) => b.textContent).filter((t: string) => /分配|解除|暂停|恢复/.test(t))).toEqual([]);
    h.dispose();
  });
  test("the empty state shows only when nothing is pending, active or unknown", async () => {
    const empty = await open(rooms({ pending: [], active: [] }));
    expect(text(empty)).toContain("当前没有待分配或已接入的群"); empty.dispose();
    const unknown = await open(rooms({ pending: [], active: [], unknown: [{ accountId: "u3", reason: "registry_unreadable" }] }));
    expect(text(unknown)).not.toContain("当前没有待分配或已接入的群"); expect(text(unknown)).toContain("未知"); expect(text(unknown)).toContain("无法读取"); unknown.dispose();
  });
  test("a failed read says so and claims nothing", async () => {
    const h = await open(new Error("down"));
    expect(text(h)).toContain("读取失败"); expect(text(h)).not.toContain("当前没有待分配或已接入的群"); h.dispose();
  });
  test("a truncated list says so", async () => {
    const h = await open(rooms({ truncated: true }));
    expect(text(h)).toContain("500"); h.dispose();
  });
  test("the link opens that account's evidence view", async () => {
    const h = await open();
    h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "查看该帐号")!.click(); await flush();
    expect(h.navigations).toEqual(["#health/runs"]); h.dispose();
  });
  test("non-operators make no request", async () => {
    const h = await open(rooms(), false);
    expect(h.calls).toEqual([]); h.dispose();
  });
});

describe("in the operator shell", () => {
  const session = Response.json({ operator: true, user: null });
  async function shell(roomsPending: number, healthPending: number) {
    const h = await harness({ stored: { "voxloom.console.token": "fixture-operator" }, transport: ((path: string) => {
      if (path.endsWith("/session")) return Promise.resolve(session.clone());
      if (path.endsWith("/platform/rooms")) return Promise.resolve(Response.json(rooms({ pending: Array.from({ length: roomsPending }, (_, i) => pending("p" + i, "群" + i)) })));
      if (path.endsWith("/platform/health")) return Promise.resolve(Response.json({ exceptions: [], unknown: [], truncated: false, rooms: { pending: healthPending } }));
      if (path.endsWith("/platform/accounts")) return Promise.resolve(Response.json({ accounts: [{ userId: "u1", displayName: "甲账号", enabled: true }, { userId: "u2", displayName: "乙账号", enabled: true }] }));
      return Promise.resolve(Response.json([]));
    }) as never });
    h.button("操作者令牌").click(); await tick(); h.button("使用本机已保存令牌").click(); await tick(); await tick();
    h.button("群接入").click(); await tick(); await tick();
    h.button("帐号接入概览").click(); await tick(); await tick(); await tick();
    return h;
  }
  const badge = (h: any) => h.root.querySelectorAll("*").find((node: any) => node.className === "nav-count" && node.parentNode?.textContent.startsWith("群接入"))!;
  test("the sidebar badge shows the page's pending count while the page is open", async () => {
    const h = await shell(2, 5);
    expect(h.location.hash).toBe("#rooms/inbox");
    expect(badge(h).hidden).toBe(false); expect(badge(h).textContent).toContain("2"); expect(badge(h).textContent).not.toContain("5");
  });
  test("the badge hides when the page has nothing pending", async () => {
    const h = await shell(0, 4);
    expect(badge(h).hidden).toBe(true);
  });
  test("the link preselects the account in the evidence views", async () => {
    const h = await shell(2, 2);
    h.root.querySelectorAll("button").find((b: any) => b.textContent === "查看该帐号")!.click(); await tick(); await tick(); await tick();
    expect(h.location.hash).toBe("#health/runs");
    expect(h.byId("health-account").value).toBe("u1");
  });
});
