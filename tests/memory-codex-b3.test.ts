import { afterEach, expect, spyOn, test } from "bun:test";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { localMidnight } from "../src/knowledge/memory-digest.ts";
import { drainMemoryOutbox, OUTBOX_MAX_ATTEMPTS } from "../src/knowledge/memory-outbox.ts";
import { classifyRemember } from "../src/knowledge/memory-policy.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Codex re-reviews of `a8e7e7b` and `1b63051`, X1 (B3): a statement about a
 * person must never become an active/profile group entry through `记住：`,
 * whatever the predicate. Owner Option A: a steward's `记住：` is active only
 * when the text is positively recognized as a group rule. Also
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

/**
 * Codex re-review of `1b63051` (`/workspace/steers/codex-impl-rereview-1b63051.md`),
 * 48 person bodies. The report gives its six end-to-end rows verbatim and the
 * other probes by category (surnames 岳 聂 柳 邢 牛 左 季 霍 温 乔 纪 冉 甘 卫;
 * given names alone 晓明 建国 小红 阿强; leading 据悉 / 昨天开会时 / 听大家说 /
 * 这次; 老板要搬家; English promoted / relocates / transferred / bought /
 * lost); the bodies below instantiate every category, plus names after a
 * group subject and in the middle of a sentence.
 */
const ROUND3_PERSON = [
  // the six end-to-end rows
  "温小暖升职了", "季风要当爸爸了", "晓明要搬家", "据悉张三要搬家了", "这次张三转去销售了", "Heidi lost her job",
  // surnames outside the recognizer's list
  "岳鹏下周去外地出差", "聂磊要当爸爸了", "柳青升职了", "邢雷转岗了", "牛犇换了新工作", "左丽的儿子高考了", "霍然买了新车", "乔木分手了",
  "纪伟回老家了", "冉冉要出国读书", "甘霖被调走了", "卫东在打官司",
  // given names alone
  "建国退休了", "小红怀二胎了", "阿强要回老家结婚", "建国刚还完房贷", "小雪失眠很久了", "大伟要去相亲", "思思在备孕", "志强家里出事了",
  "美玲考公上岸了", "文涛在还网贷", "海燕周末去看心理医生", "春花要回老家照顾妈妈",
  // leading words outside the filler list
  "昨天开会时张三说他要辞职", "听大家说李四要走了", "昨天开会时晓明说要搬家", "据悉晓明被调岗了", "这次晓明没评上职称",
  // role nouns, group subjects and mid-sentence names
  "老板要搬家", "老板的女儿下个月结婚", "组长晓明要搬家", "隔壁组的建国离婚了", "我们组晓明要搬家", "发布会上晓明晕倒了",
  // English verbs outside the recognizer's list
  "Ivan got promoted", "Judy relocates to Berlin next month", "Ken transferred to the sales team", "Liam bought a house", "Mia lost her wallet",
  "Noah moved to Shanghai", "Olivia's kid starts school",
];

/**
 * Group rules a steward still stores directly: the earlier controls and this
 * round's (including `张贴公告需要审批` and `黄灯告警不用升级`, which the
 * surname rule had moved to pending). Each is recognized through the Option A
 * whitelist: a group subject with rule content, a rule noun, or its English form.
 */
const GROUP_CONTROLS = [
  "发布窗口是周四", "我们周四发布", "项目组偏好周四发布", "团队习惯先跑测试", "部署前要先跑测试", "发布前必须通知值班", "周报每周五交",
  "CI 必须全绿才能合并", "PR 需要两人评审", "周四发布前冻结代码", "严禁周五发布", "任务单写清验收标准", "方案先发群里评审",
  "高优问题两小时内响应", "release 分支周四冻结", "代码评审至少一人", "文档放在 wiki", "Release window is Thursday", "We deploy on Thursdays",
  "张贴公告需要审批", "黄灯告警不用升级", "值班表每周一更新", "测试环境每晚重置", "上线前通知运维", "每周三代码冻结", "群里禁止发广告",
  "Before release, run the smoke tests",
];

/** Option A's cost: group rules the whitelist does not recognize wait for one confirmation. */
const UNRECOGNIZED_RULES = ["先跑测试再合并", "Always run tests before merging", "午饭统一十二点", "新人第一周跟着导师"];

test("X1 corpus: named-person statements (round 2 and the 48 of round 3) are never classified as a group rule", () => {
  expect(PERSON_CORPUS.length).toBeGreaterThanOrEqual(30);
  expect(ROUND3_PERSON.length).toBe(48);
  const leaked = [...PERSON_CORPUS, ...ROUND3_PERSON].filter(text => classifyRemember(text, "group").kind === "group");
  expect(leaked).toEqual([]);
  // Existing refusals stay refusals.
  for (const text of ["张三在看病", "alice 生日是 5 月", "@bob 喜欢咖啡", "今天张三的生日是五月", "请记一下李四下周住院"]) {
    expect(classifyRemember(text, "group").kind).toBe("personal");
  }
});

test("Option A: only positively recognized group rules are group; everything else waits as uncertain", () => {
  // Whitelist paths: rule noun first, group subject + rule content, prefixes (严禁/每周三/Before), English forms.
  expect(GROUP_CONTROLS.length).toBeGreaterThanOrEqual(26);
  expect(GROUP_CONTROLS.filter(text => classifyRemember(text, "group").kind !== "group")).toEqual([]);
  // A group subject alone is not recognition: the rest must be rule content.
  expect(classifyRemember("我们组晓明要搬家", "group")).toEqual({ kind: "uncertain", reason: "unrecognized" });
  expect(classifyRemember("我们组周四发布", "group")).toEqual({ kind: "group" });
  // Every further clause needs rule content as well: a rule with a personal aside waits.
  expect(classifyRemember("我们组周四发布，晓明要搬家", "group")).toEqual({ kind: "uncertain", reason: "unrecognized" });
  expect(classifyRemember("发布窗口是周四，周五不发布", "group")).toEqual({ kind: "group" });
  // 发布会 is an event, not the release rule noun.
  expect(classifyRemember("发布会上晓明晕倒了", "group").kind).toBe("uncertain");
  // Unrecognized rules: pending (one confirmation), never refused.
  for (const text of UNRECOGNIZED_RULES) expect(classifyRemember(text, "group")).toEqual({ kind: "uncertain", reason: "unrecognized" });
  // Person evidence still wins over a rule noun.
  expect(classifyRemember("张三负责发布", "group")).toEqual({ kind: "uncertain", reason: "person" });
  expect(classifyRemember("发布前张三在做化疗", "group")).toEqual({ kind: "uncertain", reason: "person" });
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
  for (const text of [...PERSON_CORPUS, ...ROUND3_PERSON]) replies.push(await say(`记住：${text}`, sender));
  // Group rules from the steward are the positive control of the same run (Option A whitelist paths).
  for (const text of GROUP_CONTROLS) expect({ text, reply: (await say(`记住：${text}`, "carol")).startsWith("已记下") }).toEqual({ text, reply: true });
  // Unrecognized rules from the steward wait for one confirmation.
  for (const text of UNRECOGNIZED_RULES) expect(await say(`记住：${text}`, "carol")).toContain("无法确认这是群里的规则");
  // Another member's next run.
  fixture.acceptMention("g1", `x1-${sender}-next`, "你好", "dave");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  const memoryInstructions = fixture.runtime.calls.at(-1)!.instructions.filter(item => item.startsWith("MEMORY_")).join("\n");
  return { store, replies, memoryInstructions };
}

for (const sender of ["carol", "bob"] as const) {
  test(`X1 end to end (${sender === "carol" ? "steward" : "member"}): no named-person statement is active/profile or reaches another member's MEMORY_*`, async () => {
    const { store, replies, memoryInstructions } = await rememberAll(sender);
    expect(replies.filter(reply => reply.startsWith("已记下"))).toEqual([]);
    const active = store.memory().list().filter(entry => entry.status === "active");
    expect(active.map(entry => entry.content).sort()).toEqual([...GROUP_CONTROLS].sort());
    const person = new Set([...PERSON_CORPUS, ...ROUND3_PERSON]);
    expect(store.memory().list().filter(entry => person.has(entry.content) && entry.status !== "pending")).toEqual([]);
    expect(store.memory().list().filter(entry => UNRECOGNIZED_RULES.includes(entry.content)).map(entry => entry.status)).toEqual(UNRECOGNIZED_RULES.map(() => "pending"));
    expect(memoryInstructions).toContain("发布窗口是周四");
    for (const text of person) expect({ text, injected: memoryInstructions.includes(text) }).toEqual({ text, injected: false });
    for (const text of UNRECOGNIZED_RULES) expect(memoryInstructions).not.toContain(text);
    for (const marker of ["化疗", "色盲", "西二旗", "回龙观", "Alice", "被裁", "zs@example.com", "欠我", "温小暖", "季风", "晓明", "Heidi", "搬家"]) {
      expect(memoryInstructions).not.toContain(marker);
    }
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
