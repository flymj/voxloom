import { describe, expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

async function open(view: string, handler: (path: string) => unknown = () => ({})) {
  const h = await featureHarness("./features/health/index.ts", "createHealthPage", async path => handler(path), true, [view]);
  await h.page.refresh(); await flush(); return h;
}
describe("运行与健康", () => {
  test("exceptions is a placeholder that issues no request", async () => {
    const h = await open("exceptions");
    expect(h.calls).toEqual([]);
    expect(h.page.node.textContent).toContain("需要处理");
    expect(h.page.node.textContent).toContain("P3");
    expect(h.page.isBusy()).toBe(false); expect(h.page.isDirty()).toBe(false); expect(await h.page.beforeLeave()).toBe(true);
    h.dispose();
  });
  test.each([
    ["runs", "运行记录"], ["diagnostics", "遥测"], ["schedules", "定时任务"], ["announcements", "主动广播"],
  ])("%s mounts the existing %s page (it reads its own endpoints)", async (view, title) => {
    const h = await open(view, path => path === "/agents" || path.includes("announcements") || path.includes("routines") || path.includes("runs") || path.includes("telemetry") ? [] : {});
    expect(h.calls.length).toBeGreaterThan(0);
    expect(h.page.node.textContent).toContain(title);
    h.dispose();
  });
  test("an unknown view mounts nothing and makes no request", async () => {
    const h = await open("bogus");
    expect(h.calls).toEqual([]);
    h.dispose();
  });
});
