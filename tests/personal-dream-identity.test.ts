// M5: a personal Dream runs under the store's account x agent identity, and only while the DM installation still belongs to that account.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DreamScheduler } from "../src/dream/dream-scheduler.ts";
import { DreamService } from "../src/dream/dream-service.ts";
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
