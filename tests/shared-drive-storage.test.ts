import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setFilesystemDetectorForTests } from "@aerie/agent-core/storage";
import { ExecutorWorkspaceBindings } from "../src/executor/workspace-bindings.ts";
import { materializeDwsGateBin, materializePluginCliBin, setupExecutorDwsGate, setupExecutorNativeCli } from "../src/executor/native-cli-process.ts";
import { planLocalExecutor, prepareLocalExecutor } from "../src/personal/local-executor.ts";
import { Registry } from "../src/storage/registry.ts";
import { configureSqliteJournalMode, ephemeralLocalDir, parseProcNetUnixLive, socketPathLimit } from "../src/storage/sqlite-mode.ts";
import { makeShortTempDir, removeTree } from "./support/temp.ts";

const cleanup: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function mockFs(target: string, fstype: string, network: boolean) {
  return { path: target, mount_point: "/", fstype, source: "mountinfo" as const, network };
}

const okWire = { status: "completed" as const, stdout: "", stderr: "", returncode: 0, truncated: false, reason: null };

function deepLocalRoot(dir: string): string {
  let root = dir;
  while (Buffer.byteLength(join(root, "native-cli.sock")) <= socketPathLimit()) root = join(root, "d".repeat(40));
  mkdirSync(root, { recursive: true });
  return root;
}

afterEach(() => {
  setFilesystemDetectorForTests(null);
  while (cleanup.length > 0) {
    const dir = cleanup.pop()!;
    removeTree(dir);
  }
});

describe("shared-drive storage compatibility", () => {
  test("configureSqliteJournalMode uses DELETE+FULL on network filesystems and avoids WAL", () => {
    const dir = makeTempDir("vl-shared-db-");
    const dbPath = join(dir, "registry.sqlite");
    setFilesystemDetectorForTests((target) =>
      resolve(target).startsWith(resolve(dir))
        ? mockFs(target, "cpfs", true)
        : mockFs(target, "apfs", false),
    );

    const db = new Database(dbPath, { create: true });
    try {
      const mode = configureSqliteJournalMode(db, { path: dbPath });
      expect(mode).toBe("delete");
      const row = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
      expect(row?.journal_mode.toLowerCase()).toBe("delete");
    } finally {
      db.close();
    }

    const reg = Registry.open(join(dir, "reg2.sqlite"));
    reg.close();
  });

  test("configureSqliteJournalMode falls back to DELETE+FULL when WAL throws SQLITE_IOERR", () => {
    const calls: string[] = [];
    const fakeDb = {
      filename: "/local/test.sqlite",
      exec(sql: string) {
        calls.push(sql);
        if (sql === "PRAGMA journal_mode = WAL") {
          const err = new Error("disk I/O error") as Error & { code?: string };
          err.code = "SQLITE_IOERR_SHMOPEN";
          throw err;
        }
      },
    } as unknown as Database;

    const mode = configureSqliteJournalMode(fakeDb, { path: "/local/test.sqlite" });
    expect(mode).toBe("delete");
    expect(calls).toContain("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;");
  });

  test("planLocalExecutor places linkDir on local disk when dataDir is on a network filesystem", () => {
    const dir = makeTempDir("vl-shared-exec-");
    setFilesystemDetectorForTests((target) =>
      resolve(target).startsWith(resolve(dir))
        ? mockFs(target, "nfs4", true)
        : mockFs(target, "apfs", false),
    );

    const layout = planLocalExecutor(dir);
    expect(layout.linkDir.startsWith(resolve(dir))).toBe(false);
    expect(layout.socketPath.startsWith(resolve(dir))).toBe(false);
    expect(Buffer.byteLength(layout.socketPath, "utf8")).toBeLessThanOrEqual(100);
  });

  test("planLocalExecutor moves an over-long local-disk socket to a short directory keyed by the data path without mutating disk", () => {
    const dir = makeTempDir("vl-local-exec-");
    const longRoot = join(dir, "a".repeat(95));
    const layout = planLocalExecutor(longRoot);
    expect(layout.linkDir.startsWith(resolve(longRoot))).toBe(false);
    expect(existsSync(layout.linkDir)).toBe(false);
    expect(Buffer.byteLength(layout.socketPath, "utf8")).toBeLessThanOrEqual(socketPathLimit());
    expect(planLocalExecutor(longRoot).linkDir).toBe(layout.linkDir);
    const realBase = join(dir, "real");
    mkdirSync(realBase, { recursive: true });
    const alias = join(dir, "alias");
    symlinkSync(realBase, alias);
    expect(planLocalExecutor(join(alias, "a".repeat(95))).linkDir).toBe(planLocalExecutor(join(realBase, "a".repeat(95))).linkDir);
  });

  test("native-cli and dws-gate sockets move off a deep local-disk executor root, stay alive across shim materialization, and route live calls", async () => {
    const dir = makeTempDir("vl-deep-ipc-");
    const root = deepLocalRoot(dir);
    const seenGate: string[][] = [];
    const seenPlugin: string[][] = [];
    const nativeCli = setupExecutorNativeCli({
      executorRoot: root,
      hasRun: () => true,
      route: async () => okWire,
      pluginRoute: async (req) => { seenPlugin.push(req.argv); return { ...okWire, stdout: "plugin-ok\n" }; },
    });
    const dwsGate = setupExecutorDwsGate({
      executorRoot: root,
      hasRun: () => true,
      dwsGateRoute: async (req) => { seenGate.push(req.argv); return { ...okWire, stdout: "gate-ok\n" }; },
    });
    cleanup.push(dirname(nativeCli.socketPath), dirname(dwsGate.socketPath));
    try {
      for (const path of [nativeCli.socketPath, dwsGate.socketPath]) {
        expect(path.startsWith(root)).toBe(false);
        expect(Buffer.byteLength(path, "utf8")).toBeLessThanOrEqual(socketPathLimit());
      }
      expect(nativeCli.binDir.startsWith(root)).toBe(false);
      expect(dwsGate.binDir.startsWith(root)).toBe(false);

      const perRunGate = materializeDwsGateBin({ executorRoot: root, socketPath: dwsGate.socketPath, bun: process.execPath, runRef: "0123456789abcdef0123456789abcdef" });
      expect(perRunGate.prependPath[0].startsWith(dirname(dwsGate.socketPath))).toBe(true);
      perRunGate.verify();
      expect(existsSync(dwsGate.socketPath)).toBe(true);

      const perRunPlugin = materializePluginCliBin({
        executorRoot: root,
        socketPath: nativeCli.socketPath,
        bun: process.execPath,
        runRef: "0123456789abcdef0123456789abcdef",
        bindings: [{ id: "b1", alias: "demo-tool" }],
      });
      expect(perRunPlugin.prependPath[0].startsWith(dirname(nativeCli.socketPath))).toBe(true);
      perRunPlugin.verify();
      expect(existsSync(nativeCli.socketPath)).toBe(true);

      const gateChild = Bun.spawn([join(perRunGate.prependPath[0], "dws"), "status"], { stdout: "pipe", stderr: "pipe" });
      const [gateOut, gateErr, gateCode] = await Promise.all([new Response(gateChild.stdout).text(), new Response(gateChild.stderr).text(), gateChild.exited]);
      expect({ gateCode, gateOut, gateErr }).toEqual({ gateCode: 0, gateOut: "gate-ok\n", gateErr: "" });
      expect(seenGate).toEqual([["status"]]);

      const pluginChild = Bun.spawn([join(perRunPlugin.prependPath[0], "demo-tool"), "ping"], { stdout: "pipe", stderr: "pipe" });
      const [pluginOut, pluginErr, pluginCode] = await Promise.all([new Response(pluginChild.stdout).text(), new Response(pluginChild.stderr).text(), pluginChild.exited]);
      expect({ pluginCode, pluginOut, pluginErr }).toEqual({ pluginCode: 0, pluginOut: "plugin-ok\n", pluginErr: "" });
      expect(seenPlugin).toEqual([["ping"]]);
    } finally {
      await dwsGate.close();
      await nativeCli.close();
    }
  });

  test("ephemeralLocalDir prefers XDG_RUNTIME_DIR, falls back to /tmp when live socket exists, cleans stale sockets, and names the budget when nothing fits", async () => {
    const dir = makeShortTempDir("vl-xdg-");
    cleanup.push(dir);
    const xdgDir = join(dir, "r");
    mkdirSync(xdgDir, { mode: 0o700 });
    const realXdg = realpathSync(xdgDir);
    const savedXdg = process.env.XDG_RUNTIME_DIR;
    const savedTmpdir = process.env.TMPDIR;
    process.env.XDG_RUNTIME_DIR = realXdg;
    const key = join(dir, "data");
    mkdirSync(key, { recursive: true });
    let server: ReturnType<typeof Bun.listen> | null = null;
    try {
      // Read-only planning does not create the directory.
      const planned = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock", create: false });
      expect(planned.startsWith(realXdg)).toBe(true);
      expect(existsSync(planned)).toBe(false);

      const first = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock" });
      expect(first).toBe(planned);
      expect(existsSync(first)).toBe(true);

      // Live socket in XDG_RUNTIME_DIR causes fallback (to /tmp) without touching the live socket.
      const socketPath = join(first, "probe.sock");
      server = Bun.listen({ unix: socketPath, socket: { data() {} } });
      const second = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock" });
      cleanup.push(second);
      expect(second.startsWith(realXdg)).toBe(false);
      expect(second.startsWith(realpathSync("/tmp"))).toBe(true);
      expect(existsSync(socketPath)).toBe(true);
      server.stop(true);
      server = null;
      rmSync(socketPath, { force: true });

      // A stale socket left behind by a SIGKILLed process is removed and XDG_RUNTIME_DIR is reclaimed.
      const killer = Bun.spawn(
        [process.execPath, "-e", `Bun.listen({ unix: ${JSON.stringify(socketPath)}, socket: { data() {} } }); console.log("READY"); setInterval(() => {}, 1000);`],
        { stdout: "pipe" },
      );
      await killer.stdout.getReader().read();
      killer.kill("SIGKILL");
      await killer.exited;
      expect(existsSync(socketPath)).toBe(true);
      const third = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock" });
      expect(third).toBe(first);
      expect(existsSync(socketPath)).toBe(false);

      // Works via /tmp even when XDG_RUNTIME_DIR is unset and TMPDIR is over budget (Linux non-root & macOS).
      const deepTmp = deepLocalRoot(join(dir, "tmp-fallback"));
      delete process.env.XDG_RUNTIME_DIR;
      process.env.TMPDIR = deepTmp;
      const viaTmp = ephemeralLocalDir("t-tmp", key, { tail: "probe.sock" });
      cleanup.push(viaTmp);
      expect(viaTmp.startsWith(realpathSync("/tmp"))).toBe(true);

      // When no candidate fits within the sun_path budget, throws an error naming the budget and every candidate.
      expect(() => ephemeralLocalDir("t-none", key, { tail: "probe.sock", candidates: [join(dir, "missing-run"), deepTmp] })).toThrow(/unix socket limit/u);
      expect(() => ephemeralLocalDir("t-none", key, { tail: "probe.sock", candidates: [join(dir, "missing-run"), deepTmp] })).toThrow(/over the \d+-byte budget/u);
      expect(() => ephemeralLocalDir("t-none", key, { tail: "x".repeat(90) + ".sock" })).toThrow(/over the \d+-byte budget/u);
    } finally {
      server?.stop(true);
      if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedXdg;
      if (savedTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpdir;
    }
  });

  test("parseProcNetUnixLive parses Linux /proc/net/unix accurately (spaces, flags/state, unnamed and abstract rows)", () => {
    const sample = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000000000000001: 00000002 00000000 00010000 0001 01 12345 /run/user/1000/vl-1000-link-abc/executor.sock",
      "0000000000000002: 00000002 00000000 00010000 0001 01 67890 /tmp/my space dir/vl-1000-link-abc/executor.sock",
      "0000000000000003: 00000002 00000000 00000000 0001 03 99999",
      "0000000000000004: 00000002 00000000 00010000 0001 01 55555 @/tmp/abstract.sock",
      "0000000000000005: 00000002 00000000 00000000 0001 04 77777 /tmp/closing.sock",
    ].join("\n");
    expect(parseProcNetUnixLive(sample, "/run/user/1000/vl-1000-link-abc/executor.sock")).toBe(true);
    expect(parseProcNetUnixLive(sample, "/tmp/my space dir/vl-1000-link-abc/executor.sock")).toBe(true);
    expect(parseProcNetUnixLive(sample, "/tmp/stale-not-present.sock")).toBe(false);
    expect(parseProcNetUnixLive(sample, "/tmp/abstract.sock")).toBe(false);
    expect(parseProcNetUnixLive(sample, "/tmp/closing.sock")).toBe(false);
  });

  test("prepareLocalExecutor keeps the 0750 link contract and the persistent secret on a deep data dir", () => {
    const dir = makeTempDir("vl-deep-prepare-");
    const root = deepLocalRoot(dir);
    const layout = prepareLocalExecutor(root);
    cleanup.push(layout.linkDir);
    expect(layout.linkDir.startsWith(root)).toBe(false);
    expect(statSync(layout.linkDir).mode & 0o7777).toBe(0o750);
    expect(statSync(layout.linkDir).gid).toBe(layout.linkGroupGid);
    expect(statSync(layout.secretFile).mode & 0o7777).toBe(0o600);
    expect(readFileSync(prepareLocalExecutor(root).secretFile, "utf8")).toBe(readFileSync(layout.secretFile, "utf8"));
  });

  test("ExecutorWorkspaceBindings succeeds when an ancestor above executorRoot is a symlink (shared mount) and on network FS", () => {
    const dir = makeTempDir("vl-shared-bind-");
    const realBase = join(dir, "mnt-cpfs");
    const symlinkHome = join(dir, "home-link");
    mkdirSync(realBase, { recursive: true });
    symlinkSync(realBase, symlinkHome);
    const execRoot = join(symlinkHome, "executor-data");
    mkdirSync(execRoot, { recursive: true });

    setFilesystemDetectorForTests((target) =>
      resolve(target).startsWith(resolve(realBase)) || resolve(target).startsWith(resolve(symlinkHome))
        ? mockFs(target, "fuse.cpfs", true)
        : mockFs(target, "apfs", false),
    );

    const bindings = new ExecutorWorkspaceBindings(execRoot);
    try {
      const scope = {
        version: 1 as const,
        accountId: "acc-1",
        agentOwnerId: "acc-1",
        agentId: "agent-1",
        contextKey: "a".repeat(64),
      };
      const first = bindings.resolve(scope);
      expect(first.workspaceId).toBeTruthy();
      expect(first.path.startsWith(resolve(realBase))).toBe(true);
      const second = bindings.resolve(scope);
      expect(second.path).toBe(first.path);
      expect(second.workspaceId).toBe(first.workspaceId);
    } finally {
      bindings.close();
    }
  });

  test("native-cli and dws-gate sockets/shims move off network FS onto local disk", async () => {
    const dir = makeTempDir("vl-shared-ipc-");
    setFilesystemDetectorForTests((target) =>
      resolve(target).startsWith(resolve(dir))
        ? mockFs(target, "cifs", true)
        : mockFs(target, "apfs", false),
    );

    const nativeCli = setupExecutorNativeCli({
      executorRoot: dir,
      hasRun: () => false,
      route: async () => okWire,
    });
    const dwsGate = setupExecutorDwsGate({
      executorRoot: dir,
      hasRun: () => false,
      dwsGateRoute: async () => okWire,
    });
    cleanup.push(dirname(nativeCli.socketPath), dirname(dwsGate.socketPath));
    try {
      expect(nativeCli.socketPath.startsWith(resolve(dir))).toBe(false);
      expect(nativeCli.binDir.startsWith(resolve(dir))).toBe(false);
      expect(dwsGate.socketPath.startsWith(resolve(dir))).toBe(false);
      expect(dwsGate.binDir.startsWith(resolve(dir))).toBe(false);

      const perRun = materializeDwsGateBin({
        executorRoot: dir,
        socketPath: dwsGate.socketPath,
        bun: process.execPath,
        runRef: "0123456789abcdef0123456789abcdef",
      });
      expect(perRun.prependPath[0].startsWith(resolve(dir))).toBe(false);
      expect(readFileSync(join(perRun.prependPath[0], "dws"), "utf8")).toContain("--dws-gate");
      perRun.verify();
    } finally {
      await dwsGate.close();
      await nativeCli.close();
    }
  });
});
