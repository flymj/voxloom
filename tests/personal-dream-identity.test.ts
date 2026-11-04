// M5: a personal Dream runs under the store's account x agent identity, and only while the DM installation still belongs to that account.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DEFAULT_PERSONAL_DREAM_TIME, DREAM_MAX_CHUNKS_PER_DAY, DreamService } from "../src/dream/dream-service.ts";
import { migrateDirectInstallationMemory, personalMemoryIdentity, PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { citeAllHandles } from "./helpers/dream-handles.ts";

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => {
  for (const m of managers.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute, 0, 0).getTime();

function world() {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "pm-dream-"));
  dirs.push(root);
  const installation = f.bind("d1", "Agent", "协助。", { conversationKind: "direct", dreamTime: "22:00" });
  const manager = new PersonalMemoryManager(join(root, "personal"));
  managers.push(manager);
  const source = f.workspaceManager.open(installation);
  const stores = new Map<string, ReturnType<PersonalMemoryManager["open"]>>();
  for (const accountId of ["acct-a", "acct-b"]) {
    const store = manager.open({ accountId, agentId: installation.agentId });
    migrateDirectInstallationMemory(source, store, { installationId: installation.installationId });
    stores.set(accountId, store);
  }
  const calls: GenericRunInput[] = [];
  const runtime = {
    async run(input: GenericRunInput) {
      calls.push(input);
      return { correlationId: input.correlationId, runtimeSessionId: `s:${input.sessionScopeId}`, runtimeRunId: `run:${input.correlationId}`, status: "completed" as const,
        resultText: citeAllHandles(JSON.stringify({ summary: "完成。", entries: [] }), input.message), errorText: "" };
    },
  };
  let now = at(1, 0);
  let owner: string | null = "acct-a";
  const skipped: Array<{ accountId: string; reason: string }> = [];
  const scheduler = () => new DreamScheduler({
    registry: f.registry, workspaces: f.workspaceManager, now: () => now, personalMemory: manager, installations: false,
    service: new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => now }),
    resolveInstallationOwner: () => owner,
    onPersonalSkipped: info => skipped.push({ accountId: info.accountId, reason: info.reason }),
  });
  const say = (accountId: string, id: string, recordedAt: number) => stores.get(accountId)!.retainInboundMessage({
    inboxId: `in-${accountId}-${id}`, messageType: "text", actorId: "u1", actorDisplayName: "小明", text: `生产端口是 ${id}`, occurredAt: recordedAt, recordedAt, actorKind: "human" });
  return { f, installation, calls, skipped, scheduler, say, setNow: (v: number) => { now = v; }, setOwner: (v: string | null) => { owner = v; } };
}

test("two accounts on the same DM installation dream under different scopes and workspaces; the stale owner is skipped", async () => {
  const w = world();
  w.say("acct-a", "1", at(1, 8));
  w.say("acct-b", "2", at(1, 8, 1));
  w.setNow(at(1, 22, 5));
  const scheduler = w.scheduler();

  w.setOwner("acct-a");
  await scheduler.tick();
  expect(w.calls).toHaveLength(1);
  expect(w.skipped).toEqual([{ accountId: "acct-b", reason: "owner_changed" }]);

  w.setOwner("acct-b");
  await scheduler.tick();
  expect(w.calls).toHaveLength(2);
  const [a, b] = w.calls as [GenericRunInput, GenericRunInput];
  const idA = personalMemoryIdentity("acct-a", w.installation.agentId);
  const idB = personalMemoryIdentity("acct-b", w.installation.agentId);
  expect(a.workspaceId).toBe(idA.workspaceId);
  expect(b.workspaceId).toBe(idB.workspaceId);
  expect(a.workspaceId).not.toBe(b.workspaceId);
  expect(a.sessionScopeId).toBe(`personal-memory:${idA.workspaceId}:dream:2026-09-01:fe0`);
  expect(b.sessionScopeId).toBe(`personal-memory:${idB.workspaceId}:dream:2026-09-01:fe0`);
  for (const call of w.calls) {
    expect(call.sessionScopeId).not.toContain(w.installation.installationId);
    expect(call.workspaceId).not.toBe(w.installation.workspaceId);
  }
});

test("an unresolved owner skips, and a restarted scheduler keeps the same identity the next day", async () => {
  const w = world();
  w.say("acct-a", "1", at(1, 8));
  w.setNow(at(1, 22, 5));
  w.setOwner(null);
  await w.scheduler().tick();
  expect(w.calls).toHaveLength(0);
  expect(w.skipped.every(item => item.reason === "owner_unresolved")).toBe(true);

  w.setOwner("acct-a");
  await w.scheduler().tick();
  expect(w.calls).toHaveLength(1);
  const first = w.calls[0]!.sessionScopeId;

  w.say("acct-a", "3", at(2, 8));
  w.setNow(at(2, 22, 5));
  await w.scheduler().tick(); // a fresh scheduler and service: restart
  expect(w.calls).toHaveLength(2);
  expect(w.calls[1]!.sessionScopeId).toBe(first.replace("2026-09-01", "2026-09-02"));
});

// M3 (P0-6): a personal store is scheduled by store; a Workbench-only account has no DM installation at all.
function workbenchWorld(agentDreamTime: string | null) {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "pm-dream-wb-"));
  dirs.push(root);
  const installation = f.bind("wb1", "Agent", "协助。", { conversationKind: "direct", ...(agentDreamTime === null ? {} : { dreamTime: agentDreamTime }) });
  const agent = f.registry.resolveInstallationAgent(installation)!;
  const manager = new PersonalMemoryManager(join(root, "personal"));
  managers.push(manager);
  const store = manager.open({ accountId: "acct-w", agentId: agent.agentId });
  const calls: GenericRunInput[] = [];
  const runtime = {
    async run(input: GenericRunInput) {
      calls.push(input);
      return { correlationId: input.correlationId, runtimeSessionId: `s:${input.sessionScopeId}`, runtimeRunId: `run:${input.correlationId}`, status: "completed" as const,
        resultText: citeAllHandles(JSON.stringify({ summary: "完成。", entries: [] }), input.message), errorText: "" };
    },
  };
  let now = at(1, 0);
  let ownerAgent: typeof agent | null = agent;
  const scheduler = () => new DreamScheduler({
    registry: f.registry, workspaces: f.workspaceManager, now: () => now, personalMemory: manager, installations: false,
    service: new DreamService({ registry: f.registry, workspaces: f.workspaceManager, runtime, now: () => now }),
    resolveOwnerAgent: key => key.accountId === "acct-w" && ownerAgent !== null ? ownerAgent : null,
  });
  const say = (id: string, recordedAt: number, text = `生产端口是 ${id}`) => store.retainInboundMessage({
    inboxId: `in-${id}`, messageType: "text", actorId: "u1", actorDisplayName: "小明", text, occurredAt: recordedAt, recordedAt, actorKind: "human" });
  return { f, store, calls, scheduler, say, setNow: (v: number) => { now = v; }, setOwnerAgent: (v: typeof agent | null) => { ownerAgent = v; } };
}

test("a Workbench-only personal store dreams at the default time without any installation", async () => {
  const w = workbenchWorld(null);
  expect(DEFAULT_PERSONAL_DREAM_TIME).toBe("03:30");
  w.say("1", at(1, 8));
  const scheduler = w.scheduler();
  w.setNow(at(2, 3, 0));
  await scheduler.tick();
  expect(w.calls).toHaveLength(0);
  w.setNow(at(2, 3, 31));
  await scheduler.tick();
  expect(w.calls).toHaveLength(1);
  expect(w.calls[0]!.sessionScopeId).toContain("personal-memory:");
  expect(w.store.getDreamJournal("2026-09-02")?.status).toBe("completed");
  await scheduler.tick();
  expect(w.calls).toHaveLength(1);
});

test("a configured dream time wins over the default", async () => {
  const w = workbenchWorld("22:00");
  w.say("1", at(1, 8));
  const scheduler = w.scheduler();
  w.setNow(at(1, 3, 40));
  await scheduler.tick();
  expect(w.calls).toHaveLength(0);
  w.setNow(at(1, 22, 5));
  await scheduler.tick();
  expect(w.calls).toHaveLength(1);
});

test("a Workbench-only store whose owner or Agent is gone does not dream", async () => {
  const w = workbenchWorld(null);
  w.say("1", at(1, 8));
  w.setOwnerAgent(null);
  w.setNow(at(2, 4, 0));
  await w.scheduler().tick();
  expect(w.calls).toHaveLength(0);
  expect(w.store.getDreamState().lastDreamDay).toBe("");
});

test("the daily chunk cap leaves the remaining chunks for the next day", async () => {
  const w = workbenchWorld(null);
  const text = "详".repeat(1_900);
  for (let i = 0; i < 110; i += 1) w.say(String(i), at(1, 8) + i, text);
  const scheduler = w.scheduler();
  w.setNow(at(2, 4, 0));
  await scheduler.tick();
  expect(w.calls).toHaveLength(DREAM_MAX_CHUNKS_PER_DAY);
  const first = w.store.getDreamJournal("2026-09-02")!;
  expect(first.chunkCount).toBe(DREAM_MAX_CHUNKS_PER_DAY);
  expect(first.status).toBe("partial");
  expect(first.errorText).toContain("daily chunk cap");
  await scheduler.tick();
  expect(w.calls).toHaveLength(DREAM_MAX_CHUNKS_PER_DAY);

  w.setNow(at(3, 4, 0));
  await scheduler.tick();
  expect(w.calls.length).toBeGreaterThan(DREAM_MAX_CHUNKS_PER_DAY);
  expect(w.calls.length).toBeLessThanOrEqual(DREAM_MAX_CHUNKS_PER_DAY * 2);
  expect(w.store.getDreamJournal("2026-09-03")!.status).toMatch(/completed|partial/u);
});
