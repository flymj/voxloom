// A knowledge-base group must not get worse: every asker (guest or registered) takes the same read-only Q&A path,
// only the group's own knowledge bases are reached, web is off by default, and the answer goes back to the group.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const KBS = ["kb_manual", "kb_faq"];
const ANSWER = "KB-ANSWER-FOR-THE-GROUP";

function setup(options: { readOnly: boolean; bound: boolean; web?: "inherit" | "on" | "off"; platformWeb?: boolean }) {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kb-group-")));
  roots.push(root);
  const paths = resolvePaths(root);
  const bound = f.bind("conv", "知识库问答", "Answer from the knowledge bases.", { conversationKind: "group", knowloomKbs: KBS });
  // QA-lane S2: 「仅问答」 is the conversation's task mode; the Agent keeps its full definition.
  const initial = options.readOnly ? f.registry.setInstallationTaskMode(bound.installationId, "answer_only", bound.revision) : bound;
  const web = options.web ?? "inherit";
  const installation = web === "inherit" ? initial : f.registry.setInstallationWebAccess(initial.installationId, web, initial.revision);
  const connection = f.registry.getConnection("c1")!;
  const event = normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId: "msg-1", senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "怎么重置密码" }, isInAtList: true,
  }), 1, connection).event;
  const intents: SubmitIntakeInput[] = [];
  let inspections = 0;
  const traces = new PersonalTraceStore(root);
  f.runtime.runResultText = ANSWER;
  const dispatcher = new Dispatcher({
    ...f.dependencies, paths, trace: traces, webAccessDefault: () => options.platformWeb ?? true,
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: {
      inspectSender: () => { inspections += 1; return { bound: options.bound, services: [] } as never; },
      async submit(input) { intents.push(input); return { created: true, intakeId: "intake-1" }; },
    } },
  });
  const db = (f.registry as unknown as { db: Database }).db;
  const counts = () => ({
    users: (db.query("SELECT COUNT(*) AS n FROM app_users").get() as { n: number }).n,
    bindings: (db.query("SELECT COUNT(*) AS n FROM account_dingtalk_bindings").get() as { n: number }).n,
  });
  const traceOf = (inboxId: string) => traces.readFrom({ ownerKind: "installation", ownerId: installation.installationId, fileId: inboxId }).steps;
  return { f, event, intents, dispatcher, counts, inspections: () => inspections, traceOf };
}

async function ask(h: ReturnType<typeof setup>) {
  const before = h.counts();
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  return { before, after: h.counts() };
}

const sentTexts = (h: ReturnType<typeof setup>) => [
  ...h.f.channel.sent.map(entry => entry.message.text),
  ...h.f.channel.updates.map(update => update.content),
];

for (const [label, bound] of [["a guest (open sender)", false], ["a registered member", true]] as const) {
  test(`answer-only KB group: ${label} takes the shared read path, with only the group's bases and the answer in the group`, async () => {
    const h = setup({ readOnly: true, bound });
    const { before, after } = await ask(h);
    // Point 1 of the requirement: same path for everyone, no account / park / login link / task.
    expect(h.f.runtime.calls).toHaveLength(1);
    const run = h.f.runtime.calls[0]!;
    const steps = h.traceOf(run.correlationId);
    expect(steps.find(step => step.kind === "route.decided")!.detail).toMatchObject({ route: "shared_read", reason: "installation_answer_only" });
    expect(h.intents).toEqual([]);
    expect(h.inspections()).toBe(0);
    expect(after).toEqual(before);
    expect(steps.map(step => step.kind).filter(kind => /account|park|connect|login|intake/u.test(kind))).toEqual([]);
    expect(run.requestedCapabilities).toEqual(["read"]);
    // Only the group's authorized knowledge bases.
    expect(run.knowloomKbs).toEqual(KBS);
    expect(steps.find(step => step.kind === "run.prepared")!.detail).toMatchObject({ knowloom_kbs: KBS.length, answer_only: true });
    // The answer returns to the group conversation, with no login or registration text.
    const texts = sentTexts(h).join("\n");
    expect(texts).toContain(ANSWER);
    expect(texts).not.toMatch(/登录|注册|授权链接|connect/u);
    const targets = [...h.f.channel.sent.map(entry => entry.target), ...h.f.channel.starts.map(start => start.target)];
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.every(target => target.conversationId === "conv")).toBe(true);
  });
}

for (const [web, platformWeb, effective] of [
  ["inherit", true, false], ["off", true, false], ["on", true, true], ["on", false, true], ["inherit", false, false],
] as const) {
  test(`answer-only KB group: web access installation=${web}, platform=${platformWeb ? "on" : "off"} resolves to ${effective}`, async () => {
    const h = setup({ readOnly: true, bound: false, web, platformWeb });
    await ask(h);
    const run = h.f.runtime.calls[0]!;
    // The resolution is traced for the conversation; the QA lane itself (a knowledge question here) runs without any tool, web included.
    expect(h.traceOf(run.correlationId).find(step => step.kind === "run.prepared")!.detail).toMatchObject({ web_access: { effective } });
    expect(run.answerLane).toBeDefined();
    expect(run.webAccessEnabled).toBe(false);
  });
}

test("general Agent with knowledge bases: a guest takes shared_read and the answer stays in the group", async () => {
  const h = setup({ readOnly: false, bound: false });
  const { before, after } = await ask(h);
  const run = h.f.runtime.calls[0]!;
  expect(h.traceOf(run.correlationId).find(step => step.kind === "route.decided")!.detail).toMatchObject({ route: "shared_read", reason: "sender_open" });
  expect(h.intents).toEqual([]);
  expect(after).toEqual(before);
  expect(run.knowloomKbs).toEqual(KBS);
  expect(sentTexts(h).join("\n")).toContain(ANSWER);
});

test("general Agent with knowledge bases: a registered member's question is their own task (self_task) over the group's bases only", async () => {
  const h = setup({ readOnly: false, bound: true });
  await ask(h);
  // The dispatcher hands the question to the private-task intake as the member; no shared-read run happens.
  expect(h.intents).toHaveLength(1);
  expect(h.intents[0]).toMatchObject({ conversationKind: "group", agentId: expect.any(String) });
  expect(h.f.runtime.calls).toEqual([]);
});
