import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(fetch: "ok" | "fail" = "ok") {
  const f = makeDispatchFixture();
  const dataRoot = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-ptask-files-")));
  roots.push(dataRoot);
  f.bind("conv", "Assistant", "Answer", { conversationKind: "direct" });
  const connection = f.registry.getConnection("c1")!;
  const event = normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "1", conversationId: "conv", msgId: "msg-file", senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "把这个文件建成知识库" }, isInAtList: true,
  }), 1, connection).event;
  const accepted = { ...event, messageType: "rich_text" as const, attachments: [{ kind: "file" as const, downloadCode: "code-1", filename: "notes.md" }] };
  f.channel.fetchInboundMedia = async () => {
    if (fetch === "fail") throw new Error("boom");
    return { mime: "text/markdown", bytes: new TextEncoder().encode("# hello\n") };
  };
  const intents: SubmitIntakeInput[] = [];
  const dispatcher = new Dispatcher({
    ...f.dependencies,
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, dataRoot, port: {
      hasPrivateQuestion: () => false,
      inspectSender: () => ({ bound: true, services: [] }) as never,
      async submit(input) { intents.push(input); return { created: true, intakeId: "intake-1" }; },
    } },
  });
  return { f, dataRoot, accepted, intents, dispatcher };
}

test("a DingTalk private-task message with a file is stored under the platform data root and the intake carries it", async () => {
  const h = setup();
  const inboxId = h.f.registry.acceptEvent(h.accepted).inboxId;
  await h.dispatcher.tick();
  expect(h.intents).toHaveLength(1);
  const files = h.intents[0]!.files;
  expect(files).toHaveLength(1);
  expect(files![0]).toMatchObject({ filename: "notes.md" });
  const base = join(h.dataRoot, "personal-inbound-files");
  expect(existsSync(base)).toBe(true);
  expect(statSync(base).mode & 0o077).toBe(0);
  const stored = readdirSync(base, { recursive: true }).map(String);
  expect(stored.some(path => path.includes(inboxId))).toBe(true);
  expect(h.f.runtime.calls).toHaveLength(0);
});

test("a failed file download is not handed to the private task", async () => {
  const h = setup("fail");
  h.f.registry.acceptEvent(h.accepted);
  await h.dispatcher.tick();
  expect(h.intents).toHaveLength(0);
});
