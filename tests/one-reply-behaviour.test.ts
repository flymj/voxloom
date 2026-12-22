// One reply behaviour: the answer is the Agent's text on every path, length only decides how many messages carry it,
// and a detail page exists only where the answer names it.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ArtifactStore } from "../src/accounts/personal-tools/artifact-store.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { twinCardFinalContent } from "../src/accounts/personal-tools/digital-twin/card-projection.ts";
import { handleArtifactRequest } from "../src/admin/console-server.ts";
import { resolvePageLinks } from "../src/admin/page-links.ts";
import { announcementParts, splitFirstPart, splitMarkdown } from "../src/channels/delivery-limits.ts";
import type { ChannelAdapter, StreamStart, StreamUpdate } from "../src/channels/contracts.ts";
import { renderCodingDeliveryPresentation } from "../src/coding/delivery-presentation.ts";
import { createChannelDeliverySend, createRobotAnnouncementSend } from "../src/dispatch/private-task-delivery.ts";
import { StreamDelivery } from "../src/dispatch/stream-delivery.ts";
import { Registry } from "../src/storage/registry.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function tmp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-one-reply-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function openRegistry(root: string): Registry {
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  return registry;
}
const USER = "11111111-1111-4111-8111-111111111111";
const unlabelled = (text: string): string => text.replace(/^（\d+\/\d+）\n\n/u, "");

function inbox(registry: Registry, kind: "direct" | "group" = "direct") {
  registry.createConnection({ connectionId: "c1", displayName: "DingTalk", clientId: "app", robotCode: "robot", secretRef: "dingtalk/c1", secretGeneration: 1 });
  const inboxId = registry.acceptEvent({ provider: "dingtalk", connectionId: "c1", transportEventId: "m1", conversationId: "cv", conversationKind: kind, conversationTitle: "",
    senderId: "staff", senderDisplayName: "Fly", mentioned: false, messageType: "text", text: "问题", occurredAt: 1, receivedAt: 1 }).inboxId;
  return registry.getInbox(inboxId)!;
}
function cardChannel(shown: string[]): ChannelAdapter {
  return {
    startStream: async (input: StreamStart) => { shown.push(input.content); },
    updateStream: async (input: StreamUpdate) => { shown.push(input.content); },
    react: async () => "", removeReaction: async () => {},
  } as unknown as ChannelAdapter;
}
const run = (inboxId: string, resultText: string) => ({ inboxId, installationId: "i", runtimeSessionId: "s", runtimeRunId: "r", status: "completed" as const, resultText, errorText: "" });
function drainOutbound(registry: Registry): string[] {
  const sent: string[] = [];
  for (let now = Date.now() + 1;;) {
    const row = registry.claimOutbound("w", now, 1000);
    if (row === null) return sent;
    sent.push(row.body.text);
    registry.completeOutbound(row.outboundId, { owner: "w", attempt: row.attemptCount }, `p${sent.length}`);
  }
}

test("every kind of run delivers the same body", async () => {
  const answer = "结论：可以上线。\n\n- 回归通过\n- 监控已配置\n\n下一步由值班同学执行。";

  // Conversation (knowledge lane / shared group) card.
  const registry = openRegistry(tmp());
  const source = inbox(registry);
  const card: string[] = [];
  const delivery = new StreamDelivery({ registry, channels: cardChannel(card), inbox: source, templateId: "t", contentKey: "content", modelId: "m" });
  await delivery.start();
  await delivery.finish(run(source.inboxId, answer));
  expect(card.at(-1)).toBe(answer);

  // Private task outbox.
  const sent: string[] = [];
  const send = createChannelDeliverySend({ send: async (_target, message) => { sent.push(message.text); return { providerMessageId: "p", mode: "proactive" }; } });
  const ledger = ChannelTaskLedger.open(tmp()); cleanups.push(() => ledger.close());
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c1", installationId: "i", conversationId: "cv", conversationKind: "direct", messageId: "m",
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Fly" }, agentOwnerId: USER, agentId: "agent", agentRevision: 1, text: "问题" });
  ledger.enqueueDelivery({ intakeId, dedupeKey: "result", kind: "result", audience: "initiator", targetKind: "direct", text: answer });
  for (const item of ledger.claimDeliveries("w", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 })) await send(item, ledger.getIntake(intakeId)!);
  expect(sent).toEqual([answer]);

  // Coding run, plain and card presentations.
  const presentation = (finalizedResultCard: boolean) => renderCodingDeliveryPresentation({
    request: { stage: "completion", terminalStatus: "completed", presentation: { kind: "text", format: "text", text: "" } } as never,
    result: { summary: answer, facts: ["内部结论"], artifacts: [{ kind: "commit", label: "abc123", reference: "abc123" }], evidence: [], gaps: [], quality: "complete" } as never,
    responseId: "r", capabilities: { finalizedResultCard, feedbackActions: finalizedResultCard } as never,
  });
  expect(presentation(false)).toEqual({ kind: "text", format: "markdown", text: answer });
  expect(presentation(true)).toMatchObject({ kind: "result_card", title: "任务回复", body: answer });

  // Routine and robot pushes, and the digital twin.
  expect(announcementParts("routine-result:j:1", answer)).toEqual([{ id: "routine-result:j:1", body: answer }]);
  expect(twinCardFinalContent(answer, "")).toBe(answer);
});

test("a 30,000-character conversation reply arrives complete, in order and once, across a restart", async () => {
  const root = tmp();
  const answer = Array.from({ length: 300 }, (_, i) => `L${String(i).padStart(4, "0")} ${"字".repeat(93)}`).join("\n");
  expect(answer.length).toBeGreaterThan(29_000);
  let registry = Registry.open(join(root, "registry.sqlite"));
  const source = inbox(registry);
  const card: string[] = [];
  const make = () => new StreamDelivery({ registry, channels: cardChannel(card), inbox: registry.getInbox(source.inboxId)!, templateId: "t", contentKey: "content", modelId: "m" });
  const first = make();
  await first.start();
  await first.finish(run(source.inboxId, answer));
  const head = card.at(-1)!;
  expect(head.length).toBeLessThanOrEqual(10_000);
  // One continuation is sent, then the process dies and the inbox is delivered again.
  const sent: string[] = [];
  const row = registry.claimOutbound("w", Date.now() + 1, 1000)!;
  sent.push(row.body.text);
  registry.completeOutbound(row.outboundId, { owner: "w", attempt: row.attemptCount }, "p1");
  registry.close();
  registry = openRegistry(root);
  await make().finish(run(source.inboxId, answer));
  sent.push(...drainOutbound(registry));
  expect(sent.map((text, i) => text.startsWith(`（${i + 1}/${sent.length}）`))).toEqual(sent.map(() => true));
  expect([head, ...sent.map(unlabelled)].join("\n")).toBe(answer);
});

test("a 30,000-character task result is stored as ordered parts and survives a restart without repeats", () => {
  const root = tmp();
  const answer = Array.from({ length: 300 }, (_, i) => `L${String(i).padStart(4, "0")} ${"字".repeat(93)}`).join("\n");
  let ledger = ChannelTaskLedger.open(root);
  const { intakeId } = ledger.submitIntake({ provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "c1", installationId: "i", conversationId: "cv", conversationKind: "direct", messageId: "m",
    sender: { clientId: "app", corpId: "corp", subjectKind: "staff", subjectId: "staff", displayName: "Fly" }, agentOwnerId: USER, agentId: "agent", agentRevision: 1, text: "问题" });
  const input = { intakeId, dedupeKey: "result", kind: "result" as const, audience: "initiator" as const, targetKind: "direct" as const, text: answer };
  const created = ledger.enqueueDelivery(input);
  const sent: string[] = [];
  for (let step = 0; step < 40; step += 1) {
    if (step === 1) { ledger.close(); ledger = ChannelTaskLedger.open(root); }
    // Replaying the enqueue after a restart adds nothing.
    expect(ledger.enqueueDelivery(input)).toEqual({ deliveryId: created.deliveryId, created: false });
    const claimed = ledger.claimDeliveries("w", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 10 });
    if (claimed.length === 0) break;
    expect(claimed).toHaveLength(1);
    sent.push(claimed[0]!.text);
    ledger.settleDelivery("w", claimed[0]!.deliveryId, { status: "sent" });
  }
  ledger.close();
  expect(sent.length).toBeGreaterThan(1);
  expect(sent.map(unlabelled).join("\n")).toBe(answer);
  expect(sent[1]).toStartWith(`（1/${sent.length - 1}）`);
});

test("a robot result longer than one message is pushed as ordered announcements", async () => {
  const registry = openRegistry(tmp());
  const robots = registry.notifyRobots();
  const agent = registry.createAgent({ displayName: "助手", modelId: "fixture:model" });
  const robot = robots.createRobot({ displayName: "运维群", securityMode: "sign", secretRef: `notify-robot:${crypto.randomUUID()}`, secretGeneration: 1, tokenFingerprint: robotTokenFingerprint(crypto.randomUUID()), ratePerMinute: 15 });
  const binding = robots.bind({ agentId: agent.agentId, robotId: robot.robotId });
  const push = createRobotAnnouncementSend({ registry });
  const text = Array.from({ length: 90 }, (_, i) => `第${i}行 ${"内容".repeat(90)}`).join("\n");
  const input = { deliveryId: "d1", robotId: robot.robotId, bindingId: binding.bindingId, agentId: agent.agentId, agentRevision: agent.revision, text };
  await push(input);
  await push(input);
  const store = registry.announcements();
  const total = store.list().length;
  expect(total).toBeGreaterThan(2);
  const bodies: string[] = [];
  let now = Date.now() + 10;
  const claim = () => store.claimDelivery({ workerId: "w", leaseMs: 1000, now });
  const settle = (item: NonNullable<ReturnType<typeof claim>>, outcome: "delivered" | "transient_failure") => store.settleDelivery({
    announcementId: item.announcement.announcementId, targetId: item.target.targetId, workerId: "w", outcome, providerMessageId: "p", error: outcome === "delivered" ? "" : "busy", now });
  // A retrying first part holds the others back.
  settle(claim()!, "transient_failure");
  expect(claim()).toBeNull();
  now += 60_000;
  for (let item = claim(); item !== null; item = claim()) { bodies.push(item.announcement.body); settle(item, "delivered"); }
  expect(bodies).toHaveLength(total);
  expect(bodies.map(unlabelled).join("\n")).toBe(text);
});

test("splitting keeps code fences and tables valid and drops nothing", () => {
  const code = Array.from({ length: 60 }, (_, i) => `    line ${i}`).join("\n");
  const fenced = `前言\n\n\`\`\`python\n${code}\n\`\`\`\n\n结尾`;
  const parts = splitMarkdown(fenced, 300);
  expect(parts.length).toBeGreaterThan(2);
  for (const part of parts) {
    expect(part.length).toBeLessThanOrEqual(300);
    expect((part.match(/^```/gmu) ?? []).length % 2).toBe(0);
  }
  // Every continuation inside the block reopens it with its language, and indentation survives.
  expect(parts[1]).toStartWith("```python\n    line ");
  expect(parts.join("\n").split("\n").filter(line => line.startsWith("    line ")).join("\n")).toBe(code);

  const rows = Array.from({ length: 40 }, (_, i) => `| job-${i} | failed |`);
  const table = `| job | state |\n|---|---|\n${rows.join("\n")}`;
  const pieces = splitMarkdown(`${"说明。".repeat(30)}\n\n${table}`, 200);
  const withRows = pieces.filter(piece => piece.includes("| job-"));
  expect(withRows.length).toBeGreaterThan(1);
  for (const piece of withRows) {
    const lines = piece.split("\n").filter(line => line.startsWith("|"));
    expect(lines.slice(0, 2)).toEqual(["| job | state |", "|---|---|"]);
    for (const line of lines) expect(line).toEndWith("|");
  }
  expect(withRows.flatMap(piece => piece.split("\n").filter(line => line.startsWith("| job-")))).toEqual(rows);

  const long = "甲".repeat(25_000);
  expect(splitMarkdown(long, 3000).join("")).toBe(long);
  expect(splitFirstPart("short", 10)).toEqual({ head: "short", tail: "" });
});

test("a page opens only where the reply links it, only for the replying task's own artifact", async () => {
  const root = tmp();
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => control.close());
  const store: ArtifactStore = control.artifacts({ root: join(root, "artifacts"), isRequestLive: () => false });
  const publish = (producer: string, body: string, mediaType: string) =>
    store.publish({ userId: USER, producerRequestId: producer, kind: "text", name: "report", mediaType, content: { text: body }, now: Date.now() } as never);
  const page = publish("task-a", "# 证据\n\n细节", "text/markdown");
  const html = publish("task-a", "<!doctype html><html><body><script>alert(1)</script><h1>报告</h1></body></html>", "text/html");
  const other = publish("task-b", "别人的", "text/markdown");
  const origin = "https://console.example";
  const resolve = (text: string, requestId = "task-a", userId = USER) => resolvePageLinks({ root, origin, text, reader: { userId, requestId } });

  const linked = resolve(`见[证据页](artifact://${page.revisionId})。`);
  const url = /\((https:[^)]+)\)/u.exec(linked)![1]!;
  expect(url).toStartWith(`${origin}/artifacts/${USER}/${page.revisionId}?key=`);
  // Nothing is appended for a page the answer does not name, not even one mentioned by id.
  expect(resolve(`revision ${page.revisionId} 已登记。`)).toBe(`revision ${page.revisionId} 已登记。`);
  // Another task's page, another user's reader and a quoted reference never become links.
  expect(resolve(`[x](artifact://${other.revisionId})`)).toBe("x");
  expect(resolve(`[x](artifact://${page.revisionId})`, "task-b")).toBe("x");
  expect(resolve(`[x](artifact://${page.revisionId})`, "task-a", "22222222-2222-4222-8222-222222222222")).toBe("x");
  const quoted = `\`artifact://${page.revisionId}\`\n\n\`\`\`\n[x](artifact://${page.revisionId})\n\`\`\``;
  expect(resolve(quoted)).toBe(quoted);
  expect(resolvePageLinks({ root, origin, text: `[x](artifact://${page.revisionId})`, reader: null })).toBe("x");

  const open = async (target: string) => (await handleArtifactRequest(new URL(target), root))!;
  expect((await open(url)).status).toBe(200);
  expect((await open(url.replace(/key=.*/u, `key=${"0".repeat(32)}`))).status).toBe(404);
  expect((await open(url.replace(page.revisionId, other.revisionId))).status).toBe(404);
  const rendered = await open(/\((https:[^)]+)\)/u.exec(resolve(`[h](artifact://${html.revisionId})`))![1]!);
  expect(rendered.headers.get("content-security-policy")).toStartWith("sandbox; default-src 'none'");
  expect(await rendered.text()).toContain("<h1>报告</h1>");
});

test("a stored bound on a coding result says it cut the text", async () => {
  const { clipResultText, CUT_RESULT_NOTICE } = await import("../src/presentation/task-outcome-text.ts");
  expect(clipResultText("short", 6_000)).toBe("short");
  const clipped = clipResultText("结果".repeat(5_000), 6_000);
  expect(clipped.length).toBeLessThanOrEqual(6_000);
  expect(clipped.endsWith(CUT_RESULT_NOTICE)).toBe(true);
  expect(clipResultText(clipped, 6_000)).toBe(clipped);
  const again = clipResultText(clipped, 3_000);
  expect(again.length).toBeLessThanOrEqual(3_000);
  expect(again.split(CUT_RESULT_NOTICE)).toHaveLength(2);
});
