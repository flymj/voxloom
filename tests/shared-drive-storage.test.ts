import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setFilesystemDetectorForTests } from "@aerie/agent-core/storage";
import { ExecutorWorkspaceBindings } from "../src/executor/workspace-bindings.ts";
import { materializeDwsGateBin, setupExecutorDwsGate, setupExecutorNativeCli } from "../src/executor/native-cli-process.ts";
import { planLocalExecutor, prepareLocalExecutor } from "../src/personal/local-executor.ts";
import { Registry } from "../src/storage/registry.ts";
import { configureSqliteJournalMode, ephemeralLocalDir, socketPathLimit } from "../src/storage/sqlite-mode.ts";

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
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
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

  test("planLocalExecutor moves an over-long local-disk socket to a short directory keyed by the data path", () => {
    const dir = makeTempDir("vl-local-exec-");
    const longRoot = join(dir, "a".repeat(95));
    const layout = planLocalExecutor(longRoot);
    expect(layout.linkDir.startsWith(resolve(longRoot))).toBe(false);
    expect(Buffer.byteLength(layout.socketPath, "utf8")).toBeLessThanOrEqual(socketPathLimit());
    expect(planLocalExecutor(longRoot).linkDir).toBe(layout.linkDir);
    const realBase = join(dir, "real");
    mkdirSync(realBase, { recursive: true });
    const alias = join(dir, "alias");
    symlinkSync(realBase, alias);
    expect(planLocalExecutor(join(alias, "a".repeat(95))).linkDir).toBe(planLocalExecutor(join(realBase, "a".repeat(95))).linkDir);
  });

  test("native-cli and dws-gate sockets move off a deep local-disk executor root and stay within the socket budget", async () => {
    const dir = makeTempDir("vl-deep-ipc-");
    const root = deepLocalRoot(dir);
    const nativeCli = setupExecutorNativeCli({ executorRoot: root, hasRun: () => false, route: async () => okWire });
    const dwsGate = setupExecutorDwsGate({ executorRoot: root, hasRun: () => false, dwsGateRoute: async () => okWire });
    try {
      for (const path of [nativeCli.socketPath, dwsGate.socketPath]) {
        expect(path.startsWith(root)).toBe(false);
        expect(Buffer.byteLength(path, "utf8")).toBeLessThanOrEqual(socketPathLimit());
      }
      expect(nativeCli.binDir.startsWith(root)).toBe(false);
      expect(dwsGate.binDir.startsWith(root)).toBe(false);
      const perRun = materializeDwsGateBin({ executorRoot: root, socketPath: dwsGate.socketPath, bun: process.execPath, runRef: "0123456789abcdef0123456789abcdef" });
      expect(perRun.prependPath[0].startsWith(root)).toBe(false);
      perRun.verify();
    } finally {
      await dwsGate.close();
      await nativeCli.close();
    }
  });

  test("ephemeralLocalDir prefers XDG_RUNTIME_DIR, skips a socket held by a live listener, and names the budget when nothing fits", async () => {
    const dir = makeTempDir("vl-xdg-");
    const xdg = join(dir, "run");
    mkdirSync(xdg, { mode: 0o700 });
    const savedXdg = process.env.XDG_RUNTIME_DIR;
    const savedTmpdir = process.env.TMPDIR;
    process.env.XDG_RUNTIME_DIR = xdg;
    const key = join(dir, "data");
    mkdirSync(key, { recursive: true });
    let server: ReturnType<typeof Bun.listen> | null = null;
    try {
      const first = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock" });
      expect(first.startsWith(xdg)).toBe(true);
      const socketPath = join(first, "probe.sock");
      server = Bun.listen({ unix: socketPath, socket: { data() {} } });
      const second = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock" });
      expect(second.startsWith(xdg)).toBe(false);
      expect(existsSync(socketPath)).toBe(true);
      server.stop(true);
      server = null;
      rmSync(socketPath, { force: true });
      const third = ephemeralLocalDir("t-xdg", key, { tail: "probe.sock" });
      expect(third).toBe(first);
      const deepTmp = deepLocalRoot(join(dir, "tmp-fallback"));
      process.env.XDG_RUNTIME_DIR = join(dir, "missing-run");
      process.env.TMPDIR = deepTmp;
      expect(() => ephemeralLocalDir("t-none", key, { tail: "probe.sock" })).toThrow(/unix socket limit/u);
      expect(() => ephemeralLocalDir("t-none", key, { tail: "probe.sock" })).toThrow(/over the \d+-byte budget/u);
    } finally {
      server?.stop(true);
      if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedXdg;
      if (savedTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpdir;
    }
  });

  test("prepareLocalExecutor keeps the 0750 link contract and the persistent secret on a deep data dir", () => {
    const dir = makeTempDir("vl-deep-prepare-");
    const root = deepLocalRoot(dir);
    const layout = prepareLocalExecutor(root);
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
