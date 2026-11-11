import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createInstallationsPage } from "../../src/admin/console/client/features/installations/index.ts";
import { normalizeRunPolicy } from "../../src/conversations/run-policy.ts";

const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };

for (const outcome of ["saved", "rejected", "mismatched"] as const) test(`operator group binding and policy save handles ${outcome} receipts in a native DOM`, async () => {
  const window = new Window({ url: "http://console.test/" });
  const previous = ["window", "document"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "window", { configurable: true, value: window });
  Object.defineProperty(globalThis, "document", { configurable: true, value: window.document });
  let item: any = { installationId: "i1", workspaceId: "w1", provider: "dingtalk", connectionId: "c1", conversationId: "g1", agentId: "a1", state: "active", enabled: true, revision: 1, agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null, dreamTimeOverride: null, replyMode: "mention_only", taskMode: "conversation", webAccess: "inherit" };
  const asks: string[] = [];
  const context: any = {
    session: { status: "ready", operator: true, busy: false }, isCurrent: () => true, guard() {}, notify() {}, navigate() {},
    dialogs: { ask: async (title: string) => { asks.push(title); return "stay"; } },
    request: async (path: string, options?: any) => {
      if (options?.method) {
        const { expectedRevision, ...fields } = options.body;
        if (fields.runPolicy) {
          if (outcome === "rejected") throw new Error("offline");
          fields.runPolicy = normalizeRunPolicy(fields.runPolicy);
          if (outcome === "mismatched") return { ...item, revision: expectedRevision + 1, runPolicy: { ...fields.runPolicy, qaLane: "auto" } };
        }
        return item = { ...item, ...fields, revision: expectedRevision + 1 };
      }
      if (path === "/installations") return [item];
      if (path === "/agents") return ["a1", "a2"].map(agentId => ({ agentId, displayName: agentId, revision: 1, enabled: true, kind: "local", knowloomKbs: [] }));
      if (path === "/conversations/discovered") return [{ provider: "dingtalk", connectionId: "c1", conversationId: "g1", displayName: "Group", conversationKind: "group" }];
      if (path === "/knowledge/visible") return { kbs: [], sources: [] };
      if (path === "/settings") return {};
      return [];
    },
  };
  const page = createInstallationsPage(context);
  window.document.body.append(page.node);
  try {
    await page.refresh();
    (page.node.querySelector("tr[data-row-id]") as any).click(); await flush();
    const select = window.document.getElementById("installation-agentId") as any;
    select.value = "a2"; select.dispatchEvent(new window.Event("change"));
    expect(page.isDirty()).toBe(true);
    Array.from(window.document.querySelectorAll("button")).find(b => b.textContent === "保存绑定")!.click();
    await flush();
    expect(item.agentId).toBe("a2");
    expect(page.isDirty()).toBe(false);
    expect(await page.beforeLeave()).toBe(true);
    expect(asks).toEqual([]);
    const lane = window.document.getElementById("installation-policy-qaLane") as any;
    lane.value = "never"; lane.dispatchEvent(new window.Event("change"));
    Array.from(window.document.querySelectorAll("button")).find(b => b.textContent === "保存接入配置")!.click();
    await flush();
    if (outcome === "saved") {
      expect(item.runPolicy.qaLane).toBe("never");
      expect(page.isDirty()).toBe(false);
      expect(await page.beforeLeave()).toBe(true);
      expect(asks).toEqual([]);
    } else {
      expect(page.isDirty()).toBe(true);
      expect(await page.beforeLeave()).toBe(false);
      expect(asks).toEqual(["有未保存的更改"]);
    }
  } finally {
    page.dispose();
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
    await window.happyDOM.close();
  }
});
