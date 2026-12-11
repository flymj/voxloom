import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setFilesystemDetectorForTests } from "@aerie/agent-core/storage";
import { ExecutorWorkspaceBindings } from "../src/executor/workspace-bindings.ts";
import { materializeDwsGateBin, setupExecutorDwsGate, setupExecutorNativeCli } from "../src/executor/native-cli-process.ts";
import { LocalExecutorRefused, planLocalExecutor } from "../src/personal/local-executor.ts";
import { Registry } from "../src/storage/registry.ts";
import { configureSqliteJournalMode } from "../src/storage/sqlite-mode.ts";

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

  test("planLocalExecutor still refuses over-long socket path on local disk", () => {
    const dir = makeTempDir("vl-local-exec-");
    const longRoot = join(dir, "a".repeat(95));
    expect(() => planLocalExecutor(longRoot)).toThrow(LocalExecutorRefused);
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
