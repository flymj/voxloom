import { installAccountTestPlugin, removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { setLogWriterForTest } from "../src/observability/logger.ts";
import { agentRun } from "@aerie/agent-core";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore, openScheduleDeliveryStore } from "../src/accounts/personal-tools/control-store.ts";
import { getPersonalIsolationCapabilities, type PreparedPersonalIsolation } from "../src/accounts/personal-tools/isolation.ts";
import { PersonalProcessHost, type PersonalProcessRunInput, type PersonalProcessSnapshot, type PersonalProcessSupervisor } from "../src/accounts/personal-tools/process-host.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const RUN = "synthetic-auth-session";
const ID = "proc_synthetic_1234567890";
const stores: PersonalControlStore[] = [];
const roots: string[] = [];
const runtimes: agentRun.ProcessControlService[] = [];
const restorers: Array<() => void> = [];
// This fixture permits ONLY our known, local, credential-free Bun programs.
// It is NOT a parent-death guardian, reverse sandbox proof or production readiness.
const assertSyntheticFixtureReady = () => {};
function open(root: string, enabled = () => true) {
  const store = PersonalControlStore.open(root, { isUserEnabled: enabled });
  stores.push(store); return store;
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-process-host-")));
  roots.push(root);
  let enabled = true;
  const store = open(root, () => enabled);
  installAccountTestPlugin(store, USER, "dws");
  const claim = store.claimProvider(USER, "dws", "auth");
  const { generation } = store.beginCandidate(claim, RUN);
  const intent = store.armCandidate(claim, RUN, generation);
  const controller = new AbortController();
  return { root, store, claim, generation, intent, controller, disable: () => { enabled = false; } };
}
type Fixture = ReturnType<typeof fixture>;
function sql<T>(f: Fixture, fn: (db: Database) => T): T {
  const db = new Database(join(f.root, "control/personal-tools.sqlite"));
  try { return fn(db); } finally { db.close(); }
}
function phase(f: Fixture, user = USER, provider: "a1" | "dws" = "dws") {
  return sql(f, (db) => db.query(`SELECT i.phase,i.closed_at,i.supervisor_handle FROM personal_process_intents i
    JOIN personal_provider_claims c ON c.ticket=i.ticket WHERE c.user_id=? AND c.provider=?`).get(user, provider)) as {
    phase: string; closed_at: number | null; supervisor_handle: string | null;
  };
}
function independentClaim(f: Fixture, kind: "user" | "provider") {
  const user = kind === "user" ? OTHER_USER : USER;
  const provider: "a1" | "dws" = kind === "user" ? "dws" : "a1";
  const runId = `${RUN}-${kind}`;
  installAccountTestPlugin(f.store,user,provider);
  const claim = f.store.claimProvider(user, provider, "auth");
  const { generation } = f.store.beginCandidate(claim, runId);
  const intent = f.store.armCandidate(claim, runId, generation);
  return { user, provider, runId, claim, generation, intent, controller: new AbortController() };
}
function prepared(f: Fixture, source = 'process.stdout.write("synthetic-ok");', environment: Record<string, string> = {}): PreparedPersonalIsolation {
  // No sandbox assertion: test-only program, temporary synthetic DB/files, no credentials/network.
  return { command: [process.execPath, "-e", source], cwd: f.root, environment };
}
function input(f: Fixture, overrides: Partial<PersonalProcessRunInput> = {}): PersonalProcessRunInput {
  return { intent: f.intent, runId: RUN, prepared: prepared(f), deadlineAt: Date.now() + 5_000, signal: f.controller.signal, ...overrides };
}
function runtimePort() {
  const runtime = new agentRun.ProcessControlService(); runtimes.push(runtime);
  const events: string[] = [];
  let starts = 0;
  const port: PersonalProcessSupervisor = {
    start(options) { starts++; events.push("start"); return runtime.start(options); },
    wait(id, options) {
      events.push("wait-installed");
      return runtime.wait(id, options).then((snapshot) => { events.push("wait-confirmed"); return snapshot; });
    },
    terminate(id, runId) { events.push("terminate"); return runtime.terminate(id, runId); },
  };
  return { runtime, port, events, starts: () => starts };
}
function terminal(overrides: Partial<PersonalProcessSnapshot> = {}): PersonalProcessSnapshot {
  return { process_id: ID, run_id: RUN, status: "completed", returncode: 0, stdout: "private-fixture-output", stderr: "",
    started_at: 1, finished_at: 2, timed_out: false, truncated: false, ...overrides };
}
function controlledSupervisor() {
  let resolve!: (snapshot: PersonalProcessSnapshot) => void;
  let reject!: (error: unknown) => void;
  const waiting = new Promise<PersonalProcessSnapshot>((yes, no) => { resolve = yes; reject = no; });
  let predicate: () => boolean = () => false;
  let starts = 0; let waits = 0; let terminations = 0;
  let startedOptions: Parameters<PersonalProcessSupervisor["start"]>[0] | undefined;
  let waitImpl = () => waiting;
  const port: PersonalProcessSupervisor = {
    start(options) { starts++; startedOptions = options; return { process_id: ID }; },
    wait(_id, options) { waits++; predicate = options.isCancelled ?? (() => false); predicate(); return waitImpl(); },
    terminate() { terminations++; },
  };
  return { port, resolve, reject, poll: () => predicate(), starts: () => starts, waits: () => waits,
    terminations: () => terminations, options: () => startedOptions, nextWait: (fn: typeof waitImpl) => { waitImpl = fn; } };
}
async function until(check: () => boolean, timeoutMs = 3_000) {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= end) throw new Error("synthetic fixture did not become ready");
    await Bun.sleep(10);
  }
}
function trackAck(f: Fixture, events: string[], extra = () => {}) {
  const original = f.store.acknowledgeClaimClosed.bind(f.store);
  const spy = spyOn(f.store, "acknowledgeClaimClosed").mockImplementation((intent) => {
    extra(); events.push("ack"); original(intent);
  });
  restorers.push(() => spy.mockRestore()); return spy;
}
afterEach(async () => {
  // Cleanup belongs to Runtime even on an assertion failure; never kill a guessed PID.
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const restore of restorers.splice(0)) restore();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});

describe("parent-private personal ProcessHost", () => {
  test.skipIf(process.platform !== "darwin")("default supervised Runtime runs a synthetic program with a fresh environment, never a business receipt", async () => {
    const f = fixture();
    const sentinel = "VOXLOOM_PROCESS_HOST_SYNTHETIC_AMBIENT";
    const previous = process.env[sentinel]; process.env[sentinel] = "synthetic-not-a-credential";
    try {
      const host = new PersonalProcessHost({ store: f.store, assertReady: assertSyntheticFixtureReady });
      const result = await host.run(input(f, { deadlineAt: Date.now() + 12_000, prepared: prepared(f, `
        process.stdout.write(JSON.stringify({ keys: Object.keys(process.env).sort(), value: process.env.SYNTHETIC_ONLY, cwd: process.cwd() }));
        process.stderr.write("private-setup-data");
      `, { SYNTHETIC_ONLY: "present" }) }));
      expect(result).toMatchObject({ processStatus: "completed", returncode: 0, cleanup: "confirmed", authority: "valid", externalOutcome: "unverified", stderr: "private-setup-data", publicError: null });
      expect(JSON.parse(result.stdout)).toEqual({ keys: ["SYNTHETIC_ONLY"], value: "present", cwd: f.root });
      expect(phase(f).phase).toBe("closed");
      // Host acknowledges only this intent: caller still owns candidate publication/cancellation and release.
      expect(() => open(f.root).claimProvider(USER, "dws", "auth")).toThrow();
      f.store.cancelCandidate(f.claim, RUN, f.generation); f.store.releaseClaim(f.claim);
    } finally { if (previous === undefined) delete process.env[sentinel]; else process.env[sentinel] = previous; }
  });

  test.skipIf(process.platform !== "darwin")("default Runtime start receives trusted current Vox roles and the exact post-gate deadline", async () => {
    const f = fixture();
    const observed = spyOn(agentRun.ProcessControlService.prototype, "start");
    restorers.push(() => observed.mockRestore());
    const gate = f.store.startClaimedProcess.bind(f.store);
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    const delayedGate = spyOn(f.store, "startClaimedProcess").mockImplementation((intent, start, gateTime) => {
      pause(); return gate(intent, start, gateTime);
    });
    restorers.push(() => delayedGate.mockRestore());
    const deadlineAt = Date.now() + 12_000;
    const host = new PersonalProcessHost({ store: f.store, assertReady: () => { pause(); } });
    const result = await host.run(input(f, { deadlineAt }));
    expect(result.cleanup).toBe("confirmed");
    const options = observed.mock.calls[0]![0];
    expect(options.parent_supervision).toEqual({
      bootstrapInvocation: [realpathSync(process.execPath), realpathSync(join(import.meta.dir, "../src/main.ts")), "--runtime-process-bootstrap-v1"],
      guardianInvocation: [realpathSync(process.execPath), realpathSync(join(import.meta.dir, "../src/main.ts")), "--runtime-process-guardian-v1"],
      deadline_at_ms: deadlineAt, grace_ms: 300, startup_timeout_ms: 5000, single_process: true,
    });
    expect(options.environment_mode).toBe("replace");
    expect(options.timeout_sec).toBeLessThanOrEqual(11.96);
    expect(options.timeout_sec).toBeGreaterThan(0);
  }, 20_000);

  test("a runtime null supervisor is rejected before readiness or an unsupervised Runtime start", async () => {
    const f = fixture(); let readiness = 0;
    const observed = spyOn(agentRun.ProcessControlService.prototype, "start"); restorers.push(() => observed.mockRestore());
    const options = { store: f.store, supervisor: null, assertReady: () => { readiness++; } } as unknown as ConstructorParameters<typeof PersonalProcessHost>[0];
    const running = (async () => new PersonalProcessHost(options).run(input(f)))();
    await expect(running).rejects.toMatchObject({ code: "NOT_READY" });
    expect(readiness).toBe(0); expect(observed).not.toHaveBeenCalled();
    expect(phase(f)).toMatchObject({ phase: "armed", closed_at: null });
  });

  test("constructor captures the supervisor once so selection cannot change to an unsupervised Runtime", async () => {
    const f = fixture(); const s = controlledSupervisor(); let reads = 0;
    const observed = spyOn(agentRun.ProcessControlService.prototype, "start"); restorers.push(() => observed.mockRestore());
    const options = { store: f.store, assertReady: assertSyntheticFixtureReady,
      get supervisor() { reads++; return reads === 1 ? s.port : undefined; } } as unknown as ConstructorParameters<typeof PersonalProcessHost>[0];
    const host = new PersonalProcessHost(options);
    const running = host.run(input(f)); s.resolve(terminal());
    expect((await running).stdout).toBe("private-fixture-output");
    expect(reads).toBe(1); expect(observed).not.toHaveBeenCalled();
  });

  test("default Runtime refusal keeps the intent blocked with sanitized unknown cleanup and no fallback", async () => {
    const f = fixture(); const observed = spyOn(agentRun.ProcessControlService.prototype, "start");
    restorers.push(() => observed.mockRestore()); const ack = trackAck(f, []);
    const host = new PersonalProcessHost({ store: f.store, assertReady: assertSyntheticFixtureReady });
    const result = await host.run(input(f, { prepared: { command: [join(f.root, "PRIVATE-nonexistent-consumer")], cwd: f.root, environment: {} } }));
    expect(result).toMatchObject({ cleanup: "pending", processStatus: "unknown_outcome", stdout: "", stderr: "", publicError: "CLEANUP_PENDING" });
    expect(JSON.stringify(result)).not.toContain("PRIVATE"); expect(ack).not.toHaveBeenCalled();
    expect(phase(f)).toMatchObject({ phase: "cleanup_pending", closed_at: null });
    expect(observed).toHaveBeenCalledTimes(1); expect(() => f.store.releaseClaim(f.claim)).toThrow();
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending"); expect(observed).toHaveBeenCalledTimes(1);
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("a clock rollback before the start gate cannot extend the run lifetime", async () => {
    const f = fixture(); const s = controlledSupervisor(); let now = Date.now();
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, clock: () => now,
      assertReady: () => { now -= 1000; } });
    const request = input(f, { deadlineAt: now + 5000 });
    const running = host.run(request);
    s.resolve(terminal());
    await expect(running).rejects.toMatchObject({ code: "START_DENIED" });
    expect(s.starts()).toBe(0); expect(phase(f).closed_at).toBeNull();
  });

  test("installs wait under the gate but reads authority only after it; readiness is the last pre-gate call", async () => {
    const f = fixture(); const s = controlledSupervisor(); const events: string[] = [];
    const gate = f.store.startClaimedProcess.bind(f.store);
    const gateSpy = spyOn(f.store, "startClaimedProcess").mockImplementation((intent, start, now) => {
      events.push("gate");
      return gate(intent, () => { const id = start(); expect(s.waits()).toBe(1); expect(readSpy).not.toHaveBeenCalled(); return id; }, now);
    });
    const readSpy = spyOn(f.store, "readClaimAuthority");
    restorers.push(() => gateSpy.mockRestore(), () => readSpy.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: () => { events.push("ready"); } });
    const running = host.run(input(f));
    expect(events).toEqual(["ready", "gate"]);
    expect(s.options()).toMatchObject({ run_id: RUN, environment_mode: "replace" });
    expect(s.options()!.timeout_sec).toBeGreaterThan(0);
    expect(s.options()!.timeout_sec).toBeLessThanOrEqual(5);
    await Bun.sleep(1); expect(s.poll()).toBe(false); expect(readSpy).toHaveBeenCalledTimes(1);
    s.resolve(terminal()); expect((await running).cleanup).toBe("confirmed");
  });

  test.each(["already-aborted", "expired", "too-long", "not-finite", "readiness"])("%s denies before spawn without acknowledging somebody else's armed intent", async (kind) => {
    const f = fixture(); const s = controlledSupervisor(); let readinessCalls = 0;
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: () => {
      readinessCalls++; if (kind === "readiness") throw new Error("PRIVATE readiness path");
    } });
    if (kind === "already-aborted") f.controller.abort();
    const request = input(f, { deadlineAt: kind === "expired" ? 0 : kind === "too-long" ? Date.now() + 900_100 : kind === "not-finite" ? Infinity : Date.now() + 5_000 });
    let error: unknown; try { await host.run(request); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain("PRIVATE");
    expect(s.starts()).toBe(0); expect(phase(f)).toMatchObject({ phase: "armed", closed_at: null });
    expect(readinessCalls).toBe(kind === "readiness" ? 1 : 0);
  });

  test.each([
    { runId: "" }, { runId: " ".repeat(2) }, { runId: "x".repeat(257) }, { runId: 5 },
    { outputLimitBytes: 0 }, { outputLimitBytes: 1.5 }, { outputLimitBytes: 1_048_577 }, { outputLimitBytes: NaN },
    { signal: {} }, { prepared: null }, { prepared: { command: [], environment: {}, cwd: "/tmp" } },
    { prepared: { command: ["/bin/true"], environment: { BAD: 1 }, cwd: "/tmp" } },
    { prepared: { command: ["/bin/true"], environment: {}, cwd: "relative" } },
    { observer: () => { throw new Error("not an API"); } },
    { parent_supervision: { single_process: true } }, { bootstrapInvocation: ["/bin/sh"] },
    { grace_ms: 1000 }, { startup_timeout_ms: 5000 },
  ])("invalid host input rejects before readiness: %j", async (overrides) => {
    const f = fixture(); const s = controlledSupervisor(); let ready = 0;
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: () => { ready++; } });
    await expect(host.run({ ...input(f), ...overrides } as PersonalProcessRunInput)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(ready).toBe(0); expect(s.starts()).toBe(0); expect(phase(f).closed_at).toBeNull();
  });

  test("readiness is mandatory, synchronous, and production capabilities remain non-activating", async () => {
    const f = fixture(); const s = controlledSupervisor();
    expect(() => new PersonalProcessHost({ store: f.store, supervisor: s.port } as ConstructorParameters<typeof PersonalProcessHost>[0])).toThrow();
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: async () => {} });
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "NOT_READY" });
    expect(s.starts()).toBe(0); expect(getPersonalIsolationCapabilities().activationReady).toBe(false);
  });

  test("stale authority and duplicate instances cannot double-start or clear an armed intent", async () => {
    const f = fixture(); const r = runtimePort(); const other = open(f.root);
    other.beginRevoke(USER, "dws");
    const options = { store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady };
    const host = new PersonalProcessHost(options);
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "START_DENIED" });
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(new PersonalProcessHost(options).run(input(f))).rejects.toMatchObject({ code: "START_DENIED" });
    expect(r.starts()).toBe(0); expect(phase(f).closed_at).toBeNull();
  });

  test("the same intent cannot start twice, including after success or through another host instance", async () => {
    const f = fixture(); const s = controlledSupervisor();
    const options = { store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady };
    const host = new PersonalProcessHost(options); const running = host.run(input(f));
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(new PersonalProcessHost(options).run(input(f))).rejects.toMatchObject({ code: "START_DENIED" });
    s.resolve(terminal()); await running;
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(s.starts()).toBe(1);
  });

  test.each(["user", "provider"] as const)("one shared host runs independent %s claims concurrently with distinct private output", async (kind) => {
    const f = fixture(); const second = independentClaim(f, kind); const r = runtimePort();
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const release = join(f.root, "finish-both");
    const firstReady = join(f.root, "first-ready"); const secondReady = join(f.root, "second-ready");
    const source = (ready: string, label: string) => `
      import { existsSync, writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
      process.stdout.write(${JSON.stringify(label)});
      process.stderr.write(${JSON.stringify(`private-${label}`)});
    `;
    const firstRun = host.run(input(f, { prepared: prepared(f, source(firstReady, "first")) }));
    const secondRun = host.run(input(f, { intent: second.intent, runId: second.runId, signal: second.controller.signal,
      prepared: prepared(f, source(secondReady, "second")) }));
    // Observe rejections immediately, and always join both children even on a red assertion.
    const joined = Promise.allSettled([firstRun, secondRun]);
    try {
      expect(r.starts()).toBe(2);
      await until(() => existsSync(firstReady) && existsSync(secondReady));
      expect(r.events.filter((event) => event === "wait-confirmed")).toHaveLength(0);
      for (const ready of [firstReady, secondReady]) expect(() => process.kill(Number(readFileSync(ready, "utf8")), 0)).not.toThrow();
      expect(phase(f).phase).toBe("spawned"); expect(phase(f, second.user, second.provider).phase).toBe("spawned");
      expect(phase(f).supervisor_handle).not.toBe(phase(f, second.user, second.provider).supervisor_handle);
      writeFileSync(release, "finish");
      expect(await firstRun).toMatchObject({ processStatus: "completed", cleanup: "confirmed", stdout: "first", stderr: "private-first", externalOutcome: "unverified" });
      expect(await secondRun).toMatchObject({ processStatus: "completed", cleanup: "confirmed", stdout: "second", stderr: "private-second", externalOutcome: "unverified" });
      expect(phase(f).phase).toBe("closed"); expect(phase(f, second.user, second.provider).phase).toBe("closed");
    } finally { f.controller.abort(); second.controller.abort(); await joined; }
  });

  test.each(["user", "provider"] as const)("pending cleanup holds its own slot but allows an unrelated %s claim on the same host", async (kind) => {
    const f = fixture(); const second = independentClaim(f, kind); const s = controlledSupervisor(); const r = runtimePort();
    const supervisor: PersonalProcessSupervisor = {
      start: (options) => options.run_id === RUN ? s.port.start(options) : r.port.start(options),
      wait: (id, options) => id === ID ? s.port.wait(id, options) : r.port.wait(id, options),
      terminate: (id, runId) => id === ID ? s.port.terminate(id, runId) : r.port.terminate(id, runId),
    };
    const host = new PersonalProcessHost({ store: f.store, supervisor, assertReady: assertSyntheticFixtureReady });
    const firstRun = host.run(input(f)); s.reject(new Error("synthetic cleanup remains unknown"));
    expect((await firstRun).cleanup).toBe("pending");
    const other = open(f.root);
    expect(() => other.claimProvider(USER, "dws", "auth")).toThrow();
    expect(() => f.store.releaseClaim(f.claim)).toThrow();
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    const secondRun = host.run(input(f, { intent: second.intent, runId: second.runId, signal: second.controller.signal,
      prepared: prepared(f, 'process.stdout.write("unrelated-finished");') }));
    await expect(secondRun).resolves.toMatchObject({ processStatus: "completed", cleanup: "confirmed", stdout: "unrelated-finished", externalOutcome: "unverified" });
    expect(phase(f)).toMatchObject({ phase: "cleanup_pending", closed_at: null });
    expect(phase(f, second.user, second.provider).phase).toBe("closed");
    expect(() => other.claimProvider(USER, "dws", "auth")).toThrow();
    expect(() => f.store.releaseClaim(f.claim)).toThrow();
    // B's completion must not discard A's retained handle or count as A's proof.
    s.nextWait(() => Promise.reject(new Error("synthetic cleanup still pending")));
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending");
    s.nextWait(() => Promise.resolve(terminal({ status: "cancelled", returncode: 143 })));
    expect((await host.reconcile(f.intent)).cleanup).toBe("confirmed");
    expect(phase(f).phase).toBe("closed"); expect(s.starts()).toBe(1); expect(r.starts()).toBe(1);
    f.store.cancelCandidate(f.claim, RUN, f.generation); f.store.releaseClaim(f.claim);
    expect(() => other.claimProvider(USER, "dws", "auth")).not.toThrow();
  });

  test("child opens its own SQLite write transaction after the gate, then second-store revoke kills TERM-ignoring child before ack", async () => {
    const f = fixture(); const r = runtimePort(); const ready = join(f.root, "ready.json"); const committed = join(f.root, "gate-returned");
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const ack = trackAck(f, r.events, () => {
      const { pid } = JSON.parse(readFileSync(ready, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow(); expect(() => process.kill(-pid, 0)).toThrow();
    });
    const running = host.run(input(f, { prepared: prepared(f, `
      import { Database } from "bun:sqlite";
import { setLogWriterForTest } from "../src/observability/logger.ts";
      import { existsSync, writeFileSync } from "node:fs";
      while (!existsSync(${JSON.stringify(committed)})) await Bun.sleep(10);
      const db = new Database(${JSON.stringify(join(f.root, "control/personal-tools.sqlite"))});
      db.exec("PRAGMA busy_timeout=0");
      db.exec("BEGIN IMMEDIATE");
      const state = db.query("SELECT phase FROM personal_process_intents").get();
      db.exec("COMMIT"); db.close();
      process.on("SIGTERM", () => {});
      writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, phase: state.phase }));
      setInterval(() => {}, 1000);
    `) }));
    // run installs wait and commits synchronously before returning its Promise.
    writeFileSync(committed, "committed");
    await until(() => existsSync(ready));
    expect(JSON.parse(readFileSync(ready, "utf8")).phase).toBe("spawned");
    expect(ack).not.toHaveBeenCalled();
    const other = open(f.root); const revoke = other.beginRevoke(USER, "dws");
    expect(() => other.finishRevoke(USER, "dws", revoke.generation)).toThrow();
    const outcome = await running;
    expect(outcome).toMatchObject({ processStatus: "cancelled", cleanup: "confirmed", authority: "revoked", externalOutcome: "unverified" });
    expect(r.events.indexOf("wait-confirmed")).toBeLessThan(r.events.indexOf("ack"));
    expect(r.starts()).toBe(1);
    expect(() => other.finishRevoke(USER, "dws", revoke.generation)).toThrow();
    f.store.releaseClaim(f.claim); expect(other.finishRevoke(USER, "dws", revoke.generation).state).toBe("not_connected");
  }, 10_000);

  test.each(["signal", "disabled", "deadline"])("live %s cancellation joins Runtime closure without claiming external success", async (kind) => {
    const f = fixture(); const r = runtimePort(); const ready = join(f.root, "ready");
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const source = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ready)}, "ready"); setInterval(() => {}, 1000);`;
    const running = host.run(input(f, { prepared: prepared(f, source), deadlineAt: Date.now() + (kind === "deadline" ? 750 : 5_000) }));
    await until(() => existsSync(ready));
    if (kind === "signal") f.controller.abort();
    if (kind === "disabled") f.disable();
    expect(await running).toMatchObject({ processStatus: kind === "deadline" ? "timeout" : "cancelled", cleanup: "confirmed", externalOutcome: "unverified" });
    expect(phase(f).phase).toBe("closed");
  });

  test("commit failure after a real spawn retains the handle, terminates it and waits before acknowledgement", async () => {
    const f = fixture(); const r = runtimePort();
    sql(f, (db) => db.exec(`
      CREATE TABLE synthetic_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE synthetic_child(id INTEGER REFERENCES synthetic_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER synthetic_commit_failure AFTER UPDATE OF supervisor_handle ON personal_process_intents
      BEGIN INSERT INTO synthetic_child VALUES(1); END;
    `));
    trackAck(f, r.events);
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const result = await host.run(input(f, { prepared: prepared(f, 'setInterval(() => {}, 1000);') }));
    expect(result).toMatchObject({ cleanup: "confirmed", externalOutcome: "unverified", publicError: "START_UNCONFIRMED" });
    expect(r.events).toEqual(["start", "wait-installed", "terminate", "wait-confirmed", "ack"]);
    expect(phase(f)).toMatchObject({ phase: "closed", supervisor_handle: null });
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(r.starts()).toBe(1);
  });

  test("repeated existing schedule store opens do not block concurrent authority reads", async () => {
    const f = fixture();
    const module = new URL("../src/accounts/personal-tools/control-store.ts", import.meta.url).pathname;
    const child = Bun.spawn([process.execPath, "-e", `const {openScheduleDeliveryStore}=require(process.argv[1]); console.log("ready"); for(let i=0;i<500;i++){const h=openScheduleDeliveryStore(process.argv[2]);h.close();} console.log("done");`, module, f.root], { stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader();
    try {
      const first = await reader.read(); expect(new TextDecoder().decode(first.value)).toContain("ready");
      const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly:true }); db.exec("PRAGMA busy_timeout=0");
      let busy=0, reads=0; const until=Date.now()+1500;
      while(Date.now()<until) { try { db.query("SELECT count(*) FROM personal_requests").get(); reads++; } catch(e) { if((e as {code?:string}).code==="SQLITE_BUSY") busy++; else throw e; } }
      db.close(); expect(await child.exited).toBe(0); expect(reads).toBeGreaterThan(0); expect(busy).toBe(0);
    } finally { child.kill(); await child.exited; }
  });

  test("slow schedule store open identifies lock wait without private fields", async () => {
    const f = fixture(); const lines: string[] = []; const restore = setLogWriterForTest(line => lines.push(line));
    const child = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(process.argv[1]); db.exec("BEGIN EXCLUSIVE"); console.log("ready"); Bun.sleepSync(400); db.exec("ROLLBACK"); db.close();`, join(f.root, "control/personal-tools.sqlite")], { stdout: "pipe", stderr: "pipe" });
    try {
      const reader = child.stdout.getReader(); const ready = await reader.read(); expect(new TextDecoder().decode(ready.value)).toContain("ready");
      const handle = openScheduleDeliveryStore(f.root); handle.close();
      const records = lines.map(line => JSON.parse(line)).filter(record => record.msg === "control_open_slow");
      expect(records).toHaveLength(1); expect(records[0]).toMatchObject({entry:"schedule",pid:process.pid});
      expect(records[0].body_ms).toBeGreaterThanOrEqual(100);
      expect(JSON.stringify(records)).not.toContain(f.root); expect(JSON.stringify(records)).not.toContain(USER);
    } finally { restore(); child.kill(); await child.exited; }
  });

  test("slow cleanup decision logs fixed phase timings without private fields", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-slow-"))); roots.push(root);
    const lines: string[] = []; const restore = setLogWriterForTest(line => lines.push(line));
    const store = open(root, () => { Bun.sleepSync(110); return true; });
    try {
      store.accounts(USER);
      const records = lines.map(line => JSON.parse(line)).filter(record => record.msg === "control_transaction_slow");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ entry: "cleanup_decision", pid: process.pid });
      expect(records[0].body_ms).toBeGreaterThanOrEqual(100);
      expect(JSON.stringify(records)).not.toContain(USER);
      expect(JSON.stringify(records)).not.toContain(root);
    } finally { restore(); }
  });

  test("authority termination logs only fixed busy reason after grace", async () => {
    const f = fixture(); const s = controlledSupervisor(); let now = Date.now(); const start = now;
    const lines: string[] = []; const restore = setLogWriterForTest(line => lines.push(line));
    const db = new Database(join(f.root, "control/personal-tools.sqlite"));
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady, clock: () => now });
    const running = host.run(input(f));
    try {
      await Bun.sleep(1); expect(s.poll()).toBe(false);
      db.exec("BEGIN EXCLUSIVE"); now = start + 249; expect(s.poll()).toBe(false);
      expect(lines.filter(line => line.includes("authority_unavailable"))).toHaveLength(0);
      now = start + 250; expect(s.poll()).toBe(true);
      const records = lines.map(line => JSON.parse(line)).filter(record => record.msg === "authority_unavailable");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ kind: "auth", reason: "sqlite_busy", elapsed_ms: 250 });
      expect(JSON.stringify(records)).not.toContain("synthetic-auth-session");
      db.exec("ROLLBACK"); s.resolve(terminal({ status: "cancelled", returncode: 143 })); await running;
    } finally { if (db.inTransaction) db.exec("ROLLBACK"); db.close(); restore(); s.resolve(terminal()); await running; }
  });

  test.each(["unavailable", "throw", "busy"])("%s authority has a 250ms last-success budget, with transient recovery resetting it", async (kind) => {
    const f = fixture(); const s = controlledSupervisor(); let now = Date.now(); const start = now;
    let mode: "allowed" | "unavailable" = "allowed";
    const original = f.store.readClaimAuthority.bind(f.store);
    const read = spyOn(f.store, "readClaimAuthority").mockImplementation((intent) => {
      if (kind === "busy") return original(intent);
      if (kind === "throw" && mode === "unavailable") throw new Error("PRIVATE database failure");
      return mode;
    }); restorers.push(() => read.mockRestore());
    const db = new Database(join(f.root, "control/personal-tools.sqlite"));
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady, clock: () => now });
    const running = host.run(input(f));
    try {
      expect(read).not.toHaveBeenCalled(); await Bun.sleep(1);
      expect(s.poll()).toBe(false);
      mode = "unavailable"; if (kind === "busy") db.exec("BEGIN EXCLUSIVE");
      now = start + 249; const before = performance.now(); expect(s.poll()).toBe(false);
      expect(performance.now() - before).toBeLessThan(100);
      mode = "allowed"; if (db.inTransaction) db.exec("COMMIT");
      expect(s.poll()).toBe(false); // successful read resets the deadline
      mode = "unavailable"; if (kind === "busy") db.exec("BEGIN EXCLUSIVE");
      now = start + 498; expect(s.poll()).toBe(false);
      now = start + 499; expect(s.poll()).toBe(true);
      if (db.inTransaction) db.exec("COMMIT");
      s.resolve(terminal({ status: "cancelled", returncode: 143 }));
      expect(await running).toMatchObject({ authority: "unavailable", cleanup: "confirmed", externalOutcome: "unverified" });
      const calls = read.mock.calls.length; expect(s.poll()).toBe(true); expect(read.mock.calls.length).toBe(calls);
    } finally { if (db.inTransaction) db.exec("ROLLBACK"); db.close(); s.resolve(terminal()); await running; }
  });

  test("unknown wait cleanup retains the slot and handle until a later positive Runtime wait", async () => {
    const f = fixture(); const s = controlledSupervisor(); const events: string[] = []; const ack = trackAck(f, events);
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f));
    s.reject(new Error("cleanup_pending PRIVATE stdout=/private/auth token=synthetic"));
    const pending = await running;
    expect(pending).toMatchObject({ processStatus: "unknown_outcome", cleanup: "pending", stdout: "", stderr: "", returncode: null, externalOutcome: "unverified", publicError: "CLEANUP_PENDING" });
    expect(JSON.stringify(pending)).not.toContain("PRIVATE"); expect(ack).not.toHaveBeenCalled();
    expect(s.terminations()).toBeGreaterThan(0); expect(phase(f).phase).toBe("cleanup_pending");
    expect(() => f.store.releaseClaim(f.claim)).toThrow();
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    s.nextWait(() => Promise.reject(new Error("still pending")));
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending"); expect(ack).not.toHaveBeenCalled();
    s.nextWait(() => Promise.resolve(terminal({ status: "cancelled", returncode: 143 })));
    expect(await host.reconcile(f.intent)).toMatchObject({ processStatus: "cancelled", cleanup: "confirmed", externalOutcome: "unverified" });
    expect(ack).toHaveBeenCalledTimes(1); expect(s.starts()).toBe(1); expect(s.waits()).toBe(3);
    expect(phase(f).phase).toBe("closed");
  });

  test.each([
    { process_id: "proc_wrong_1234567890" }, { run_id: "wrong-run" }, { status: "running" },
    { finished_at: null }, { started_at: NaN }, { finished_at: Infinity }, { returncode: NaN },
    { stdout: "x".repeat(65_537) }, { stderr: "x".repeat(65_537) }, { stdout: 7 },
  ])("a malformed resolved snapshot is not closure proof: %#", async (fields) => {
    const f = fixture(); const s = controlledSupervisor(); const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f)); s.resolve(terminal(fields as Partial<PersonalProcessSnapshot>));
    expect(await running).toMatchObject({ cleanup: "pending", processStatus: "unknown_outcome", stdout: "", stderr: "", externalOutcome: "unverified" });
    expect(phase(f).closed_at).toBeNull();
  });

  test("store keeps its fresh in-transaction clock, never a stale pre-lock approval timestamp", async () => {
    const f = fixture(); const s = controlledSupervisor(); let now = Date.now(); let usedTime: number | undefined = Infinity;
    const gate = f.store.startClaimedProcess.bind(f.store);
    const gateSpy = spyOn(f.store, "startClaimedProcess").mockImplementation((intent, start, gateTime) => {
      usedTime = gateTime; return gate(intent, start, gateTime);
    }); restorers.push(() => gateSpy.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, clock: () => now, assertReady: () => { now += 100; } });
    const running = host.run(input(f)); s.resolve(terminal());
    expect((await running).cleanup).toBe("confirmed"); expect(usedTime).toBeUndefined();
  });

  test("a slow readiness check does not consume the post-gate 250ms authority-read budget", async () => {
    const f = fixture(); const s = controlledSupervisor(); let now = Date.now();
    const read = spyOn(f.store, "readClaimAuthority").mockReturnValue("unavailable"); restorers.push(() => read.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, clock: () => now, assertReady: () => { now += 1_000; } });
    const running = host.run(input(f)); await Bun.sleep(1);
    try {
      now += 249; expect(s.poll()).toBe(false);
      now++; expect(s.poll()).toBe(true);
    } finally { s.resolve(terminal({ status: "cancelled", returncode: 143 })); await running; }
  });

  test("accessor-backed supervisor output cannot change after its byte bounds are checked", async () => {
    const f = fixture(); const s = controlledSupervisor(); let reads = 0;
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f));
    s.resolve({ ...terminal(), get stdout() { reads++; return reads <= 4 ? "ok" : "x".repeat(65_537); } });
    expect(await running).toMatchObject({ processStatus: "unknown_outcome", cleanup: "pending", stdout: "", stderr: "" });
    expect(reads).toBe(0); expect(phase(f).closed_at).toBeNull();
  });

  test("a real Runtime onClosed failure is NOT proof even when get reports completed", async () => {
    const f = fixture(); const runtime = new agentRun.ProcessControlService(); runtimes.push(runtime);
    let id = "";
    const port: PersonalProcessSupervisor = {
      start(options) {
        const snapshot = runtime.start({ ...options, onClosed: () => { throw new Error("PRIVATE cleanup hook error"); } });
        id = snapshot.process_id; return snapshot;
      },
      wait: (handle, options) => runtime.wait(handle, options),
      terminate: (handle, runId) => runtime.terminate(handle, runId),
    };
    const host = new PersonalProcessHost({ store: f.store, supervisor: port, assertReady: assertSyntheticFixtureReady });
    const outcome = await host.run(input(f));
    expect(runtime.get(id, RUN).status).toBe("completed");
    expect(outcome).toMatchObject({ processStatus: "unknown_outcome", cleanup: "pending", stdout: "", stderr: "", publicError: "CLEANUP_PENDING" });
    expect(JSON.stringify(outcome)).not.toContain("PRIVATE"); expect(phase(f).closed_at).toBeNull();
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending");
  });

  test("a failed store acknowledgement retries only the exact intent's retained closure proof", async () => {
    const f = fixture(); const s = controlledSupervisor();
    const original = f.store.acknowledgeClaimClosed.bind(f.store);
    let failing = true;
    const ack = spyOn(f.store, "acknowledgeClaimClosed").mockImplementation((intent) => {
      if (failing) throw new Error("PRIVATE database unavailable"); original(intent);
    }); restorers.push(() => ack.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f)); s.resolve(terminal());
    expect(await running).toMatchObject({ cleanup: "pending", stdout: "", stderr: "" });
    expect(phase(f).phase).toBe("cleanup_pending");
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending");
    failing = false;
    expect((await host.reconcile(f.intent)).cleanup).toBe("confirmed");
    expect(s.waits()).toBe(1); expect(s.terminations()).toBe(0); expect(s.starts()).toBe(1);
    expect((await host.reconcile(f.intent)).cleanup).toBe("confirmed"); expect(s.waits()).toBe(1);
    expect(ack.mock.calls.every(([intent]) => intent === f.intent)).toBe(true);
  });

  test("validated closure survives a failed acknowledgement and 128 real Runtime executions evicting its record", async () => {
    const f = fixture(); const r = runtimePort();
    const original = f.store.acknowledgeClaimClosed.bind(f.store);
    let failing = true;
    const ack = spyOn(f.store, "acknowledgeClaimClosed").mockImplementation((intent) => {
      if (failing) throw new Error("synthetic acknowledgement unavailable"); original(intent);
    }); restorers.push(() => ack.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    expect(await host.run(input(f))).toMatchObject({ cleanup: "pending", stdout: "", stderr: "" });
    const retiredHandle = phase(f).supervisor_handle!;
    expect(ack).toHaveBeenCalledTimes(1);
    // Exactly 128 credential-free Bun executions in the SAME Runtime's 128-entry
    // cache. Eight at a time bounds fixture resource use; no host process spawning.
    let executions = 0;
    for (let batch = 0; batch < 16; batch++) {
      const results = await Promise.all(Array.from({ length: 8 }, (_, offset) => {
        const runId = `synthetic-cache-pressure-${batch * 8 + offset}`;
        const started = r.runtime.start({ run_id: runId, argv: [process.execPath, "-e", "void 0;"], cwd: f.root,
          environment: {}, environment_mode: "replace", timeout_sec: 10, output_limit_bytes: 1 });
        executions++;
        return r.runtime.wait(started.process_id, { run_id: runId });
      }));
      for (const result of results) expect(result).toMatchObject({ status: "completed", returncode: 0 });
    }
    expect(executions).toBe(128);
    // get is used ONLY to establish cache eviction in this test, never as closure proof.
    expect(() => r.runtime.get(retiredHandle, RUN)).toThrow();
    expect(() => f.store.releaseClaim(f.claim)).toThrow();
    failing = false;
    expect(await host.reconcile(f.intent)).toMatchObject({ processStatus: "completed", cleanup: "confirmed", stdout: "synthetic-ok", externalOutcome: "unverified" });
    expect(r.events).toEqual(["start", "wait-installed", "wait-confirmed"]);
    expect(ack.mock.calls.map(([intent]) => intent)).toEqual([f.intent, f.intent]);
    expect(phase(f).phase).toBe("closed");
    f.store.cancelCandidate(f.claim, RUN, f.generation); f.store.releaseClaim(f.claim);
  }, 120_000);

  test("closure proof is detached before acknowledgement hooks can mutate the supervisor snapshot", async () => {
    const f = fixture(); const s = controlledSupervisor();
    const snapshot = terminal({ stdout: "original-output", stderr: "original-err" });
    const original = f.store.acknowledgeClaimClosed.bind(f.store);
    let failing = true;
    const ack = spyOn(f.store, "acknowledgeClaimClosed").mockImplementation((intent) => {
      if (failing) {
        Object.assign(snapshot, { process_id: "proc_foreign_1234567890", run_id: "foreign-run", status: "running",
          returncode: NaN, finished_at: null, stdout: "x".repeat(1_000), stderr: "mutated-output" });
        throw new Error("synthetic acknowledgement unavailable");
      }
      original(intent);
    }); restorers.push(() => ack.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f, { outputLimitBytes: 16 })); s.resolve(snapshot);
    expect(await running).toMatchObject({ cleanup: "pending", stdout: "", stderr: "" });
    s.nextWait(() => Promise.reject(new Error("synthetic retired handle unavailable")));
    failing = false;
    expect(await host.reconcile(f.intent)).toMatchObject({ processStatus: "completed", returncode: 0, cleanup: "confirmed",
      stdout: "original-output", stderr: "original-err", externalOutcome: "unverified" });
    expect(s.waits()).toBe(1); expect(s.terminations()).toBe(0); expect(phase(f).phase).toBe("closed");
  });

  test("retained closure proof cannot transfer to an unrelated or copied intent", async () => {
    const f = fixture(); const second = independentClaim(f, "user"); const secondId = "proc_second_1234567890";
    const snapshot = terminal();
    let firstAckFails = true; let foreignWait = false;
    const original = f.store.acknowledgeClaimClosed.bind(f.store);
    const ack = spyOn(f.store, "acknowledgeClaimClosed").mockImplementation((intent) => {
      if (intent === f.intent && firstAckFails) throw new Error("synthetic acknowledgement unavailable");
      original(intent);
    }); restorers.push(() => ack.mockRestore());
    const supervisor: PersonalProcessSupervisor = {
      start: (options) => ({ process_id: options.run_id === RUN ? ID : secondId }),
      wait: (id) => id === ID || foreignWait ? Promise.resolve(snapshot) : Promise.reject(new Error("synthetic unconfirmed child")),
      terminate() {},
    };
    const options = { store: f.store, supervisor, assertReady: assertSyntheticFixtureReady };
    const host = new PersonalProcessHost(options);
    expect((await host.run(input(f))).cleanup).toBe("pending");
    expect((await host.run(input(f, { intent: second.intent, runId: second.runId, signal: second.controller.signal }))).cleanup).toBe("pending");
    firstAckFails = false;
    await expect(host.reconcile({ ...f.intent })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(new PersonalProcessHost(options).reconcile(f.intent)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await host.reconcile(second.intent)).cleanup).toBe("pending");
    foreignWait = true; // A resolved foreign wait is still not B's closure proof.
    expect((await host.reconcile(second.intent)).cleanup).toBe("pending");
    expect((await host.reconcile(f.intent)).cleanup).toBe("confirmed");
    expect(ack.mock.calls.every(([intent]) => intent === f.intent)).toBe(true);
    expect(phase(f).phase).toBe("closed"); expect(phase(f, second.user, second.provider).closed_at).toBeNull();
    expect(() => f.store.releaseClaim(second.claim)).toThrow();
  });

  test("start throwing without a returned handle stays unknown; it cannot fabricate no-start proof", async () => {
    const f = fixture(); const s = controlledSupervisor();
    const port: PersonalProcessSupervisor = { ...s.port, start() { throw new Error("PRIVATE argv=/private/auth"); } };
    const host = new PersonalProcessHost({ store: f.store, supervisor: port, assertReady: assertSyntheticFixtureReady });
    expect(await host.run(input(f))).toMatchObject({ cleanup: "pending", processStatus: "unknown_outcome", stdout: "", stderr: "", publicError: "CLEANUP_PENDING" });
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending"); expect(s.waits()).toBe(0);
    expect(phase(f).closed_at).toBeNull(); expect(() => f.store.releaseClaim(f.claim)).toThrow();
  });

  test.each(["rejecting-promise", "rejecting-thenable", "throwing-then-getter", "throwing-call"] as const)(
    "%s termination is consumed without awaiting it or using it as closure proof", async (kind) => {
      const f = fixture(); const s = controlledSupervisor(); const ack = trackAck(f, []);
      const privateError = new Error("PRIVATE synthetic termination detail");
      let rejectTermination!: (reason: unknown) => void;
      const rejection = new Promise<never>((_resolve, reject) => { rejectTermination = reject; });
      const observedThen = spyOn(rejection, "then");
      let attempts = 0; let assimilations = 0;
      const port: PersonalProcessSupervisor = {
        ...s.port,
        terminate() {
          attempts++;
          if (kind === "throwing-call") throw privateError;
          if (kind === "rejecting-promise") return rejection;
          if (kind === "throwing-then-getter") return { get then() { assimilations++; throw privateError; } };
          return { then(_resolve: unknown, reject: (reason: unknown) => void) { assimilations++; reject(privateError); } };
        },
      };
      const host = new PersonalProcessHost({ store: f.store, supervisor: port, assertReady: assertSyntheticFixtureReady });
      try {
        const running = host.run(input(f)); s.reject(new Error("synthetic wait remains unknown"));
        // A still-unsettled termination Promise must not delay the pending outcome.
        const outcome = await running;
        expect(outcome).toMatchObject({ processStatus: "unknown_outcome", cleanup: "pending", stdout: "", stderr: "", publicError: "CLEANUP_PENDING" });
        expect(JSON.stringify(outcome)).not.toContain("PRIVATE"); expect(attempts).toBeGreaterThan(0);
        if (kind === "rejecting-promise") expect(observedThen.mock.calls.some(([, onRejected]) => typeof onRejected === "function")).toBe(true);
        if (kind === "rejecting-thenable" || kind === "throwing-then-getter") expect(assimilations).toBeGreaterThan(0);
        if (kind === "rejecting-promise") rejectTermination(privateError);
        // Let actual rejected Promise/thenable jobs drain; Bun also fails unhandled rejections.
        await Bun.sleep(1);
        expect(ack).not.toHaveBeenCalled(); expect(phase(f).closed_at).toBeNull();
        expect(() => f.store.releaseClaim(f.claim)).toThrow();
        expect((await host.reconcile(f.intent)).cleanup).toBe("pending");
        expect(ack).not.toHaveBeenCalled(); await Bun.sleep(1);
      } finally {
        // Test-only fallback after assertions, so a red failure does not leak a rejection.
        void rejection.catch(() => {}); rejectTermination(privateError); observedThen.mockRestore();
      }
    },
  );

  test.each([
    ["missing", undefined, false], ["null", null, false], ["empty", "", false],
    ["short", "bad", false], ["short-echoed", "bad", true], ["number", 7, false],
    ["numeric-string", "1234567890123456", false], ["unsafe", "proc_invalid/path", false],
    ["overlong", "p".repeat(129), false],
  ] as const)("%s start handle cannot be waited on or fabricate closure", async (_name, handle, echoHandle) => {
    const f = fixture(); const ack = trackAck(f, []);
    let starts = 0; let waits = 0; let terminations = 0;
    const port: PersonalProcessSupervisor = {
      start() { starts++; return (handle === undefined ? {} : { process_id: handle }) as ReturnType<PersonalProcessSupervisor["start"]>; },
      wait() {
        waits++;
        const { process_id: _id, ...snapshot } = terminal();
        return Promise.resolve((echoHandle ? { ...snapshot, process_id: handle } : snapshot) as PersonalProcessSnapshot);
      },
      terminate() { terminations++; },
    };
    const options = { store: f.store, supervisor: port, assertReady: assertSyntheticFixtureReady };
    const host = new PersonalProcessHost(options);
    expect(await host.run(input(f))).toMatchObject({ processStatus: "unknown_outcome", cleanup: "pending", stdout: "", stderr: "", publicError: "CLEANUP_PENDING" });
    expect(waits).toBe(0); expect(terminations).toBe(0); expect(ack).not.toHaveBeenCalled();
    expect(phase(f)).toMatchObject({ phase: "cleanup_pending", closed_at: null });
    expect(() => f.store.releaseClaim(f.claim)).toThrow();
    await expect(host.run(input(f))).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(new PersonalProcessHost(options).run(input(f))).rejects.toMatchObject({ code: "START_DENIED" });
    expect((await host.reconcile(f.intent)).cleanup).toBe("pending");
    expect(waits).toBe(0); expect(terminations).toBe(0); expect(starts).toBe(1); expect(ack).not.toHaveBeenCalled();
  });

  test("the deadline is rechecked inside the gate and fractional remaining time never disables Runtime's timer", async () => {
    const f = fixture(); const s = controlledSupervisor(); let now = Date.now();
    const denied = new PersonalProcessHost({ store: f.store, supervisor: s.port, clock: () => now, assertReady: () => { now += 5_001; } });
    await expect(denied.run(input(f, { deadlineAt: now + 5_000 }))).rejects.toMatchObject({ code: "START_DENIED" });
    expect(s.starts()).toBe(0); expect(phase(f).closed_at).toBeNull();
    const next = fixture();
    const host = new PersonalProcessHost({ store: next.store, supervisor: s.port, clock: () => now, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(next, { deadlineAt: now + 0.5, outputLimitBytes: 1_048_576 }));
    expect(s.options()!.timeout_sec).toBe(0.001); expect(s.options()!.output_limit_bytes).toBe(1_048_576);
    s.resolve(terminal()); await running;
  });

  test("finally removes abort listeners and disables DB polling, including after pending cleanup", async () => {
    const f = fixture(); const s = controlledSupervisor();
    const add = spyOn(f.controller.signal, "addEventListener"); const remove = spyOn(f.controller.signal, "removeEventListener");
    const read = spyOn(f.store, "readClaimAuthority");
    restorers.push(() => add.mockRestore(), () => remove.mockRestore(), () => read.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f));
    s.reject(new Error("unknown cleanup")); await running;
    expect(add).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
    const terminations = s.terminations(); const reads = read.mock.calls.length;
    f.controller.abort(); await Bun.sleep(1); s.poll();
    expect(s.terminations()).toBe(terminations); expect(read.mock.calls.length).toBe(reads);
  });

  test.each(["user", "provider"] as const)("live host-only fragments stay with their own independent %s intent while both children wait", async (kind) => {
    const f = fixture(); const second = independentClaim(f, kind); const r = runtimePort();
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    type Output = Parameters<NonNullable<PersonalProcessRunInput["onOutput"]>>;
    const first: Output[] = []; const other: Output[] = [];
    const release = join(f.root, "release-output-children");
    const advance = (label: string) => join(f.root, `advance-${label}`);
    const source = (label: string) => `
      import { existsSync } from "node:fs";
      process.stdout.write("synthetic-${label}:"); process.stderr.write("synthetic-err-${label}:");
      while (!existsSync(${JSON.stringify(advance(label))})) await Bun.sleep(10);
      process.stdout.write("challenge-fragment"); process.stderr.write("waiting-for-human");
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
    `;
    const firstRun = host.run(input(f, { prepared: prepared(f, source("first")), onOutput: (...args) => { first.push(args); } }));
    const otherRun = host.run(input(f, { intent: second.intent, runId: second.runId, signal: second.controller.signal,
      prepared: prepared(f, source("second")), onOutput: (...args) => { other.push(args); } }));
    const joined = Promise.allSettled([firstRun, otherRun]);
    try {
      expect(r.starts()).toBe(2);
      await until(() => first.length === 2 && other.length === 2);
      for (const [events, label] of [[first, "first"], [other, "second"]] as const) {
        expect(events).toContainEqual(["stdout", `synthetic-${label}:`]);
        expect(events).toContainEqual(["stderr", `synthetic-err-${label}:`]);
        writeFileSync(advance(label), "advance");
      }
      await until(() => first.length === 4 && other.length === 4);
      expect(r.events).not.toContain("wait-confirmed");
      expect(phase(f).phase).toBe("spawned"); expect(phase(f, second.user, second.provider).phase).toBe("spawned");
      writeFileSync(release, "finish");
      const results = await Promise.all([firstRun, otherRun]);
      for (const [index, events] of [first, other].entries()) {
        expect(results[index]).toMatchObject({ cleanup: "confirmed", externalOutcome: "unverified" });
        expect(events.every((args) => args.length === 2 && args.every((arg) => typeof arg === "string"))).toBe(true);
        for (const stream of ["stdout", "stderr"] as const) {
          expect(events.filter(([name]) => name === stream).map(([, chunk]) => chunk).join("")).toBe(results[index]![stream]);
        }
        expect(Object.hasOwn(results[index]!, "onOutput")).toBe(false);
      }
    } finally { f.controller.abort(); second.controller.abort(); await joined; }
  });

  test.each([1, 8, 101])("onOutput sees only the nonempty retained UTF-8 prefixes at a %i byte cap", async (limit) => {
    const f = fixture(); const r = runtimePort(); const chunks = { stdout: [] as string[], stderr: [] as string[] };
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const result = await host.run(input(f, { outputLimitBytes: limit,
      prepared: prepared(f, 'process.stdout.write("界".repeat(1000)); process.stderr.write("語".repeat(1000));'),
      onOutput(stream, chunk) { chunks[stream].push(chunk); },
    }));
    expect(result).toMatchObject({ cleanup: "confirmed", processStatus: "completed", truncated: true });
    for (const stream of ["stdout", "stderr"] as const) {
      expect(chunks[stream].join("")).toBe(result[stream]);
      expect(chunks[stream].every((chunk) => chunk.length > 0 && !chunk.includes("\ufffd"))).toBe(true);
      expect(Buffer.byteLength(result[stream])).toBe(Math.floor(limit / 3) * 3);
    }
  });

  test("onOutput is snapshotted before readiness, called without host context or DB reads, and disabled before acknowledgement", async () => {
    const f = fixture(); const s = controlledSupervisor(); const calls: unknown[][] = []; let replacements = 0;
    const request = input(f, { onOutput: function (this: unknown, ...args) { calls.push([this, ...args]); } });
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: () => {
      request.onOutput = () => { replacements++; };
    } });
    const running = host.run(request); const joined = Promise.allSettled([running]);
    const read = spyOn(f.store, "readClaimAuthority"); restorers.push(() => read.mockRestore());
    try {
      expect(s.starts()).toBe(1);
      const emit = s.options()!.onOutput!;
      request.onOutput = () => { replacements++; };
      emit("stdout", "synthetic-fragment");
      expect(calls).toEqual([[undefined, "stdout", "synthetic-fragment"]]); expect(read).not.toHaveBeenCalled();
      trackAck(f, [], () => { emit("stderr", "synthetic-too-late"); });
      s.resolve(terminal()); expect((await running).cleanup).toBe("confirmed");
      emit("stdout", "synthetic-after-close"); await host.reconcile(f.intent); emit("stderr", "synthetic-after-reconcile");
      expect(calls).toHaveLength(1); expect(replacements).toBe(0);
    } finally { s.resolve(terminal()); await joined; }
  });

  test.each(["accessor", "input-proxy", "callback-proxy", "revoked-proxy", "null", "object", "string", "async", "bound-async"])(
    "%s output hook is rejected before readiness without evaluating it or starting", async (kind) => {
      const f = fixture(); const s = controlledSupervisor(); let ready = 0; let touched = 0;
      const callback = () => { touched++; };
      let request = input(f, { onOutput: callback });
      if (kind === "accessor") Object.defineProperty(request, "onOutput", { get() { touched++; throw new Error("PRIVATE synthetic accessor"); } });
      else if (kind === "input-proxy") request = new Proxy(request, { get(target, key, receiver) { touched++; return Reflect.get(target, key, receiver); } });
      else if (kind === "callback-proxy") request.onOutput = new Proxy(callback, { get() { touched++; throw new Error("PRIVATE synthetic proxy"); } });
      else if (kind === "revoked-proxy") { const proxy = Proxy.revocable(callback, {}); proxy.revoke(); request.onOutput = proxy.proxy; }
      else if (kind === "async" || kind === "bound-async") {
        const asyncCallback = async () => { touched++; };
        request.onOutput = kind === "async" ? asyncCallback : asyncCallback.bind(undefined);
      } else request.onOutput = (kind === "null" ? null : kind === "object" ? {} : "not a callback") as unknown as typeof callback;
      const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: () => { ready++; } });
      await expect(host.run(request)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(touched).toBe(0); expect(ready).toBe(0); expect(s.starts()).toBe(0); expect(phase(f).closed_at).toBeNull();
    },
  );

  test("an already aborted input with a valid bound synchronous output hook spawns nothing", async () => {
    const f = fixture(); const s = controlledSupervisor(); let calls = 0; let ready = 0;
    f.controller.abort();
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: () => { ready++; } });
    await expect(host.run(input(f, { onOutput: (() => { calls++; }).bind(undefined) }))).rejects.toMatchObject({ code: "CANCELLED" });
    expect(s.starts()).toBe(0); expect(ready).toBe(0); expect(calls).toBe(0); expect(phase(f).closed_at).toBeNull();
  });

  test.each(["throw", "rejecting-promise", "rejecting-thenable", "throwing-then-getter", "pending-promise", "number", "null", "plain-object", "generator"])(
    "%s output consumer fails statically at the Runtime boundary and is reaped before acknowledgement", async (kind) => {
      const f = fixture(); const r = runtimePort(); const ready = join(f.root, "output-child-pid");
      let calls = 0; let inspected = 0; let boundaryError: unknown; let rejectLater: ((reason: unknown) => void) | undefined;
      const privateError = { get message() { inspected++; return "PRIVATE synthetic output detail"; }, toString() { inspected++; return "PRIVATE synthetic output detail"; } };
      const supervisor: PersonalProcessSupervisor = { ...r.port, start(options) {
        return r.port.start({ ...options, onOutput(stream, chunk) {
          try { options.onOutput!(stream, chunk); } catch (error) { boundaryError = error; throw error; }
        } });
      } };
      const ack = trackAck(f, r.events, () => {
        const pid = Number(readFileSync(ready, "utf8"));
        expect(() => process.kill(pid, 0)).toThrow(); expect(() => process.kill(-pid, 0)).toThrow();
        expect(r.events).toContain("wait-confirmed");
      });
      const host = new PersonalProcessHost({ store: f.store, supervisor, assertReady: assertSyntheticFixtureReady });
      const running = host.run(input(f, { prepared: prepared(f, `
        import { writeFileSync, writeSync } from "node:fs";
        process.on("SIGTERM", () => { writeSync(1, "synthetic-drained"); writeSync(2, "synthetic-drained-err"); });
        setInterval(() => {}, 1000);
        writeFileSync(${JSON.stringify(ready)}, String(process.pid));
        process.stdout.write("synthetic-challenge-fragment");
      `), onOutput() {
        calls++;
        if (kind === "throw") throw privateError;
        if (kind === "number") return 1;
        if (kind === "null") return null;
        if (kind === "plain-object") return { challenge: "PRIVATE synthetic returned data" };
        if (kind === "generator") return (function* () { throw privateError; })();
        if (kind === "rejecting-promise") return Promise.reject(privateError);
        if (kind === "pending-promise") return new Promise((_resolve, reject) => { rejectLater = reject; });
        if (kind === "throwing-then-getter") return { get then() { throw privateError; } };
        return { then(_resolve: unknown, reject: (reason: unknown) => void) { reject(privateError); } };
      } }));
      const joined = Promise.allSettled([running]);
      try {
        expect(r.starts()).toBe(1); expect(ack).not.toHaveBeenCalled(); expect(phase(f).closed_at).toBeNull();
        expect(() => f.store.releaseClaim(f.claim)).toThrow();
        await until(() => calls > 0);
        expect(boundaryError).toBeInstanceOf(Error); expect((boundaryError as Error).message).toBe("PERSONAL_PROCESS_OUTPUT_FAILED");
        const result = await running;
        expect(result).toMatchObject({ processStatus: "cancelled", cleanup: "confirmed", externalOutcome: "unverified", publicError: null });
        expect(result.stderr).toContain("managed process output observer failed");
        expect(JSON.stringify(result)).not.toContain("PRIVATE"); expect(inspected).toBe(0); expect(calls).toBe(1);
        expect(ack).toHaveBeenCalledTimes(1); expect(phase(f).phase).toBe("closed");
        rejectLater?.(privateError); await Bun.sleep(1); // A late rejection must already be observed, never awaited.
        f.store.cancelCandidate(f.claim, RUN, f.generation); f.store.releaseClaim(f.claim);
      } finally { f.controller.abort(); await joined; }
    },
  );

  const nonVoidOutputResults: Array<[string, () => unknown]> = [
    ["number", () => 1], ["zero", () => 0], ["null", () => null], ["boolean", () => false],
    ["string", () => "PRIVATE synthetic returned string"], ["empty-string", () => ""],
    ["bigint", () => 1n], ["symbol", () => Symbol("PRIVATE synthetic returned symbol")],
    ["plain-object", () => ({ challenge: "PRIVATE synthetic returned data" })],
    ["generator", function* () { yield "PRIVATE synthetic returned generator data"; }],
    ["function", () => () => "PRIVATE synthetic returned function data"],
  ];
  test.each(nonVoidOutputResults)("non-void %s output return is disabled without becoming closure proof or public output", async (_kind, result) => {
    const f = fixture(); const s = controlledSupervisor(); const ack = trackAck(f, []); let calls = 0;
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f, { onOutput() { calls++; return result(); } }));
    const joined = Promise.allSettled([running]);
    try {
      const emit = s.options()!.onOutput!;
      expect(() => emit("stdout", "synthetic-challenge")).toThrow("PERSONAL_PROCESS_OUTPUT_FAILED");
      emit("stderr", "synthetic-after-return"); expect(calls).toBe(1); expect(ack).not.toHaveBeenCalled();
      s.reject(new Error("synthetic closure unavailable"));
      const pending = await running;
      expect(pending).toMatchObject({ cleanup: "pending", stdout: "", stderr: "" });
      expect(JSON.stringify(pending)).not.toContain("PRIVATE"); expect(ack).not.toHaveBeenCalled();
      expect(phase(f).closed_at).toBeNull(); expect(() => f.store.releaseClaim(f.claim)).toThrow();
      expect((await host.reconcile(f.intent)).cleanup).toBe("pending"); expect(ack).not.toHaveBeenCalled();
      s.nextWait(() => Promise.resolve(terminal({ status: "cancelled", returncode: 143 })));
      const closed = await host.reconcile(f.intent);
      expect(closed.cleanup).toBe("confirmed"); expect(JSON.stringify(closed)).not.toContain("PRIVATE");
      expect(ack).toHaveBeenCalledTimes(1); emit("stdout", "synthetic-retired"); expect(calls).toBe(1);
    } finally { s.resolve(terminal()); await joined; }
  });

  test("an explicitly undefined output return preserves successful Runtime completion", async () => {
    const f = fixture(); const r = runtimePort(); const chunks = { stdout: "", stderr: "" };
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const outcome = await host.run(input(f, {
      prepared: prepared(f, 'process.stdout.write("synthetic-void-output"); process.stderr.write("synthetic-void-error");'),
      onOutput(stream, chunk) { chunks[stream] += chunk; return undefined; },
    }));
    expect(outcome).toMatchObject({ processStatus: "completed", cleanup: "confirmed", returncode: 0,
      stdout: "synthetic-void-output", stderr: "synthetic-void-error", publicError: null });
    expect(chunks).toEqual({ stdout: outcome.stdout, stderr: outcome.stderr });
    expect(phase(f).phase).toBe("closed");
  });

  test("abort immediately stops the consumer while Runtime keeps draining and reaping the child", async () => {
    const f = fixture(); const r = runtimePort(); const chunks: string[] = [];
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const result = await host.run(input(f, { prepared: prepared(f, `
      import { writeSync } from "node:fs";
      process.on("SIGTERM", () => { writeSync(1, "synthetic-after-abort"); writeSync(2, "synthetic-error-after-abort"); });
      setInterval(() => {}, 1000); process.stdout.write("synthetic-before-abort");
    `), onOutput(_stream, chunk) { chunks.push(chunk); f.controller.abort(); } }));
    expect(result).toMatchObject({ cleanup: "confirmed", processStatus: "cancelled" });
    expect(chunks).toEqual(["synthetic-before-abort"]);
    expect(result.stdout).toBe("synthetic-before-abortsynthetic-after-abort");
    expect(result.stderr).toBe("synthetic-error-after-abort"); expect(phase(f).phase).toBe("closed");
  });

  test.each(["abort", "wait-rejected", "ack-failed"])("%s discards the output hook even across pending cleanup and reconciliation", async (kind) => {
    const f = fixture(); const s = controlledSupervisor(); let calls = 0; let ackFails = kind === "ack-failed";
    const original = f.store.acknowledgeClaimClosed.bind(f.store);
    const ack = spyOn(f.store, "acknowledgeClaimClosed").mockImplementation((intent) => {
      if (ackFails) throw new Error("synthetic unavailable ack"); original(intent);
    }); restorers.push(() => ack.mockRestore());
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f, { onOutput: () => { calls++; } })); const joined = Promise.allSettled([running]);
    try {
      expect(s.starts()).toBe(1); const emit = s.options()!.onOutput!;
      emit("stdout", "synthetic-before-end"); expect(calls).toBe(1);
      if (kind === "abort") { f.controller.abort(); emit("stdout", "synthetic-after-abort"); expect(calls).toBe(1); }
      if (kind === "ack-failed") s.resolve(terminal()); else s.reject(new Error("synthetic closure unknown"));
      expect((await running).cleanup).toBe("pending"); emit("stdout", "synthetic-after-run");
      expect(calls).toBe(1); expect(phase(f).closed_at).toBeNull(); expect(() => f.store.releaseClaim(f.claim)).toThrow();
      s.nextWait(() => { emit("stderr", "synthetic-during-reconcile"); return Promise.resolve(terminal()); });
      ackFails = false; expect((await host.reconcile(f.intent)).cleanup).toBe("confirmed");
      emit("stdout", "synthetic-after-reconcile"); expect(calls).toBe(1); expect(s.starts()).toBe(1);
    } finally { s.resolve(terminal()); await joined; }
  });

  test("output failure is not closure proof and cannot clear the durable claim without a positive wait", async () => {
    const f = fixture(); const s = controlledSupervisor(); const ack = trackAck(f, []); let calls = 0;
    const host = new PersonalProcessHost({ store: f.store, supervisor: s.port, assertReady: assertSyntheticFixtureReady });
    const running = host.run(input(f, { onOutput() { calls++; throw new Error("PRIVATE synthetic callback"); } }));
    const joined = Promise.allSettled([running]);
    try {
      expect(s.starts()).toBe(1); const emit = s.options()!.onOutput!;
      expect(() => emit("stdout", "synthetic-challenge")).toThrow("PERSONAL_PROCESS_OUTPUT_FAILED");
      emit("stderr", "synthetic-after-failure"); expect(calls).toBe(1); expect(ack).not.toHaveBeenCalled();
      s.reject(new Error("synthetic no closure proof"));
      expect((await running).cleanup).toBe("pending"); expect(ack).not.toHaveBeenCalled();
      expect(phase(f).closed_at).toBeNull(); expect(() => f.store.releaseClaim(f.claim)).toThrow();
      expect((await host.reconcile(f.intent)).cleanup).toBe("pending"); expect(ack).not.toHaveBeenCalled();
      s.nextWait(() => Promise.resolve(terminal({ status: "cancelled", returncode: 143 })));
      expect((await host.reconcile(f.intent)).cleanup).toBe("confirmed"); expect(ack).toHaveBeenCalledTimes(1);
      emit("stderr", "synthetic-retired"); expect(calls).toBe(1);
    } finally { s.resolve(terminal()); await joined; }
  });

  test("real UTF-8 stdout/stderr are independently bounded, returned only privately after cleanup", async () => {
    const f = fixture(); const r = runtimePort();
    const host = new PersonalProcessHost({ store: f.store, supervisor: r.port, assertReady: assertSyntheticFixtureReady });
    const result = await host.run(input(f, { outputLimitBytes: 101, prepared: prepared(f, 'process.stdout.write("界".repeat(1000)); process.stderr.write("界".repeat(1000));') }));
    expect(result).toMatchObject({ cleanup: "confirmed", processStatus: "completed", truncated: true, externalOutcome: "unverified" });
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(101); expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(101);
    expect(result.stdout).not.toContain("\ufffd"); expect(result.stderr).not.toContain("\ufffd");
  });
});
