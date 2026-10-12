import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { TargetAdmin } from "../src/ops/target-admin.ts";
import { TargetRegistry } from "../src/ops/target-registry.ts";
import { EXECUTION_TARGET_TABLES_DDL } from "../src/ops/target-schema.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose(); });
const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
function sshString(bytes: Buffer): Buffer {
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
const hostBlob = Buffer.concat([sshString(Buffer.from("ssh-ed25519")),
  sshString(keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32))]);
const knownHosts = `lab.example.test ssh-ed25519 ${hostBlob.toString("base64")}\n`;
function fixture(patch: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-machine-")));
  disposers.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {}), db = new Database(":memory:");
  disposers.push(() => db.close());
  db.exec(`CREATE TABLE agents(agent_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE audit(audit_id TEXT PRIMARY KEY,action TEXT NOT NULL,entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,detail_json TEXT NOT NULL,created_at INTEGER NOT NULL);`);
  db.exec(EXECUTION_TARGET_TABLES_DDL);
  const registry = new TargetRegistry(db), credentials = CredentialStore.open(paths.credentialsFile);
  const dependencies = { registry, credentials, paths }, admin = new TargetAdmin(dependencies);
  admin.create({ targetId: "lab-01", displayName: "Lab", transport: "ssh", host: "lab.example.test", user: "reader",
    defaultCwd: "/srv/app", enforcement: "restricted_ro", pathScopes: ["/srv/app"], privateKey, knownHosts, ...patch });
  return { ...dependencies, admin };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function child(stdout = "", stderr = "", exitCode = 0) {
  const stream = (text: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Buffer.from(text)); c.close(); } });
  return { stdout: stream(stdout), stderr: stream(stderr), exited: Promise.resolve(exitCode), kill() {} };
}
function pendingChild() {
  let out!: ReadableStreamDefaultController<Uint8Array>, err!: ReadableStreamDefaultController<Uint8Array>;
  const exited = deferred<number>(), killed = deferred<void>(); let closed = false;
  const close = () => { if (!closed) { closed = true; out.close(); err.close(); } };
  return {
    stdout: new ReadableStream<Uint8Array>({ start(c) { out = c; } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { err = c; } }),
    exited: exited.promise,
    kill(signal?: string | number) { expect(signal).toBe("SIGKILL"); close(); killed.resolve(); },
    finish(code = 0) { close(); exited.resolve(code); }, reap() { exited.resolve(137); }, killed: killed.promise,
    write(text: string) { out.enqueue(Buffer.from(text)); },
  };
}
async function broker() {
  const module = await import("../src/accounts/machine-execution.ts").catch(() => null);
  expect(module).not.toBeNull();
  if (module === null) throw new Error("MachineExecutionBroker is missing");
  return module.MachineExecutionBroker;
}
const execArgs = { targetId: "lab-01", configVersion: 1, command: "pwd" };
const context = (signal = new AbortController().signal, deadlineAt: number | null = null) => ({ signal, deadlineAt });

describe("machine protocol", () => {
  test("rejects authority, credential and transport overrides before dispatch", async () => {
    const protocol = await import("../src/accounts/machine-protocol.ts").catch(() => null);
    expect(protocol).not.toBeNull();
    if (protocol === null) return;
    expect(protocol.machineInvocationSchema.safeParse({ operation: "exec", args: {
      targetId: "lab-01", configVersion: 1, command: "pwd", identityFile: "/tmp/key", host: "elsewhere",
    } }).success).toBe(false);
    expect(protocol.machineListArgsSchema.safeParse({ ownerAccountId: "other" }).success).toBe(false);
    expect(protocol.machineExecArgsSchema.safeParse({ targetId: "lab-01", configVersion: 1, command: " " }).success).toBe(false);
    expect(protocol.machineExecArgsSchema.safeParse({ targetId: "lab-01", configVersion: 1, command: "pwd\0" }).success).toBe(false);
    expect(protocol.machineExecArgsSchema.safeParse({ targetId: "lab-01", configVersion: 0, command: "pwd" }).success).toBe(false);
    expect(protocol.machineExecArgsSchema.safeParse({ targetId: "lab-01", configVersion: 1, command: "pwd", timeoutMs: -1 }).success).toBe(false);
    expect(protocol.machineExecArgsSchema.safeParse({ targetId: "lab-01", configVersion: 1, command: "x".repeat(16385) }).success).toBe(false);
    expect(protocol.machineInvocationSchema.safeParse({ operation: "exec", args: {
      targetId: "lab-01", configVersion: 1, command: "printf '$HOME'", timeoutMs: 100,
    } }).success).toBe(true);
  });

  test("accepts only bounded machine projections and execution results", async () => {
    const protocol = await import("../src/accounts/machine-protocol.ts").catch(() => null);
    expect(protocol).not.toBeNull();
    if (protocol === null) return;
    const machine = { targetId: "lab-01", displayName: "Lab", configVersion: 1,
      host: "lab.example.test", user: "reader", port: 22, timeoutMs: 30_000 };
    expect(protocol.machineResultSchema.safeParse({ machines: [machine] }).success).toBe(true);
    expect(protocol.machineResultSchema.safeParse({ machines: [{ ...machine, timeoutMs: 0 }] }).success).toBe(false);
    expect(protocol.machineResultSchema.safeParse({ machines: [{ ...machine, credentialRef: "private:key" }] }).success).toBe(false);
    const result = { exitCode: 0, stdout: "ok", stderr: "", truncated: false, timedOut: false, cancelled: false };
    expect(protocol.machineResultSchema.safeParse(result).success).toBe(true);
    expect(protocol.machineResultSchema.safeParse({ ...result, stdout: "\u0001".repeat(12000) }).success).toBe(false);
    expect(protocol.machineResultSchema.safeParse({ ...result, stdout: "x".repeat(12001) }).success).toBe(false);
  });
});

describe("trusted account machine execution", () => {
  test("lists the owner's enabled profiles without requiring any Agent binding", async () => {
    const Broker = await broker(), f = fixture({ limits: { timeoutMs: 45_000, maxOutputBytes: 1024, maxConcurrency: 1 } }), other = fixture({ targetId: "other-owner" });
    f.admin.create({ targetId: "disabled", displayName: "Disabled", transport: "ssh", host: "lab.example.test", user: "reader",
      defaultCwd: "/srv/app", enforcement: "supervised", privateKey, knownHosts, enabled: false });
    f.admin.create({ targetId: "retired", displayName: "Retired", transport: "ssh", host: "lab.example.test", user: "reader",
      defaultCwd: "/srv/app", enforcement: "supervised", privateKey, knownHosts });
    f.admin.retire("retired", 1);
    const service = new Broker(f, { spawn() { throw new Error("list must not spawn"); } });
    const result = await service.invoke("list", {}, context());
    expect(result).toEqual({ machines: [{ targetId: "lab-01", displayName: "Lab", configVersion: 1,
      host: "lab.example.test", user: "reader", port: 22, timeoutMs: 45_000 }] });
    expect(other.registry.getTarget("other-owner")).not.toBeNull();
    expect(f.registry.listBindings()).toEqual([]);
  });

  test("starts only fixed SSH argv and quotes the configured remote directory", async () => {
    const Broker = await broker(), f = fixture({ defaultCwd: "/srv/app 'quoted;$()" });
    const command = "printf '$HOME'; touch /srv/app/writable";
    const service = new Broker(f, { spawn(argv, options) {
      expect(argv.slice(0, 5)).toEqual(["/usr/bin/ssh", "-T", "-F", "/dev/null", "-o"]);
      for (const flag of ["BatchMode=yes", "PreferredAuthentications=publickey", "IdentitiesOnly=yes", "IdentityAgent=none",
        "IdentityFile=none", "CertificateFile=none", "ForwardAgent=no", "ClearAllForwardings=yes", "PermitLocalCommand=no",
        "ProxyCommand=none", "ProxyJump=none", "ControlMaster=no", "ControlPath=none", "StrictHostKeyChecking=yes",
        "GlobalKnownHostsFile=/dev/null", "UpdateHostKeys=no", "HashKnownHosts=no"]) expect(argv).toContain(flag);
      expect(argv.slice(-4)).toEqual(["reader", "--", "lab.example.test", "cd '/srv/app '\"'\"'quoted;$()' && " + command]);
      expect(argv[argv.indexOf("-i") + 1]).toStartWith(f.paths.root + "/ssh-target-credentials/");
      expect(options).toEqual({ stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" } });
      return child("/srv/app\n", "", 0);
    } });
    expect(await service.invoke("exec", { ...execArgs, command }, context())).toEqual({ exitCode: 0, stdout: "/srv/app\n",
      stderr: "", truncated: false, timedOut: false, cancelled: false });
  });

  test.each([{ identityFile: "/tmp/key" }, { host: "other" }, { authority: "owner" }, { sshOptions: ["-A"] },
    { command: "" }, { command: "pwd\0" }, { configVersion: 0 }, { timeoutMs: 0 }])("rejects untrusted execution overrides %j", async patch => {
    const Broker = await broker(), f = fixture();
    const service = new Broker(f, { spawn() { throw new Error("invalid input reached SSH"); } });
    await expect(service.invoke("exec", { ...execArgs, ...patch }, context())).rejects.toThrow("machine_invalid_input");
  });

  test.each(["disabled", "retired", "stale", "missing"])("rejects %s profiles before spawning", async failure => {
    const Broker = await broker(), f = fixture();
    if (failure === "disabled") f.admin.update("lab-01", 1, { enabled: false });
    if (failure === "retired") f.admin.retire("lab-01", 1);
    if (failure === "stale") f.admin.update("lab-01", 1, { displayName: "Changed" });
    const service = new Broker(f, { spawn() { throw new Error("unavailable target reached SSH"); } });
    await expect(service.invoke("exec", { ...execArgs, ...(failure === "missing" ? { targetId: "missing" } : {}) }, context()))
      .rejects.toThrow(failure === "stale" ? "machine_config_changed" : failure === "missing" ? "machine_target_unknown" : "machine_unavailable");
  });

  test.each(["updated", "disabled", "retired"])("rechecks a profile %s during execution", async change => {
    const Broker = await broker(), f = fixture(), process = pendingChild(), started = deferred<void>();
    const service = new Broker(f, { spawn() { started.resolve(); return process; } });
    const result = service.invoke("exec", execArgs, context());
    await started.promise;
    if (change === "updated") f.admin.update("lab-01", 1, { displayName: "Changed" });
    if (change === "disabled") f.admin.update("lab-01", 1, { enabled: false });
    if (change === "retired") f.admin.retire("lab-01", 1);
    process.finish();
    await expect(result).rejects.toThrow(change === "updated" ? "machine_config_changed" : "machine_unavailable");
  });

  test("cancellation kills SSH and keeps its concurrency slot until it is reaped", async () => {
    const Broker = await broker(), f = fixture(), process = pendingChild(), started = deferred<void>();
    const controller = new AbortController(); let settled = false;
    const service = new Broker(f, { spawn() { started.resolve(); return process; } });
    const result = service.invoke("exec", execArgs, context(controller.signal)).then(value => { settled = true; return value; });
    await started.promise; controller.abort(); await process.killed;
    expect(settled).toBe(false);
    await expect(service.invoke("exec", execArgs, context())).rejects.toThrow("machine_busy");
    process.reap();
    expect(await result).toMatchObject({ exitCode: null, cancelled: true, timedOut: false });
  });

  test.each(["target", "caller", "deadline"])("applies the %s timeout and waits for process reap", async limit => {
    const Broker = await broker(), f = fixture({ limits: { timeoutMs: limit === "target" ? 5 : 1000, maxOutputBytes: 100, maxConcurrency: 1 } });
    const process = pendingChild();
    const service = new Broker(f, { spawn() { return process; } });
    const result = service.invoke("exec", { ...execArgs, ...(limit === "caller" ? { timeoutMs: 5 } : { timeoutMs: 3000 }) },
      context(undefined, limit === "deadline" ? Date.now() + 10 : null));
    await process.killed; process.reap();
    expect(await result).toMatchObject({ exitCode: null, cancelled: false, timedOut: true });
  });

  test("does not start an already cancelled or expired invocation", async () => {
    const Broker = await broker(), f = fixture(), controller = new AbortController(); controller.abort();
    const service = new Broker(f, { spawn() { throw new Error("cancelled invocation reached SSH"); } });
    await expect(service.invoke("exec", execArgs, context(controller.signal))).rejects.toThrow("machine_cancelled");
    await expect(service.invoke("exec", execArgs, context(undefined, Date.now() - 1))).rejects.toThrow("machine_timed_out");
  });

  test("enforces configured concurrency while allowing another machine", async () => {
    const Broker = await broker(), f = fixture(), active = pendingChild(), started = deferred<void>();
    f.admin.create({ targetId: "lab-02", displayName: "Other", transport: "ssh", host: "lab.example.test", user: "reader",
      defaultCwd: "/srv/app", enforcement: "supervised", privateKey, knownHosts });
    let calls = 0;
    const service = new Broker(f, { spawn() { if (++calls === 1) { started.resolve(); return active; } return child("other"); } });
    const first = service.invoke("exec", execArgs, context()); await started.promise;
    await expect(service.invoke("exec", execArgs, context())).rejects.toThrow("machine_busy");
    expect(await service.invoke("exec", { ...execArgs, targetId: "lab-02" }, context())).toMatchObject({ stdout: "other" });
    active.finish(); await first;
    expect(await service.invoke("exec", execArgs, context())).toMatchObject({ stdout: "other" });
  });

  test("redacts vault secrets, SSH material and account-private paths from both streams", async () => {
    const Broker = await broker(), f = fixture();
    f.credentials.putDingTalkSecret("test:token", "VAULT_TOKEN_SENTINEL");
    const service = new Broker(f, { spawn(argv) {
      const identity = argv[argv.indexOf("-i") + 1]!;
      const hosts = argv.find(value => value.startsWith("UserKnownHostsFile="))!.slice("UserKnownHostsFile=".length);
      const output = ["before", privateKey, "VAULT_TOKEN_SENTINEL", identity, hosts, f.paths.credentialsFile,
        "-----BEGIN RSA PRIVATE KEY-----\nPEM_SENTINEL\n-----END RSA PRIVATE KEY-----", "after"].join("\n");
      return child(output, output);
    } });
    const result = await service.invoke("exec", execArgs, context()), text = JSON.stringify(result);
    for (const secret of [privateKey.trim(), "VAULT_TOKEN_SENTINEL", "PEM_SENTINEL", f.paths.root, "BEGIN RSA PRIVATE KEY"]) expect(text).not.toContain(secret);
    expect(result.stdout).toContain("before"); expect(result.stderr).toContain("after");
  });

  test("returns sanitized SSH stderr and exit 255 instead of hiding the failure", async () => {
    const Broker = await broker(), f = fixture();
    const service = new Broker(f, { spawn() { return child("", "Permission denied (publickey). " + privateKey + f.paths.credentialsFile, 255); } });
    const result = await service.invoke("exec", execArgs, context());
    expect(result.exitCode).toBe(255);
    expect(result.stderr).toContain("Permission denied (publickey).");
    expect(result.stderr).not.toContain(privateKey.trim());
    expect(result.stderr).not.toContain(f.paths.root);
  });

  test("keeps spawn failures safe", async () => {
    const Broker = await broker(), f = fixture();
    const service = new Broker(f, { spawn() { throw new Error(privateKey + f.paths.credentialsFile); } });
    await expect(service.invoke("exec", execArgs, context())).rejects.toThrow("machine_execution_failed");
  });

  test("kills a failed process waiter immediately and finishes with a safe error", async () => {
    const Broker = await broker(), f = fixture(), process = pendingChild();
    const service = new Broker(f, { spawn() { return { ...process, exited: Promise.reject(new Error(f.paths.credentialsFile)) }; } });
    const result = service.invoke("exec", execArgs, context()).catch(error => error);
    try {
      const stopped = await Promise.race([process.killed.then(() => true), Bun.sleep(10).then(() => false)]);
      expect(stopped).toBe(true);
    } finally { process.kill("SIGKILL"); process.reap(); await result; }
    expect(String(await result)).toBe("MachineExecutionError: machine_execution_failed");
  });

  test("rejects missing credentials before starting SSH", async () => {
    const Broker = await broker(), f = fixture();
    const target = f.registry.getTarget("lab-01")!;
    f.credentials.deleteDingTalkSecret(target.credentialRef);
    const service = new Broker(f, { spawn() { throw new Error("missing credentials reached SSH"); } });
    await expect(service.invoke("exec", execArgs, context())).rejects.toThrow("machine_credentials_unavailable");
  });

  test("allows a bounded nonzero remote command exit without returning a transport error", async () => {
    const Broker = await broker(), f = fixture();
    const service = new Broker(f, { spawn() { return child("", "file missing\n", 2); } });
    expect(await service.invoke("exec", execArgs, context())).toEqual({ exitCode: 2, stdout: "", stderr: "file missing\n",
      truncated: false, timedOut: false, cancelled: false });
  });

  test("redacts a key truncated across SSH chunks before returning the bounded prefix", async () => {
    const Broker = await broker(), f = fixture({ limits: { timeoutMs: 1000, maxOutputBytes: 85, maxConcurrency: 1 } });
    const service = new Broker(f, { spawn() {
      return { ...child(), stdout: new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(Buffer.from(privateKey.slice(0, 20))); c.enqueue(Buffer.from(privateKey.slice(20))); c.close();
      } }) };
    } });
    const result = await service.invoke("exec", execArgs, context());
    expect(result.stdout).toBe("[REDACTED]"); expect(result.truncated).toBe(true);
  });

  test("redacts the whole truncated secret prefix when its first characters repeat", async () => {
    const Broker = await broker(), f = fixture({ limits: { timeoutMs: 1000, maxOutputBytes: 22, maxConcurrency: 1 } });
    f.credentials.putDingTalkSecret("test:repeated", "ABCDABCDABCD_SENSITIVE_VALUE");
    const service = new Broker(f, { spawn() { return child("ABCDABCDABCD_SENSITIVE_VALUE"); } });
    const result = await service.invoke("exec", execArgs, context());
    expect(result.stdout).toBe("[REDACTED]"); expect(result.truncated).toBe(true);
  });

  test.each([1, 2, 3])("redacts a truncated secret at a %s-byte output cap", async maximum => {
    const Broker = await broker(), f = fixture({ limits: { timeoutMs: 1000, maxOutputBytes: maximum, maxConcurrency: 1 } });
    f.credentials.putDingTalkSecret("test:short-cap", "XYZ_SHORT_CAP_SECRET");
    const service = new Broker(f, { spawn() { return child("XYZ_SHORT_CAP_SECRET"); } });
    const result = await service.invoke("exec", execArgs, context());
    expect(String(result.stdout)).not.toContain("X"); expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(String(result.stdout))).toBeLessThanOrEqual(maximum);
  });

  test("redacts truncated repeated prefixes separately in stdout and stderr", async () => {
    const Broker = await broker(), f = fixture({ limits: { timeoutMs: 1000, maxOutputBytes: 44, maxConcurrency: 1 } });
    f.credentials.putDingTalkSecret("test:both-streams", "ABCDABCDABCD_SENSITIVE_VALUE");
    const service = new Broker(f, { spawn() {
      return child("out:ABCDABCDABCD_SENSI", "err:ABCDABCDABCD_SENSITIVE_VALUE");
    } });
    const result = await service.invoke("exec", execArgs, context());
    expect(result.stdout).toBe("out:[REDACTED]"); expect(result.stderr).toBe("err:[REDACTED]");
    expect(result.truncated).toBe(true);
  });

  test.each(["target", "json"])("bounds %s output while draining the rest of both streams", async cap => {
    const Broker = await broker(), f = fixture(cap === "target" ? { limits: { timeoutMs: 1000, maxOutputBytes: 17, maxConcurrency: 1 } } : {});
    let drained = 0;
    const stream = () => new ReadableStream<Uint8Array>({ pull(c) {
      drained++; if (drained < 100) c.enqueue(Buffer.from((cap === "json" ? "\u0001" : "雪").repeat(4000))); else c.close();
    } });
    const service = new Broker(f, { spawn() { return { stdout: stream(), stderr: stream(), exited: Promise.resolve(0), kill() {} }; } });
    const result = await service.invoke("exec", execArgs, context());
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(String(result.stdout)) + Buffer.byteLength(String(result.stderr))).toBeLessThanOrEqual(cap === "target" ? 17 : 12000);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65536);
    expect(drained).toBeGreaterThanOrEqual(100);
    expect(String(result.stdout) + String(result.stderr)).not.toContain("\ufffd");
  });
});
