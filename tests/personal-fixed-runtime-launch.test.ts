import { expect, test, spyOn } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, chmodSync, mkdirSync, renameSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import * as cp from "node:child_process";
import * as fs from "node:fs";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createFixedPersonalRuntimeLauncher } from "../src/accounts/personal-tools/fixed-runtime-launch.ts";

test.skipIf(process.platform !== "darwin")("fixed boot preparation retains its own endpoint and proves never-started closure", async () => {
  const root = realpathSync(mkdtempSync("/private/tmp/vox-fixed-red-"));
  try {
    const host = createFixedPersonalRuntimeLauncher(root);
    const launch = host.prepare(Date.now() + 10000);
    const endpoint = host.connection(launch);
    expect(host.connection(launch)).toBe(endpoint);
    expect(host.observeClosure(launch)).toBeNull();
    host.cancel(launch);
    const receipt = host.observeClosure(launch);
    expect(receipt).not.toBeNull();
    expect(host.isClosureOf(launch, receipt)).toBe(true);
    expect(host.isClosureOf(launch, {})).toBe(false);
    expect(() => host.start(launch)).toThrow();
    await expect(host.write(endpoint, new TextEncoder().encode("late"))).rejects.toThrow("IO_CLOSED");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("caller path, role, environment, FD, principal and qualification selectors are rejected", () => {
  for (const selector of [null, {}, { platformRoot: "/private/tmp", qualified: true },
    { executable: process.execPath }, { role: "--runtime-process-personal-worker-v1" },
    { environment: {} }, { fd: 4 }, { principal: "caller" }, { testMode: true }]) {
    expect(() => createFixedPersonalRuntimeLauncher(selector as unknown as string)).toThrow();
  }
  expect(() => (createFixedPersonalRuntimeLauncher as Function)("/private/tmp", { qualified: true })).toThrow();
});

for (const drift of ["platform-mode", "child-replacement", "invocation-link"] as const) {
  test.skipIf(process.platform !== "darwin")(`live ${drift} refuses inside original once-start and preserves closure ownership`, () => {
    const root = realpathSync(mkdtempSync("/private/tmp/vox-fixed-drift-"));
    const host = createFixedPersonalRuntimeLauncher(root);
    const launch = host.prepare(Date.now() + 10000); const endpoint = host.connection(launch);
    try {
      const privateRoot = join(root, "personal-runtime");
      if (drift === "platform-mode") chmodSync(root, 0o755);
      if (drift === "child-replacement") { renameSync(privateRoot, privateRoot + "-retained"); mkdirSync(privateRoot, { mode: 0o700 }); }
      if (drift === "invocation-link") symlinkSync(root, join(privateRoot, readdirSync(privateRoot)[0]!, "injected"));
      expect(() => host.start(launch)).toThrow("START_FAILED");
      expect(() => host.start(launch)).toThrow("ALREADY_STARTED");
      expect(host.connection(launch)).toBe(endpoint);
      const receipt = host.observeClosure(launch);
      expect(receipt).not.toBeNull(); expect(host.isClosureOf(launch, receipt)).toBe(true);
    } finally {
      host.cancel(launch);
      if (host.observeClosure(launch)) rmSync(root, { recursive: true, force: true });
    }
  });
}

test.skipIf(process.platform !== "darwin")("fixed private child refuses bad existing permissions without repairing them", () => {
  const root = realpathSync(mkdtempSync("/private/tmp/vox-fixed-existing-"));
  try {
    mkdirSync(join(root, "personal-runtime"), { mode: 0o755 });
    chmodSync(join(root, "personal-runtime"), 0o755);
    expect(() => createFixedPersonalRuntimeLauncher(root)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Actual native START + parent SQLite evidence; no worker-ready/model/provider claim.
for (const failure of ["callback", "commit"] as const) {
  test.skipIf(process.platform !== "darwin")(`actual attempted start retains original owner through ${failure} and acknowledgement failure`, async () => {
    const root = realpathSync(mkdtempSync("/private/tmp/vox-fixed-sqlite-"));
    const user = "11111111-1111-4111-8111-111111111111";
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    const db = new Database(join(root, "control/personal-tools.sqlite"));
    const request = store.admitRequest(user, {
      source: { provider: "web", connectionScope: "web", conversationId: "fixture", messageId: "message" },
      agent: { ownerAccountId: user, agentId: "agent", revision: 1 }, input: "synthetic ownership only",
      policy: { revision: 1, catalogRevision: 1, actionIds: ["a1.workitem.get"] }, idempotencyKey: "ownership-fixture",
    });
    const claim = store.reserveRuntimeStart(user, request.requestId, request.revision);
    const host = createFixedPersonalRuntimeLauncher(root), launch = host.prepare(Date.now() + 10000), endpoint = host.connection(launch);
    const spawn = spyOn(cp, "spawn"); let child: cp.ChildProcess | undefined; let attempted = 0;
    let positive = false;
    try {
      if (failure === "commit") db.exec(`CREATE UNIQUE INDEX proof_revision ON personal_runtime_slots(revision);
        CREATE TABLE proof_child(revision INTEGER REFERENCES personal_runtime_slots(revision) DEFERRABLE INITIALLY DEFERRED);
        INSERT INTO proof_child VALUES(1);`);
      expect(() => store.startReservedRuntime(claim, () => {
        attempted++;
        expect(db.query("SELECT phase FROM personal_runtime_claims").get()).toEqual({ phase: "reserved" });
        const processId = host.start(launch); child = spawn.mock.results.at(-1)?.value as cp.ChildProcess;
        expect(child.pid).toBeGreaterThan(0); expect(host.connection(launch)).toBe(endpoint);
        if (failure === "callback") throw new Error("fixture callback failure after actual start");
        return processId;
      })).toThrow();
      spawn.mockRestore();
      expect(attempted).toBe(1);
      expect(() => store.startReservedRuntime(claim, () => host.start(launch))).toThrow();
      expect(() => store.cancelReservedRuntime(claim)).toThrow();
      expect(() => host.start(launch)).toThrow("ALREADY_STARTED");
      if (failure === "commit") db.exec("DROP TABLE proof_child; DROP INDEX proof_revision");
      store.beginRuntimeRecovery(user, request.requestId, 1, store.readRequest(user, request.requestId).revision);
      host.cancel(launch);
      const end = performance.now() + 8000;
      while (!host.observeClosure(launch) && performance.now() < end) await Bun.sleep(10);
      const receipt = host.observeClosure(launch); positive = host.isClosureOf(launch, receipt);
      expect(positive).toBe(true); expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
      await expect(host.write(endpoint, new TextEncoder().encode("late"))).rejects.toThrow("IO_CLOSED");
      db.exec(`CREATE TRIGGER refuse_ack BEFORE UPDATE OF phase ON personal_runtime_claims
        WHEN NEW.phase='closed' BEGIN SELECT RAISE(ABORT,'fixture acknowledgement failure'); END`);
      expect(() => store.acknowledgeRuntimeClosed(claim)).toThrow();
      expect(host.observeClosure(launch)).toBe(receipt);
      expect(db.query("SELECT phase,closed_at FROM personal_runtime_claims").get()).toEqual({ phase: "cleanup_pending", closed_at: null });
      db.exec("DROP TRIGGER refuse_ack");
      store.acknowledgeRuntimeClosed(claim);
      expect(host.observeClosure(launch)).toBe(receipt);
      expect(db.query("SELECT phase FROM personal_runtime_claims").get()).toEqual({ phase: "closed" });
    } finally {
      spawn.mockRestore(); host.cancel(launch);
      if (!positive) {
        const end = performance.now() + 8000;
        while (!host.observeClosure(launch) && performance.now() < end) await Bun.sleep(10);
        positive = host.isClosureOf(launch, host.observeClosure(launch));
      }
      db.close(); store.close();
      if (positive) rmSync(root, { recursive: true, force: true });
      expect(positive).toBe(true);
    }
  }, 20000);
}

test.skipIf(process.platform !== "darwin")("installed consumer alias drift refuses before spawn inside original start latch", () => {
  const root = realpathSync(mkdtempSync("/private/tmp/vox-fixed-alias-"));
  const alias = new URL("../node_modules/@aerie/agent-core/src/agent-run/process-personal-worker-consumer.ts", import.meta.url).pathname;
  const host = createFixedPersonalRuntimeLauncher(root), launch = host.prepare(Date.now() + 10000);
  // Read-only observation fault; no installed link or dependency bytes are changed.
  const originalReadlink = fs.readlinkSync;
  const links = spyOn(fs, "readlinkSync").mockImplementation(((path: fs.PathLike, ...args: unknown[]) => {
    if (String(path) === alias) return "synthetic-substituted-target";
    return (originalReadlink as Function)(path, ...args);
  }) as typeof fs.readlinkSync);
  let spawnAttempts = 0;
  const spawn = spyOn(cp, "spawn").mockImplementation((() => { spawnAttempts++; throw new Error("fixture blocks actual child"); }) as typeof cp.spawn);
  try {
    expect(() => host.start(launch)).toThrow("START_FAILED");
    expect(spawnAttempts).toBe(0);
    expect(() => host.start(launch)).toThrow("ALREADY_STARTED");
    expect(host.isClosureOf(launch, host.observeClosure(launch))).toBe(true);
  } finally {
    links.mockRestore(); spawn.mockRestore(); host.cancel(launch);
    if (host.observeClosure(launch)) rmSync(root, { recursive: true, force: true });
  }
});


test("fixed source linkage rejects a changed public export even when its resolver still has the original target", () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(), "vox-fixed-export-")));
  const packagePath=realpathSync(new URL("../node_modules/@aerie/agent-core/package.json",import.meta.url).pathname);
  const original=fs.readFileSync;
  // Read-only synthetic observation; installed files and resolver are unchanged.
  const read=spyOn(fs,"readFileSync").mockImplementation(((path:fs.PathOrFileDescriptor,...args:unknown[])=>{
    const bytes=(original as Function)(path,...args);
    if(String(path)!==packagePath)return bytes;
    const value=JSON.parse(String(bytes));value.exports["./personal-worker-consumer"]="./src/agent-run/process-supervision.ts";
    return typeof bytes==="string"?JSON.stringify(value):Buffer.from(JSON.stringify(value));
  }) as typeof fs.readFileSync);
  try { expect(()=>createFixedPersonalRuntimeLauncher(root)).toThrow();expect(readdirSync(root)).toEqual([]); }
  finally {read.mockRestore();rmSync(root,{recursive:true,force:true});}
});
