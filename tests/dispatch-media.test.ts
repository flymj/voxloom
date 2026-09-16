import { expect, test } from "bun:test";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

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

test("keeps the text flow when an image beside text fails to download", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.channel.fetchInboundMedia = async () => {
    throw new Error("download code expired");
  };
  fixture.acceptImage("group-a", "event-image", ["code-1"], "看看这张图");
  const dispatcher = new Dispatcher(fixture.dependencies);

  await dispatcher.tick(1_000);

  expect(fixture.runtime.calls).toHaveLength(1);
  const [textCall] = fixture.runtime.calls;
  expect(textCall?.attachments).toBeUndefined();
  expect(fixture.channel.sent).toHaveLength(0);
});
