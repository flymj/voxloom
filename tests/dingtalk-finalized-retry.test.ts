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
