import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  authorizeLifecycle,
  MemoryLifecycleError,
  type AuthorizationTarget,
  type LifecycleAction,
  type MemoryActor,
} from "../src/knowledge/memory-lifecycle.ts";
import { isHumanOrigin, matchTombstone, tombstoneKey } from "../src/knowledge/memory-tombstones.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;

function store(): WorkspaceStore {
  const root = mkdtempSync(join(tmpdir(), "voxloom-m2-lifecycle-"));
  roots.push(root);
  return WorkspaceStore.open({ workspacesDir: join(root, "workspaces"), workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(), now: () => NOW });
}

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
const steward: MemoryActor = { actorId: "steward", role: "steward", via: "group" };
const member = (actorId: string): MemoryActor => ({ actorId, role: "member", via: "group" });

// ---- authorization matrix (plan "生命周期操作授权矩阵"), every cell ----

const TARGETS: Record<string, AuthorizationTarget> = {
  profile: { scope: "group", use: "profile", tier: "confirmed", confirmedVia: "cli", proposerActorId: "alice", confirmedByActorId: null },
  retrievalBySteward: { scope: "group", use: "retrieval", tier: "confirmed", confirmedVia: "cli", proposerActorId: "alice", confirmedByActorId: null },
  retrievalByMember: { scope: "group", use: "retrieval", tier: "confirmed", confirmedVia: "group", proposerActorId: "alice", confirmedByActorId: "bob" },
  observation: { scope: "group", use: "retrieval", tier: "observation", confirmedVia: null, proposerActorId: "alice", confirmedByActorId: null },
  legacyAuto: { scope: "group", use: "retrieval", tier: "legacy_auto", confirmedVia: null, proposerActorId: null, confirmedByActorId: null },
};

type Who = "operator" | "steward" | "proposer" | "confirmer" | "other";
const ACTORS: Record<Who, MemoryActor> = {
  operator, steward, proposer: member("alice"), confirmer: member("bob"), other: member("carol"),
};
// Expected allowed actors per (target, action). Forget is operator-only for group content.
const MATRIX: Record<string, Record<LifecycleAction, Who[]>> = {
  profile: { retire: ["operator", "steward"], supersede: ["operator", "steward"], restore: ["operator", "steward"], edit: ["operator", "steward"], forget: ["operator"] },
  retrievalBySteward: { retire: ["operator", "steward"], supersede: ["operator", "steward"], restore: ["operator", "steward"], edit: ["operator", "steward"], forget: ["operator"] },
  retrievalByMember: {
    retire: ["operator", "steward", "proposer", "confirmer"], supersede: ["operator", "steward", "proposer", "confirmer"],
    restore: ["operator", "steward", "proposer", "confirmer"], edit: ["operator", "steward"], forget: ["operator"],
  },
  observation: { retire: ["operator", "steward"], supersede: ["operator", "steward"], restore: ["operator", "steward"], edit: ["operator", "steward"], forget: ["operator"] },
  legacyAuto: { retire: ["operator", "steward"], supersede: ["operator", "steward"], restore: ["operator", "steward"], edit: ["operator", "steward"], forget: ["operator"] },
};

describe("M2-b authorizeLifecycle matrix", () => {
  for (const [targetName, row] of Object.entries(MATRIX)) {
    for (const [action, allowed] of Object.entries(row) as Array<[LifecycleAction, Who[]]>) {
      for (const who of Object.keys(ACTORS) as Who[]) {
        const expected = allowed.includes(who);
        test(`${targetName} × ${action} × ${who} → ${expected ? "allowed" : "denied"}`, () => {
          expect(authorizeLifecycle(action, TARGETS[targetName]!, ACTORS[who]).allowed).toBe(expected);
        });
      }
    }
  }
  test("member settings rows are never lifecycle targets for anyone but the operator's forget", () => {
    const target: AuthorizationTarget = { scope: "member", use: "retrieval", tier: "confirmed", confirmedVia: "group", proposerActorId: "alice", confirmedByActorId: "alice" };
    for (const action of ["retire", "supersede", "restore", "edit"] as const) {
      for (const actor of Object.values(ACTORS)) expect(authorizeLifecycle(action, target, actor).allowed).toBe(false);
    }
    expect(authorizeLifecycle("forget", target, operator).allowed).toBe(true);
    expect(authorizeLifecycle("forget", target, steward).allowed).toBe(false);
  });
  test("a member's confirmation authority never extends to retire (no authorizeConfirm reuse)", () => {
    // bob could confirm anything in M2, yet may not retire an operator-confirmed entry.
    expect(authorizeLifecycle("retire", TARGETS.retrievalBySteward!, member("bob")).allowed).toBe(false);
  });
});

// ---- helpers over a real workspace ----

function pending(s: WorkspaceStore, title: string, content: string, origin = "observer", proposer: string | null = "alice") {
  const result = s.memory().create({ origin, sourceRuntimeRunId: `run:${crypto.randomUUID()}`, title, content,
    proposerActorId: proposer, learning: origin === "operator" ? null : { sourceForgetEpoch: 0 }, createdAt: NOW });
  if (result.outcome !== "created") throw new Error(`not created: ${JSON.stringify(result)}`);
  return result.entry;
}

function active(s: WorkspaceStore, title: string, content: string, confirmer: MemoryActor = member("bob")) {
  const entry = pending(s, title, content);
  return s.memory().confirm(entry.candidateId, entry.revision, confirmer, NOW);
}

describe("M2-b state transitions and tombstones", () => {
  test("reject writes a rejected tombstone; the same body from an automatic source is dropped", () => {
    const s = store();
    const entry = pending(s, "发布端口", "发布端口是 8443。");
    const rejected = s.memory().reject(entry.candidateId, entry.revision, member("carol"), NOW);
    expect(rejected.status).toBe("rejected");
    expect(s.memory().create({ origin: "observer_fallback", sourceRuntimeRunId: "fallback-1", title: "新标题",
      content: "发布端口是 8443。", learning: { sourceForgetEpoch: 0 }, createdAt: NOW })).toMatchObject({ outcome: "suppressed" });
    expect(s.memory().audits().some((event) => event.action === "reject" && event.actorId === "carol")).toBe(true);
    s.close();
  });

  test("retire removes the entry from retrieval at once and blocks automatic re-proposal (observer_fallback)", () => {
    const s = store();
    const entry = active(s, "部署负责人", "部署负责人是 cobaltfinch 小组。");
    expect(new KnowledgeRetriever(s, { now: () => NOW }).search("cobaltfinch").hits).toHaveLength(1);
    const retired = s.memory().retire(entry.candidateId, member("bob"), NOW);
    expect(retired).toMatchObject({ status: "retired", deactivatedAt: NOW });
    expect(new KnowledgeRetriever(s, { now: () => NOW }).search("cobaltfinch").hits).toHaveLength(0);
    expect(s.memory().create({ origin: "observer_fallback", sourceRuntimeRunId: "fb", title: "部署负责人",
      content: "部署负责人是 cobaltfinch 小组。", learning: { sourceForgetEpoch: 0 }, createdAt: NOW })).toMatchObject({ outcome: "suppressed" });
    s.close();
  });

  test("supersede activates the new entry, marks the old one superseded and tombstones it, atomically", () => {
    const s = store();
    const old = active(s, "发布流程", "发布流程使用版本 A。", { actorId: null, role: "operator", via: "cli" });
    const result = s.memory().supersede(old.candidateId, { title: "发布流程", content: "发布流程使用版本 B。" }, operator, NOW);
    expect(result.old.status).toBe("superseded");
    expect(result.entry).toMatchObject({ status: "active", tier: "confirmed", supersedesCandidateId: old.candidateId });
    // Superseded tombstones stop automatic sources only.
    expect(s.memory().create({ origin: "dream", sourceRuntimeRunId: "dream:x#1", title: "发布",
      content: "发布流程使用版本 A。", learning: { sourceForgetEpoch: 0 }, activate: { tier: "observation" }, createdAt: NOW }))
      .toMatchObject({ outcome: "suppressed" });
    const human = s.memory().create({ origin: "explicit_distill", sourceRuntimeRunId: "distill-1", title: "发布",
      content: "发布流程使用版本 A。", learning: { sourceForgetEpoch: 0 }, createdAt: NOW });
    expect(human.outcome).toBe("created");
    // Failure inside supersede leaves nothing half-written.
    const other = active(s, "另一条", "另一条内容。", { actorId: null, role: "operator", via: "cli" });
    expect(() => s.memory().supersede(other.candidateId, { title: "", content: "x" }, operator, NOW)).toThrow();
    expect(s.memory().get(other.candidateId)!.status).toBe("active");
    s.close();
  });

  test("editActive bumps revision, stamps content_revised_at, rebuilds terms and tombstones the old body", () => {
    const s = store();
    const entry = active(s, "端口", "端口是 ambermoth 8443。", { actorId: null, role: "operator", via: "cli" });
    const edited = s.memory().editActive(entry.candidateId, entry.revision, "端口", "端口是 9443。", operator, NOW + 5);
    expect(edited).toMatchObject({ revision: entry.revision + 1, contentRevisedAt: NOW + 5, content: "端口是 9443。" });
    expect(new KnowledgeRetriever(s, { now: () => NOW }).search("ambermoth").hits).toHaveLength(0);
    // Dream producing the old body again is dropped.
    expect(new DynamicKnowledgeService(s).ingestDistilled({ sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0, sourceRuntimeRunId: "dream:k#1",
      title: "旧端口", content: "端口是 ambermoth 8443。", createdAt: NOW })).toBeNull();
    // Members may not edit (edit column: steward/operator only).
    expect(() => s.memory().editActive(edited.candidateId, edited.revision, "端口", "端口是 1。", member("bob"), NOW))
      .toThrow(MemoryLifecycleError);
    s.close();
  });

  test("restore semantics per state: rejected→pending, retired→active, superseded→reverse, forgotten→refused", () => {
    const s = store();
    const memory = s.memory();
    const rejected = pending(s, "拒绝后恢复", "拒绝后恢复的内容。");
    memory.reject(rejected.candidateId, rejected.revision, member("carol"), NOW);
    expect(memory.restore(rejected.candidateId, member("dave"), NOW).status).toBe("pending");

    const retired = active(s, "撤下后恢复", "撤下后恢复的内容。");
    memory.retire(retired.candidateId, member("alice"), NOW);
    expect(memory.restore(retired.candidateId, member("bob"), NOW)).toMatchObject({ status: "active", use: "retrieval" });
    expect(() => memory.restore(retired.candidateId, member("carol"), NOW)).toThrow();

    const old = active(s, "版本", "版本 A。", { actorId: null, role: "operator", via: "cli" });
    const { entry: current } = memory.supersede(old.candidateId, { title: "版本", content: "版本 B。" }, operator, NOW);
    // A member cannot reverse a steward-confirmed supersession.
    expect(() => memory.restore(old.candidateId, member("alice"), NOW)).toThrow(MemoryLifecycleError);
    expect(memory.restore(old.candidateId, operator, NOW).status).toBe("active");
    expect(memory.get(current.candidateId)!.status).toBe("superseded");

    const doomed = active(s, "遗忘", "遗忘的内容。", { actorId: null, role: "operator", via: "cli" });
    memory.forget(doomed.candidateId, operator);
    expect(() => memory.restore(doomed.candidateId, operator, NOW)).toThrow("forgotten");
    s.close();
  });

  test("forgotten bodies can be rewritten only with an explicit restore, recording restored_from", () => {
    const s = store();
    const memory = s.memory();
    const doomed = active(s, "重新写入", "重新写入的内容。", { actorId: null, role: "operator", via: "cli" });
    memory.forget(doomed.candidateId, operator);
    const blocked = memory.create({ origin: "operator", sourceRuntimeRunId: "op-1", title: "重新写入", content: "重新写入的内容。",
      learning: null, createdAt: NOW });
    expect(blocked).toMatchObject({ outcome: "needs_restore", tombstonedCandidateId: doomed.candidateId });
    const restored = memory.create({ origin: "operator", sourceRuntimeRunId: "op-2", title: "重新写入", content: "重新写入的内容。",
      learning: null, restore: true, createdAt: NOW });
    expect(restored).toMatchObject({ outcome: "created", entry: { restoredFrom: doomed.candidateId, status: "pending" } });
    s.close();
  });

  test("unknown origins are automatic: they cannot bypass a near-match tombstone", () => {
    expect(isHumanOrigin("operator")).toBe(true);
    expect(isHumanOrigin("explicit_distill")).toBe(true);
    expect(isHumanOrigin("explicit_remember")).toBe(true);
    expect(isHumanOrigin("some_future_origin")).toBe(false);
    const s = store();
    const entry = pending(s, "近似内容", "近似内容一二三四五六七八九十。");
    s.memory().reject(entry.candidateId, entry.revision, member("bob"), NOW);
    expect(s.memory().create({ origin: "some_future_origin", sourceRuntimeRunId: "future", title: "近似内容",
      content: "另外的表达", learning: { sourceForgetEpoch: 0 }, createdAt: NOW })).toMatchObject({ outcome: "suppressed", reason: "tombstone" });
    s.close();
  });

  test("activation re-checks tombstones: a duplicate pending cannot be confirmed after its twin is retired", () => {
    const s = store();
    const first = pending(s, "同名条目", "同名条目的第一种说法。", "explicit_distill");
    const second = pending(s, "同名条目", "同名条目的另一种说法。", "observer");
    const activeFirst = s.memory().confirm(first.candidateId, first.revision, member("bob"), NOW);
    s.memory().retire(activeFirst.candidateId, member("bob"), NOW);
    expect(() => s.memory().confirm(second.candidateId, second.revision, member("bob"), NOW)).toThrow("withdrawn");
    expect(s.memory().get(second.candidateId)!.status).toBe("pending");
    expect(s.memory().audits().some((event) => event.action === "confirm" && event.outcome === "rejected")).toBe(true);
    s.close();
  });

  test("tombstone matching is scoped: a member scope tombstone never matches a group entry", () => {
    const key = tombstoneKey("标题", "内容一二三四");
    expect(matchTombstone(key, key)).toBe("exact");
    expect(matchTombstone(tombstoneKey("标题", "别的"), key)).toBe("near");
    expect(matchTombstone(tombstoneKey("不同", "完全不一样的东西"), key)).toBeNull();
  });

  test("expired pending entries cannot be confirmed and reply 已过期 in group", () => {
    const s = store();
    const entry = pending(s, "会过期", "会过期的内容。");
    expect(() => s.memory().confirm(entry.candidateId, entry.revision, member("bob"), entry.expiresAt!)).toThrow("expired");
    const reply = new DynamicKnowledgeService(s).handleControl(`确认沉淀 ${entry.shortCode}`, entry.expiresAt! + 1, "bob");
    expect(reply.message).toContain("已过期");
    s.close();
  });

  test("transcript-form drafts need operator editing before a group confirmation", () => {
    const s = store();
    const draft = s.memory().create({ origin: "observer_fallback", sourceRuntimeRunId: "observation:1", title: "摘录",
      content: "成员：一段对话摘录", contentForm: "transcript", learning: { sourceForgetEpoch: 0 }, createdAt: NOW });
    if (draft.outcome !== "created") throw new Error("draft");
    const reply = new DynamicKnowledgeService(s).handleControl(`确认沉淀 ${draft.entry.shortCode}`, NOW, "bob");
    expect(reply.message).toContain("需要先由操作者整理");
    const edited = new DynamicKnowledgeService(s).edit(draft.entry.candidateId, draft.entry.revision, "摘要", "整理后的正文。", NOW);
    expect(edited.contentForm).toBe("summary");
    expect(new DynamicKnowledgeService(s).handleControl(`确认沉淀 ${edited.shortCode}`, NOW, "bob").candidate?.status).toBe("active");
    s.close();
  });

  test("every write records an installation-level audit event without entry text", () => {
    const s = store();
    const entry = active(s, "审计", "审计 zincowl 正文。");
    s.memory().retire(entry.candidateId, member("bob"), NOW);
    const audits = s.memory().audits();
    expect(audits.map((event) => event.action)).toEqual(expect.arrayContaining(["create", "confirm", "retire"]));
    expect(JSON.stringify(audits)).not.toContain("zincowl");
    s.close();
  });
});
