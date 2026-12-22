import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  MessageTarget,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../src/channels/contracts.ts";
import {
  PROCESSING_CONTENT,
  RECOVERABLE_FAILURE_CONTENT,
  SAFE_FAILURE_CONTENT,
  SERVICE_FAILURE_CONTENT,
  StreamDelivery,
  mentionAnchorLine,
  stripLeadingMentionAddress,
  publicReplyText,
  type DeliveryScheduler,
} from "../src/dispatch/stream-delivery.ts";
import type { OutboundMessage, RunReceipt } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";
import { PublicPathPolicy } from "../src/presentation/public-path-policy.ts";

const fixtures: Array<{ root: string; registry: Registry }> = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.registry.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

class ManualScheduler implements DeliveryScheduler {
  readonly pending = new Map<number, () => void>();
  #next = 1;

  schedule(callback: () => void, _delayMs: number): number {
    const handle = this.#next++;
    this.pending.set(handle, callback);
    return handle;
  }

  cancel(handle: unknown): void {
    this.pending.delete(Number(handle));
  }

  async flush(): Promise<void> {
    for (const [handle, callback] of [...this.pending]) {
      this.pending.delete(handle);
      callback();
    }
    await Promise.resolve();
    await Promise.resolve();
  }
}

class RecordingChannel implements ChannelAdapter {
  readonly order: string[] = [];
  readonly starts: StreamStart[] = [];
  readonly updates: StreamUpdate[] = [];
  failReaction = false;
  failStart = false;
  failNextUpdate = false;
  removalFailuresRemaining = 0;
  readonly removalReceipts: Array<string | undefined> = [];

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  health(): ChannelHealth {
    return { state: "ready", detail: "", updatedAt: 0 };
  }
  capabilities(): ChannelCapabilities {
    return {
      reaction: true,
      streamingMessage: true,
      directSend: true,
      nativeReply: false,
      finalizedResultCard: false,
      feedbackActions: false,
      templateRevision: null,
      templateDigest: null,
    };
  }
  async react(_target: MessageTarget): Promise<string> {
    this.order.push("react");
    if (this.failReaction) throw new Error("reaction token=secret-ticket");
    return "reaction-1";
  }
  async removeReaction(
    _target: MessageTarget,
    reactionReceipt?: string,
  ): Promise<void> {
    this.order.push("remove");
    this.removalReceipts.push(reactionReceipt);
    if (this.removalFailuresRemaining > 0) {
      this.removalFailuresRemaining -= 1;
      throw new Error("removal access_token=secret-ticket");
    }
  }
  async startStream(input: StreamStart): Promise<void> {
    this.order.push("start");
    this.starts.push(input);
    if (this.failStart) throw new Error("card access_token=secret-ticket");
  }
  async updateStream(input: StreamUpdate): Promise<void> {
    this.order.push(input.final ? "final" : "update");
    if (this.failNextUpdate) {
      this.failNextUpdate = false;
      throw new Error("update access_token=secret-ticket");
    }
    this.updates.push(input);
  }
  async send(_target: MessageTarget, _message: OutboundMessage): Promise<SendReceipt> {
    throw new Error("plain send is not used by StreamDelivery");
  }
  async sendFinalized(_input: FinalizedSend): Promise<SendReceipt> {
    throw new Error("finalized send is not used by StreamDelivery");
  }
}

function setup(pathPolicy?: PublicPathPolicy, question = "你好", kind: "direct" | "group" = "direct", openRepliedMsgId?: string) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-stream-delivery-"));
  const registry = Registry.open(join(root, "registry.sqlite"));
  fixtures.push({ root, registry });
  registry.createConnection({
    connectionId: "c1",
    displayName: "DingTalk",
    clientId: "app-1",
    robotCode: "robot-1",
    secretRef: "dingtalk/c1",
    secretGeneration: 1,
  });
  const inboxId = registry.acceptEvent({
    provider: "dingtalk",
    connectionId: "c1",
    transportEventId: "msg-1",
    conversationId: "conversation-1",
    conversationKind: kind,
    conversationTitle: "",
    senderId: "staff-1",
    senderDisplayName: "Fly",
    mentioned: false,
    messageType: "text",
    text: question,
    occurredAt: 1,
    receivedAt: 1,
    ...(openRepliedMsgId === undefined ? {} : { openRepliedMsgId }),
  }).inboxId;
  const inbox = registry.getInbox(inboxId)!;
  const channel = new RecordingChannel();
  const scheduler = new ManualScheduler();
  const clock = { now: Date.parse("2026-08-31T07:42:00.000Z") };
  const delivery = () =>
    new StreamDelivery({
      registry,
      channels: channel,
      inbox,
      templateId: "template-1",
      contentKey: "content",
      modelId: "gpt-5.4",
      now: () => clock.now,
      timeZone: "Asia/Shanghai",
      scheduler,
      ...(pathPolicy === undefined ? {} : { pathPolicy }),
    });
  const run = (status: RunReceipt["status"], resultText: string, errorText?: string): RunReceipt => ({
    inboxId,
    installationId: "installation-1",
    runtimeSessionId: "session-1",
    runtimeRunId: "run-1",
    status,
    resultText,
    errorText: errorText ?? (status === "failed" ? "internal secret" : ""),
  });
  return { registry, inboxId, channel, scheduler, clock, delivery, run };
}

test("sanitizes the source message used as the stream card title", async () => {
  const fixture = setup(
    new PublicPathPolicy({ systemRoots: ["/Users/name"], discloseCodePaths: true }),
    "检查 /Users/name/private/key.txt",
  );

  await fixture.delivery().start();

  expect(fixture.channel.starts[0]?.title).toBe("检查 本地文件");
});

test("group cards lead with the asker's question quote then an @ anchor opening the answer; direct cards do not", async () => {
  const group = setup(undefined, "当前目录有什么文件", "group");
  const delivery = group.delivery();
  await delivery.start();
  expect(group.channel.starts[0]?.content).toBe(`> Fly: 当前目录有什么文件\n\n<a atId="staff-1">Fly</a> ${PROCESSING_CONTENT}`);
  await delivery.finish(group.run("completed", "答案正文"));
  expect(group.channel.updates.at(-1)?.content).toBe("> Fly: 当前目录有什么文件\n\n<a atId=\"staff-1\">Fly</a> 答案正文");

  const direct = setup(undefined, "当前目录有什么文件");
  const directDelivery = direct.delivery();
  await directDelivery.start();
  expect(direct.channel.starts[0]?.content).toBe(PROCESSING_CONTENT);
});

test("a group answer that opens by naming the asker does not repeat the name after the @ chip", async () => {
  const group = setup(undefined, "当前目录有什么文件", "group");
  const delivery = group.delivery();
  await delivery.start();
  await delivery.finish(group.run("completed", "Fly，这是答案"));
  expect(group.channel.updates.at(-1)?.content).toBe("> Fly: 当前目录有什么文件\n\n<a atId=\"staff-1\">Fly</a> 这是答案");
});

test("a group inbox topic reply id is threaded into the stream card target", async () => {
  const group = setup(undefined, "当前目录有什么文件", "group", "topic-1");
  await group.delivery().start();
  expect(group.channel.starts[0]?.target.openRepliedMsgId).toBe("topic-1");

  const plain = setup(undefined, "当前目录有什么文件", "group");
  await plain.delivery().start();
  expect(plain.channel.starts[0]?.target.openRepliedMsgId).toBeUndefined();
});

test("mentionAnchorLine renders a DingTalk @ anchor only with a name and id", () => {
  expect(mentionAnchorLine("staff-1", "Fly")).toBe('<a atId="staff-1">Fly</a>');
  expect(mentionAnchorLine("staff-1", undefined)).toBe("");
  expect(mentionAnchorLine("staff-1", "  ")).toBe("");
  expect(mentionAnchorLine("", "Fly")).toBe("");
  expect(mentionAnchorLine("staff-1", 'A<&">B')).toBe('<a atId="staff-1">A&lt;&amp;&quot;&gt;B</a>');
});

test("stripLeadingMentionAddress drops a leading name used to address the asker, not a name used as subject", () => {
  expect(stripLeadingMentionAddress("周楠树，HGGC 的内存管理", "周楠树")).toBe("HGGC 的内存管理");
  expect(stripLeadingMentionAddress("周楠树: 你好", "周楠树")).toBe("你好");
  expect(stripLeadingMentionAddress("周楠树 你好", "周楠树")).toBe("你好");
  expect(stripLeadingMentionAddress("周楠树是工程师", "周楠树")).toBe("周楠树是工程师");
  expect(stripLeadingMentionAddress("答案正文", "周楠树")).toBe("答案正文");
  expect(stripLeadingMentionAddress("周楠树，你好", undefined)).toBe("周楠树，你好");
});

test("adds generation metadata only when a streamed answer completes", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({
    sequence: 1,
    outputId: "answer-1",
    occurredAt: Date.parse("2026-08-31T07:41:58.000Z"),
    kind: "started",
  });
  await delivery.onOutput({
    sequence: 2,
    outputId: "answer-1",
    occurredAt: Date.parse("2026-08-31T07:41:59.000Z"),
    kind: "delta",
    delta: "你好🙂a",
  });
  await delivery.finish(fixture.run("completed", "你好🙂a"));

  expect(fixture.channel.starts[0]?.generationMeta).toBe("");
  expect(fixture.channel.updates.at(-1)?.generationMeta).toBe(
    "2.0 秒 · 2 字/秒 · 生成于 15:42",
  );
});

test("buffers split output lines so an absolute repository path is never streamed", async () => {
  const fixture = setup(new PublicPathPolicy({
    roots: [{ path: "/Users/name/project", displayName: "Project" }],
    allowedPathLiterals: [],
  }));
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "answer-1", occurredAt: 1, kind: "started" });
  await delivery.onOutput({
    sequence: 2,
    outputId: "answer-1",
    occurredAt: 2,
    kind: "delta",
    delta: "查看 /Us",
  });
  await delivery.onOutput({
    sequence: 3,
    outputId: "answer-1",
    occurredAt: 3,
    kind: "delta",
    delta: "ers/name/project/src/a.ts",
  });
  expect(fixture.channel.updates).toHaveLength(1);
  expect(fixture.channel.updates[0]?.content).toBe("查看 ");
  await delivery.onOutput({
    sequence: 4,
    outputId: "answer-1",
    occurredAt: 4,
    kind: "delta",
    delta: "\n完成",
  });
  await fixture.scheduler.flush();
  await delivery.idle();
  expect(fixture.channel.updates[1]?.content).toBe("查看 本地文件\n完成");
  expect(JSON.stringify(fixture.channel.updates)).not.toContain("/Users/name");
  await delivery.onOutput({
    sequence: 5,
    outputId: "answer-1",
    occurredAt: 5,
    kind: "accepted",
  });
  await delivery.finish(fixture.run(
    "completed",
    "查看 /Users/name/project/src/a.ts\n完成",
  ));
  expect(fixture.channel.updates.at(-1)?.content).toBe("查看 本地文件\n完成");
  expect(fixture.registry.getMessageEffect(fixture.inboxId)?.content)
    .not.toContain("/Users/name");
});

test("creates one card, removes the reaction after delivery, and coalesces updates", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "answer-1", occurredAt: 1, kind: "started" });
  await delivery.onOutput({
    sequence: 2,
    outputId: "answer-1",
    occurredAt: 2,
    kind: "delta",
    delta: "第",
  });
  await delivery.onOutput({
    sequence: 3,
    outputId: "answer-1",
    occurredAt: 3,
    kind: "delta",
    delta: "一段",
  });
  await delivery.onOutput({
    sequence: 4,
    outputId: "answer-1",
    occurredAt: 4,
    kind: "delta",
    delta: "第二段",
  });

  // The first chunk flushes immediately (and drops the reaction); later
  // chunks coalesce on the timer/size budget.
  expect(fixture.channel.order).toEqual(["react", "start", "update", "remove"]);
  expect(fixture.channel.starts[0]?.content).toBe(PROCESSING_CONTENT);
  expect(fixture.channel.updates).toHaveLength(1);
  expect(fixture.channel.updates[0]).toMatchObject({ content: "第", final: false });
  await fixture.scheduler.flush();
  await delivery.idle();
  expect(fixture.channel.updates[1]).toMatchObject({
    content: "第一段第二段",
    full: true,
    final: false,
  });
  expect(fixture.channel.updates[1]?.operationId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );

  await delivery.onOutput({
    sequence: 5,
    outputId: "answer-1",
    occurredAt: 5,
    kind: "accepted",
  });
  expect(await delivery.finish(fixture.run("completed", "规范的最终答案"))).toEqual({
    presented: true,
  });
  expect(fixture.channel.order).toEqual([
    "react",
    "start",
    "update",
    "remove",
    "update",
    "final",
  ]);
  expect(fixture.channel.removalReceipts).toEqual(["reaction-1"]);
  expect(fixture.registry.getMessageEffect(fixture.inboxId)?.reactionReceipt)
    .toBe("");
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "规范的最终答案",
    full: true,
    final: true,
    error: false,
  });
  const effect = fixture.registry.getMessageEffect(fixture.inboxId)!;
  expect(effect.cardState).toBe("finalized");
  expect(effect.reactionState).toBe("removed");
});

test("flushes at the character threshold with one provider operation in flight", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "answer-1", occurredAt: 1, kind: "started" });
  await delivery.onOutput({
    sequence: 2,
    outputId: "answer-1",
    occurredAt: 2,
    kind: "delta",
    // A trailing word is held until a delimiter because it may become the
    // first component of a relative path in the next chunk.
    delta: "a ".repeat(128),
  });
  await delivery.onOutput({
    sequence: 3,
    outputId: "answer-1",
    occurredAt: 3,
    kind: "delta",
    delta: "b ".repeat(128),
  });

  expect(fixture.channel.updates).toHaveLength(2);
  expect(fixture.scheduler.pending.size).toBe(0);
});

test("discard resets visible content before a replacement candidate", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "bad", occurredAt: 1, kind: "started" });
  await delivery.onOutput({
    sequence: 2,
    outputId: "bad",
    occurredAt: 2,
    kind: "delta",
    delta: "不应保留",
  });
  await delivery.onOutput({
    sequence: 3,
    outputId: "bad",
    occurredAt: 3,
    kind: "discarded",
    reasonCode: "completion_gate",
  });
  await delivery.onOutput({ sequence: 4, outputId: "good", occurredAt: 4, kind: "started" });
  await delivery.onOutput({
    sequence: 5,
    outputId: "good",
    occurredAt: 5,
    kind: "delta",
    delta: "新答案",
  });
  await delivery.onOutput({ sequence: 6, outputId: "good", occurredAt: 6, kind: "accepted" });
  await delivery.finish(fixture.run("completed", "新答案"));

  expect(fixture.channel.updates[0]?.content).toBe("不应保留");
  expect(fixture.channel.updates[1]?.content).toBe(PROCESSING_CONTENT);
  expect(fixture.channel.updates.every((item) => !item.content.includes("不应保留新答案"))).toBe(
    true,
  );
  expect(fixture.channel.updates.at(-1)?.content).toBe("新答案");
});

test("progress keeps the settled tool-turn prose visible before the final answer", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "turn-1", occurredAt: 1, kind: "started" });
  await delivery.onOutput({
    sequence: 2,
    outputId: "turn-1",
    occurredAt: 2,
    kind: "delta",
    delta: "我先查一下知识库",
  });
  await delivery.onOutput({ sequence: 3, outputId: "turn-1", occurredAt: 3, kind: "progress" });
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "我先查一下知识库",
    final: false,
  });
  expect(fixture.registry.getMessageEffect(fixture.inboxId)).toMatchObject({
    outputDisposition: "progressed",
    content: "我先查一下知识库",
  });

  await delivery.onOutput({ sequence: 4, outputId: "answer", occurredAt: 4, kind: "started" });
  await delivery.onOutput({
    sequence: 5,
    outputId: "answer",
    occurredAt: 5,
    kind: "delta",
    delta: "最终答案",
  });
  await delivery.onOutput({ sequence: 6, outputId: "answer", occurredAt: 6, kind: "accepted" });
  await delivery.finish(fixture.run("completed", "最终答案"));

  // Unlike a discard, a settled progress stream never resets the card to
  // the processing placeholder; the final answer replaces it directly.
  expect(fixture.channel.updates.map((item) => item.content)).not.toContain(PROCESSING_CONTENT);
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "最终答案",
    full: true,
    final: true,
  });
  expect(fixture.registry.getMessageEffect(fixture.inboxId)).toMatchObject({
    outputDisposition: "accepted",
    content: "最终答案",
    cardState: "finalized",
  });
});

test("a settle releases the buffered trailing token instead of dropping it", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "turn-1", occurredAt: 1, kind: "started" });
  // "README.md" is buffered as a path candidate waiting for context; a
  // settle must complete the filtering so the buffered tail reaches the
  // card and the persisted content instead of being dropped by the reset.
  await delivery.onOutput({
    sequence: 2,
    outputId: "turn-1",
    occurredAt: 2,
    kind: "delta",
    delta: "I will inspect README.md",
  });
  await delivery.onOutput({ sequence: 3, outputId: "turn-1", occurredAt: 3, kind: "progress" });
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "I will inspect README.md",
    final: false,
  });
  expect(fixture.registry.getMessageEffect(fixture.inboxId)).toMatchObject({
    outputDisposition: "progressed",
    content: "I will inspect README.md",
  });
});

test("multiple progress rounds keep every settled turn complete before the final answer", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  const settledRounds = [
    { outputId: "turn-1", prose: "I will inspect README.md" },
    { outputId: "turn-2", prose: "Next: config.yaml" },
    // A slashed path candidate is held back until it is released; the buffered
    // tail must still survive the settle instead of being dropped. Reply text
    // keeps repo-relative paths, so the whole line survives verbatim.
    { outputId: "turn-3", prose: "Also checking notes/todo.md" },
  ];
  let sequence = 0;
  for (const round of settledRounds) {
    sequence += 1;
    await delivery.onOutput({ sequence, outputId: round.outputId, occurredAt: sequence, kind: "started" });
    sequence += 1;
    await delivery.onOutput({
      sequence,
      outputId: round.outputId,
      occurredAt: sequence,
      kind: "delta",
      delta: round.prose,
    });
    sequence += 1;
    await delivery.onOutput({ sequence, outputId: round.outputId, occurredAt: sequence, kind: "progress" });
    // Each settled turn must be fully persisted (no buffered tail dropped)
    // and fully rendered on the card before the next turn reopens a stream.
    expect(fixture.registry.getMessageEffect(fixture.inboxId)).toMatchObject({
      outputDisposition: "progressed",
      content: round.prose,
    });
    expect(fixture.channel.updates.at(-1)?.content).toBe(round.prose);
  }
  sequence += 1;
  await delivery.onOutput({ sequence, outputId: "answer", occurredAt: sequence, kind: "started" });
  sequence += 1;
  await delivery.onOutput({
    sequence,
    outputId: "answer",
    occurredAt: sequence,
    kind: "delta",
    delta: "最终答案",
  });
  sequence += 1;
  await delivery.onOutput({ sequence, outputId: "answer", occurredAt: sequence, kind: "accepted" });
  await delivery.finish(fixture.run("completed", "最终答案"));
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "最终答案",
    full: true,
    final: true,
  });
  expect(fixture.registry.getMessageEffect(fixture.inboxId)).toMatchObject({
    outputDisposition: "accepted",
    content: "最终答案",
    cardState: "finalized",
  });
});

test("restart resumes the persisted cursor and stable card identity", async () => {
  const fixture = setup();
  const first = fixture.delivery();
  await first.start();
  await first.onOutput({ sequence: 1, outputId: "answer", occurredAt: 1, kind: "started" });
  await first.onOutput({
    sequence: 2,
    outputId: "answer",
    occurredAt: 2,
    kind: "delta",
    delta: "一",
  });
  const stableId = fixture.channel.starts[0]!.streamId;

  const resumed = fixture.delivery();
  await resumed.start();
  expect(resumed.afterSequence).toBe(2);
  await resumed.onOutput({
    sequence: 3,
    outputId: "answer",
    occurredAt: 3,
    kind: "delta",
    delta: "二",
  });
  await fixture.scheduler.flush();
  await resumed.idle();

  expect(fixture.channel.order.filter((item) => item === "react")).toHaveLength(1);
  expect(fixture.channel.order.filter((item) => item === "start")).toHaveLength(1);
  expect(fixture.channel.updates[0]?.streamId).toBe(stableId);
  expect(fixture.channel.updates.at(-1)?.content).toBe("一二");
});

test("restart reconciles a failed final update without creating a second card", async () => {
  const fixture = setup();
  const first = fixture.delivery();
  await first.start();
  await first.onOutput({ sequence: 1, outputId: "answer", occurredAt: 1, kind: "started" });
  await first.onOutput({
    sequence: 2,
    outputId: "answer",
    occurredAt: 2,
    kind: "delta",
    delta: "可见内容",
  });
  await first.onOutput({ sequence: 3, outputId: "answer", occurredAt: 3, kind: "accepted" });
  fixture.channel.failNextUpdate = true;

  await expect(first.finish(fixture.run("completed", "规范的最终答案"))).rejects.toThrow(
    "update access_token=secret-ticket",
  );
  const interrupted = fixture.registry.getMessageEffect(fixture.inboxId)!;
  expect(interrupted.cardState).toBe("streaming");
  expect(interrupted.lastError).not.toContain("secret-ticket");

  const resumed = fixture.delivery();
  await expect(resumed.finish(fixture.run("completed", "规范的最终答案"))).resolves.toEqual({
    presented: true,
  });
  expect(fixture.channel.starts).toHaveLength(1);
  const finals = fixture.channel.updates.filter((item) => item.final);
  expect(finals).toHaveLength(1);
  expect(finals[0]).toMatchObject({
    content: "规范的最终答案",
    final: true,
  });
});

test("a failed reaction removal remains retryable after the final card is visible", async () => {
  const fixture = setup();
  const first = fixture.delivery();
  await first.start();
  fixture.channel.removalFailuresRemaining = 3;
  await first.onOutput({ sequence: 1, outputId: "answer", occurredAt: 1, kind: "started" });
  await first.onOutput({
    sequence: 2,
    outputId: "answer",
    occurredAt: 2,
    kind: "delta",
    delta: "可见内容",
  });
  await first.onOutput({ sequence: 3, outputId: "answer", occurredAt: 3, kind: "accepted" });

  await expect(first.finish(fixture.run("completed", "规范的最终答案"))).rejects.toThrow(
    "removal access_token=secret-ticket",
  );
  const interrupted = fixture.registry.getMessageEffect(fixture.inboxId)!;
  expect(interrupted.cardState).toBe("finalized");
  expect(interrupted.reactionState).toBe("removal_failed");
  expect(interrupted.lastError).not.toContain("secret-ticket");

  await expect(
    fixture.delivery().finish(fixture.run("completed", "规范的最终答案")),
  ).resolves.toEqual({ presented: true });
  expect(fixture.channel.starts).toHaveLength(1);
  expect(fixture.channel.updates.filter((item) => item.final)).toHaveLength(1);
  expect(fixture.registry.getMessageEffect(fixture.inboxId)?.reactionState).toBe(
    "removed",
  );
});

test("a partial run degrades to delivering its preserved final answer", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();

  expect(await delivery.finish(fixture.run("partial", "部分依据的答案"))).toEqual({
    presented: true,
  });
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "部分依据的答案",
    full: true,
    final: true,
    error: false,
  });
  const effect = fixture.registry.getMessageEffect(fixture.inboxId)!;
  expect(effect.cardState).toBe("finalized");
  expect(effect.reactionState).toBe("removed");
});

test("a partial run without any answer falls back to the safe failure text", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();

  expect(await delivery.finish(fixture.run("partial", "  "))).toEqual({
    presented: true,
  });
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: SAFE_FAILURE_CONTENT,
    final: true,
    error: false,
  });
});

test("a failed run with a recorded error presents a service-side failure without leaking the error", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();

  expect(await delivery.finish(fixture.run("failed", ""))).toEqual({
    presented: true,
  });
  const finalUpdate = fixture.channel.updates.at(-1)!;
  expect(finalUpdate).toMatchObject({
    content: SERVICE_FAILURE_CONTENT,
    full: true,
    final: true,
    error: false,
    terminalStatus: "failed",
  });
  // The recorded error is internal diagnostics; the card must not echo it,
  // and must not ask the person to rephrase a service-side failure.
  expect(finalUpdate.content).not.toContain("internal secret");
  expect(finalUpdate.content).not.toContain("说具体");
});

test("a failed run without a recorded error stays a recoverable retry, without blaming the question", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();

  expect(await delivery.finish(fixture.run("failed", "", ""))).toEqual({
    presented: true,
  });
  const finalUpdate = fixture.channel.updates.at(-1)!;
  expect(finalUpdate.content).toBe(RECOVERABLE_FAILURE_CONTENT);
  expect(finalUpdate.content).not.toContain("说具体");
});

test("publicReplyText classifies terminal runs by recorded error, not by wording", () => {
  const base = { inboxId: "i", installationId: "n", runtimeSessionId: "s", runtimeRunId: "r" };
  expect(publicReplyText({ ...base, status: "failed", resultText: "", errorText: "Knowledge scope is invalid or unavailable" })).toBe(SERVICE_FAILURE_CONTENT);
  expect(publicReplyText({ ...base, status: "failed", resultText: "", errorText: "" })).toBe(RECOVERABLE_FAILURE_CONTENT);
  expect(publicReplyText({ ...base, status: "failed", resultText: "  ", errorText: "boom" })).toBe(SERVICE_FAILURE_CONTENT);
  expect(publicReplyText({ ...base, status: "completed", resultText: "", errorText: "" })).toBe(SAFE_FAILURE_CONTENT);
  expect(publicReplyText({ ...base, status: "completed", resultText: "答案", errorText: "ignored" })).toBe("答案");
});

test("a completed run with an empty result text falls back to the streamed content", async () => {
  const fixture = setup();
  const delivery = fixture.delivery();
  await delivery.start();
  await delivery.onOutput({ sequence: 1, outputId: "answer", occurredAt: 1, kind: "started" });
  await delivery.onOutput({
    sequence: 2,
    outputId: "answer",
    occurredAt: 2,
    kind: "delta",
    delta: "流式内容",
  });
  await delivery.onOutput({ sequence: 3, outputId: "answer", occurredAt: 3, kind: "accepted" });

  expect(await delivery.finish(fixture.run("completed", ""))).toEqual({
    presented: true,
  });
  expect(fixture.channel.updates.at(-1)).toMatchObject({
    content: "流式内容",
    final: true,
    error: false,
  });
});

test("reaction failures do not block delivery and card errors are persisted safely", async () => {
  const fixture = setup();
  fixture.channel.failReaction = true;
  fixture.channel.failStart = true;
  const delivery = fixture.delivery();
  await expect(delivery.start()).rejects.toThrow("card access_token=secret-ticket");
  expect(fixture.registry.getMessageEffect(fixture.inboxId)?.reactionState).toBe(
    "apply_failed",
  );
  const effect = fixture.registry.getMessageEffect(fixture.inboxId)!;
  expect(effect.cardState).toBe("failed");
  expect(effect.lastError).not.toContain("secret-ticket");
});

test("verbatim delivery's large deltas update the card per delta and finalize the sanitized answer once", async () => {
  const fixture = setup(new PublicPathPolicy({ systemRoots: ["/Users/name"], discloseCodePaths: true }));
  const delivery = fixture.delivery();
  await delivery.start();
  // A private path straddles the first 4096-unit boundary.
  const answer = `${"段".repeat(4_085)} /Users/name/private/key.txt\n${"落".repeat(4_096)}\n尾部 ${"句".repeat(100)}`;
  const deltas = [answer.slice(0, 4_096), answer.slice(4_096, 8_192), answer.slice(8_192)];
  await delivery.onOutput({ sequence: 1, outputId: "run-1:final-delivery-v1", occurredAt: 1, kind: "started" });
  for (const [index, delta] of deltas.entries()) {
    await delivery.onOutput({ sequence: index + 2, outputId: "run-1:final-delivery-v1", occurredAt: 1, kind: "delta", delta });
  }
  await delivery.onOutput({ sequence: 5, outputId: "run-1:final-delivery-v1", occurredAt: 1, kind: "accepted" });
  await delivery.finish(fixture.run("completed", answer));

  // At most one unthrottled update per delta, then exactly one final; no partial path is ever shown.
  expect(fixture.channel.updates.length).toBeLessThanOrEqual(deltas.length + 1);
  expect(fixture.channel.updates.filter((update) => update.final)).toHaveLength(1);
  expect(fixture.channel.updates.map((update) => update.content).join("")).not.toContain("/Users/name");
  expect(fixture.channel.updates.at(-1)?.content).toBe(answer.replace("/Users/name/private/key.txt", "本地文件"));
});
