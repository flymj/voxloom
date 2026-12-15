import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { recordExtractedFacts, type ExtractedFact } from "../src/knowledge/fact-extractor.ts";
import { PERSON_STORE_DIR, PersonalMemoryManager, personalMemoryMarker } from "../src/knowledge/personal-memory.ts";
import { maintainPersonalStores } from "../src/app.ts";
import { classifyPersonText, matchesIdentityAttribute, qualifiesForPerson } from "../src/memory/person-admission.ts";
import { MemoryService, PersonalMemoryError } from "../src/memory/memory-service.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
let clock = 1_800_000_000_000;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "person-scope-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => clock }); managers.push(manager);
  return { dir, manager, service: new MemoryService({ manager, now: () => clock }) };
}
const fact = (type: ExtractedFact["type"], statement: string): ExtractedFact => ({ type, statement, confidence: 0.8 });
function extract(manager: PersonalMemoryManager, accountId: string, agentId: string, facts: ExtractedFact[]) {
  const store = manager.open({ accountId, agentId });
  return recordExtractedFacts(store.memory(), facts, {
    sourceRuntimeRunId: `run-${crypto.randomUUID()}`, sourceForgetEpoch: store.memory().forgetEpoch(), createdByAgentId: agentId, now: clock,
    openPerson: () => manager.openPerson(accountId).memory(),
  });
}
const texts = (store: ReturnType<PersonalMemoryManager["open"]>) => store.memory().list().map(e => e.content);
const ASK = "你好，帮我看看今天的安排";

describe("admission lexicon", () => {
  test.each([
    ["用户希望被称呼为小罗", "preference"], ["用户偏好使用中文回复", "preference"], ["用户的时区是东八区", "fact"],
    ["用户的角色是后端工程师", "fact"], ["用户所在团队是平台部", "fact"], ["用户的名字叫罗杰", "fact"],
    ["The user prefers replies in English", "preference"], ["The user's team is Platform", "fact"], ["User's job title is staff engineer", "fact"],
    ["Please call me Luo", "preference"], ["User is based in UTC+8", "fact"],
    // Steer: any non-sensitive owner preference crosses Agents, no identity lexicon needed.
    ["用户习惯用 pnpm", "preference"], ["用户喜欢用 pnpm 管依赖", "preference"],
    ["用户偏好助手的回答简洁、有信息量且有层次。", "preference"],
  ])("qualifies: %s", (statement, type) => {
    expect(qualifiesForPerson({ factType: type, statement })).toBe(true);
  });

  test.each([
    ["procedure", "用户发布前先跑冒烟脚本，称呼不变"], ["episode", "用户今天问了时区"], ["decision", "用户决定用中文写周报"],
    ["fact", "用户的项目用 Rust 写"], ["fact", "用户习惯用 pnpm"], ["preference", "小王喜欢用 pnpm"], ["fact", "小王的时区是东八区"],
    ["preference", "用户希望被称呼为小罗，家庭住址在西湖区"], ["fact", "用户的邮箱是 a@b.com，团队是平台部"],
    ["fact", "用户的 token 是 sk-abcdefghijklmnopqrstuvwx1234，团队是平台部"],
    // Assistant naming / persona / service profile belongs strictly to one specific Agent, never the cross-Agent person store.
    ["preference", "用户希望助手自称 flyclaw。"],
    ["preference", "用户希望你以后叫 flyclaw"],
    ["preference", "用户想把当前助手改名为 flyclaw 并更新助手名片"],
    ["preference", "The user wants you to call yourself flyclaw"],
    ["fact", "用户的助手的名字叫 flyclaw"],
    // Task-, patrol-, schedule-, group-, or repo-scoped operational instructions stay out of the cross-Agent person store.
    ["preference", "用户要求在进行周期巡检时，如所有主机未达到告警条件则输出 NO_REPLY，不要打扰主人。"],
    ["preference", "用户希望定时任务无异常时不汇报，仅在告警阈值触发时通过钉钉群机器人推送。"],
    ["preference", "用户要求定期监控仓库主分支的构建健康度，结果汇总发到指定钉钉群。"],
    ["preference", "用户希望群监控通道未接通或群消息无法读取时，单独输出并投递固定告警本轮无数据。"],
    ["preference", "用户偏好用口语化中文汇报 SLA 群增量，无新消息时明确说明本轮无新消息。"],
    ["preference", "The user wants cron health checks to stay silent unless an alert threshold is hit."],
  ])("does not qualify: %s / %s", (type, statement) => {
    expect(qualifiesForPerson({ factType: type, statement })).toBe(false);
  });

  test("the lexicon is attributes only, and free `记住` text is typed before admission", () => {
    expect(matchesIdentityAttribute("时区")).toBe(true);
    expect(matchesIdentityAttribute("喜欢咖啡")).toBe(false);
    expect(classifyPersonText("请叫我小罗")).toBe("preference");
    expect(classifyPersonText("我的团队是平台部")).toBe("fact");
    expect(classifyPersonText("发布前先跑冒烟脚本")).toBeNull();
    expect(classifyPersonText("我住在杭州，请叫我小罗")).toBeNull();
  });
});

describe("routing", () => {
  test("a qualifying extractor fact goes to the person store and not the Agent store; the rest stays person x agent", () => {
    const { manager } = setup();
    const result = extract(manager, "alice", "helper", [
      fact("preference", "用户希望被称呼为小罗"), fact("fact", "用户的团队是平台部"), fact("procedure", "用户发布前总是先跑冒烟脚本 smoke-all"),
    ]);
    expect(result).toMatchObject({ created: 3, person: 2 });
    expect(texts(manager.openPerson("alice"))).toEqual(expect.arrayContaining(["用户希望被称呼为小罗", "用户的团队是平台部"]));
    expect(texts(manager.openPerson("alice"))).toHaveLength(2);
    expect(texts(manager.open({ accountId: "alice", agentId: "helper" }))).toEqual(["用户发布前总是先跑冒烟脚本 smoke-all"]);
    expect(manager.openPerson("alice").memory().list()[0]).toMatchObject({ origin: "extractor", sensitive: false, status: "active", tier: "observation" });
  });

  test("the same fact again renews instead of duplicating, in the person store; no openPerson keeps everything in the Agent store", () => {
    const { manager } = setup();
    extract(manager, "alice", "helper", [fact("preference", "用户希望被称呼为小罗")]);
    const unverified = extract(manager, "alice", "writer", [fact("preference", "用户希望被称呼为小罗")]);
    expect(unverified).toMatchObject({ renewed: 0, created: 0, droppedEvidence: 1 });
    const again = extract(manager, "alice", "writer", [{ ...fact("preference", "用户希望被称呼为小罗"), evidence: { source: "user_message", quote: "叫我小罗就行" } }]);
    expect(again).toMatchObject({ renewed: 1, created: 0 });
    expect(manager.openPerson("alice").memory().list()).toHaveLength(1);
    const store = manager.open({ accountId: "bob", agentId: "helper" });
    recordExtractedFacts(store.memory(), [fact("preference", "用户希望被称呼为老王")], { sourceRuntimeRunId: "r", sourceForgetEpoch: 0, createdByAgentId: "helper", now: clock });
    expect(texts(store)).toEqual(["用户希望被称呼为老王"]);
    expect(manager.hasPerson("bob")).toBe(false);
  });

  test("a sensitive or credential-bearing fact never reaches the person store (and no person store is created for it)", () => {
    const { manager } = setup();
    const result = extract(manager, "alice", "helper", [fact("fact", "用户的家庭住址在西湖区，所在城市是杭州"), fact("preference", "用户的 token=sk-abcdefghijklmnopqrstuvwx1234，称呼小罗")]);
    expect(result.person).toBe(0);
    expect(manager.hasPerson("alice")).toBe(false);
    expect(texts(manager.open({ accountId: "alice", agentId: "helper" })).map(text => text.normalize("NFKC"))).toEqual(["用户的家庭住址在西湖区，所在城市是杭州".normalize("NFKC")]);
  });

  test("`remember` defaults to the Agent layer; scope person is refused with person_scope_refused when the text does not qualify", () => {
    const { service, manager } = setup();
    service.remember({ kind: "personal", accountId: "alice", agentId: "helper" }, { text: "请叫我小罗" });
    expect(manager.hasPerson("alice")).toBe(false);
    expect(() => service.remember({ kind: "person", accountId: "alice" }, { text: "我们用 pnpm" })).toThrow(PersonalMemoryError);
    try { service.remember({ kind: "person", accountId: "alice" }, { text: "我们用 pnpm" }); } catch (error) { expect((error as PersonalMemoryError).code).toBe("person_scope_refused"); }
    expect(manager.hasPerson("alice")).toBe(false);
  });
});

describe("isolation", () => {
  test("the person store lives at personal-memory/<account>/_person/ with a person marker, one per account", () => {
    const { dir, manager } = setup();
    const a = manager.openPerson("alice");
    const b = manager.openPerson("bob");
    expect(a.paths.root.startsWith(join(dir, "alice", PERSON_STORE_DIR))).toBe(true);
    expect(b.paths.root.startsWith(join(dir, "bob", PERSON_STORE_DIR))).toBe(true);
    expect(personalMemoryMarker(a)).toMatchObject({ accountId: "alice", agentId: PERSON_STORE_DIR, scope: "person" });
    expect(a.identity().installationId).not.toBe(b.identity().installationId);
    expect(existsSync(join(a.paths.root, "personal-memory-scope.json"))).toBe(true);
    expect(manager.openPerson("alice")).toBe(a);
    expect(manager.personStores().map(s => s.accountId).sort()).toEqual(["alice", "bob"]);
  });

  test("an Agent id can never address the person store, and the person store is not an Agent store", () => {
    const { manager, service } = setup();
    manager.openPerson("alice");
    expect(() => manager.open({ accountId: "alice", agentId: PERSON_STORE_DIR })).toThrow("safe directory name");
    expect(manager.stores()).toEqual([]);
    expect(() => service.open({ kind: "personal", accountId: "alice", agentId: PERSON_STORE_DIR })).toThrow(PersonalMemoryError);
  });

  test("another account never sees or reaches the person layer", () => {
    const { service } = setup();
    const id = (service.remember({ kind: "person", accountId: "alice" }, { text: "请叫我小罗" }) as { candidateId: string }).candidateId;
    expect(service.list({ kind: "person", accountId: "bob" })).toEqual({ entries: [], forgetEpoch: 0 });
    expect(() => service.get({ kind: "personal", accountId: "bob", agentId: "helper" }, id)).toThrow(PersonalMemoryError);
    expect(() => service.forget({ kind: "person", accountId: "bob" }, id)).toThrow(PersonalMemoryError);
    expect(service.list({ kind: "person", accountId: "alice" }).entries).toHaveLength(1);
  });
});

describe("injection", () => {
  function sections(service: MemoryService, accountId: string, agentId: string, over: Record<string, unknown> = {}): string {
    const planned = service.plan({ scopes: [{ kind: "personal", accountId, agentId }, { kind: "person", accountId }], query: ASK, mode: "small", allowSensitive: true, senderId: accountId, now: clock, ...over } as never);
    const port = planned.port();
    const inbox = `i-${crypto.randomUUID()}`;
    const seq = port.freeze({ inboxId: inbox, runtimeSessionId: inbox, sourceForgetEpoch: planned.store.memory().forgetEpoch() });
    return port.recheck(inbox, seq).sections.join("\n");
  }

  test("what Agent A learned about the owner is injected into Agent B's run of the same account, never another account's", () => {
    const { manager, service } = setup();
    extract(manager, "alice", "helper", [fact("preference", "用户希望被称呼为小罗"), fact("fact", "用户的时区是东八区")]);
    const b = sections(service, "alice", "writer");
    expect(b).toContain("MEMORY_PERSON");
    expect(b).toContain("小罗");
    expect(b).toContain("东八区");
    expect(sections(service, "bob", "writer")).not.toContain("小罗");
  });

  test("an Agent-store procedure does not cross, and Agent A keeps it", () => {
    const { manager, service } = setup();
    extract(manager, "alice", "helper", [fact("procedure", "用户发布前总是先跑冒烟脚本 smoke-all")]);
    const query = "发布前要做什么，冒烟脚本是什么";
    expect(sections(service, "alice", "helper", { query })).toContain("smoke-all");
    expect(sections(service, "alice", "writer", { query })).not.toContain("smoke-all");
  });

  test("forget in the person layer removes it from every Agent's next run and rotates the Agent stores' forget epoch", () => {
    const { manager, service } = setup();
    extract(manager, "alice", "helper", [fact("preference", "用户希望被称呼为小罗")]);
    const writer = manager.open({ accountId: "alice", agentId: "writer" });
    const epoch = writer.memory().forgetEpoch();
    const id = manager.openPerson("alice").memory().list()[0]!.candidateId;
    expect(sections(service, "alice", "writer")).toContain("小罗");
    service.forget({ kind: "personal", accountId: "alice", agentId: "helper" }, id);
    expect(sections(service, "alice", "writer")).not.toContain("小罗");
    expect(sections(service, "alice", "helper")).not.toContain("小罗");
    expect(writer.memory().forgetEpoch()).toBe(epoch + 1);
    expect(manager.openPerson("alice").memory().get(id)!.content).toBe("");
  });

  test("retire and restore are honoured by the next plan", () => {
    const { manager, service } = setup();
    extract(manager, "alice", "helper", [fact("preference", "用户希望被称呼为小罗")]);
    const id = manager.openPerson("alice").memory().list()[0]!.candidateId;
    service.retire({ kind: "personal", accountId: "alice", agentId: "writer" }, id);
    expect(sections(service, "alice", "writer")).not.toContain("小罗");
    service.restore({ kind: "person", accountId: "alice" }, id);
    expect(sections(service, "alice", "writer")).toContain("小罗");
  });
});

describe("hygiene", () => {
  test("maintainPersonalStores expires unconfirmed person entries", () => {
    const { manager } = setup();
    extract(manager, "alice", "helper", [fact("preference", "用户希望被称呼为小罗")]);
    const person = manager.openPerson("alice");
    const entry = person.memory().list()[0]!;
    expect(entry.expiresAt).not.toBeNull();
    maintainPersonalStores({} as never, manager, entry.expiresAt! + 1);
    expect(person.memory().get(entry.candidateId)!.status).toBe("forgotten");
  });
});
