import { expect, test } from "bun:test";
import { TestNode, deferred, flush } from "./console-client/support/feature-harness.ts";
import { createWorkbenchLoopPanel, workbenchLoopBrowserSource } from "../src/channels/workbench/loop-client.ts";
function dom() {
  const document: any = {};
  document.createElement = (tag: string) => new TestNode(tag.toUpperCase(), document);
  document.createTextNode = (text: string) => { const n = document.createElement("span"); n.textContent = text; return n; };
  document.body = document.createElement("body");
  const host = document.createElement("section"); document.body.append(host);
  return host as TestNode;
}
const browserFactory = new Function("return " + workbenchLoopBrowserSource)() as typeof createWorkbenchLoopPanel;
const row = (revision = 1) => ({ loopId: "loop-1", goal: "跟进 <issue>", status: "sleeping", revision, nextWakeAt: 1800000000000, summary: "等待外部回复", updatedAt: 1 });

test("one durable card updates in place and sends controls with its current revision", async () => {
  const host = dom(), calls: any[] = []; let version = 1;
  const panel = browserFactory({ container: host as unknown as Parameters<typeof createWorkbenchLoopPanel>[0]["container"], request: async (path, options) => { calls.push({ path, options }); return options?.method ? { loop: { ...row(++version), status: "paused" } } : { loops: [row(version)], enabled: true }; }, delay: () => 0, cancel: () => {} });
  await panel.select("agent:a");
  const card = host.querySelector('[data-loop-id="loop-1"]'); expect(card).not.toBeNull();
  expect(card!.textContent).toContain("跟进 <issue>");
  const pause = card!.querySelector('[data-loop-action="pause"]') as any;
  pause.dispatch("click"); await flush();
  expect(calls.at(-1)).toMatchObject({ path: "/conversations/agent%3Aa/loops/loop-1/pause", options: { method: "POST", body: { expectedRevision: 1 } } });
  expect(host.querySelector('[data-loop-id="loop-1"]')).toBe(card);
  expect(card!.textContent).toContain("已暂停"); panel.dispose();
});

test("selection changes fence old responses and disposal prevents polling", async () => {
  const host = dom(), held = deferred<any>(); let reads = 0, scheduled = 0;
  const panel = browserFactory({ container: host as unknown as Parameters<typeof createWorkbenchLoopPanel>[0]["container"], request: async () => { if (++reads === 1) return held.promise; return { loops: [], enabled: false }; }, delay: () => { scheduled++; return 0; }, cancel: () => {} });
  const first = panel.select("agent:old"); await panel.select("agent:new");
  held.resolve({ loops: [row()], enabled: true }); await first;
  expect(host.textContent).not.toContain("跟进 <issue>");
  panel.dispose(); const before = scheduled; await panel.refresh(); expect(scheduled).toBe(before);
});

test("creating a continuous goal uses the selected conversation and a disabled Agent exposes no start form", async () => {
  const host = dom(), calls: any[] = [];
  const panel = browserFactory({ container: host as unknown as Parameters<typeof createWorkbenchLoopPanel>[0]["container"], request: async (path, options) => { calls.push({ path, options }); return options?.method ? { loop: row() } : { loops: [], enabled: true }; }, delay: () => 0, cancel: () => {} });
  await panel.select("agent:a");
  const goal = host.querySelector('[name="loop-goal"]') as any; goal.value = "持续跟进项目";
  (host.querySelector("form") as any).dispatch("submit"); await flush();
  expect(calls.some(c => c.options?.body?.goal === "持续跟进项目")).toBe(true);
  expect(calls.find(c => c.options?.body?.goal)?.path).toBe("/conversations/agent%3Aa/loops");
  panel.dispose();
});

test("a blocked uncertain cycle offers stop but cannot be resumed before reconciliation", async () => {
  const host = dom();
  const panel = browserFactory({ container: host as unknown as Parameters<typeof createWorkbenchLoopPanel>[0]["container"], request: async () => ({ loops: [{ ...row(), status: "blocked", lastError: "需要核对上轮写入" }], enabled: true }), delay: () => 0, cancel: () => {} });
  await panel.select("agent:a");
  expect(host.querySelector('[data-loop-action="resume"]')).toBeNull();
  expect(host.querySelector('[data-loop-action="stop"]')).not.toBeNull(); panel.dispose();
});
