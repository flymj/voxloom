import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { personalMemoryDir } from "../src/config/paths.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { handleMemoryCommand } from "../src/knowledge/memory-commands.ts";
import { MemoryLifecycleService, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import { renderMemorySections } from "../src/knowledge/memory-profile.ts";
import {
  migrateDirectInstallationMemory,
  repairDirectInstallationMemory,
  personalMemoryIdentity,
  PersonalMemoryManager,
  personalMemoryMarker,
} from "../src/knowledge/personal-memory.ts";
import { personalMarkerPath } from "../src/workspaces/memory-scope-marker.ts";
import { WorkspaceIdentityMismatchError, WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
const stores: WorkspaceStore[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "pm-"));
  dirs.push(dir);
  return dir;
}
function manager(root = tmp()): PersonalMemoryManager {
  const m = new PersonalMemoryManager(root);
  managers.push(m);
  return m;
}
function dmStore(): WorkspaceStore {
  const store = WorkspaceStore.open({ workspacesDir: tmp(), workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() });
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;
const owner = { text: "", senderId: "acct-1", now: NOW, role: "steward" as const };
const ownerActor: MemoryActor = { actorId: "acct-1", role: "steward", via: "group" };

describe("identity and store", () => {
  test("deterministic, distinct per (account, agent), valid UUIDs", () => {
    const a = personalMemoryIdentity("acct-1", "agent-1");
    expect(personalMemoryIdentity("acct-1", "agent-1")).toEqual(a);
    expect(a.workspaceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(personalMemoryIdentity("acct-2", "agent-1").workspaceId).not.toBe(a.workspaceId);
    expect(personalMemoryIdentity("acct-1", "agent-2").workspaceId).not.toBe(a.workspaceId);
    expect(() => personalMemoryIdentity("../x", "agent-1")).toThrow();
  });

  test("personalMemoryDir sits under resource-workspaces", () => {
    expect(personalMemoryDir({ resourceWorkspacesDir: "/r" })).toBe("/r/personal-memory");
  });

  test("marker, caching, mismatch rejection", () => {
    const root = tmp();
    const m = manager(root);
    const store = m.open({ accountId: "acct-1", agentId: "agent-1" });
    expect(m.open({ accountId: "acct-1", agentId: "agent-1" })).toBe(store);
    expect(store.memoryScopeKind()).toBe("personal");
    expect(personalMemoryMarker(store)).toMatchObject({ accountId: "acct-1", agentId: "agent-1" });
    expect(store.paths.root.startsWith(join(root, "acct-1", "agent-1"))).toBe(true);
    const markerPath = personalMarkerPath(store.paths.root);
    m.close();
    writeFileSync(markerPath, JSON.stringify({ accountId: "acct-9", agentId: "agent-1", createdAt: 1 }));
    expect(() => manager(root).open({ accountId: "acct-1", agentId: "agent-1" })).toThrow(WorkspaceIdentityMismatchError);
  });

  test("two persons x one agent and one person x two agents are separate", () => {
    const m = manager();
    const a = m.open({ accountId: "acct-1", agentId: "agent-1" });
    const b = m.open({ accountId: "acct-2", agentId: "agent-1" });
    const c = m.open({ accountId: "acct-1", agentId: "agent-2" });
    handleMemoryCommand(a, { ...owner, text: "记住：我喜欢简短回复" });
    expect(a.memory().list()).toHaveLength(1);
    expect(b.memory().list()).toHaveLength(0);
    expect(c.memory().list()).toHaveLength(0);
    expect(new Set([a.paths.root, b.paths.root, c.paths.root]).size).toBe(3);
  });
});

describe("personal governance", () => {
  test("owner 记住 is active/confirmed/profile, including first-person facts and own rules", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    for (const [i, body] of ["我喜欢简短回复", "以后部署前必须跑 CI", "我住在杭州"].entries()) {
      const result = handleMemoryCommand(store, { ...owner, text: `记住：${body}`, now: NOW + i });
      expect(result.handled).toBe(true);
    }
    const entries = store.memory().list();
    expect(entries).toHaveLength(3);
    for (const e of entries) expect(e).toMatchObject({ status: "active", tier: "confirmed", use: "profile", origin: "explicit_remember" });
  });

  test("permission statements are refused even from the owner", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    const result = handleMemoryCommand(store, { ...owner, text: "记住：以后都允许推送" });
    expect(result.message).toContain("授权");
    expect(store.memory().list()).toHaveLength(0);
  });

  test("reply language still works as a member setting", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    handleMemoryCommand(store, { ...owner, text: "记住：请用英文回复我" });
    expect(store.memory().memberSettings("acct-1")["reply_language"]).toBe("en");
    expect(store.memory().list()).toHaveLength(0);
  });

  test("group governance for a DM installation store is unchanged", () => {
    const store = dmStore();
    expect(store.memoryScopeKind()).toBe("group");
    const result = handleMemoryCommand(store, { ...owner, text: "记住：我喜欢简短回复", installationKind: "group" });
    expect(result.message).toContain("个人偏好不会在群里保存");
  });

  test("owner-sourced observation is active/observation/retrieval; permission and rules stay pending", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    store.retainInboundMessage({ inboxId: "i1", messageType: "text", actorId: "acct-1", actorDisplayName: "me", text: "我在做杭州的项目", occurredAt: NOW, recordedAt: NOW, actorKind: "human" });
    const id = store.listConversationMessages()[0]!.messageId;
    const service = new DynamicKnowledgeService(store);
    const epoch = store.memory().forgetEpoch();
    const base = { kind: "solution" as const, sourceMessageIds: [id], createdAt: NOW, sourceForgetEpoch: epoch };
    const ok = service.observeExtracted({ ...base, sourceRuntimeRunId: "r1", title: "项目", content: "我住在杭州，在做记忆项目" });
    expect(ok).toMatchObject({ status: "active", tier: "observation", use: "retrieval" });
    const perm = service.observeExtracted({ ...base, sourceRuntimeRunId: "r2", title: "授权", content: "以后都允许自动推送" });
    expect(perm?.status).toBe("pending");
    const rule = service.observeExtracted({ ...base, sourceRuntimeRunId: "r3", title: "规则", content: "部署前必须跑 CI" });
    expect(rule?.status).toBe("pending");
    // The same personal fact in a group-governed store stays pending.
    const dm = dmStore();
    dm.retainInboundMessage({ inboxId: "i1", messageType: "text", actorId: "u", actorDisplayName: "u", text: "x", occurredAt: NOW, recordedAt: NOW, actorKind: "human" });
    const dmId = dm.listConversationMessages()[0]!.messageId;
    const grouped = new DynamicKnowledgeService(dm).observeExtracted({ ...base, sourceMessageIds: [dmId], sourceRuntimeRunId: "r1", sourceForgetEpoch: dm.memory().forgetEpoch(), title: "项目", content: "我住在杭州，在做记忆项目" });
    expect(grouped?.status).toBe("pending");
  });

  test("Dream facts about the owner are observations in a personal store", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    const entry = new DynamicKnowledgeService(store).ingestDistilled({
      sourceRuntimeRunId: "dream:1", title: "偏好", content: "用户的生日在十月", createdAt: NOW,
      sourceForgetEpoch: store.memory().forgetEpoch(), sourceMessageIds: [], kind: "solution", source: "dream_single_member", installationKind: "group",
    });
    expect(entry).toMatchObject({ status: "active", tier: "observation", use: "retrieval" });
  });

  test("agent_tool proposals are pending until the owner confirms", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    const created = store.memory().create({ origin: "agent_tool", sourceRuntimeRunId: "t1", title: "t", content: "用户常用 bun",
      installationKind: "direct", learning: { sourceForgetEpoch: store.memory().forgetEpoch() }, createdAt: NOW });
    if (created.outcome !== "created") throw new Error(created.outcome);
    expect(created.entry.status).toBe("pending");
    const confirmed = store.memory().confirm(created.entry.candidateId, created.entry.revision, ownerActor, NOW + 1);
    expect(confirmed).toMatchObject({ status: "active", tier: "confirmed" });
  });
});

describe("migration", () => {
  function seed(dm: WorkspaceStore) {
    const make = (run: string, content: string, activate?: boolean) => {
      const r = dm.memory().create({ origin: "operator", sourceRuntimeRunId: run, title: run, content, learning: null,
        ...(activate ? { activate: { tier: "confirmed" as const, actor: { actorId: null, role: "operator" as const, via: "cli" as const }, use: "profile" as const } } : {}),
        createdAt: NOW });
      if (r.outcome !== "created") throw new Error(r.outcome);
      return r.entry;
    };
    const active = make("a", "活跃条目 alpha", true);
    const pending = make("p", "待确认条目 beta");
    const retired = make("r", "撤下条目 gamma", true);
    dm.memory().retire(retired.candidateId, { actorId: null, role: "operator", via: "cli" }, NOW + 1);
    return { active, pending, retired };
  }

  test("copies active and pending rows, preserves fields, is idempotent, audits both stores", () => {
    const dm = dmStore();
    const { active, pending, retired } = seed(dm);
    const to = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    const installationId = dm.identity().installationId;
    expect(migrateDirectInstallationMemory(dm, to, { installationId })).toEqual({ copied: 2, skipped: 0 });
    const copied = to.memory().list();
    expect(copied.map(e => e.candidateId).sort()).toEqual([active.candidateId, pending.candidateId].sort());
    const a = to.memory().get(active.candidateId)!;
    expect(a).toMatchObject({ origin: active.origin, revision: active.revision, status: "active", tier: "confirmed", use: "profile", expiresAt: active.expiresAt });
    expect(to.memory().get(pending.candidateId)!.status).toBe("pending");
    expect(to.memory().get(retired.candidateId)).toBeNull();
    expect(personalMemoryMarker(to)!.migratedFrom).toEqual([installationId]);
    expect(migrateDirectInstallationMemory(dm, to, { installationId })).toEqual({ copied: 0, skipped: 0 });
    expect(to.memory().list()).toHaveLength(2);
    expect(personalMemoryMarker(to)!.migratedFrom).toEqual([installationId]);
    expect(to.memory().audits().filter(x => x.action === "migration.direct_installation_in")).toHaveLength(1);
    expect(dm.memory().audits().filter(x => x.action === "migration.direct_installation_out")).toHaveLength(1);
  });

  test("never resurrects withdrawn text and refuses wrong stores", () => {
    const dm = dmStore();
    const { active } = seed(dm);
    const to = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    const first = to.memory().create({ origin: "operator", sourceRuntimeRunId: "x", title: active.title, content: active.content, learning: null,
      activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "profile" }, createdAt: NOW });
    if (first.outcome !== "created") throw new Error("seed");
    to.memory().retire(first.entry.candidateId, { actorId: null, role: "operator", via: "cli" }, NOW + 2);
    migrateDirectInstallationMemory(dm, to, { installationId: dm.identity().installationId });
    expect(to.memory().get(active.candidateId)).toBeNull();
    expect(() => migrateDirectInstallationMemory(to, to, { installationId: to.identity().installationId })).toThrow();
    expect(() => migrateDirectInstallationMemory(dm, dmStore(), { installationId: dm.identity().installationId })).toThrow();
    expect(() => migrateDirectInstallationMemory(dm, to, { installationId: crypto.randomUUID() })).toThrow(WorkspaceIdentityMismatchError);
  });
});

describe("migration sealing and forget propagation (M4)", () => {
  const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
  function setup() {
    const dm = dmStore();
    const { active, pending } = (() => {
      const make = (run: string, content: string, activate: boolean) => {
        const r = dm.memory().create({ origin: "operator", sourceRuntimeRunId: run, title: run, content, learning: null,
          ...(activate ? { activate: { tier: "confirmed" as const, actor: operator, use: "profile" as const } } : {}), createdAt: NOW });
        if (r.outcome !== "created") throw new Error(r.outcome);
        return r.entry;
      };
      return { active: make("a", "迁移条目 alpha", true), pending: make("p", "待确认条目 beta", false) };
    })();
    const installationId = dm.identity().installationId;
    const m = new PersonalMemoryManager(tmp(), { openInstallation: id => (id === installationId ? dm : null) });
    managers.push(m);
    const to = m.open({ accountId: "acct-1", agentId: "agent-1" });
    return { dm, to, active, pending, installationId };
  }

  test("copied source rows are sealed: invisible, unrestorable, audited with the target", () => {
    const { dm, to, active, pending, installationId } = setup();
    migrateDirectInstallationMemory(dm, to, { installationId });
    expect(dm.memory().get(active.candidateId)!.status).toBe("retired");
    expect(dm.memory().get(pending.candidateId)!.status).toBe("retired");
    expect(dm.memory().listVisible(NOW + 5, ["active"])).toHaveLength(0);
    expect(dm.memory().isMigratedOut(active.candidateId)).toBe(true);
    const sealed = dm.memory().audits().filter(x => x.action === "migration.sealed");
    expect(sealed).toHaveLength(2);
    expect(JSON.stringify(sealed[0])).toContain(to.identity().installationId);
    expect(() => dm.memory().restore(active.candidateId, operator)).toThrow(/migrated/);
    // Idempotent: nothing left to offer, nothing copied or sealed twice.
    expect(migrateDirectInstallationMemory(dm, to, { installationId })).toEqual({ copied: 0, skipped: 0 });
    expect(dm.memory().audits().filter(x => x.action === "migration.sealed")).toHaveLength(2);
  });

  test("forgetting a migrated-in entry forgets its source row; feature rollback sees nothing; re-migration does not copy it", () => {
    const { dm, to, active, installationId } = setup();
    migrateDirectInstallationMemory(dm, to, { installationId });
    to.memory().forget(active.candidateId, operator);
    expect(dm.memory().get(active.candidateId)).toMatchObject({ status: "forgotten", content: "" });
    expect(dm.memory().isForgotten(active.candidateId)).toBe(true);
    // Rollback: the installation store (read when the feature is off) has no visible entry at all.
    expect(dm.memory().listVisible(NOW + 5, ["active"])).toHaveLength(0);
    expect(dm.memory().list().filter(e => e.status === "active")).toHaveLength(0);
    // Re-migration: tombstoned/forgotten rows are not copied again.
    expect(migrateDirectInstallationMemory(dm, to, { installationId }).copied).toBe(0);
    expect(to.memory().get(active.candidateId)!.status).toBe("forgotten");
    expect(to.memory().list().filter(e => e.status === "active")).toHaveLength(0);
  });

  test("a forget that could not reach the source is replayed by the next migration", () => {
    const { dm, to, active, installationId } = setup();
    migrateDirectInstallationMemory(dm, to, { installationId });
    const plain = new PersonalMemoryManager(tmp());
    managers.push(plain);
    // Forget with no propagator registered for this store id (simulates an unreachable source), then replay.
    const { MemoryLifecycleService } = require("../src/knowledge/memory-lifecycle.ts") as typeof import("../src/knowledge/memory-lifecycle.ts");
    const hook = MemoryLifecycleService.forgetPropagators.get(to.identity().installationId)!;
    MemoryLifecycleService.forgetPropagators.delete(to.identity().installationId);
    to.memory().forget(active.candidateId, operator);
    MemoryLifecycleService.forgetPropagators.set(to.identity().installationId, hook);
    expect(dm.memory().isForgotten(active.candidateId)).toBe(false);
    migrateDirectInstallationMemory(dm, to, { installationId });
    expect(dm.memory().isForgotten(active.candidateId)).toBe(true);
  });
});

describe("rendering label", () => {
  test("personal guard line is labelled, group text unchanged", () => {
    const store = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    handleMemoryCommand(store, { ...owner, text: "记住：我喜欢简短回复" });
    const entries = store.memory().list();
    const personal = renderMemorySections({ profile: entries, retrieval: entries, settings: {}, scope: "personal" }).join("\n");
    expect(personal).toContain("个人记忆（仅对你本人可见）");
    expect(personal).not.toContain("群档案");
    expect(personal).not.toContain("群记忆");
    const group = renderMemorySections({ profile: entries, retrieval: entries, settings: {} }).join("\n");
    expect(group).toContain("以下是本群确认过的群档案。");
    expect(group).toContain("群记忆");
    expect(group).not.toContain("个人记忆");
  });
});

describe("M3: sourceExclusions and learningSnapshot alsoExclude", () => {
  test("maps forgotten sources to inbox and run ids, and filters another store's copies", () => {
    const personal = manager().open({ accountId: "acct-1", agentId: "agent-1" });
    const copy = dmStore();
    const base = { messageType: "text", actorId: "u", actorDisplayName: "u", actorKind: "human" as const, occurredAt: NOW, recordedAt: NOW, expectsReply: true };
    personal.retainInboundMessage({ ...base, inboxId: "inbox-1", text: "我在做杭州的项目" });
    copy.retainInboundMessage({ ...base, inboxId: "inbox-1", text: "我在做杭州的项目" });
    copy.retainInboundMessage({ ...base, inboxId: "inbox-2", text: "另一个问题", occurredAt: NOW + 10, recordedAt: NOW + 10 });
    copy.retainAssistantMessage({ runtimeRunId: "control:inbox-1", actorId: "a", actorDisplayName: "a", text: "已记下", recordedAt: NOW + 1, messageType: "control", sourceForgetEpoch: 0 });
    expect(personal.memory().sourceExclusions().inboxIds.size).toBe(0);
    const sourceId = personal.memory().learningSnapshot().messages[0]!.messageId;
    const entry = new DynamicKnowledgeService(personal).observeExtracted({
      kind: "solution", sourceMessageIds: [sourceId], createdAt: NOW, sourceForgetEpoch: 0,
      sourceRuntimeRunId: "r1", title: "项目", content: "我住在杭州，在做记忆项目",
    });
    personal.memory().forget(entry!.candidateId, { actorId: null, role: "operator", via: "cli" } as MemoryActor);
    const exclusions = personal.memory().sourceExclusions();
    expect(exclusions.epoch).toBe(personal.memory().forgetEpoch());
    expect([...exclusions.inboxIds]).toEqual(["inbox-1"]);
    expect(exclusions.runtimeRunIds.has("control:inbox-1")).toBe(true);
    // Without alsoExclude the copy is untouched; with it the request and its receipt go, the other turn stays.
    expect(copy.memory().learningSnapshot().messages).toHaveLength(3);
    const filtered = copy.memory().learningSnapshot({ alsoExclude: exclusions });
    expect(filtered.messages.map(m => m.text)).toEqual(["另一个问题"]);
    expect(filtered.excludedCount).toBe(2);
  });
});

describe("migration across two databases (M4 follow-up): seal first, journaled, repaired", () => {
  const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };
  function open() {
    const cfg = { workspacesDir: tmp(), workspaceId: crypto.randomUUID(), installationId: crypto.randomUUID() };
    const dm = WorkspaceStore.open(cfg);
    stores.push(dm);
    const created = dm.memory().create({ origin: "operator", sourceRuntimeRunId: "r", title: "旧内容", content: "迁移不能复活的内容", learning: null,
      activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: NOW });
    if (created.outcome !== "created") throw new Error(created.outcome);
    const m = new PersonalMemoryManager(tmp(), { openInstallation: id => (id === cfg.installationId ? dm : null) });
    managers.push(m);
    return { cfg, dm, m, to: m.open({ accountId: "acct-1", agentId: "agent-1" }), id: created.entry.candidateId };
  }

  test("crash after the source seal: the repair finishes the import, a later personal forget reaches the source", () => {
    const w = open();
    expect(() => migrateDirectInstallationMemory(w.dm, w.to, { installationId: w.cfg.installationId, hooks: { afterSeal: () => { throw new Error("crash"); } } })).toThrow("crash");
    expect(w.dm.memory().get(w.id)!.status).toBe("retired");
    expect(w.to.memory().get(w.id)).toBeNull();
    expect(repairDirectInstallationMemory(w.dm, w.to, { installationId: w.cfg.installationId })).toEqual({ copied: 1, skipped: 0 });
    expect(w.to.memory().get(w.id)).toMatchObject({ status: "active", content: "迁移不能复活的内容" });
    expect(personalMemoryMarker(w.to)!.migrations).toMatchObject([{ installationId: w.cfg.installationId, state: "imported" }]);
    // Idempotent and quiet when nothing is pending.
    expect(repairDirectInstallationMemory(w.dm, w.to, { installationId: w.cfg.installationId })).toEqual({ copied: 0, skipped: 0 });
    w.to.memory().forget(w.id, operator);
    expect(w.dm.memory().isForgotten(w.id)).toBe(true);
  });

  test("crash after the target import commits, before the marker says imported: a personal forget still reaches the source (rollback shows nothing)", () => {
    const w = open();
    expect(() => migrateDirectInstallationMemory(w.dm, w.to, { installationId: w.cfg.installationId, hooks: { afterImport: () => { throw new Error("crash"); } } })).toThrow("crash");
    expect(w.to.memory().get(w.id)!.status).toBe("active");
    w.to.memory().forget(w.id, operator);
    expect(w.dm.memory().isForgotten(w.id)).toBe(true);
    expect(w.dm.memory().list().filter(entry => entry.status === "active")).toHaveLength(0);
    // Even when the propagation hook was lost (a different process), the replay on the next open forgets the source.
    const w2 = open();
    expect(() => migrateDirectInstallationMemory(w2.dm, w2.to, { installationId: w2.cfg.installationId, hooks: { afterImport: () => { throw new Error("crash"); } } })).toThrow("crash");
    MemoryLifecycleService.forgetPropagators.delete(w2.to.identity().installationId);
    w2.to.memory().forget(w2.id, operator);
    expect(w2.dm.memory().isForgotten(w2.id)).toBe(false);
    repairDirectInstallationMemory(w2.dm, w2.to, { installationId: w2.cfg.installationId });
    expect(w2.dm.memory().isForgotten(w2.id)).toBe(true);
  });

  test("a forget in another process between the seal and the import never leaves source=forgotten / target=active", () => {
    const w = open();
    const { cfg, id } = w;
    migrateDirectInstallationMemory(w.dm, w.to, { installationId: cfg.installationId, hooks: { afterSeal: () => {
      const code = `import {WorkspaceStore} from ${JSON.stringify(join(import.meta.dir, "../src/workspaces/workspace-store.ts"))};`
        + `const s=WorkspaceStore.open(${JSON.stringify(cfg)});s.memory().forget(${JSON.stringify(id)},${JSON.stringify(operator)});s.close();`;
      const result = Bun.spawnSync(["bun", "-e", code]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    } } });
    expect(w.dm.memory().get(id)!.status).toBe("forgotten");
    expect(w.to.memory().listVisible(NOW + 5, ["active"])).toHaveLength(0);
    expect(w.to.memory().get(id)?.status ?? "forgotten").toBe("forgotten");
    expect(w.to.memory().get(id)?.content ?? "").toBe("");
  });

  test("a forget of the sealed source row (installation store) reaches the imported target", () => {
    const w = open();
    migrateDirectInstallationMemory(w.dm, w.to, { installationId: w.cfg.installationId });
    w.dm.memory().forget(w.id, operator);
    expect(w.to.memory().get(w.id)!.status).toBe("forgotten");
    // Without the live hook, the repair replays it.
    const w2 = open();
    migrateDirectInstallationMemory(w2.dm, w2.to, { installationId: w2.cfg.installationId });
    MemoryLifecycleService.sourceForgetPropagators.delete(w2.cfg.installationId);
    w2.dm.memory().forget(w2.id, operator);
    expect(w2.to.memory().get(w2.id)!.status).toBe("active");
    repairDirectInstallationMemory(w2.dm, w2.to, { installationId: w2.cfg.installationId });
    expect(w2.to.memory().get(w2.id)!.status).toBe("forgotten");
  });
});
