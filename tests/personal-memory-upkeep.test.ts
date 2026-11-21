// Personal-mode memory upkeep (`voxloom up`): the nightly Dream and the hourly hygiene of the personal stores, hosted by the Console.
// REAL: startAdminConsole, Registry (root + tenant), PersonalMemoryManager, DreamScheduler/DreamService, the lifecycle. FAKE: the Dream model
// runtime (a stub through the upkeep's runtime seam) and the clock (injected `now`, short polls).
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { startAdminConsole, type AdminConsoleHost } from "../src/admin/console-server.ts";
import { personalMemoryDir, resolvePaths } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { runUp } from "../src/personal/up.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { citeAllHandles } from "./helpers/dream-handles.ts";

const DAY = 86_400_000;
const NOW = new Date(2026, 8, 1, 23, 30).getTime();
const MORNING = new Date(2026, 8, 1, 8, 0).getTime();
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const until = async (check: () => boolean, ms = 8_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await Bun.sleep(10); } throw new Error("timeout"); };

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-upkeep-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const session = await registry.accounts().register({ username: "upkeep-owner", password: "Upkeep-owner-pass-123" });
  const accountId = session.user.userId;
  registry.close();
  const tenant = prepareAccountTenant(paths, accountId).paths;
  const tenantRegistry = Registry.open(tenant.registryDb);
  const agent = tenantRegistry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  tenantRegistry.close();
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  const store = manager.open({ accountId, agentId: agent.agentId });
  store.retainInboundMessage({ inboxId: "in-1", messageType: "text", actorId: accountId, actorDisplayName: "owner", text: "我们的发布流程是先灰度后全量", occurredAt: MORNING, recordedAt: MORNING, actorKind: "human" });
  const service = new DynamicKnowledgeService(store);
  const stale = service.proposeExtracted({ sourceForgetEpoch: 0, sourceRuntimeRunId: "obs:stale", kind: "decision", title: "过期的待确认", content: "过期的待确认约定 B。", sourceMessageIds: [], createdAt: NOW - 40 * DAY });
  const fresh = service.proposeExtracted({ sourceForgetEpoch: 0, sourceRuntimeRunId: "obs:fresh", kind: "decision", title: "新的待确认", content: "新的待确认约定 C。", sourceMessageIds: [], createdAt: NOW });
  const calls: GenericRunInput[] = [];
  const runtime = {
    async run(input: GenericRunInput) {
      calls.push(input);
      return { correlationId: input.correlationId, runtimeSessionId: `s:${input.sessionScopeId}`, runtimeRunId: `run:${input.correlationId}`, status: "completed" as const,
        resultText: citeAllHandles(JSON.stringify({ summary: "完成。", entries: [] }), input.message), errorText: "" };
    },
  };
  const start = async (options: Parameters<typeof startAdminConsole>[0]["memoryUpkeep"] | "off", extra: { runtime?: typeof runtime } = {}): Promise<AdminConsoleHost> => {
    const host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0,
      ...(options === "off" ? {} : { memoryUpkeep: options === true ? true : { pollMs: 23, maintenanceMs: 57, now: () => NOW, runtime: extra.runtime ?? runtime, ...(options ?? {}) } }) });
    cleanups.push(() => host.stop());
    return host;
  };
  return { paths, accountId, agent, manager, store, stale, fresh, calls, runtime, start };
}

test("with the option, hygiene sweeps an expired personal entry and a due Dream runs through the stubbed runtime; the fresh entry survives", async () => {
  const w = await world();
  expect(w.store.memory().get(w.stale.candidateId)!.status).toBe("pending");
  const host = await w.start({});
  expect(host.memoryUpkeepActive()).toBe(true);
  await until(() => w.store.memory().get(w.stale.candidateId)!.status === "forgotten");
  expect(w.store.memory().get(w.fresh.candidateId)!.status).toBe("pending");
  await until(() => w.store.listDreamJournal().length === 1);
  expect(w.store.listDreamJournal()[0]).toMatchObject({ dreamDay: "2026-09-01", status: "completed" });
  expect(w.calls.length).toBeGreaterThanOrEqual(1);
  // The same night is not dreamed twice, however many polls pass.
  const calls = w.calls.length;
  await Bun.sleep(200);
  expect(w.calls).toHaveLength(calls);
  expect(w.store.listDreamJournal()).toHaveLength(1);
});

test("without the option nothing is hosted: no upkeep, no Dream, no hygiene", async () => {
  const w = await world();
  const host = await w.start("off");
  expect(host.memoryUpkeepActive()).toBe(false);
  await Bun.sleep(250);
  expect(w.calls).toHaveLength(0);
  expect(w.store.listDreamJournal()).toHaveLength(0);
  expect(w.store.memory().get(w.stale.candidateId)!.status).toBe("pending");
});

test("feature personal-memory off: the option hosts nothing", async () => {
  await withFeatures([], async () => {
    const w = await world();
    const host = await w.start({});
    expect(host.memoryUpkeepActive()).toBe(false);
    await Bun.sleep(150);
    expect(w.calls).toHaveLength(0);
  });
});

test("the Runtime is not started at boot: only when a Dream is due (default runtime port)", async () => {
  const start = spyOn(RuntimeHost, "start");
  cleanups.push(() => start.mockRestore());
  const w = await world();
  // Nothing is due: the store has no message in range and the clock is before the Dream time of day.
  const quiet = new Date(2026, 8, 1, 1, 0).getTime();
  const host = await startAdminConsole({ paths: w.paths, hostname: "127.0.0.1", port: 0, memoryUpkeep: { pollMs: 23, maintenanceMs: 57, now: () => quiet } });
  cleanups.push(() => host.stop());
  expect(host.memoryUpkeepActive()).toBe(true);
  await Bun.sleep(250);
  expect(start).not.toHaveBeenCalled();
});

test("a failing Dream never crashes the host: the failure is journaled once and the host keeps serving", async () => {
  const w = await world();
  const host = await w.start({}, { runtime: { run: async () => { throw new Error("model down"); } } as never });
  await until(() => w.store.listDreamJournal().length === 1);
  expect(w.store.listDreamJournal()[0]).toMatchObject({ status: "failed" });
  expect((await fetch(`${host.origin}/api/agent/v1/meta`)).status).toBe(200);
  await Bun.sleep(150);
  expect(w.store.listDreamJournal()).toHaveLength(1);
});

test("stop() clears every timer the upkeep created (all unref'd) and a second start works", async () => {
  const w = await world();
  const created: Array<{ ms: number; handle: { hasRef?: () => boolean } }> = [];
  const cleared = new Set<unknown>();
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => { const handle = (realSet as (...args: unknown[]) => unknown)(fn, ms, ...rest) as { hasRef?: () => boolean }; created.push({ ms: ms ?? 0, handle }); return handle; }) as never;
  globalThis.clearInterval = ((handle: unknown) => { cleared.add(handle); return (realClear as (h: unknown) => void)(handle as never); }) as never;
  try {
    const first = await w.start({});
    const ours = created.filter(item => item.ms === 23 || item.ms === 57);
    expect(ours).toHaveLength(2);
    for (const item of ours) expect(item.handle.hasRef?.()).toBe(false);
    await first.stop();
    for (const item of ours) expect(cleared.has(item.handle)).toBe(true);
    expect(first.memoryUpkeepActive()).toBe(true); // a stopped host still reports what it was; the timers are what matter
    const before = w.calls.length;
    await Bun.sleep(150);
    expect(w.calls.length).toBe(before);
    // A second host on the same data directory starts its own upkeep and stops cleanly too.
    const second = await w.start({});
    expect(created.filter(item => item.ms === 23 || item.ms === 57)).toHaveLength(4);
    await second.stop();
    for (const item of created.filter(entry => entry.ms === 23 || entry.ms === 57)) expect(cleared.has(item.handle)).toBe(true);
  } finally { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; }
});

test("voxloom up asks for the upkeep; the plain console command does not", async () => {
  const up = await Bun.file(join(import.meta.dir, "../src/personal/up.ts")).text();
  expect(up).toMatch(/startAdminConsole\(\{[^}]*memoryUpkeep: true/su);
  for (const file of ["../src/main.ts", "../src/cli.ts", "../src/app.ts"]) {
    const text = await Bun.file(join(import.meta.dir, file)).text().catch(() => "");
    expect(text).not.toContain("memoryUpkeep");
  }
  expect(typeof runUp).toBe("function");
});
