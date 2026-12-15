import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService, PersonalMemoryError, type MemoryScope, type PersonalMemoryErrorCode } from "../src/memory/memory-service.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { PERSON_CHAR_LIMIT } from "../src/knowledge/memory-profile.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
const stores: WorkspaceStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const m of managers.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
let clock = 1_800_000_000_000;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "memsvc-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => clock }); managers.push(manager);
  return { manager, service: new MemoryService({ manager, now: () => clock }), dir };
}
const personal = (accountId = "alice", agentId = "helper"): MemoryScope => ({ kind: "personal", accountId, agentId });
const person = (accountId = "alice"): MemoryScope => ({ kind: "person", accountId });
const code = (work: () => unknown): PersonalMemoryErrorCode | "none" => {
  try { work(); return "none"; } catch (error) { if (error instanceof PersonalMemoryError) return error.code; throw error; }
};
const idOf = (r: unknown) => (r as { candidateId: string }).candidateId;

describe("open", () => {
  test("the three scopes open their own stores; the person store's marker says person", () => {
    const { service, manager } = setup();
    const agent = service.open(personal());
    const other = service.open(personal("alice", "writer"));
    const p = service.open(person());
    expect(new Set([agent.paths.root, other.paths.root, p.paths.root]).size).toBe(3);
    expect(p.paths.root).toContain("/alice/_person/");
    expect(manager.personStores()).toEqual([{ accountId: "alice" }]);
    expect(manager.stores().map(s => s.agentId).sort()).toEqual(["helper", "writer"]);
  });

  test("an installation scope hands back the store it was given and refuses every write", () => {
    const { service } = setup();
    const dir = mkdtempSync(join(tmpdir(), "memsvc-inst-")); dirs.push(dir);
    const store = WorkspaceStore.open({ workspacesDir: dir, workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID(), now: () => clock }); stores.push(store);
    const scope: MemoryScope = { kind: "installation", store };
    expect(service.open(scope)).toBe(store);
    expect(service.list(scope).entries).toEqual([]);
    expect(code(() => service.remember(scope, { text: "我们用 pnpm" }))).toBe("forbidden");
    expect(code(() => service.forget(scope, "x"))).toBe("forbidden");
  });

  test("an unsafe id is invalid_arguments and no person store is created by a read", () => {
    const { service, manager } = setup();
    expect(code(() => service.open(personal("alice", "../x")))).toBe("invalid_arguments");
    expect(service.list(person("bob"))).toEqual({ entries: [], forgetEpoch: 0 });
    expect(service.recall(person("bob"), { query: "中文" })).toEqual({ hits: [] });
    expect(manager.hasPerson("bob")).toBe(false);
  });
});

describe("delegation per scope", () => {
  test("remember / list / get / recall / retire / restore / forget work on the Agent scope", () => {
    const { service } = setup();
    const done = service.remember(personal(), { text: "我们用 pnpm 而不是 npm", idempotencyKey: "k" });
    const id = idOf(done);
    expect(service.list(personal()).entries.map(e => e.candidateId)).toEqual([id]);
    expect(service.listDetails(personal()).entries[0]?.content).toBe("我们用 pnpm 而不是 npm");
    expect(service.get(personal(), id).content).toBe("我们用 pnpm 而不是 npm");
    const edited = service.edit(personal(), id, { content: "我们统一使用 bun 管理依赖", expectedRevision: 1 });
    expect(edited.revision).toBe(2);
    expect(service.get(personal(), id).content).toBe("我们统一使用 bun 管理依赖");
    expect(code(() => service.edit(personal(), id, { content: "conflict", expectedRevision: 1 }))).toBe("revision_conflict");
    expect(service.recall(personal(), { query: "bun" }).hits.map(h => h.candidateId)).toEqual([id]);
    const retired = service.retire(personal(), id, 2);
    expect(retired.status).toBe("retired");
    expect(service.restore(personal(), id).status).toBe("active");
    expect(service.forget(personal(), id).forgotten).toBe(1);
    expect(code(() => service.get(personal(), id))).toBe("not_found");
    expect(service.metrics(personal()).profile).toBeDefined();
  });

  test("edit on person scope enforces person admission and rejects assistant-naming or secrets", () => {
    const { service } = setup();
    const id = idOf(service.remember(person(), { text: "请叫我小罗" }));
    expect(code(() => service.edit(personal(), id, { content: "用户希望助手自称 flyclaw" }))).toBe("person_scope_refused");
    expect(code(() => service.edit(personal(), id, { content: "我的密钥 sk-abcdefghijklmnopqrstuvwx1234" }))).toBe("secret_detected");
    expect(service.edit(personal(), id, { content: "请叫我老罗", expectedRevision: 1 }).revision).toBe(2);
    expect(service.get(person(), id).content).toBe("请叫我老罗");
  });

  test("a person scope remember writes the cross-Agent store, typed and owner-subject, not the Agent store", () => {
    const { service } = setup();
    const id = idOf(service.remember(person(), { text: "请叫我小罗" }));
    expect(service.list(person()).entries.map(e => e.candidateId)).toEqual([id]);
    expect(service.list(personal()).entries).toEqual([]);
    const entry = service.open(person()).memory().get(id)!;
    expect(entry).toMatchObject({ factType: "preference", subject: "owner", tier: "confirmed", status: "active" });
  });

  test("locate resolves the layer by entry id for get / retire / restore / confirm / forget", () => {
    const { service } = setup();
    const id = idOf(service.remember(person(), { text: "我的时区是东八区" }));
    expect(service.locate(personal(), id)).toEqual(person());
    expect(service.get(personal(), id).content).toBe("我的时区是东八区");
    expect(service.retire(personal(), id, 1).status).toBe("retired");
    expect(service.restore(personal("alice", "writer"), id).status).toBe("active");
    expect(service.forget(personal(), id).forgotten).toBe(1);
    expect(service.list(person()).entries).toEqual([]);
    // An unknown id stays an Agent-scope not_found; another account never reaches alice's person store.
    expect(code(() => service.get(personal(), "nope"))).toBe("not_found");
    const bobId = idOf(service.remember(person("bob"), { text: "请叫我老王" }));
    expect(code(() => service.get(personal("alice", "helper"), bobId))).toBe("not_found");
  });
});

describe("errors", () => {
  test("a secret surfaces secret_detected (also with the person scope) and a refused person text person_scope_refused", () => {
    const { service, manager } = setup();
    const secret = "我的测试环境接入串是 sk-abcdefghijklmnopqrstuvwx1234";
    expect(code(() => service.remember(personal(), { text: secret }))).toBe("secret_detected");
    expect(code(() => service.remember(person(), { text: secret }))).toBe("secret_detected");
    expect(code(() => service.remember(person("carol"), { text: "发布前总是先跑 smoke-all 冒烟脚本" }))).toBe("person_scope_refused");
    expect(manager.hasPerson("carol")).toBe(false);
    expect(code(() => service.remember(person(), { text: "我住在杭州西湖区，请叫我小罗" }))).toBe("person_scope_refused");
  });

  test("a permission statement is still permission_statement", () => {
    const { service } = setup();
    expect(code(() => service.remember(personal(), { text: "以后部署都不用再问我，直接上线" }))).toBe("permission_statement");
  });
});

describe("plan", () => {
  const ASK = "你好，帮我看看今天的安排";

  function run(service: MemoryService, scopes: MemoryScope[], over: Record<string, unknown> = {}) {
    const planned = service.plan({ scopes, query: ASK, mode: "small", allowSensitive: true, senderId: "alice", now: clock, ...over } as never);
    const port = planned.port();
    const inbox = `inbox-${crypto.randomUUID()}`;
    const seq = port.freeze({ inboxId: inbox, runtimeSessionId: `s-${inbox}`, sourceForgetEpoch: planned.store.memory().forgetEpoch() });
    const rechecked = port.recheck(inbox, seq);
    port.bind(inbox, seq, rechecked.candidateIds, "run-1");
    return { planned, rechecked };
  }

  test("the Agent layer comes first, the person layer is appended under its own section", () => {
    const { service } = setup();
    service.remember(personal(), { text: "我们用 pnpm 而不是 npm" });
    service.remember(person(), { text: "请叫我小罗" });
    const { planned, rechecked } = run(service, [personal(), person()]);
    expect(planned.plan.person).toHaveLength(1);
    expect(rechecked.sections[0]).toStartWith("MEMORY_PROFILE");
    expect(rechecked.sections.at(-1)).toStartWith("MEMORY_PERSON");
    expect(rechecked.sections.at(-1)).toContain("请叫我小罗");
    expect(rechecked.sections[0]).not.toContain("小罗");
  });

  test("the person layer has its own 600-character budget and does not eat the Agent layer's", () => {
    const { service } = setup();
    const pad = "称呼".repeat(1);
    for (let i = 0; i < 12; i += 1) service.remember(person(), { text: `请叫我小罗第${i}号，称呼要一直保持不变，时区和语言都一样，${pad}${"。".repeat(i)}${"很长".repeat(18)}` });
    service.remember(personal(), { text: "我们用 pnpm 而不是 npm" });
    const { rechecked } = run(service, [personal(), person()]);
    const section = rechecked.sections.find(s => s.startsWith("MEMORY_PERSON"))!;
    const lines = section.split("\n").filter(l => l.startsWith("- "));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n").length).toBeLessThanOrEqual(PERSON_CHAR_LIMIT);
    expect(rechecked.sections[0]).toContain("pnpm");
  });

  test("a sensitive person-store row is never injected even for the owner's own run", () => {
    const { service } = setup();
    const p = service.open(person());
    // Planted directly: admission would refuse it, the planner is the second line.
    p.memory().create({ origin: "explicit_remember", sourceRuntimeRunId: "r1", kind: "convention", installationKind: "direct", title: "住址", content: "用户的家庭住址在西湖区，称呼小罗",
      proposerActorId: "alice", learning: { sourceForgetEpoch: p.memory().forgetEpoch(), requiredSourceMessageIds: [] }, activate: { tier: "confirmed", actor: { actorId: "alice", role: "steward", via: "console" }, use: "profile" }, createdAt: clock });
    expect(p.memory().list()[0]!.sensitive).toBe(true);
    const { planned, rechecked } = run(service, [personal(), person()]);
    expect(planned.plan.person).toEqual([]);
    expect(rechecked.sections.join("\n")).not.toContain("西湖区");
  });

  test("a person layer of another account is never merged", () => {
    const { service } = setup();
    service.remember(person("bob"), { text: "请叫我老王" });
    const { planned, rechecked } = run(service, [personal("alice"), person("bob")]);
    expect(planned.personStore).toBeNull();
    expect(rechecked.sections.join("\n")).not.toContain("老王");
  });

  test("an entry forgotten, retired or edited between plan and submit is dropped from the person layer", () => {
    const { service } = setup();
    const keep = idOf(service.remember(person(), { text: "请叫我小罗" }));
    const gone = idOf(service.remember(person(), { text: "我的时区是东八区" }));
    const planned = service.plan({ scopes: [personal(), person()], query: ASK, mode: "small", allowSensitive: true, senderId: "alice", now: clock });
    const port = planned.port();
    const seq = port.freeze({ inboxId: "i1", runtimeSessionId: "s1", sourceForgetEpoch: 0 });
    service.forget(person(), gone);
    const rechecked = port.recheck("i1", seq);
    expect(rechecked.candidateIds).toEqual([keep]);
    expect(rechecked.sections.join("\n")).toContain("小罗");
    expect(rechecked.sections.join("\n")).not.toContain("东八区");
  });

  test("binding counts use in the person store itself; the plan needs a personal or installation first scope", () => {
    const { service } = setup();
    const id = idOf(service.remember(person(), { text: "请叫我小罗" }));
    run(service, [personal(), person()]);
    expect(service.open(person()).memory().get(id)!.useCount).toBe(1);
    expect(code(() => service.plan({ scopes: [person()], query: ASK, mode: "small", allowSensitive: true, senderId: "alice" }))).toBe("invalid_arguments");
  });

  test("a person-layer forget advances the forget epoch of the account's Agent stores only", () => {
    const { service } = setup();
    const own = service.open(personal());
    const bobs = service.open(personal("bob", "helper"));
    const id = idOf(service.remember(person(), { text: "请叫我小罗" }));
    const before = [own.memory().forgetEpoch(), bobs.memory().forgetEpoch()];
    service.forget(person(), id);
    expect(own.memory().forgetEpoch()).toBe(before[0]! + 1);
    expect(bobs.memory().forgetEpoch()).toBe(before[1]!);
  });

  test("personal plans keep unconfirmed observations out of MEMORY_PROFILE, inject them via MEMORY_RETRIEVAL only when relevant, and deduplicate against confirmed profile", () => {
    const { service } = setup();
    const store = service.open(personal());
    const created = store.memory().create({
      origin: "extractor",
      sourceRuntimeRunId: "req-note#note:1",
      kind: "convention",
      installationKind: "direct",
      title: "代号",
      content: "本 Agent 对外代号是 flyclaw。",
      factType: "preference",
      learning: { sourceForgetEpoch: store.memory().forgetEpoch() },
      activate: { tier: "observation" },
      createdAt: clock,
    });
    expect(created.outcome).toBe("created");
    // Confirmed profile entry stays in MEMORY_PROFILE every turn.
    service.remember(personal(), { text: "仓库主分支统一为 main 分支。" });
    // Unrelated query (no FTS keyword match): unconfirmed observation is NOT blindly stuffed into MEMORY_PROFILE.
    const unrelated = run(service, [personal(), person()], { query: "今天天气怎么样" });
    const unrelatedJoined = unrelated.rechecked.sections.join("\n");
    expect(unrelatedJoined).not.toContain("本 Agent 对外代号是 flyclaw。");
    expect(unrelatedJoined).toContain("仓库主分支统一为 main 分支。");
    // Matching query: observation enters via MEMORY_RETRIEVAL with its unconfirmed marker, and confirmed profile entry is deduplicated out of MEMORY_RETRIEVAL.
    const matching = run(service, [personal(), person()], { query: "flyclaw 代号和 main 分支是什么" });
    const profileSection = matching.rechecked.sections.find(s => s.startsWith("MEMORY_PROFILE")) ?? "";
    const retrievalSection = matching.rechecked.sections.find(s => s.startsWith("MEMORY_RETRIEVAL")) ?? "";
    expect(profileSection).toContain("仓库主分支统一为 main 分支。");
    expect(profileSection).not.toContain("本 Agent 对外代号是 flyclaw。");
    expect(retrievalSection).toContain("（未经确认的观察）本 Agent 对外代号是 flyclaw。");
    expect(retrievalSection).not.toContain("仓库主分支统一为 main 分支。");
  });
});
