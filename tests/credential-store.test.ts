import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CredentialStore,
  redactConsoleArguments,
  readInjectedDingTalkSecret,
  redact,
} from "../src/secrets/credential-store.ts";
import { accountWorkerCommand, accountWorkerEnvironment, prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";

const roots: string[] = [];

afterEach(() => {
  delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;
  delete process.env.VOXLOOM_FEISHU_CLIENT_SECRET;
  delete process.env.VOXLOOM_QCA_PAT;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("writes credentials and their directory with owner-only permissions", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const path = join(root, "private", "credentials.json");
  const store = CredentialStore.open(path);

  const generation = store.putDingTalkSecret("dingtalk/c1", "super-secret");

  expect(generation).toBe(1);
  expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(store.getDingTalkSecret("dingtalk/c1")).toEqual({
    value: "super-secret",
    generation: 1,
  });
});

test("increments the generation when a secret is rotated", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const store = CredentialStore.open(join(root, "credentials.json"));

  expect(store.putDingTalkSecret("dingtalk/c1", "first")).toBe(1);
  expect(store.putDingTalkSecret("dingtalk/c1", "second")).toBe(2);
  expect(store.getDingTalkSecret("dingtalk/c1")).toEqual({
    value: "second",
    generation: 2,
  });
});

test("commits a replacement with its generation and preserves unrelated credentials", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const storePath = join(root, "credentials.json");
  const store = CredentialStore.open(storePath);
  store.putDingTalkSecret("rotating", "original");
  store.putDingTalkSecret("unrelated", "keep-me");
  let commits = 0;
  const result = store.putDingTalkSecretAndCommit(" rotating ", " replacement ", (generation) => {
    commits += 1;
    expect(CredentialStore.open(storePath).getDingTalkSecret("rotating")).toEqual({ value: "replacement", generation });
    return { generation, committed: true };
  });
  expect(result).toEqual({ generation: 2, committed: true });
  expect(commits).toBe(1);
  expect(store.getDingTalkSecret("rotating")).toEqual({ value: "replacement", generation: 2 });
  expect(store.getDingTalkSecret("unrelated")).toEqual({ value: "keep-me", generation: 1 });
  expect(statSync(storePath).mode & 0o777).toBe(0o600);
});

test.each([false, true])("a failed commit restores the exact previous credential (existing: %s)", (existing) => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const storePath = join(root, "credentials.json");
  const store = CredentialStore.open(storePath);
  if (existing) store.putDingTalkSecret("rotating", "original");
  store.putDingTalkSecret("unrelated", "keep-me");
  const before = readFileSync(storePath, "utf8");
  const failure = new Error("registry commit failed");
  let commits = 0;
  expect(() => store.putDingTalkSecretAndCommit("rotating", "replacement", () => {
    commits += 1;
    expect(store.getDingTalkSecret("rotating").value).toBe("replacement");
    throw failure;
  })).toThrow(failure);
  expect(commits).toBe(1);
  expect(readFileSync(storePath, "utf8")).toBe(before);
  // A subsequent ordinary write must not deadlock on an unreleased mutex.
  expect(store.putDingTalkSecret("rotating", "retry")).toBe(existing ? 2 : 1);
});

test("reads non-empty environment injection without persisting it", () => {
  process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = " injected-secret ";

  expect(readInjectedDingTalkSecret()).toBe("injected-secret");
});

test("collects persisted and injected credential values for public redaction", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const store = CredentialStore.open(join(root, "credentials.json"));
  store.putDingTalkSecret("dingtalk/c1", "persisted-channel-secret");
  process.env.VOXLOOM_DINGTALK_CLIENT_SECRET = "injected-dingtalk-secret";
  process.env.VOXLOOM_FEISHU_CLIENT_SECRET = "injected-feishu-secret";
  process.env.VOXLOOM_QCA_PAT = "injected-qca-pat";

  expect(store.redactionSecrets().sort()).toEqual([
    "injected-dingtalk-secret",
    "injected-feishu-secret",
    "injected-qca-pat",
    "persisted-channel-secret",
  ]);
});

test("redacts values recursively and replaces longer secrets first", () => {
  expect(
    redact(
      {
        token: "abcdef",
        nested: ["prefix-abcdef-suffix", { safe: "abc" }],
      },
      ["abc", "abcdef"],
    ),
  ).toEqual({
    token: "[REDACTED]",
    nested: ["prefix-[REDACTED]-suffix", { safe: "[REDACTED]" }],
  });
});

test("redacts SDK console objects before native inspection can expose tickets", () => {
  const output = JSON.stringify(
    redactConsoleArguments(
      [
        "ERROR",
        new Error(
          "WebSocket wss://stream.example/connect?ticket=dynamic-ticket used client-secret",
        ),
        {
          message: "access_token=dynamic-token",
          nested: { authorization: "Bearer dynamic-bearer" },
        },
      ],
      ["client-secret"],
    ),
  );

  expect(output).toContain("[REDACTED]");
  for (const secret of [
    "wss://stream.example",
    "dynamic-ticket",
    "client-secret",
    "dynamic-token",
    "dynamic-bearer",
  ]) {
    expect(output).not.toContain(secret);
  }
});

test("installed console guard sanitizes SDK-style stderr objects", async () => {
  const moduleUrl = pathToFileURL(
    resolve(import.meta.dir, "../src/secrets/credential-store.ts"),
  ).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { installRedactingConsole } from ${JSON.stringify(moduleUrl)}; installRedactingConsole(["client-secret"]); console.warn("ERROR", { message: "wss://stream.example/connect?ticket=dynamic-ticket", error: new Error("client-secret") });`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);

  expect(exitCode).toBe(0);
  expect(stderr).toContain("[REDACTED]");
  expect(stderr).not.toContain("wss://stream.example");
  expect(stderr).not.toContain("dynamic-ticket");
  expect(stderr).not.toContain("client-secret");
});

test("serializes credential updates across concurrent CLI processes", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const storePath = join(root, "credentials.json");
  const readyDir = join(root, "ready");
  const barrierPath = join(root, "start");
  mkdirSync(readyDir);
  writeFileSync(
    storePath,
    JSON.stringify({
      schemaVersion: 1,
      values: Object.fromEntries(
        Array.from({ length: 5_000 }, (_, index) => [
          `base/${index}`,
          { value: `base-secret-${index}`, generation: 1 },
        ]),
      ),
    }),
  );
  const moduleUrl = pathToFileURL(
    resolve(import.meta.dir, "../src/secrets/credential-store.ts"),
  ).href;
  const children = Array.from({ length: 16 }, (_, worker) =>
    Bun.spawn([
      process.execPath,
      "--eval",
      `import { existsSync, writeFileSync } from "node:fs"; import { CredentialStore } from ${JSON.stringify(moduleUrl)}; writeFileSync(${JSON.stringify(join(readyDir, String(worker)))}, "ready"); while (!existsSync(${JSON.stringify(barrierPath)})) await Bun.sleep(1); CredentialStore.open(${JSON.stringify(storePath)}).putDingTalkSecret("worker/${worker}", "secret-${worker}");`,
    ]),
  );

  const readyDeadline = Date.now() + 10_000;
  while (readdirSync(readyDir).length !== children.length) {
    if (Date.now() >= readyDeadline) throw new Error("credential workers did not start");
    await Bun.sleep(5);
  }
  writeFileSync(barrierPath, "start");

  const exits = await Promise.all(children.map((child) => child.exited));
  expect(exits).toEqual(Array(16).fill(0));
  const store = CredentialStore.open(storePath);
  for (let worker = 0; worker < 16; worker += 1) {
    expect(store.getDingTalkSecret(`worker/${worker}`).value).toBe(
      `secret-${worker}`,
    );
  }
}, 20_000);

test("waits for the SQLite mutex and recovers when its holder exits", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const storePath = join(root, "credentials.json");
  const mutexPath = `${storePath}.mutex.sqlite`;
  const readyPath = join(root, "holder-ready");
  CredentialStore.open(storePath).putDingTalkSecret("base", "base-secret");
  // A live process alone does not keep an otherwise unreachable Database alive.
  // Force GC after eval returns, and retain the connection in the timer so its
  // exclusive lock lasts until SIGKILL instead of disappearing at finalization.
  const holder = Bun.spawn([
    process.execPath,
    "--eval",
    `import { Database } from "bun:sqlite"; import { writeFileSync } from "node:fs"; const db = new Database(${JSON.stringify(mutexPath)}, { create: true }); db.exec("BEGIN EXCLUSIVE"); setImmediate(() => { Bun.gc(true); writeFileSync(${JSON.stringify(readyPath)}, "ready"); }); setInterval(() => { db.query("SELECT 1").get(); }, 1000);`,
  ]);
  const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../src/secrets/credential-store.ts")).href;
  let writer: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const readyDeadline = Date.now() + 10_000;
    while (!existsSync(readyPath)) {
      if (Date.now() >= readyDeadline) throw new Error("mutex holder did not start");
      await Bun.sleep(5);
    }
    writer = Bun.spawn([
      process.execPath,
      "--eval",
      `import { CredentialStore } from ${JSON.stringify(moduleUrl)}; CredentialStore.open(${JSON.stringify(storePath)}).putDingTalkSecret("worker/live", "secret");`,
    ]);
    await Bun.sleep(100);
    expect(writer.exitCode).toBeNull();
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  expect(await writer!.exited).toBe(0);
  expect(CredentialStore.open(storePath).getDingTalkSecret("worker/live").value).toBe("secret");
});

test.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap"))("recovers a shared credential mutex across separate PID namespaces", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-secret-pidns-")));
  roots.push(root);
  const layout = prepareAccountTenant(resolvePaths(join(root, "platform"), {}), crypto.randomUUID());
  const storePath = layout.paths.credentialsFile;
  const mutexPath = `${storePath}.mutex.sqlite`;
  const readyPath = join(layout.root, "holder-ready");
  CredentialStore.open(storePath).putDingTalkSecret("base", "base-secret");
  const command = accountWorkerCommand(layout, "console", { sandbox: true });
  const separator = command.indexOf("--");
  const prefix = command.slice(0, separator + 1);
  const wrap = (source: string) => [...prefix, process.execPath, "--eval", source];
  const holder = Bun.spawn({
    cmd: wrap(`import { Database } from "bun:sqlite"; import { writeFileSync } from "node:fs"; const db = new Database(${JSON.stringify(mutexPath)}, { create: true }); db.exec("BEGIN EXCLUSIVE"); setImmediate(() => { Bun.gc(true); writeFileSync(${JSON.stringify(readyPath)}, String(process.pid)); }); setInterval(() => { db.query("SELECT 1").get(); }, 1000);`),
    cwd: layout.root, env: accountWorkerEnvironment(layout), stderr: "pipe",
  });
  const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../src/secrets/credential-store.ts")).href;
  let writer: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(readyPath)) {
      if (Date.now() >= deadline) throw new Error("PID namespace mutex holder did not start");
      await Bun.sleep(5);
    }
    expect(Number(readFileSync(readyPath, "utf8"))).toBeGreaterThan(0);
    writer = Bun.spawn({
      cmd: wrap(`import { CredentialStore } from ${JSON.stringify(moduleUrl)}; CredentialStore.open(${JSON.stringify(storePath)}).putDingTalkSecret("worker/pidns", "secret");`),
      cwd: layout.root, env: accountWorkerEnvironment(layout), stderr: "ignore",
    });
    await Bun.sleep(100);
    expect(writer.exitCode).toBeNull();
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  expect(await writer!.exited).toBe(0);
  expect(CredentialStore.open(storePath).getDingTalkSecret("worker/pidns").value).toBe("secret");
}, 15_000);

test("stores, redacts and deletes A2A agent tokens", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-a2a-"));
  roots.push(root);
  const store = CredentialStore.open(join(root, "credentials.json"));
  const ref = "acct-1/agent-1";
  expect(store.getA2aToken(ref)).toBeNull();
  expect(store.putA2aToken(ref, "  a2a-secret-token-123  ")).toBe(1);
  expect(store.putA2aToken(ref, "a2a-secret-token-456")).toBe(2);
  expect(store.getA2aToken(ref)).toBe("a2a-secret-token-456");
  expect(store.redactionSecrets()).toContain("a2a-secret-token-456");
  expect(() => store.putA2aToken(ref, "short")).toThrow("a2a token is invalid");
  expect(() => store.putA2aToken(ref, "has space in token")).toThrow("a2a token is invalid");
  expect(() => store.putA2aToken("no-slash", "a2a-secret-token-456")).toThrow("a2a token ref is invalid");
  store.deleteA2aToken(ref);
  expect(store.getA2aToken(ref)).toBeNull();
  store.deleteA2aToken(ref);
});
