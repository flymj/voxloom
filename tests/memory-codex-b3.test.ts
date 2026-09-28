import { afterEach, expect, spyOn, test } from "bun:test";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { localMidnight } from "../src/knowledge/memory-digest.ts";
import { drainMemoryOutbox, OUTBOX_MAX_ATTEMPTS } from "../src/knowledge/memory-outbox.ts";
import { classifyRemember } from "../src/knowledge/memory-policy.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Codex re-review of `a8e7e7b` (`/workspace/steers/codex-impl-rereview-a8e7e7b.md`),
 * X1 (B3 not closed): a statement about a named person must never become an
 * active/profile group entry through `记住：`, whatever the predicate. Also
 * the P3 residual of B2 (a dead digest command made the sender retry forever).
 */

/** Named person + arbitrary predicate. Rows 1–6 are the re-review's end-to-end table, 7–11 its direct probes. */
const PERSON_CORPUS = [
  "张三在做化疗", "张三是色盲", "张三住西二旗", "张三的家在回龙观", "Alice's birthday is May 1", "张三被裁了",
  "张三的邮箱是 zs@example.com", "张三最近在戒烟", "张三心情不好", "张三要跳槽了", "李四欠我500块",
  // health
  "王小明每天吃降压药", "周杰每周三去做透析", "张三的血糖有点高", "她得了抑郁症", "alice 在做化疗", "Dave has cancer", "Frank is pregnant", "Alice is colorblind",
  // home and whereabouts
  "他住在望京", "bob 住在回龙观", "Carol lives in Haidian", "Erin's address is 1 Main St", "老李的车牌是京A12345",
  // work and money
  "高明被开除了", "@bob 被裁员了", "Bob got laid off", "李经理的股票亏了", "Grace's salary is 30k", "李四打算买房", "王五今年考研",
  // private life and beliefs
  "李四是素食主义者", "赵六信佛", "刘洋的女儿在上小学", "陈晨下个月结婚", "孙悦最近在做试管", "欧阳娜娜打算移民", "小王失恋了",
  "王总在闹离婚", "马丽在减肥", "张伟和李娜在谈恋爱", "何苗是同性恋",
  // filler and clause variants
  "关于张三：他在做化疗", "听说李四要走了", "最近张三状态不好",
];

/** Group rules that a steward still stores directly (the re-review's controls plus common phrasings). */
const GROUP_CONTROLS = [
  "发布窗口是周四", "我们周四发布", "项目组偏好周四发布", "团队习惯先跑测试", "部署前要先跑测试", "发布前必须通知值班", "周报每周五交",
  "CI 必须全绿才能合并", "PR 需要两人评审", "周四发布前冻结代码", "严禁周五发布", "任务单写清验收标准", "方案先发群里评审",
  "高优问题两小时内响应", "release 分支周四冻结", "代码评审至少一人", "文档放在 wiki", "Release window is Thursday", "We deploy on Thursdays",
];

test("X1 corpus: at least 30 named-person statements are never classified as a group rule", () => {
  expect(PERSON_CORPUS.length).toBeGreaterThanOrEqual(30);
  const leaked = PERSON_CORPUS.filter(text => classifyRemember(text, "group").kind === "group");
  expect(leaked).toEqual([]);
  // Existing refusals stay refusals.
  for (const text of ["张三在看病", "alice 生日是 5 月", "@bob 喜欢咖啡", "今天张三的生日是五月", "请记一下李四下周住院"]) {
    expect(classifyRemember(text, "group").kind).toBe("personal");
  }
});

test("X1 controls: group rules stay group; a rule naming a person may wait (pending), never refused", () => {
  expect(GROUP_CONTROLS.filter(text => classifyRemember(text, "group").kind !== "group")).toEqual([]);
  expect(["group", "uncertain"]).toContain(classifyRemember("张三负责发布", "group").kind);
  // A direct installation keeps its own content (plan "附加规则"), unchanged.
  expect(classifyRemember("张三在做化疗", "direct").kind).toBe("group");
});

async function rememberAll(sender: "carol" | "bob") {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  const store = fixture.workspaceManager.open(installation);
  let n = 0;
  const say = async (text: string, from: string) => {
    fixture.acceptText("g1", `x1-${sender}-${++n}`, false, text, from);
    await new Dispatcher(fixture.dependencies).tick(Date.now());
    return fixture.channel.sent.at(-1)?.message.text ?? "";
  };
  const replies: string[] = [];
  for (const text of PERSON_CORPUS) replies.push(await say(`记住：${text}`, sender));
  // One group rule from the steward as the positive control of the same run.
  expect(await say("记住：发布窗口是周四", "carol")).toContain("放入群档案");
  // Another member's next run.
  fixture.acceptMention("g1", `x1-${sender}-next`, "你好", "dave");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const memoryInstructions = fixture.runtime.calls.at(-1)!.instructions.filter(item => item.startsWith("MEMORY_")).join("\n");
  return { store, replies, memoryInstructions };
}

for (const sender of ["carol", "bob"] as const) {
  test(`X1 end to end (${sender === "carol" ? "steward" : "member"}): no named-person statement is active/profile or reaches another member's MEMORY_*`, async () => {
    const { store, replies, memoryInstructions } = await rememberAll(sender);
    expect(replies.filter(reply => reply.includes("放入群档案"))).toEqual([]);
    const active = store.memory().list().filter(entry => entry.status === "active");
    expect(active.map(entry => entry.content)).toEqual(["发布窗口是周四"]);
    expect(store.memory().list().filter(entry => entry.status === "active" && entry.use === "profile" && entry.content !== "发布窗口是周四")).toEqual([]);
    expect(memoryInstructions).toContain("发布窗口是周四");
    for (const text of PERSON_CORPUS) expect({ text, injected: memoryInstructions.includes(text) }).toEqual({ text, injected: false });
    for (const marker of ["化疗", "色盲", "西二旗", "回龙观", "Alice", "被裁", "zs@example.com", "欠我"]) expect(memoryInstructions).not.toContain(marker);
  }, 120_000);
}

// ---- P3 (B2 residual): a dead digest command must not make the sender retry forever ----

const HOUR = 60 * 60 * 1_000;
const today = localMidnight(Date.now());
const at = today + 9 * HOUR;
let clock: ReturnType<typeof spyOn> | undefined;
afterEach(() => { clock?.mockRestore(); clock = undefined; });

test("P3: once the unsettled digest command is dead the announcement is cancelled, not retried forever", async () => {
  clock = spyOn(Date, "now").mockImplementation(() => at);
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent g1", "协助群成员。");
  fixture.acceptText("g1", "g1-hello", false, "大家好", "alice");
  fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "digest", changedBy: "operator:test" });
  const store = fixture.workspaceManager.open(installation);
  const created = store.memory().create({ origin: "observer", sourceRuntimeRunId: "obs:dead", kind: "decision", title: "条目 dead",
    content: "条目 dead 的内容", proposerActorId: "alice", learning: { sourceForgetEpoch: 0 }, createdAt: today - 14 * HOUR });
  expect(created.outcome).toBe("created");
  const epoch = fixture.registry.getInstallation(installation.installationId)!.bindingEpoch;
  const { row } = store.memoryDigests().plan({ digestDay: "dead-day", cutoffAt: today, bindingEpoch: epoch, now: at });
  // The registry applies it every time, the workspace mark never lands: the command dies.
  const crash = { afterRegistryApply: () => { throw new Error("workspace mark failed"); } };
  drainMemoryOutbox(store, fixture.registry, at, crash);
  for (let attempt = 1; attempt < OUTBOX_MAX_ATTEMPTS; attempt++) drainMemoryOutbox(store, fixture.registry, at, { ...crash, only: row.commandId! });
  expect(store.deadMemoryCommandIds()).toEqual([row.commandId!]);
  const [announcement] = fixture.registry.announcements().list().filter(item => item.origin === "memory_digest");
  expect(announcement!.status).toBe("queued");
  const scheduler = new AnnouncementScheduler({ registry: fixture.registry, workspaces: fixture.workspaceManager,
    channels: fixture.channel, workerId: "p3", leaseMs: 1_000, maxAttempts: 3 });
  await scheduler.tick(at + 1);
  const after = fixture.registry.announcements().get(announcement!.announcementId)!;
  expect(after.status).toBe("cancelled");
  expect(fixture.registry.announcements().listEvents(announcement!.announcementId).find(event => event.type === "digest_cancelled")?.payload)
    .toMatchObject({ reason: "settle_dead" });
  // Nothing left to claim; no send, ever.
  await scheduler.tick(at + 2 * HOUR);
  expect(fixture.channel.sent.filter(item => item.message.text.includes("群记忆每日汇总"))).toEqual([]);
  // Still visible to the operator (doctor lists dead memory commands).
  expect(store.deadMemoryCommandIds()).toEqual([row.commandId!]);
});
