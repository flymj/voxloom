import { expect, test } from "bun:test";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import type { DingTalkFetch } from "../src/channels/dingtalk/ipv4-transport.ts";

test("finalized card retries a duplicate stable create after delivery failure across API reopen", async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const created = new Set<string>();
  let deliveries = 0;
  const transport: DingTalkFetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ path, body });
    const response = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    if (path === "/v1.0/card/instances") {
      const id = String(body.outTrackId);
      if (created.has(id)) return response(409, { code: "card.instance.duplicate", message: "card already exists", success: false });
      created.add(id);
      return response(200, { success: true });
    }
    if (path === "/v1.0/card/instances/deliver") {
      deliveries += 1;
      return deliveries === 1 ? response(503, { success: false }) : response(200, { success: true, result: [{ success: true }] });
    }
    if (path === "/v1.0/card/streaming") return response(200, { success: true, result: true });
    throw new Error("unexpected synthetic route");
  };
  const input = { accessToken: "synthetic-access-token", robotCode: "synthetic-robot", conversationId: "synthetic-direct", conversationKind: "direct" as const, senderId: "synthetic-staff", responseId: "stable-stream:finalized", templateId: "synthetic-template", contentKey: "content", presentation: { kind: "text" as const, format: "markdown" as const, text: "Durable final task result" } };
  await expect(new DingTalkOpenApi(transport).sendFinalizedCard(input)).rejects.toThrow("finalized card delivery");
  expect(await new DingTalkOpenApi(transport).sendFinalizedCard(input)).toBe("stable-stream:finalized");
  expect(created.size).toBe(1);
  expect(requests.map(request => [request.path, request.body.outTrackId])).toEqual([
    ["/v1.0/card/instances", "stable-stream:finalized"], ["/v1.0/card/instances/deliver", "stable-stream:finalized"],
    ["/v1.0/card/instances", "stable-stream:finalized"], ["/v1.0/card/instances/deliver", "stable-stream:finalized"],
    ["/v1.0/card/streaming", "stable-stream:finalized"],
  ]);
  expect(requests.at(-1)?.body).toMatchObject({ content: "## 编程任务更新\n\nDurable final task result", isFinalize: true });
});

 test("a terminal text card uses its host lifecycle title in both card data and rendered content", async () => {
  const bodies: Record<string, any>[] = [];
  const api = new DingTalkOpenApi(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ success: true, result: String(_url).endsWith("/streaming") ? true : [{ success: true }] }), { status: 200 });
  });
  await api.sendFinalizedCard({ accessToken: "fixture", robotCode: "robot", conversationId: "group", conversationKind: "group",
    senderId: "staff", responseId: "result-card", templateId: "template", contentKey: "content",
    presentation: { kind: "text", format: "text", text: "Complete answer", title: "任务已完成" } });
  expect(bodies[0]?.cardData.cardParamMap.title).toBe("任务已完成");
  expect(bodies.at(-1)?.content).toContain("任务已完成");
  expect(bodies.at(-1)?.content).not.toContain("任务已受理");
});

test("a finalized reply with an empty title renders body directly without a heading banner", async () => {
  const bodies: Record<string, any>[] = [];
  const api = new DingTalkOpenApi(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ success: true, result: String(_url).endsWith("/streaming") ? true : [{ success: true }] }), { status: 200 });
  });
  await api.sendFinalizedCard({ accessToken: "fixture", robotCode: "robot", conversationId: "direct", conversationKind: "direct",
    senderId: "staff", responseId: "result-card-clean", templateId: "template", contentKey: "content",
    presentation: { kind: "text", format: "text", text: "Natural reply", title: "" } });
  expect(bodies[0]?.cardData.cardParamMap.title).toBe("回复");
  expect(bodies.at(-1)?.content).toBe("Natural reply");
});

test.each([
  { content: "本轮运行已结束\nAnswer", error: false, title: "本轮运行已结束" },
  { content: "任务已取消", error: false, title: "任务已取消" },
  { content: "任务未开始", error: false, title: "任务未开始" },
  { content: "任务被中止了。", error: false, title: "任务已结束" },
  { content: "任务失败", error: true, title: "任务未完成" },
])("final stream title preserves lifecycle $title", async ({ content, error, title }) => {
  const bodies: Record<string, any>[] = [];
  const api = new DingTalkOpenApi(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ success: true, result: true }), { status: 200 });
  });
  await api.updateStream({ accessToken: "fixture", streamId: "same-card", operationId: "final", contentKey: "content", content, error, full: true, final: true });
  expect(bodies.at(-1)?.cardData.cardParamMap.title).toBe(title);
});

test("business failure title preserves readable body without the transport error flag", async () => {
  const bodies: Record<string, any>[] = [];
  const api = new DingTalkOpenApi(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ success: true, result: true }), { status: 200 });
  });
  await api.updateStream({ accessToken: "fixture", streamId: "failed-card", operationId: "final", contentKey: "content",
    content: "本群共享工具暂不可用。", error: false, terminalStatus: "failed", full: true, final: true });
  expect(bodies[0]).toMatchObject({ content: "本群共享工具暂不可用。", isError: false });
  expect(bodies.at(-1)?.cardData.cardParamMap).toMatchObject({ title: "任务未完成", content: "本群共享工具暂不可用。", flowStatus: "3" });
});
