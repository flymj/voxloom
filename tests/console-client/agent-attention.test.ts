import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { cp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { buildConsoleBundle } from "../../scripts/lib/console-bundle.ts";
import { CONSOLE_JS } from "../../src/admin/console/generated.ts";
import { removeAccountTestRoot } from "../helpers/plugin-account.ts";
import { attentionChange, attentionDraft, attentionLine, parseAttention } from "../../src/admin/console/client/features/agents/attention.ts";

const policy = { quietHours: null, repeatSuppression: { enabled: true, windowHours: 24 }, mergeWindow: { enabled: true, windowMinutes: 10 } };
const view = (over: Record<string, unknown> = {}) => ({ scope: "agent", ref: "o/a", agentId: "a", revision: 0, policy, sources: { quietHours: "default", repeatSuppression: "default", mergeWindow: "default" },
  layers: { agent: { revision: 0, settings: null } }, defaults: policy, ...over });
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

test("parse is strict and the change sends only what differs from what is in force", () => {
  const parsed = parseAttention(view());
  expect(parsed).toMatchObject({ scope: "agent", revision: 0, sources: { mergeWindow: "default" } });
  for (const bad of [null, view({ policy: { ...policy, mergeWindow: { enabled: true, windowMinutes: 500 } } }), view({ sources: { quietHours: "x", repeatSuppression: "default", mergeWindow: "default" } }), view({ scope: "team" }), view({ policy: { ...policy, quietHours: { start: "7:00", end: "09:00" } } })])
    expect(() => parseAttention(bad)).toThrow();
  const draft = attentionDraft(parsed.policy);
  expect(attentionChange(parsed, draft)).toEqual({ body: { expectedRevision: 0 } });
  expect(attentionChange(parsed, { ...draft, quiet: true, timezone: "Asia/Shanghai" })).toEqual({ body: { expectedRevision: 0, quietHours: { start: "22:00", end: "07:00", timezone: "Asia/Shanghai" } } });
  expect(attentionChange(parsed, { ...draft, merge: false, repeatHours: "48" })).toEqual({ body: { expectedRevision: 0, repeatSuppression: { enabled: true, windowHours: 48 }, mergeWindow: { enabled: false, windowMinutes: 10 } } });
  expect(attentionChange(parsed, { ...draft, quiet: true, end: "22:00" })).toHaveProperty("error");
  expect(attentionChange(parsed, { ...draft, repeatHours: "500" })).toHaveProperty("error");
  expect(attentionChange(parsed, { ...draft, mergeMinutes: "0" })).toHaveProperty("error");
  expect(attentionLine("quietHours", parsed.policy)).toBe("关闭");
  expect(attentionLine("mergeWindow", parsed.policy)).toContain("10 分钟");
});

test("the panel, bundled with the pinned toolchain and run in a DOM, reads, saves a diff, resets and recovers from a conflict", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-attention-ui-"))); cleanups.push(() => removeAccountTestRoot(root));
  const client = join(root, "src/admin/console/client");
  await cp(resolve(import.meta.dir, "../../src/admin/console/client"), client, { recursive: true });
  await writeFile(join(client, "entry.ts"), 'import { createAttentionPanel } from "./features/agents/attention.ts"; Object.assign(window, { createAttentionPanel });');
  const code = (await buildConsoleBundle(root)).js;
  const win = new Window({ url: "http://console.test/" });
  const previous = ["window", "document"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "document", { configurable: true, value: win.document });
  try {
    new Function("document", "window", code)(win.document, win);
    const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
    let current: any = view();
    let failNext: number | null = null;
    const ctx = { guard() {}, isCurrent: () => true, request: async (path: string, options?: any) => {
      calls.push({ path, ...(options?.method ? { method: options.method } : {}), ...(options?.body ? { body: options.body } : {}) });
      if (options?.method === "PUT") {
        if (failNext !== null) { const status = failNext; failNext = null; throw Object.assign(new Error("conflict"), { status, code: "conflict" }); }
        const body = options.body as any;
        current = view({ revision: 5, policy: { ...policy, ...(body.mergeWindow ? { mergeWindow: body.mergeWindow } : {}) }, sources: { ...current.sources, ...(body.mergeWindow ? { mergeWindow: "agent" } : {}) } });
        if (body.inherit) current = view();
      }
      return current;
    } };
    const panel = (win as any).createAttentionPanel(ctx, "/api/auth/v1/agents/a/attention", "agent");
    win.document.body.append(panel.node);
    const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    await panel.load(); await settle();
    expect(panel.node.textContent).toContain("免打扰时段：关闭");
    expect(panel.node.textContent).toContain("来源：默认");
    const press = (text: string) => ([...panel.node.querySelectorAll("button")] as any[]).find(item => item.textContent === text).click();
    press("保存"); await settle();
    expect(panel.node.textContent).toContain("没有改动");
    expect(calls.filter(call => call.method === "PUT")).toHaveLength(0);
    const merge = panel.node.querySelector("#attention-merge") as HTMLInputElement; merge.checked = false;
    press("保存"); await settle();
    expect(calls.at(-1)).toMatchObject({ method: "PUT", path: "/api/auth/v1/agents/a/attention", body: { expectedRevision: 0, mergeWindow: { enabled: false, windowMinutes: 10 } } });
    expect(panel.node.textContent).toContain("来源：Agent 设置");
    failNext = 409; (panel.node.querySelector("#attention-repeat") as HTMLInputElement).checked = false;
    press("保存"); await settle();
    expect(panel.node.textContent).toContain("已重新读取最新值");
    press("恢复默认"); await settle();
    expect(calls.filter(call => call.method === "PUT").at(-1)?.body).toEqual({ expectedRevision: 5, inherit: ["quietHours", "repeatSuppression", "mergeWindow"] });
    expect(panel.node.textContent).toContain("来源：默认");
  } finally {
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as any)[key]; }
  }
});

test("the committed Console bundle parses and carries the 通知节奏 sections for the Agent and the schedule", () => {
  expect(() => new Function(CONSOLE_JS)).not.toThrow();
  expect(CONSOLE_JS).toContain("通知节奏");
  expect(CONSOLE_JS).toContain("/attention");
});
