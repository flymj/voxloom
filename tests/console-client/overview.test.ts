import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
const data = { agents: { total: 3, enabled: 2 }, channels: { total: 4, enabled: 3, ready: 1, stale: 1, stopped: 0, connecting: 0, degraded: 1, needsAttention: 2 }, installations: { total: 5, active: 4 }, tasks: { total: 6, states: { queued: 2, running: 1, completed: 3 } }, notificationFailures: 2, nextAction: "review_health" };
async function setup(request: (path: string) => Promise<unknown> = async () => data) {
  expect(await Bun.file(resolve(import.meta.dir, "../../src/admin/console/client/features/overview/index.ts")).exists()).toBe(true);
  return featureHarness("./features/overview/index.ts", "createOverviewPage", request);
}

test("operations overview is lazy and renders actual health and task counts", async () => {
  const h = await setup(); expect(h.calls).toEqual([]); await h.page.refresh();
  expect(h.calls.map(call => call.path)).toEqual(["/overview"]);
  const text = h.page.node.textContent;
  expect(text).toContain("2 / 3"); expect(text).toContain("4 / 5"); expect(text).toContain("待关注连接：2"); expect(text).toContain("通知失败：2");
  expect(text).toContain("queued"); expect(text).not.toContain("Token");
  h.button("检查连接健康").click(); expect(h.navigations).toEqual(["#connections"]);
});

test.each([["create_agent", "创建 Agent", "#agents/new"], ["connect_channel", "接入连接", "#connections"], ["discover_conversation", "查看会话发现", "#installations"], ["bind_installation", "绑定会话", "#installations"]])("next action %s only navigates and never executes", async (nextAction, label, target) => {
  const h = await setup(async () => ({ ...data, nextAction })); await h.page.refresh(); h.button(label!).click();
  expect(h.navigations).toEqual([target]); expect(h.calls).toHaveLength(1);
});

test("overview does not turn malformed responses into zero or clear verified same-scope data", async () => {
  let broken = false; const h = await setup(async () => broken ? {} : data);
  await h.page.refresh(); broken = true; await h.page.refresh();
  expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).toContain("2 / 3");
  const empty = await setup(async () => ({})); await empty.page.refresh();
  expect(empty.page.node.textContent).toContain("尚未取得概览"); expect(empty.page.node.textContent).not.toContain("0 / 0");
});

test("read-only overview can leave while loading and ignores late disposed responses", async () => {
  const pending = deferred<unknown>(); const h = await setup(() => pending.promise);
  const loading = h.page.refresh(); await flush(); expect(h.page.isDirty()).toBe(false); expect(h.page.isBusy()).toBe(false);
  expect(await h.page.beforeLeave()).toBe(true); h.dispose(); pending.resolve(data); await loading;
  expect(h.page.node.textContent).not.toContain("2 / 3"); expect(h.notices).toEqual([]);
});
