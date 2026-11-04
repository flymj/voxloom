// M3 (P0-4, P0-7): personal-store hygiene, type-based expiry and the exact-duplicate lookup.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { maintainPersonalStores } from "../src/app.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { PERSONAL_MAX_ACTIVE, PERSONAL_OBSERVATION_TTL_MS, UNCONFIRMED_TTL_MS } from "../src/knowledge/memory-lifecycle.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { withFeatures } from "../src/config/features.ts";
import { OutcomeMemory } from "../src/knowledge/outcome-memory.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const DAY = 24 * 60 * 60 * 1_000;
const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function world() {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "pm-hygiene-"));
  dirs.push(root);
  const manager = new PersonalMemoryManager(join(root, "personal"));
  managers.push(manager);
  const store = manager.open({ accountId: "acct-a", agentId: "agent-1" });
  const service = new DynamicKnowledgeService(store);
  let n = 0;
  const observe = (content: string, createdAt: number) => service.ingestDistilled({
    sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "direct", sourceForgetEpoch: 0,
    sourceRuntimeRunId: `dream:${n++}`, title: content.slice(0, 20), content, createdAt });
  const pending = (content: string, createdAt: number) => service.proposeExtracted({
    sourceForgetEpoch: 0, sourceRuntimeRunId: `obs:${n++}`, kind: "decision", title: content.slice(0, 20), content, sourceMessageIds: [], createdAt });
  return { f, manager, store, service, observe, pending };
}

test("a personal observation expires after 90 days, a pending row after 30, a group observation keeps 30", () => {
  const w = world();
  const t0 = 1_000_000;
  const obs = w.observe("个人偏好是 A 方案。", t0)!;
  const pend = w.pending("待确认的约定 B。", t0);
  expect(w.store.memory().get(obs.candidateId)!.expiresAt).toBe(t0 + PERSONAL_OBSERVATION_TTL_MS);
  expect(w.store.memory().get(pend.candidateId)!.expiresAt).toBe(t0 + UNCONFIRMED_TTL_MS);

  const installation = w.f.bind("g9", "Agent", "协助。");
  const groupStore = w.f.workspaceManager.open(installation);
  const group = new DynamicKnowledgeService(groupStore).ingestDistilled({
    sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0,
    sourceRuntimeRunId: "dream:g", title: "群约定", content: "群里的约定 C。", createdAt: t0 })!;
  expect(groupStore.memory().get(group.candidateId)!.expiresAt).toBe(t0 + UNCONFIRMED_TTL_MS);

  const swept = w.store.memory().expireUnconfirmed(t0 + 31 * DAY);
  expect(swept.expired).toBe(1);
  expect(w.store.memory().get(pend.candidateId)!.status).toBe("forgotten");
  expect(w.store.memory().get(obs.candidateId)!.status).toBe("active");
  expect(w.store.memory().expireUnconfirmed(t0 + 91 * DAY).expired).toBe(1);
  expect(w.store.memory().get(obs.candidateId)!.status).toBe("forgotten");
});

test("renewObservations extends a used observation, never shortens it, and ignores pending rows and group stores", () => {
  const w = world();
  const t0 = 1_000_000;
  const obs = w.observe("个人偏好是 A 方案。", t0)!;
  const pend = w.pending("待确认的约定 B。", t0);
  const later = t0 + 60 * DAY;
  expect(w.store.memory().renewObservations([obs.candidateId, pend.candidateId, "missing"], later)).toBe(1);
  expect(w.store.memory().get(obs.candidateId)!.expiresAt).toBe(later + PERSONAL_OBSERVATION_TTL_MS);
  expect(w.store.memory().get(pend.candidateId)!.expiresAt).toBe(t0 + UNCONFIRMED_TTL_MS);
  // Survives the original 90-day horizon, expires on the renewed one.
  expect(w.store.memory().expireUnconfirmed(t0 + 100 * DAY).expired).toBe(1);
  expect(w.store.memory().get(obs.candidateId)!.status).toBe("active");
  expect(w.store.memory().renewObservations([obs.candidateId], t0 + 10 * DAY)).toBe(0);

  const installation = w.f.bind("g9", "Agent", "协助。");
  const groupStore = w.f.workspaceManager.open(installation);
  const group = new DynamicKnowledgeService(groupStore).ingestDistilled({
    sourceMessageIds: [], kind: "solution", source: "dream_fact", installationKind: "group", sourceForgetEpoch: 0,
    sourceRuntimeRunId: "dream:g", title: "群约定", content: "群里的约定 C。", createdAt: t0 })!;
  expect(groupStore.memory().renewObservations([group.candidateId], later)).toBe(0);
});

test("enforceCaps retires the oldest observations only, with audit rows", () => {
  const w = world();
  const ids = [1, 2, 3, 4, 5].map(i => w.observe(`第 ${i} 条独立观察内容。`, 1_000 + i)!.candidateId);
  const confirmed = w.pending("必须保留的确认条目。", 10);
  w.service.confirm(confirmed.candidateId, confirmed.revision, 20);
  expect(w.store.memory().enforceCaps({ maxActive: 10 }).retired).toBe(0);
  expect(w.store.memory().enforceCaps({ maxActive: 4 }).retired).toBe(2);
  const status = (id: string) => w.store.memory().get(id)!.status;
  expect([status(ids[0]!), status(ids[1]!), status(ids[2]!)]).toEqual(["retired", "retired", "active"]);
  expect(status(confirmed.candidateId)).toBe("active");
  expect(w.store.memory().audits().filter(a => a.reason === "cap_enforced")).toHaveLength(2);
  expect(w.store.memory().enforceCaps({ maxActive: 0 }).retired).toBe(3);
  expect(status(confirmed.candidateId)).toBe("active");
  expect(PERSONAL_MAX_ACTIVE).toBe(2_000);
});

test("the exact-duplicate lookup keeps its normalized semantics, including rows without a digest and after an edit", () => {
  const w = world();
  const first = w.observe("发布端口是 ABC。", 1)!;
  expect(w.observe("  发布端口是 ＡＢＣ。 ", 2)).toBeNull();
  expect(w.observe("发布 端口 是 ABC。", 3)).not.toBeNull();
  const edited = w.pending("待编辑内容 X。", 4);
  w.store.memory().editPending(edited.candidateId, edited.revision, "标题", "编辑后的内容 Y。", { actorId: "u", role: "operator", via: "cli" }, 5);
  expect(w.observe("编辑后的内容 y。", 6)).toBeNull();
  expect(w.observe("待编辑内容 X。", 7)).not.toBeNull();
  expect(first.candidateId).toBeTruthy();
});

test("personal maintenance covers every store, sweeps outcomes, caps and purges expired entries", () => {
  const w = world();
  const t0 = Date.now();
  const pend = w.pending("待确认的约定 B。", t0 - 40 * DAY);
  const obs = w.observe("个人偏好是 A 方案。", t0 - DAY)!;
  const other = w.manager.open({ accountId: "acct-b", agentId: "agent-9" });
  const otherPending = new DynamicKnowledgeService(other).proposeExtracted({
    sourceForgetEpoch: 0, sourceRuntimeRunId: "obs:other", kind: "decision", title: "别人", content: "别的账号的待确认。", sourceMessageIds: [], createdAt: t0 - 40 * DAY });
  const sweep = spyOn(OutcomeMemory.prototype, "sweep");
  withFeatures(["personal-memory"], () => maintainPersonalStores(w.f.registry, w.manager, t0));
  expect(sweep).toHaveBeenCalledTimes(2);
  sweep.mockRestore();
  expect(w.store.memory().get(pend.candidateId)!.status).toBe("forgotten");
  expect(w.store.memory().get(obs.candidateId)!.status).toBe("active");
  expect(other.memory().get(otherPending.candidateId)!.status).toBe("forgotten");
});
