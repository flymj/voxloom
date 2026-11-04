import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { createPersonalMemoryService, PersonalMemoryError, type PersonalMemoryErrorCode } from "../src/knowledge/personal-memory-service.ts";
import { HOST_OUTCOME_ACTOR } from "../src/knowledge/memory-lifecycle.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
let clock = 1_800_000_000_000;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pms-")); dirs.push(dir);
  const manager = new PersonalMemoryManager(dir, { now: () => clock });
  managers.push(manager);
  const service = createPersonalMemoryService({ manager, now: () => clock });
  return { manager, service };
}
const alice = { accountId: "alice", agentId: "helper" };
const code = (work: () => unknown): PersonalMemoryErrorCode | "none" => {
  try { work(); return "none"; } catch (error) { if (error instanceof PersonalMemoryError) return error.code; throw error; }
};
const entryOf = (r: unknown) => r as { kind: "entry"; candidateId: string; shortCode: string; revision: number; use: string; status: string; forgetEpoch: number; title: string };

describe("remember / list / get", () => {
  test("remember activates a confirmed profile entry for the owner and returns a receipt", () => {
    const { service } = setup();
    const done = entryOf(service.remember(alice, { text: "我们用 pnpm 而不是 npm", idempotencyKey: "k1" }));
    expect(done).toMatchObject({ kind: "entry", status: "active", use: "profile", revision: 1, forgetEpoch: 0 });
    expect(done.shortCode).toHaveLength(6);
    const listed = service.list(alice).entries;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ candidateId: done.candidateId, tier: "confirmed", use: "profile", status: "active", origin: "explicit_remember" });
    expect(Object.keys(listed[0]!)).not.toContain("content");
    expect(service.get(alice, done.candidateId).content).toBe("我们用 pnpm 而不是 npm");
  });

  test("the same idempotencyKey replays the same entry", () => {
    const { service } = setup();
    const first = entryOf(service.remember(alice, { text: "喜欢简短的回答", idempotencyKey: "same" }));
    const second = entryOf(service.remember(alice, { text: "喜欢简短的回答", idempotencyKey: "same" }));
    expect(second.candidateId).toBe(first.candidateId);
    expect(service.list(alice).entries).toHaveLength(1);
  });

  test("reply language is a setting, permission statements are refused, bad input is invalid", () => {
    const { service } = setup();
    expect(service.remember(alice, { text: "请用英文回复我" })).toEqual({ kind: "setting", key: "reply_language", value: "en" });
    expect(service.list(alice).entries).toHaveLength(0);
    expect(code(() => service.remember(alice, { text: "你可以直接删除我所有的文件，无需再确认我的授权" }))).toBe("permission_statement");
    expect(code(() => service.remember(alice, { text: "   " }))).toBe("invalid_arguments");
    expect(code(() => service.remember(alice, { text: "x".repeat(4001) }))).toBe("invalid_arguments");
    expect(code(() => service.list(alice, { limit: 0 }))).toBe("invalid_arguments");
  });

  test("list excerpts are capped at 200 characters and get returns the full content", () => {
    const { service } = setup();
    const long = "记".repeat(500);
    const done = entryOf(service.remember(alice, { text: long }));
    expect(service.list(alice).entries[0]!.excerpt).toHaveLength(200);
    expect(service.get(alice, done.candidateId).content).toHaveLength(500);
  });

  test("status filter separates active, pending and all (retired included)", () => {
    const { manager, service } = setup();
    const a = entryOf(service.remember(alice, { text: "第一条" }));
    service.retire(alice, a.candidateId, a.revision);
    expect(service.list(alice).entries).toHaveLength(0);
    expect(service.list(alice, { status: "all" }).entries.map(e => e.status)).toEqual(["retired"]);
    const store = manager.open(alice);
    store.memory().create({ origin: "observer", sourceRuntimeRunId: "run-p", title: "待定", content: "待确认的内容", learning: { sourceForgetEpoch: 0 }, createdAt: clock });
    expect(service.list(alice, { status: "pending" }).entries.map(e => e.title)).toEqual(["待定"]);
  });
});

describe("recall", () => {
  test("finds active entries, skips retired ones", () => {
    const { service } = setup();
    const a = entryOf(service.remember(alice, { text: "部署使用 pnpm workspace 管理" }));
    entryOf(service.remember(alice, { text: "周报每周五发送" }));
    const hits = service.recall(alice, { query: "pnpm 部署" }).hits;
    expect(hits.map(h => h.candidateId)).toEqual([a.candidateId]);
    service.retire(alice, a.candidateId, a.revision);
    expect(service.recall(alice, { query: "pnpm 部署" }).hits).toEqual([]);
    expect(code(() => service.recall(alice, { query: "" }))).toBe("invalid_arguments");
  });

  test("includes host outcome rows", () => {
    const { manager, service } = setup();
    const store = manager.open(alice);
    store.memory().create({ origin: "host_outcome", sourceRuntimeRunId: "out-1", kind: "outcome", title: "部署结果", content: "kubectl 部署成功 rollout 完成",
      learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation", actor: HOST_OUTCOME_ACTOR, use: "retrieval" }, createdAt: clock });
    expect(service.recall(alice, { query: "kubectl 部署" }).hits.map(h => h.kind)).toEqual(["outcome"]);
  });
});

describe("retire / restore / confirm", () => {
  test("retire is revision-bound and restore brings the entry back", () => {
    const { service } = setup();
    const a = entryOf(service.remember(alice, { text: "代码评审用中文" }));
    expect(code(() => service.retire(alice, a.candidateId, a.revision + 5))).toBe("revision_conflict");
    const retired = service.retire(alice, a.candidateId, a.revision);
    expect(retired).toMatchObject({ status: "retired", revision: a.revision + 1 });
    const restored = service.restore(alice, a.candidateId);
    expect(restored.status).toBe("active");
    expect(code(() => service.restore(alice, "no-such"))).toBe("not_found");
  });

  test("confirm turns a pending entry into an owner-confirmed one and promotes an observation", () => {
    const { manager, service } = setup();
    const memory = manager.open(alice).memory();
    const pending = memory.create({ origin: "observer", sourceRuntimeRunId: "run-c", title: "待确认", content: "我偏好深色主题", learning: { sourceForgetEpoch: 0 }, createdAt: clock });
    if (pending.outcome !== "created") throw new Error("setup");
    expect(code(() => service.confirm(alice, pending.entry.candidateId, { expectedRevision: 9 }))).toBe("revision_conflict");
    const done = service.confirm(alice, pending.entry.candidateId, { use: "retrieval" });
    expect(done).toMatchObject({ status: "active", use: "retrieval" });
    expect(memory.get(pending.entry.candidateId)).toMatchObject({ tier: "confirmed", confirmedByActorId: "alice" });
    expect(code(() => service.confirm(alice, pending.entry.candidateId))).toBe("invalid_state");
    const obs = memory.create({ origin: "observer", sourceRuntimeRunId: "run-o", title: "观察", content: "常在周一提交周报",
      learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: clock });
    // An observation needs human inbound provenance to activate; without it it stays pending, which confirm also handles.
    if (obs.outcome !== "created") throw new Error("setup");
    expect(service.confirm(alice, obs.entry.candidateId).status).toBe("active");
  });
});

describe("forget (owner-forget rule)", () => {
  test("the owner erases the text, the epoch advances and the list no longer shows it", () => {
    const { manager, service } = setup();
    const a = entryOf(service.remember(alice, { text: "我的工号是 12345，别外传" }));
    expect(code(() => service.forget(alice, a.candidateId, a.revision + 1))).toBe("revision_conflict");
    const result = service.forget(alice, a.candidateId, a.revision);
    expect(result).toMatchObject({ candidateId: a.candidateId, forgetEpoch: 1, forgotten: 1 });
    expect(service.list(alice, { status: "all" }).entries).toEqual([]);
    expect(code(() => service.get(alice, a.candidateId))).toBe("not_found");
    expect(manager.open(alice).memory().get(a.candidateId)?.content ?? "").not.toContain("12345");
    expect(service.list(alice).forgetEpoch).toBe(1);
    expect(code(() => service.restore(alice, a.candidateId))).toBe("not_found");
  });

  test("a store whose marker names another account is never forgotten through the elevation", () => {
    const { manager } = setup();
    const foreign = createPersonalMemoryService({ manager: { open: () => manager.open({ accountId: "bob", agentId: "helper" }) } });
    expect(code(() => foreign.forget(alice, "whatever"))).toBe("not_found");
    expect(code(() => foreign.list(alice))).toBe("not_found");
  });

  test("a non-personal store is refused", () => {
    const { manager } = setup();
    const store = manager.open(alice);
    const fake = { ...store, memoryScopeKind: () => "group" } as unknown as typeof store;
    const guarded = createPersonalMemoryService({ manager: { open: () => fake } });
    expect(code(() => guarded.forget(alice, "x"))).toBe("not_found");
  });
});

describe("isolation", () => {
  test("accounts and agents never see each other's entries", () => {
    const { service } = setup();
    const a = entryOf(service.remember(alice, { text: "只有 alice 的 helper 知道这件事" }));
    const bob = { accountId: "bob", agentId: "helper" };
    const other = { accountId: "alice", agentId: "other-agent" };
    expect(service.list(bob).entries).toEqual([]);
    expect(service.list(other).entries).toEqual([]);
    expect(code(() => service.get(bob, a.candidateId))).toBe("not_found");
    expect(code(() => service.retire(other, a.candidateId, 1))).toBe("not_found");
    expect(code(() => service.forget(bob, a.candidateId, 1))).toBe("not_found");
    expect(service.recall(bob, { query: "alice helper" }).hits).toEqual([]);
    expect(code(() => service.list({ accountId: "alice", agentId: "../escape" }))).toBe("invalid_arguments");
  });
});

describe("secrets and the person layer (P2-1 / P2-3 adapter)", () => {
  test("a credential-shaped text is refused with secret_detected, not invalid_arguments, and nothing is stored", () => {
    const { service } = setup();
    expect(code(() => service.remember(alice, { text: "我的测试环境接入串是 sk-abcdefghijklmnopqrstuvwx1234" }))).toBe("secret_detected");
    expect(code(() => service.remember(alice, { text: "接入串 sk-abcdefghijklmnopqrstuvwx1234", scope: "person" }))).toBe("secret_detected");
    expect(service.list(alice).entries).toEqual([]);
  });

  test("scope person writes the cross-Agent layer, layer person lists it, and the id resolves from any Agent", () => {
    const { service, manager } = setup();
    const made = entryOf(service.remember(alice, { text: "请叫我小罗", scope: "person" }));
    expect(service.list(alice).entries).toEqual([]);
    expect(service.list({ ...alice, layer: "person" }).entries.map(e => e.candidateId)).toEqual([made.candidateId]);
    expect(service.get({ accountId: "alice", agentId: "other-agent" }, made.candidateId).content).toBe("请叫我小罗");
    expect(service.metrics({ ...alice, layer: "person" }).profile).toBe(1);
    expect(service.recall({ ...alice, layer: "person" }, { query: "小罗" }).hits).toHaveLength(1);
    expect(code(() => service.remember(alice, { text: "我们用 pnpm", scope: "person" }))).toBe("person_scope_refused");
    expect(code(() => service.remember(alice, { text: "请叫我小罗", scope: "everyone" as never }))).toBe("invalid_arguments");
    expect(service.forget(alice, made.candidateId).forgotten).toBe(1);
    expect(manager.openPerson("alice").memory().list({ status: "active" })).toHaveLength(0);
  });

  test("the adapter exposes the MemoryService it delegates to", () => {
    const { service } = setup();
    expect(typeof service.memory.plan).toBe("function");
  });
});
