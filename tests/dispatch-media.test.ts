import { expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { InboundMediaError } from "../src/media/inbound-media-error.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02,
]);

test("resolves inbound image attachments into the Runtime run", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  const requests: string[] = [];
  fixture.channel.fetchInboundMedia = async (input) => {
    requests.push(input.downloadCode);
    return { mime: "image/png", bytes: PNG_BYTES };
  };
  fixture.acceptImage("group-a", "event-image", ["code-1"]);
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);

  expect(requests).toEqual(["code-1"]);
  expect(fixture.runtime.calls).toHaveLength(1);
  const [call] = fixture.runtime.calls;
  expect(call?.attachments).toEqual([
    {
      mime: "image/png",
      filename: "image-1",
      dataBase64: Buffer.from(PNG_BYTES).toString("base64"),
    },
  ]);
});

test("a model without image input explains a fresh image instead of calling the Runtime", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.runtime.imageInputSupported = false;
  let downloads = 0;
  fixture.channel.fetchInboundMedia = async () => {
    downloads++;
    return { mime: "image/png", bytes: PNG_BYTES };
  };
  const inboxId = fixture.acceptImage("group-a", "unsupported-image", ["code-1"], "看看这张图");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);

  expect(downloads).toBe(0);
  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.runtime.intakeCalls).toHaveLength(0);
  expect(fixture.registry.getInbox(inboxId)?.status).toBe("completed");
  expect(fixture.channel.sent.filter(entry => entry.message.text.includes("当前模型不支持图片"))).toHaveLength(1);
});

test("a text-only model does not inherit an older image into a text follow-up", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.channel.fetchInboundMedia = async () => ({ mime: "image/png", bytes: PNG_BYTES });
  const dispatcher = new Dispatcher(fixture.dependencies);
  fixture.acceptImage("group-a", "older-image", ["code-1"]);
  await dispatcher.tick(1_000);
  fixture.runtime.imageInputSupported = false;
  fixture.acceptText("group-a", "text-after-image", true, "继续处理刚才的问题");

  await dispatcher.tick(1_001);

  expect(fixture.runtime.calls).toHaveLength(2);
  expect(fixture.runtime.calls[1]?.attachments).toBeUndefined();
  expect(fixture.runtime.calls[1]?.message).toBe("继续处理刚才的问题");
});

test("answers with a retry hint when the image cannot be downloaded", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.channel.fetchInboundMedia = async () => {
    throw new Error("download code expired");
  };
  fixture.acceptImage("group-a", "event-image", ["code-1"]);
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);

  expect(fixture.runtime.calls).toHaveLength(0);
  const hints = fixture.channel.sent
    .map((entry) => entry.message.text)
    .filter((text) => text.includes("图片暂时无法读取"));
  expect(hints).toHaveLength(1);
});

test("reports missing image bytes instead of silently answering the text beside them", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.channel.fetchInboundMedia = async () => {
    throw new Error("download code expired");
  };
  fixture.acceptImage("group-a", "event-image", ["code-1"], "看看这张图");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);

  expect(fixture.runtime.calls).toHaveLength(0);
  expect(fixture.channel.sent.filter(entry => entry.message.text.includes("图片暂时无法读取"))).toHaveLength(1);
});

test("a later question keeps the same sender's recent image across workspace reopen", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  let downloads = 0;
  fixture.channel.fetchInboundMedia = async () => { downloads++; return { mime: "image/png", bytes: PNG_BYTES }; };
  fixture.acceptImage("group-a", "first-image", ["one-use-code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  fixture.workspaceManager.close();
  fixture.acceptText("group-a", "follow-up", true, "刚才这张图里有什么？");
  await dispatcher.tick(1_001);
  expect(fixture.runtime.calls[1]?.attachments).toEqual(fixture.runtime.calls[0]?.attachments);
  expect(fixture.runtime.calls[1]?.instructions.join("\n")).toContain("历史图片");
  expect(fixture.runtime.calls[1]?.message).toBe("刚才这张图里有什么？");
  expect(downloads).toBe(1);
});

test("historical images never cross conversation or sender session boundaries", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.bind("group-b", "Assistant B", "Read images");
  fixture.channel.fetchInboundMedia = async () => ({ mime: "image/png", bytes: PNG_BYTES });
  fixture.acceptImage("group-a", "first-image", ["code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  fixture.acceptMention("group-a", "other-sender", "这张图是什么？", "other-user");
  await dispatcher.tick(1_001);
  fixture.acceptText("group-b", "other-conversation", true, "这张图是什么？");
  await dispatcher.tick(1_002);
  expect(fixture.runtime.calls.slice(1).every(call => call.attachments === undefined)).toBe(true);
});

test("an unavailable newer image does not fall back to an unrelated older picture", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async () => ({ mime: "image/png", bytes: PNG_BYTES });
  fixture.acceptImage("group-a", "first-image", ["code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  fixture.channel.fetchInboundMedia = async () => { throw new Error("expired"); };
  fixture.acceptImage("group-a", "missing-image", ["new-code"], "新图片");
  await dispatcher.tick(1_001);
  fixture.acceptText("group-a", "follow-up", true, "这张新图是什么？");
  await dispatcher.tick(1_002);
  expect(fixture.runtime.calls).toHaveLength(2);
  expect(fixture.runtime.calls[1]?.attachments).toBeUndefined();
});

test("surfaces the structured failure category in the retry hint", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.channel.fetchInboundMedia = async () => {
    throw new InboundMediaError({ stage: "download_bytes", reason: "too_large" });
  };
  fixture.acceptImage("group-a", "event-image", ["code-1"]);
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);
  await dispatcher.tick(1_001);

  const hints = fixture.channel.sent
    .map((entry) => entry.message.text)
    .filter((text) => text.includes("过大"));
  expect(hints).toHaveLength(1);
});
