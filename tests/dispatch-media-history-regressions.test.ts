import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { FakeRuntime, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const firstBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
const secondBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]);

test("an image and follow-up processed in one polling timestamp retain image context regardless of message UUID order", async () => {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async () => ({ mime: "image/png", bytes: firstBytes });
  const imageInbox = fixture.acceptImage("group-a", "image-same-tick", ["code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);

  const followupInbox = fixture.acceptText("group-a", "followup-same-tick", true, "刚才图里是什么？");
  const workspace = fixture.workspaceManager.open(installation);
  workspace.retainInboundMessage({
    inboxId: followupInbox, messageType: "text", actorId: "user", actorDisplayName: "User",
    text: "刚才图里是什么？", occurredAt: 0, recordedAt: 1_000, expectsReply: true,
  });
  // Same-tick dispatch uses one recorded_at. Both UUID orderings are valid
  // production states; seed the adverse ordering without probabilistic tests.
  const db = new Database(workspace.paths.database);
  try {
    db.query("UPDATE conversation_messages SET message_id=? WHERE inbox_id=?")
      .run("ffffffff-ffff-4fff-8fff-ffffffffffff", imageInbox);
    db.query("UPDATE conversation_messages SET message_id=? WHERE inbox_id=?")
      .run("00000000-0000-4000-8000-000000000000", followupInbox);
  } finally { db.close(); }

  await dispatcher.tick(1_000);

  expect(fixture.runtime.calls[1]?.attachments).toEqual(fixture.runtime.calls[0]?.attachments);
});

test("a newly uploaded image takes precedence over inherited image context", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async ({ downloadCode }) => ({
    mime: "image/png", bytes: downloadCode === "first" ? firstBytes : secondBytes,
  });
  const dispatcher = new Dispatcher(fixture.dependencies);
  fixture.acceptImage("group-a", "first-image", ["first"]);
  await dispatcher.tick(1_000);
  fixture.acceptImage("group-a", "second-image", ["second"], "看这张新的");
  await dispatcher.tick(1_001);
  expect(fixture.runtime.calls[1]?.attachments?.map(image => image.dataBase64))
    .toEqual([Buffer.from(secondBytes).toString("base64")]);
  expect(fixture.runtime.calls[1]?.instructions.join("\n")).not.toContain("本次附带的图像是同一发送者");
});

test("a text follow-up retry keeps its first image snapshot after a newer upload", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async ({ downloadCode }) => ({
    mime: "image/png", bytes: downloadCode === "first" ? firstBytes : secondBytes,
  });
  fixture.acceptImage("group-a", "first-image", ["first"]);
  await new Dispatcher(fixture.dependencies).tick(1_000);
  const runtime = new FakeRuntime(1);
  const dispatcher = new Dispatcher({ ...fixture.dependencies, runtime });
  const retryInbox = fixture.acceptText("group-a", "followup-to-retry", true, "解释刚才那张图");
  await dispatcher.tick(1_001);
  expect(fixture.registry.getInbox(retryInbox)?.status).toBe("retry");
  fixture.acceptImage("group-a", "new-image", ["second"]);
  await dispatcher.tick(1_002);
  const retryAt = fixture.registry.getInbox(retryInbox)!.availableAt;
  await dispatcher.tick(retryAt);
  const attempts = runtime.calls.filter(call => call.correlationId === retryInbox);
  expect(attempts).toHaveLength(2);
  expect(attempts.map(call => call.attachments?.map(image => image.dataBase64))).toEqual([
    [Buffer.from(firstBytes).toString("base64")], [Buffer.from(firstBytes).toString("base64")],
  ]);
});

test("text follow-up snapshots cannot keep an original image alive beyond the twelve-message window", async () => {
  const fixture = makeDispatchFixture();
  fixture.bind("group-a", "Assistant", "Read images");
  fixture.channel.fetchInboundMedia = async () => ({ mime: "image/png", bytes: firstBytes });
  fixture.acceptImage("group-a", "original-image", ["code"]);
  const dispatcher = new Dispatcher(fixture.dependencies);
  await dispatcher.tick(1_000);
  for (let index = 1; index <= 7; index++) {
    fixture.acceptText("group-a", `followup-${index}`, true, "解释这张图");
    await dispatcher.tick(1_000 + index);
  }
  // Twelve prior records still include the original image before follow-up 6:
  // the original turn plus five follow-up turns, each with its assistant reply.
  expect(fixture.runtime.calls[6]?.attachments).toEqual(fixture.runtime.calls[0]?.attachments);
  expect(fixture.runtime.calls[7]?.attachments).toBeUndefined();
});
