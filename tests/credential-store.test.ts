import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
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
});

test("never reaps an old lock while its recorded owner is alive", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-secret-"));
  roots.push(root);
  const storePath = join(root, "credentials.json");
  const lockPath = `${storePath}.lock`;
  const ownerPath = join(lockPath, "owner.json");
  const readyPath = join(root, "child-ready");
  const owner = { pid: process.pid, nonce: "live-owner" };
  mkdirSync(lockPath);
  writeFileSync(ownerPath, JSON.stringify(owner));
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);
  const moduleUrl = pathToFileURL(
    resolve(import.meta.dir, "../src/secrets/credential-store.ts"),
  ).href;
  const child = Bun.spawn([
    process.execPath,
    "--eval",
    `import { writeFileSync } from "node:fs"; import { CredentialStore } from ${JSON.stringify(moduleUrl)}; writeFileSync(${JSON.stringify(readyPath)}, "ready"); CredentialStore.open(${JSON.stringify(storePath)}).putDingTalkSecret("worker/live", "secret");`,
  ]);

  try {
    const readyDeadline = Date.now() + 10_000;
    while (!existsSync(readyPath)) {
      if (Date.now() >= readyDeadline) throw new Error("lock worker did not start");
      await Bun.sleep(5);
    }
    await Bun.sleep(100);
    expect(child.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(ownerPath, "utf8"))).toEqual(owner);
  } finally {
    unlinkSync(ownerPath);
    rmdirSync(lockPath);
  }
  expect(await child.exited).toBe(0);
  expect(CredentialStore.open(storePath).getDingTalkSecret("worker/live").value).toBe(
    "secret",
  );
});
