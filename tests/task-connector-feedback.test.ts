import { describe, expect, test } from "bun:test";
import { parseTaskConnectorConfig } from "../src/task-connector/config.ts";
import { createFeedbackPort } from "../src/task-connector/feedback-delivery.ts";

const U = "11111111-1111-4111-8111-111111111111";
function instance(feedback: Record<string, unknown>) {
  return parseTaskConnectorConfig({ instances: [{ id: "ref", connector: "reference", router: { userId: U }, run: { userId: U, agentId: "a" },
    statusMap: { open: "claimable", doing: "in_progress" }, statuses: { inProgress: "doing" }, writeback: { progress: "none", content: "notice" }, feedback }] }).instances[0]!;
}

describe("feedback port", () => {
  test("none delivers without sending", async () => {
    const sent: string[] = [];
    const port = createFeedbackPort({ identities: () => [], notify: (_i, k) => { sent.push(k); return true; }, log: () => {} });
    expect(await port.deliver({ instance: instance({ channel: "none" }), dedupeKey: "k", text: "t" })).toBe("delivered");
    expect(sent).toEqual([]);
  });
  test("dingtalk queues a direct message per identity with a stable key", async () => {
    const sent: Array<[string, string, string]> = [];
    const port = createFeedbackPort({ identities: () => [{ clientId: "c", corpId: "o", subjectId: "s" }], notify: (i, k, t) => { sent.push([i.subjectId, k, t]); return true; }, log: () => {} });
    const inst = instance({ channel: "dingtalk", userId: U });
    expect(await port.deliver({ instance: inst, dedupeKey: "k1", text: "hello" })).toBe("delivered");
    await port.deliver({ instance: inst, dedupeKey: "k1", text: "hello" });
    expect(sent[0]![1]).toBe(sent[1]![1]);
    expect(sent[0]![2]).toBe("hello");
  });
  test("dingtalk fails without an anchor or a configured account", async () => {
    const logs: string[] = [];
    const port = createFeedbackPort({ identities: () => [{ clientId: "c", corpId: "o", subjectId: "s" }], notify: () => false, log: l => logs.push(l) });
    expect(await port.deliver({ instance: instance({ channel: "dingtalk", userId: U }), dedupeKey: "k", text: "t" })).toBe("failed");
    expect(await port.deliver({ instance: instance({ channel: "dingtalk" }), dedupeKey: "k", text: "t" })).toBe("failed");
    expect(logs.length).toBe(2);
  });
  test("workbench is unsupported and says so", async () => {
    const logs: string[] = [];
    const port = createFeedbackPort({ identities: () => [], notify: () => true, log: l => logs.push(l) });
    expect(await port.deliver({ instance: instance({ channel: "workbench", userId: U, agentId: "a" }), dedupeKey: "k", text: "t" })).toBe("failed");
    expect(logs[0]).toContain("workbench");
  });
});
