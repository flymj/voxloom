import { expect, test } from "bun:test";

import { ChannelRouter } from "../src/channels/router.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { FakeChannel, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

test("the dispatcher receives media from the adapter selected by connection", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Agent A", "Instruction A");
  fixture.channel.fetchInboundMedia = async (input) => {
    if (input.connectionId !== "c1" || input.downloadCode !== "code-1") {
      throw new Error("unexpected media reference");
    }
    return { mime: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) };
  };
  const unsupported = new FakeChannel(0);
  const router = new ChannelRouter({
    dingtalk: fixture.channel,
    feishu: unsupported,
    pzone: unsupported,
    workbench: unsupported,
    chat: unsupported,
  });
  const connection = fixture.registry.getConnection("c1")!;
  await router.connect(connection);
  await router.connect({ ...connection, connectionId: "c2", provider: "workbench" });
  fixture.acceptImage("group-a", "event-image", ["code-1"]);

  await new Dispatcher({ ...fixture.dependencies, channels: router }).tick(1_000);

  expect(fixture.runtime.calls).toHaveLength(1);
  expect(fixture.runtime.calls[0]?.attachments).toEqual([{
    mime: "image/png",
    filename: "image-1",
    dataBase64: "iVBORw==",
  }]);
});

test("media routing reports when a connection's adapter does not support downloads", async () => {
  const fixture = makeDispatchFixture();
  const router = new ChannelRouter({
    dingtalk: fixture.channel,
    feishu: fixture.channel,
    pzone: fixture.channel,
    workbench: fixture.channel,
    chat: fixture.channel,
  });
  await router.connect(fixture.registry.getConnection("c1")!);

  await expect(router.fetchInboundMedia({
    connectionId: "c1",
    downloadCode: "code-1",
    kind: "image",
  })).rejects.toMatchObject({ name: "InboundMediaError", stage: "adapter", reason: "unavailable" });
});

test("media routing rejects an unknown connection", async () => {
  const fixture = makeDispatchFixture();
  const router = new ChannelRouter({
    dingtalk: fixture.channel,
    feishu: fixture.channel,
    pzone: fixture.channel,
    workbench: fixture.channel,
    chat: fixture.channel,
  });

  await expect(router.fetchInboundMedia({
    connectionId: "unknown",
    downloadCode: "code-1",
    kind: "image",
  })).rejects.toThrow("channel connection unknown is not active");
});

test("an unregistered board transport is refused without becoming an active connection", async () => {
  const fixture = makeDispatchFixture();
  const router = new ChannelRouter({
    dingtalk: fixture.channel, feishu: fixture.channel, pzone: fixture.channel,
    workbench: fixture.channel, chat: fixture.channel,
  });
  const board = { ...fixture.registry.getConnection("c1")!, connectionId: "board-only", provider: "board" as const };
  await expect(router.connect(board)).rejects.toThrow("channel provider board is not registered");
  expect(router.health(board.connectionId).state).toBe("stopped");
  expect(router.capabilities(board.connectionId)).toMatchObject({ directSend: false, streamingMessage: false });
  await expect(router.fetchInboundMedia({ connectionId: board.connectionId, downloadCode: "private", kind: "file" }))
    .rejects.toThrow("channel connection board-only is not active");
});
