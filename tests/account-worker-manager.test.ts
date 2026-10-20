import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as tenantLayout from "../src/accounts/tenant-layout.ts";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ACCOUNT_SCHEMA, AccountStore } from "../src/accounts/store.ts";
import { resolvePaths } from "../src/config/paths.ts";
const runCli = async (args: string[]) => (await import("../src/cli.ts")).runCli(args);
import type { AccountWorkerPool, AccountWorkerSpawnOptions, AccountWorkerProcess } from "../src/accounts/worker-manager.ts";

const TOKEN = "a".repeat(32);
const READY = { type: "ready", origin: "http://127.0.0.1:43123", token: TOKEN };
const cleanups: Array<() => void | Promise<void>> = [];
const realWorkerTest = process.platform === "win32" ? test.skip : test;
const workerStopSignals: ("disconnect" | "SIGTERM" | "SIGINT")[] = process.platform === "linux"
  ? ["disconnect"]
  : ["disconnect", "SIGTERM", "SIGINT"];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function pinUnsandboxed(): void {
  const previous = process.env.VOXLOOM_ACCOUNT_SANDBOX;
  process.env.VOXLOOM_ACCOUNT_SANDBOX = "0";
  cleanups.push(() => {
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX;
    else process.env.VOXLOOM_ACCOUNT_SANDBOX = previous;
  });
}

class FakeChild implements AccountWorkerProcess {
  readonly pid = 123456789;
  readonly exited: Promise<number>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly signals: string[] = [];
  disconnected = false;
  cancelled = false;
  ignoreTerm = false;
  exitOnDisconnect = true;
  private finish!: (code: number) => void;
  private controller!: ReadableStreamDefaultController<Uint8Array>;

  constructor(readonly options: AccountWorkerSpawnOptions) {
    this.exited = new Promise((resolve) => { this.finish = resolve; });
    this.stderr = new ReadableStream({
      start: (controller) => { this.controller = controller; },
      cancel: () => { this.cancelled = true; },
    });
  }

  message(value: unknown = READY) { this.options.ipc(value); }
  crash() { this.finish(1); }
  writeStderr(text: string) { this.controller.enqueue(new TextEncoder().encode(text)); }
  writeSensitiveError() { this.controller.enqueue(new TextEncoder().encode(TOKEN)); }
  disconnect() { this.disconnected = true; this.options.onDisconnect(); if (this.exitOnDisconnect) this.finish(0); }
  kill(signal: "SIGTERM" | "SIGKILL") {
    this.signals.push(signal);
    if (signal === "SIGKILL" || !this.ignoreTerm) this.finish(0);
  }
}

function accountFixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-worker-test-"));
  const db = new Database(":memory:");
  db.exec(ACCOUNT_SCHEMA);
  const accounts = new AccountStore(db);
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  ids.forEach((id, index) => db.query(
    "INSERT INTO app_users(user_id,username,display_name,password_hash,enabled,created_at) VALUES(?,?,?,?,1,0)",
  ).run(id, `worker${index}`, `Worker ${index}`, "not-used"));
  cleanups.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return { accounts, ids, paths: resolvePaths(root, {}) };
}

async function fixture(kind: "console" | "serve" = "console", automatic: boolean | ((child: FakeChild) => void) = true, localExecution?: "disabled", privateTaskLedger?: () => import("../src/accounts/personal-tools/channel-ledger.ts").ChannelTaskLedger | null) {
  const { accounts, ids, paths } = accountFixture();
  if (localExecution !== undefined) {
    const { writeSettings } = await import("../src/config/settings.ts");
    writeSettings(paths, { isolation: { localExecution } });
  }
  // Fake children exercise lifecycle behavior without launching a platform sandbox.
  const command = spyOn(tenantLayout, "accountWorkerCommand").mockImplementation((layout, workerKind) => [
    "fake-account-worker", "--data-dir", layout.root, "account-worker", "--kind", workerKind,
  ]);
  cleanups.push(() => command.mockRestore());
  const children: FakeChild[] = [];
  const module = await import("../src/accounts/worker-manager.ts").catch(() => null);
  expect(module?.AccountWorkerManager).toBeFunction();
  const manager = new module!.AccountWorkerManager({ paths, accounts, kind, ...(privateTaskLedger ? { privateTaskLedger } : {}), spawn(options) {
    const child = new FakeChild(options);
    children.push(child);
    if (typeof automatic === "function") automatic(child);
    else if (automatic) queueMicrotask(() => child.message());
    return child;
  } });
  cleanups.push(() => manager.close());
  return { manager, children, accounts, ids, paths };
}

async function until(predicate: () => boolean) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("worker state did not settle");
}

describe("account worker manager", () => {
  for (const kind of ["serve", "console"] as const) {
    test(`${kind} manager passes its own disabled local execution to workers, and only then`, async () => {
      const off = await fixture(kind, true, "disabled");
      await off.manager.ensure(off.ids[0]!);
      expect(off.children[0]!.options.env.VOXLOOM_LOCAL_EXECUTION).toBe("disabled");
      const on = await fixture(kind);
      await on.manager.ensure(on.ids[0]!);
      expect(on.children[0]!.options.env).not.toHaveProperty("VOXLOOM_LOCAL_EXECUTION");
    });
  }

  test("coalesces startup per live account and isolates environment and roots", async () => {
    const { manager, children, ids, paths } = await fixture();
    const handles = await Promise.all([manager.ensure(ids[0]!), manager.ensure(ids[0]!), manager.ensure(ids[1]!)]);
    expect(children).toHaveLength(2);
    expect(handles[0]).toEqual({ origin: READY.origin, token: TOKEN });
    expect(handles[1]).toEqual(handles[0]);
    expect(children[0]!.options.cwd).not.toBe(paths.root);
    expect(children[0]!.options.cwd).not.toBe(children[1]!.options.cwd);
    expect(children[0]!.options.cmd.slice(-5)).toEqual([
      "--data-dir", children[0]!.options.cwd, "account-worker", "--kind", "console",
    ]);
    expect(children[0]!.options.env.HOME).not.toBe(process.env.HOME);
    expect(children[0]!.options.stdin).toBe("ignore");
    expect(children[0]!.options.stdout).toBe("pipe");
    expect(children[0]!.options.stderr).toBe("pipe");
    expect(children[0]!.options.detached).toBe(true);
    expect(await manager.ensure(ids[0]!)).toEqual(handles[0]!);
    expect(children).toHaveLength(2);
  });

  test("shared Skill approval changes fence pending readiness and bypass obsolete crash backoff", async () => {
    const { manager, children, ids, paths } = await fixture("console", false);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "vox-worker-approved-")));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const { writeSettings } = await import("../src/config/settings.ts");
    const pending = manager.ensure(ids[0]!);
    expect(children[0]!.options.env.VOXLOOM_SHARED_SKILL_ROOTS).toBe("[]");
    const roots = [{ id: "team", label: "Team", path: outside }];
    writeSettings(paths, { skillRoots: roots, knowloomMcpUrl: "https://private-platform.invalid" });
    children[0]!.message();
    await until(() => children.length === 2);
    children[1]!.message(); await pending;
    expect(children[0]!.disconnected).toBe(true);
    expect(JSON.parse(children[1]!.options.env.VOXLOOM_SHARED_SKILL_ROOTS!)).toEqual(roots);
    expect(JSON.stringify(children[1]!.options.env)).not.toContain("private-platform.invalid");
    children[1]!.crash(); await until(() => children[1]!.disconnected);
    writeSettings(paths, { skillRoots: [] });
    const recovered = manager.ensure(ids[0]!);
    await until(() => children.length === 3);
    children[2]!.message(); await recovered;
    expect(children[2]!.options.env.VOXLOOM_SHARED_SKILL_ROOTS).toBe("[]");
  });

  test("rejects missing and disabled accounts before spawning", async () => {
    const { manager, children, accounts, ids } = await fixture();
    accounts.setUserEnabled(ids[0]!, false);
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("unavailable");
    await expect(manager.ensure("missing")).rejects.toThrow("unavailable");
    expect(children).toHaveLength(0);
  });

  test("revalidates cached and pending workers against the live account", async () => {
    const { manager, children, accounts, ids } = await fixture("console", false);
    const pending = manager.ensure(ids[0]!);
    const rejection = pending.catch((error: unknown) => error);
    await until(() => children.length === 1);
    accounts.setUserEnabled(ids[0]!, false);
    children[0]!.message();
    expect(await rejection).toMatchObject({ message: "Account unavailable" });
    expect(children[0]!.disconnected).toBe(true);
    accounts.setUserEnabled(ids[0]!, true);
    const retry = manager.ensure(ids[0]!);
    await until(() => children.length === 2);
    children[1]!.message();
    await retry;
    accounts.setUserEnabled(ids[0]!, false);
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("unavailable");
    expect(children[1]!.disconnected).toBe(true);
  });

  test.each([
    "http://localhost:1234", "http://0.0.0.0:1234", "https://127.0.0.1:1234",
    "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:65536",
    "http://127.0.0.1:1234/path", "http://user@127.0.0.1:1234",
    "http://127.0.0.1:1234?token=secret", "http://127.0.0.1:1234#secret",
    "http://2130706433:1234", "http://127.1:1234", "http://127.0.0.1:1234\n",
  ])("rejects unsafe readiness origin %s and cleans the child", async (origin) => {
    const { manager, children, ids } = await fixture("console", false);
    const pending = manager.ensure(ids[0]!);
    const rejection = pending.catch((error: unknown) => error);
    await until(() => children.length === 1);
    children[0]!.message({ ...READY, origin });
    expect(await rejection).toMatchObject({ message: "Invalid account worker readiness" });
    expect(children[0]!.disconnected).toBe(true);
    expect(children[0]!.cancelled).toBe(true);
  });

  test.each(["", "short", "a".repeat(257), "a".repeat(32) + "\n", "secret token", 123, null])(
    "rejects malformed readiness token without echoing it: %j", async (token) => {
      const { manager, children, ids } = await fixture("console", false);
      const pending = manager.ensure(ids[0]!);
      const rejection = pending.catch((error: unknown) => error);
      await until(() => children.length === 1);
      children[0]!.writeSensitiveError();
      children[0]!.message({ ...READY, token });
      expect(await rejection).toMatchObject({ message: "Invalid account worker readiness" });
      expect(children[0]!.disconnected).toBe(true);
    },
  );

  test("worker stderr lines reach the root logger with component worker, the account id and redaction", async () => {
    const { setLogWriterForTest, resetLoggerForTest } = await import("../src/observability/logger.ts");
    resetLoggerForTest();
    const lines: string[] = [];
    const restore = setLogWriterForTest(line => lines.push(line));
    try {
      const { manager, children, ids } = await fixture();
      const pending = manager.ensure(ids[0]!);
      await until(() => children.length === 1);
      children[0]!.message();
      await pending;
      children[0]!.writeStderr('{"level":"error","msg":"mcp_tool_call refused","correlation_id":"corr-w"}\npartial line with token: topsecretvalue\n');
      await until(() => lines.length >= 2);
      const records = lines.map(l => JSON.parse(l));
      expect(records[0]).toMatchObject({ component: "worker", level: "error", account_id: ids[0], stream: "stderr", correlation_id: "corr-w" });
      expect(records[1]).toMatchObject({ component: "worker", level: "warn", account_id: ids[0] });
      expect(lines.join("")).not.toContain("topsecretvalue");
    } finally { restore(); resetLoggerForTest(); }
  });

  test("a worker stderr line such as Bun's idle-timeout warning lands in logs/voxloom.log", async () => {
    const { resetLoggerForTest, setLogWriterForTest } = await import("../src/observability/logger.ts");
    const { installProcessLogMirror, tailProcessLog } = await import("../src/observability/process-log.ts");
    resetLoggerForTest();
    const restoreWriter = setLogWriterForTest(() => {});
    const { manager, children, ids, paths } = await fixture();
    const uninstall = installProcessLogMirror(paths.root);
    try {
      const pending = manager.ensure(ids[0]!);
      await until(() => children.length === 1);
      children[0]!.message();
      await pending;
      children[0]!.writeStderr("Bun.serve() timed out a request after 10 seconds. Pass `idleTimeout` to configure.\n");
      await until(() => tailProcessLog(paths.root, 20).some(line => line.includes("timed out a request after 10 seconds")));
      const line = tailProcessLog(paths.root, 20).find(item => item.includes("timed out a request"))!;
      expect(line).toContain('"component":"worker"');
      expect(line).toContain(ids[0]!);
    } finally { uninstall(); restoreWriter(); resetLoggerForTest(); }
  });

  test("reconcile starts enabled accounts without browser traffic and stops disabled accounts", async () => {
    const { manager, children, accounts, ids } = await fixture("serve");
    await manager.reconcile();
    expect(children).toHaveLength(2);
    expect(children.every((child) => child.options.cmd.at(-1) === "serve")).toBe(true);
    accounts.setUserEnabled(ids[0]!, false);
    await manager.reconcile();
    expect(children[0]!.disconnected).toBe(true);
    expect(children[1]!.signals).toHaveLength(0);
    accounts.setUserEnabled(ids[0]!, true);
    await manager.reconcile();
    expect(children).toHaveLength(3);
  });

  test("crashes invalidate readiness and retry uses bounded backoff through reconciliation", async () => {
    const { manager, children, ids, accounts } = await fixture("serve");
    accounts.setUserEnabled(ids[1]!, false);
    await manager.ensure(ids[0]!);
    children[0]!.crash();
    await until(() => children[0]!.disconnected);
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("retry");
    await manager.reconcile();
    expect(children).toHaveLength(1);
    await Bun.sleep(300);
    await manager.reconcile();
    expect(children).toHaveLength(2);
    expect(await manager.ensure(ids[0]!)).toEqual({ origin: READY.origin, token: TOKEN });
  });

  test("IPC disconnect invalidates an otherwise running worker", async () => {
    const { manager, children, ids } = await fixture();
    await manager.ensure(ids[0]!);
    children[0]!.options.onDisconnect();
    await until(() => children[0]!.disconnected);
    await expect(manager.ensure(ids[0]!)).rejects.toThrow();
  });

  test("the removed DingTalk binding observation IPC is ignored: no reply, no state change", async () => {
    const { manager, children, ids } = await fixture("serve");
    await manager.ensure(ids[0]!);
    const sent: unknown[] = [];
    (children[0] as unknown as { send: (message: unknown) => void }).send = message => { sent.push(message); };
    children[0]!.message({ type: "dingtalk_binding_observe", requestId: "r1", connectionId: "c", code: "x", identity: {}, eventId: "e" });
    await Bun.sleep(10);
    expect(sent).toEqual([]);
    expect(await manager.ensure(ids[0]!)).toBeDefined();
    expect(children).toHaveLength(1);
  });

  test("close cancels pending readiness, ignores late messages, and prevents new startup", async () => {
    const { manager, children, ids } = await fixture("console", false);
    const pending = manager.ensure(ids[0]!);
    const rejection = pending.catch((error: unknown) => error);
    await until(() => children.length === 1);
    await Promise.all([manager.close(), manager.close()]);
    expect(await rejection).toMatchObject({ message: "Account worker manager is closed" });
    children[0]!.message();
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("closed");
    await manager.reconcile();
    expect(children).toHaveLength(1);
  });

  test("synchronous spawn disconnect waits for failed child cleanup before rejecting", async () => {
    const { manager, children, ids } = await fixture("console", (child) => {
      child.ignoreTerm = true;
      child.exitOnDisconnect = false;
      child.options.onDisconnect();
    });
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("disconnected");
    await manager.close();
    expect(children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(children[0]!.disconnected).toBe(true);
    expect(children[0]!.cancelled).toBe(true);
  }, 6_000);

  test("concurrent requests waiting for crash cleanup still coalesce the replacement", async () => {
    const { manager, children, ids } = await fixture();
    await manager.ensure(ids[0]!);
    children[0]!.ignoreTerm = true;
    children[0]!.exitOnDisconnect = false;
    children[0]!.options.onDisconnect();
    await until(() => children[0]!.disconnected);
    const handles = await Promise.all([manager.ensure(ids[0]!), manager.ensure(ids[0]!)]);
    expect(children).toHaveLength(2);
    expect(handles[0]).toEqual(handles[1]);
  }, 6_000);

  test("console and serve pools stop only their own kind for the same account", async () => {
    const { manager, accounts, paths, ids, children } = await fixture();
    const { AccountWorkerManager } = await import("../src/accounts/worker-manager.ts");
    const serveChildren: FakeChild[] = [];
    const serve = new AccountWorkerManager({ paths, accounts, kind: "serve", spawn(options) {
      const child = new FakeChild(options);
      serveChildren.push(child);
      queueMicrotask(() => child.message());
      return child;
    } });
    cleanups.push(() => serve.close());
    await Promise.all([manager.ensure(ids[0]!), serve.ensure(ids[0]!)]);
    await manager.close();
    expect(children[0]!.disconnected).toBe(true);
    expect(serveChildren[0]!.signals).toHaveLength(0);
    await serve.ensure(ids[0]!);
    expect(serveChildren).toHaveLength(1);
  });

  test("close disconnects IPC first so a cooperative wrapped worker exits gracefully", async () => {
    const { manager, children, ids } = await fixture();
    await manager.ensure(ids[0]!);
    await manager.close();
    expect(children[0]!.disconnected).toBe(true);
    expect(children[0]!.signals).toEqual([]);
  });

  test("close force-stops an uncooperative child within a bounded deadline", async () => {
    const { manager, children, ids } = await fixture();
    await manager.ensure(ids[0]!);
    children[0]!.ignoreTerm = true;
    children[0]!.exitOnDisconnect = false;
    const started = Date.now();
    await manager.close();
    expect(children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(Date.now() - started).toBeLessThan(4_500);
  }, 6_000);

  test("startup times out after 15 seconds and disposes failed readiness", async () => {
    const { manager, children, ids } = await fixture("console", false);
    const started = Date.now();
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("timed out");
    expect(Date.now() - started).toBeGreaterThanOrEqual(14_900);
    expect(Date.now() - started).toBeLessThan(19_000);
    expect(children[0]!.disconnected).toBe(true);
  }, 20_000);
});

describe("account integration worker restarts", () => {
  function configure(root: string, value: unknown) { writeFileSync(join(root, "integrations.json"), JSON.stringify(value)); }

  test.each(["console", "serve"] as const)("%s restart changes only its own account and coalesces ensure/reconcile", async (kind) => {
    const { manager, children, ids } = await fixture(kind);
    await manager.reconcile();
    const old = children[0]!;
    configure(old.options.cwd, { qcaToken: "new-own-pat", exaApiKey: "new-own-exa" });
    await Promise.all([manager.ensure(ids[0]!), manager.ensure(ids[0]!), manager.reconcile()]);
    expect(children).toHaveLength(3);
    expect(old.disconnected).toBe(true);
    expect(old.signals).toEqual([]);
    expect(children[1]!.signals).toHaveLength(0);
    expect(children[2]!.options.env).toMatchObject({ VOXLOOM_QCA_PAT: "new-own-pat", VOXLOOM_EXA_API_KEY: "new-own-exa" });
    expect(children[2]!.options.cmd.at(-1)).toBe(kind);
    configure(old.options.cwd, { exaApiKey: "new-own-exa", qcaToken: "new-own-pat" });
    await manager.reconcile(); expect(children).toHaveLength(3);
    configure(old.options.cwd, {});
    await manager.ensure(ids[0]!); expect(children).toHaveLength(4);
    expect(children[3]!.options.env).not.toHaveProperty("VOXLOOM_QCA_PAT");
  });

  test("launch fingerprint describes the actual prepared environment even across an ABA file race", async () => {
    const { manager, children, ids } = await fixture();
    const original = tenantLayout.accountWorkerEnvironment; let changed = false;
    const hook = spyOn(tenantLayout, "accountWorkerEnvironment").mockImplementation(layout => {
      if (changed) return original(layout);
      changed = true;
      configure(layout.root, { qcaToken: "transient" });
      const environment = original(layout);
      configure(layout.root, {});
      return environment;
    });
    try {
      await manager.ensure(ids[0]!);
      expect(changed).toBe(true);
      expect(children.at(-1)!.options.env).not.toHaveProperty("VOXLOOM_QCA_PAT");
      expect(children.slice(0, -1).every(child => child.disconnected)).toBe(true);
    } finally { hook.mockRestore(); }
  });

  test("config change during pending readiness cannot return an obsolete worker", async () => {
    const { manager, children, ids } = await fixture("console", false);
    const pending = manager.ensure(ids[0]!);
    configure(children[0]!.options.cwd, { braveApiKey: "fresh" });
    children[0]!.message();
    await until(() => children.length === 2);
    children[1]!.message(); await pending;
    expect(children[0]!.disconnected).toBe(true);
    expect(children[1]!.options.env.VOXLOOM_BRAVE_API_KEY).toBe("fresh");
  });

  test("disable wins over an integration restart while bounded shutdown is pending", async () => {
    const { manager, children, ids, accounts } = await fixture();
    await manager.ensure(ids[0]!); children[0]!.ignoreTerm = true; children[0]!.exitOnDisconnect = false;
    configure(children[0]!.options.cwd, { qcaToken: "new" });
    const pending = manager.ensure(ids[0]!).catch(error => error);
    await until(() => children[0]!.disconnected);
    accounts.setUserEnabled(ids[0]!, false);
    expect(await pending).toMatchObject({ message: "Account unavailable" });
    await manager.reconcile();
    expect(children.filter(child => child.options.cwd === children[0]!.options.cwd)).toHaveLength(1);
  }, 6_000);

  test("invalid and symlink config stops cached worker without leaking or falling back, then recovers immediately", async () => {
    const { manager, children, ids } = await fixture();
    await manager.ensure(ids[0]!);
    const root = children[0]!.options.cwd;
    configure(root, { qcaToken: "private-secret", HOME: "/root" });
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("Invalid account integration settings");
    expect(children[0]!.disconnected).toBe(true);
    configure(root, { qcaToken: "recovered" });
    await manager.ensure(ids[0]!); expect(children).toHaveLength(2);
    rmSync(join(root, "integrations.json")); symlinkSync(join(root, "settings.json"), join(root, "integrations.json"));
    await expect(manager.ensure(ids[0]!)).rejects.toThrow("Invalid account integration settings");
    expect(children[1]!.disconnected).toBe(true);
  });

  test("deliberate credential repair bypasses the old configuration crash backoff", async () => {
    const { manager, children, ids } = await fixture();
    await manager.ensure(ids[0]!); children[0]!.crash();
    await until(() => children[0]!.disconnected);
    configure(children[0]!.options.cwd, { qcaToken: "repaired" });
    await manager.ensure(ids[0]!); expect(children).toHaveLength(2);
  });

  test("console and serve notice config independently and never stop the other parent's worker", async () => {
    const { manager, accounts, paths, ids, children } = await fixture();
    const { AccountWorkerManager } = await import("../src/accounts/worker-manager.ts");
    const serving: FakeChild[] = [];
    const serve = new AccountWorkerManager({ paths, accounts, kind: "serve", spawn(options) {
      const child = new FakeChild(options); serving.push(child); queueMicrotask(() => child.message()); return child;
    } });
    cleanups.push(() => serve.close());
    await Promise.all([manager.ensure(ids[0]!), serve.ensure(ids[0]!)]);
    configure(children[0]!.options.cwd, { qcaToken: "changed" });
    await manager.ensure(ids[0]!);
    expect(children).toHaveLength(2); expect(serving[0]!.signals).toHaveLength(0);
    await serve.ensure(ids[0]!);
    expect(serving).toHaveLength(2); expect(children[1]!.signals).toHaveLength(0);
    expect(serving[1]!.options.cmd.at(-1)).toBe("serve");
  });
});

describe("internal account worker CLI", () => {
  test("leaf entry independently requires a live parent IPC channel", async () => {
    const entry = await import("../src/accounts/worker-entry.ts").catch(() => null);
    expect(entry?.runAccountWorker).toBeFunction();
    await expect(entry!.runAccountWorker(resolvePaths("/unused-account-worker", {}), "console")).rejects.toThrow("IPC");
  });

  realWorkerTest("actual source console worker reports private readiness and serves a leaf console", async () => {
    pinUnsandboxed();
    const { paths, accounts, ids } = accountFixture();
    const { AccountWorkerManager } = await import("../src/accounts/worker-manager.ts");
    const manager: AccountWorkerPool = new AccountWorkerManager({ paths, accounts, kind: "console" });
    cleanups.push(() => manager.close());
    const handle = await manager.ensure(ids[0]!);
    expect(handle.origin).toMatch(/^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
    const response = await fetch(`${handle.origin}/api/admin/v1/agents`, { headers: { Authorization: `Bearer ${handle.token}` } });
    expect(response.status).toBe(200);
    expect(existsSync(paths.registryDb)).toBe(false);
    expect(existsSync(join(paths.root, "users", ids[0]!, "registry.sqlite"))).toBe(true);
    expect(existsSync(join(paths.root, "users", ids[0]!, "console-token"))).toBe(false);
    await manager.close();
    await expect(fetch(handle.origin)).rejects.toThrow();
  }, 25_000);

  realWorkerTest("actual source console and serve workers share only their account registry", async () => {
    pinUnsandboxed();
    const { paths, accounts, ids } = accountFixture();
    const { AccountWorkerManager } = await import("../src/accounts/worker-manager.ts");
    const consolePool = new AccountWorkerManager({ paths, accounts, kind: "console" });
    const servePool = new AccountWorkerManager({ paths, accounts, kind: "serve" });
    cleanups.push(() => consolePool.close(), () => servePool.close());
    const [consoleHandle, serveHandle] = await Promise.all([consolePool.ensure(ids[0]!), servePool.ensure(ids[0]!)]);
    expect(consoleHandle.origin).not.toBe(serveHandle.origin);
    expect(consoleHandle.token).not.toBe(serveHandle.token);
    const session = await fetch(`${serveHandle.origin}/api/workbench/v1/session`, {
      headers: { Authorization: `Bearer ${serveHandle.token}` },
    });
    expect(session.status).toBe(200);
    await consolePool.close();
    expect((await fetch(serveHandle.origin)).status).toBe(200);
    expect(existsSync(paths.registryDb)).toBe(false);
  }, 25_000);

  realWorkerTest.each(workerStopSignals)("actual source console exits silently on %s", async (signal) => {
    pinUnsandboxed();
    const { paths, ids } = accountFixture();
    const { prepareAccountTenant, accountWorkerCommand, accountWorkerEnvironment } = await import("../src/accounts/tenant-layout.ts");
    const layout = prepareAccountTenant(paths, ids[0]!);
    const ready = Promise.withResolvers<unknown>();
    const child = Bun.spawn({
      cmd: accountWorkerCommand(layout, "console"), cwd: layout.root, env: accountWorkerEnvironment(layout),
      stdin: "ignore", stdout: "pipe", stderr: "ignore", ipc: (message) => ready.resolve(message),
    });
    cleanups.push(async () => { child.kill("SIGKILL"); await child.exited; });
    const deadline = setTimeout(() => { ready.reject(new Error("Source worker did not become ready")); child.kill("SIGKILL"); }, 15_000);
    try {
      const message = await ready.promise;
      expect(message).toMatchObject({ type: "ready", origin: expect.any(String), token: expect.any(String) });
      const started = Date.now();
      if (signal === "disconnect") child.disconnect();
      else child.kill(signal);
      expect(await child.exited).toBe(0);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await new Response(child.stdout).text()).toBe("");
    } finally {
      clearTimeout(deadline);
    }
  }, 20_000);

  test("console public-origin option is accepted and documented", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-worker-cli-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const result = await runCli(["--data-dir", root, "console", "--public-origin", "https://console.example.test", "--port", "invalid"]);
    expect(result.stderr).toBe("--port must be an integer");
    const help = await runCli(["help"]);
    expect(help.stdout).toContain("console [--port N] [--host ADDR] [--public-origin ORIGIN]");
  });

  test("refuses accidental external invocation before creating data or opening the registry", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-worker-cli-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, "uncreated");
    const result = await runCli(["--data-dir", data, "account-worker", "--kind", "console"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("IPC");
    expect(existsSync(data)).toBe(false);
  });

  test.each([
    { args: [] }, { args: ["--kind", "wrong"] },
    { args: ["--kind", "serve", "--kind", "console"] },
    { args: ["--kind", "console", "--port", "1234"] },
  ])("validates internal options %j without creating data", async ({ args }) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-worker-cli-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const data = join(root, "uncreated");
    const result = await runCli(["--data-dir", data, "account-worker", ...args]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(existsSync(data)).toBe(false);
  });
});

test("serve manager connects stream IPC to the selected ready account and closes it on stop", async () => {
  const f = await fixture("serve", true, undefined, () => null);
  await f.manager.ensure(f.ids[0]!);
  const child = f.children[0]!;
  const sent: any[] = [];
  Object.assign(child, { send(message: any) { sent.push(message); queueMicrotask(() => child.message({ type: "private_task_stream_result", requestId: message.requestId, result: "ok" })); } });
  const port = await f.manager.streams(f.ids[0]!);
  await port.startStream({ target: {connectionId:"own", conversationId:"one", inboundTransportEventId:"in", conversationKind:"direct", senderId:"staff", addressing:"conversation", replyToMessageId:null}, streamId:"s", templateId:"t", contentKey:"content", content:"test", title:"test", feedbackEnabled:false });
  expect(sent[0].type).toBe("private_task_stream_start");
  await f.manager.close();
  await expect(port.updateStream({connectionId:"own",streamId:"s",operationId:"op",contentKey:"content",content:"test",full:true,final:true,error:false})).rejects.toThrow();
});
