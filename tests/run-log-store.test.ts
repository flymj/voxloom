import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RunLogIdentity, CaptureEvent, RunLogStoreOptions } from "../src/runtime/run-log-store.ts";

// Keep the initial RED an assertion failure, rather than an unresolved-import crash.
const implementation = await import("../src/runtime/run-log-store.ts").catch(() => null);
const roots: string[] = [];
const identity: RunLogIdentity = {
  provider: "synthetic", installationId: "installation-1", bindingEpoch: 7,
  agentId: "agent-1", taskId: "task-1", runId: "run-1", attemptId: "attempt-1",
};
function root() {
  const result = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-run-log-"));
  roots.push(result);
  return result;
}
function store(accountDataRoot: string, options: Partial<RunLogStoreOptions> = {}) {
  expect(implementation).not.toBeNull();
  return new implementation!.RunLogStore({ accountDataRoot, knownSecrets: [], ...options });
}
function archive(logs: ReturnType<typeof store>, id: RunLogIdentity = identity) {
  const exported = logs.export(id);
  return { manifest: exported.manifest, events: Array.from(exported.events) };
}
function event(eventId: string, content: string, stream: CaptureEvent["stream"] = "stdout", source = "adapter") : CaptureEvent {
  return { source, eventId, callId: "call-1", stream, timestamp: 1_800_000_000_000, content };
}
function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return lstatSync(path).isDirectory() ? files(path) : [path];
  });
}
function disk(directory: string) {
  return files(directory).map((path) => readFileSync(path, "utf8")).join("\n");
}
function runDirectory(directory: string) {
  return join(directory, "run-logs", readdirSync(join(directory, "run-logs")).find((name) => /^[a-f0-9]{64}$/.test(name))!);
}
function code(fn: () => unknown, expected: string) {
  expect(implementation).not.toBeNull();
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(implementation!.RunLogCaptureError);
    expect((error as { code: string }).code).toBe(expected);
    return;
  }
  throw new Error(`Expected ${expected}`);
}
afterEach(() => {
  for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("private retained run logs (storage only)", () => {
  test("redacts a split secret reconstructed by producer call despite another call on the same stream", () => {
    const directory = root();
    const logs = store(directory, { knownSecrets: ["SYNTHETIC-credential-秘密"] });
    logs.begin(identity);
    logs.append(identity, { ...event("a1", "SYNTHETIC-"), callId: "A" });
    logs.append(identity, { ...event("b1", "unrelated"), callId: "B" });
    logs.append(identity, { ...event("a2", "credential-秘密"), callId: "A" });
    logs.finish(identity);
    const a = Array.from(logs.export(identity).events).filter((row) => row.callId === "A").map((row) => row.content).join("");
    expect(a).not.toContain("SYNTHETIC-credential-秘密");
    expect(disk(directory)).not.toContain("credential-秘密");
  });

  test("read(limit:1) touches one segment, append does not reread history, and export is lazy", () => {
    const logs = store(root());
    logs.begin(identity);
    for (let index = 0; index < 40; index++) logs.append(identity, event(String(index), `${index}:body`));
    const reads = spyOn(fs, "readFileSync");
    try {
      const page = logs.read(identity, { limit: 1 });
      expect(page.events[0]!.content).toBe("0:body");
      expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
      reads.mockClear();
      logs.append(identity, event("40", "40:body"));
      expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
      reads.mockClear();
      const exported = logs.export(identity);
      expect(reads.mock.calls.length).toBe(1);
      const iterator = exported.events[Symbol.iterator]();
      expect(iterator.next().value?.content).toBe("0:body");
      expect(reads.mock.calls.length).toBe(2);
      expect(Array.from(iterator)).toHaveLength(40);
    } finally { reads.mockRestore(); }
  });

  test("losslessly fragments 262144-byte producer chunks and deduplicates whole chunks", () => {
    const logs = store(root());
    logs.begin(identity);
    const content = "🙂".repeat(65_536);
    const capture = event("large", content);
    logs.append(identity, capture);
    const before = logs.manifest(identity);
    expect(logs.append(identity, capture).duplicate).toBe(true);
    expect(logs.manifest(identity)).toEqual(before);
    logs.append(identity, event("next", "next"));
    logs.finish(identity);
    const rows = Array.from(logs.export(identity).events);
    const large = rows.filter((row) => row.eventId === "large");
    expect(large.length).toBeGreaterThan(1);
    expect(large.map((row) => row.content).join("")).toBe(content);
    expect(large.every((row) => Buffer.byteLength(row.content) <= 65_536)).toBe(true);
    expect(rows.at(-1)!.streamOffset).toBe(262_144);
    expect(logs.manifest(identity).inputBytes).toBe(262_148);
  });

  test("masked inactive prefixes never block safe output behind unrelated active streams", () => {
    const directory = root();
    const logs = store(directory, { knownSecrets: ["SYNTHETIC-credential-秘密"] });
    logs.begin(identity);
    logs.append(identity, event("prefix", "SYNTHETIC-", "stdout"));
    logs.append(identity, event("suffix", "credential-秘密", "stderr"));
    for (let index = 0; index < 16; index++) logs.append(identity, event(`safe-${index}`, "x".repeat(65_536), "stderr"));
    expect(logs.manifest(identity).retainedContentBytes).toBeGreaterThanOrEqual(1024 * 1024);
    expect(logs.manifest(identity).pendingBytes).toBe(0);
    logs.finish(identity);
    expect(Array.from(logs.export(identity).events).filter((row) => row.eventId.startsWith("safe-")).map((row) => row.content).join("")).toBe("x".repeat(1024 * 1024));
    expect(disk(directory)).not.toContain("credential-秘密");
  });

  test("authorized recovery reconciles a valid durable segment beyond the last committed manifest", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    writer.append(identity, event("first", "early"));
    const path = join(runDirectory(directory), "manifest.json");
    const previous = readFileSync(path, "utf8");
    writer.append(identity, event("orphan", "durable orphan"));
    writeFileSync(path, previous); // Crash after durable segment, before manifest commit.
    const recovery = store(directory, { authorizeRecovery: () => true });
    expect(recovery.recover(identity).status).toBe("incomplete");
    expect(Array.from(recovery.export(identity).events).map((row) => row.content)).toEqual(["early", "durable orphan"]);
    expect(recovery.manifest(identity).gaps[0]!.reason).toBe("interrupted");
    code(() => writer.append(identity, event("stale", "must not write")), "SEALED");
  });

  test("live capture failure remains incomplete even when no failure manifest can be written", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("first", "early"));
    const run = runDirectory(directory);
    chmodSync(run, 0o500);
    try {
      code(() => logs.append(identity, event("failed", "lost")), "WRITE_FAILED");
      expect(logs.manifest(identity).status).toBe("incomplete");
      expect(logs.manifest(identity).gaps[0]!.reason).toBe("write_failed");
      expect(logs.manifest(identity).gaps[0]!.bytes).toBe(4);
    } finally { chmodSync(run, 0o700); }
  });

  test("normal begin never takes over a live writer; recovery requires explicit owner fencing", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    writer.append(identity, event("1", "early"));
    const other = store(directory);
    expect(other.begin(identity).status).toBe("recording");
    code(() => other.append(identity, event("2", "not mine")), "NOT_OWNER");
    code(() => other.begin({ ...identity, runId: "other-run" }), "NOT_OWNER");
    code(() => other.recover(identity), "RECOVERY_DENIED");
    writer.append(identity, event("2", "still alive"));
    const fenced: string[] = [];
    const recovery = store(directory, { authorizeRecovery: ({ ownerId }) => { fenced.push(ownerId); return true; } });
    expect(recovery.recover(identity).status).toBe("incomplete");
    expect(fenced).toHaveLength(1);
    code(() => writer.append(identity, event("3", "fenced")), "SEALED");
  });

  test("recovery retains valid fragments of a partially persisted producer chunk", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    writer.append(identity, event("early", "early"));
    const path = join(runDirectory(directory), "manifest.json");
    const previous = readFileSync(path, "utf8");
    writer.append(identity, event("large", "x".repeat(262_144)));
    const segments = writer.manifest(identity).segments;
    writeFileSync(path, previous);
    // Two valid orphan fragments, then an interrupted/invalid fragment.
    writeFileSync(join(runDirectory(directory), segments[3]!.file), "{", { mode: 0o600 });
    rmSync(join(runDirectory(directory), segments[4]!.file));
    const recovery = store(directory, { authorizeRecovery: () => true });
    const manifest = recovery.recover(identity);
    expect(manifest.status).toBe("incomplete");
    expect(manifest.retainedEventCount).toBe(1);
    expect(manifest.eventCount).toBe(2);
    expect(manifest.uncommittedSegments).toBe(1);
    expect(archive(recovery).events.map((row) => row.content).join("")).toBe(`early${"x".repeat(131_072)}`);
    expect(archive(store(directory)).manifest).toEqual(manifest);
  });

  test("account quota includes durable orphan and temporary files after a manifest write failure", () => {
    const directory = root();
    const logs = store(directory, { maxRunBytes: 50_000, maxAccountBytes: 20_000 });
    logs.begin(identity);
    const failedManifest = join(runDirectory(directory), "manifest.json");
    const other = { ...identity, runId: "other" };
    logs.begin(other);
    const originalRename = fs.renameSync;
    let interrupted = false;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === failedManifest && !interrupted) { interrupted = true; throw new Error("synthetic write interruption"); }
      return originalRename(from, to);
    });
    try { code(() => logs.append(identity, event("orphan", "p".repeat(8000))), "WRITE_FAILED"); }
    finally { rename.mockRestore(); }
    expect(interrupted).toBe(true);
    code(() => logs.append(other, event("next", "q".repeat(9000))), "ACCOUNT_LIMIT");
    expect(logs.manifest(other).gaps[0]!.reason).toBe("account_limit");
  });

  test("repeated failed initialization rolls back unpublished files while another run stays active", () => {
    const directory = root();
    const logs = store(directory, { maxRunBytes: 20_000, maxAccountBytes: 6000 });
    logs.begin(identity);
    const activeManifest = join(runDirectory(directory), "manifest.json");
    const originalRename = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to !== activeManifest) throw new Error("synthetic initial manifest rename failure");
      return originalRename(from, to);
    });
    try {
      for (let index = 0; index < 12; index++) code(() => logs.begin({ ...identity, runId: `failed-${index}` }), "WRITE_FAILED");
    } finally { rename.mockRestore(); }
    const archiveRoot = join(directory, "run-logs");
    expect(readdirSync(archiveRoot).filter((name) => lstatSync(join(archiveRoot, name)).isDirectory())).toHaveLength(1);
    expect(files(directory).reduce((total, path) => total + lstatSync(path).size, 0)).toBeLessThan(6000);
    logs.append(identity, event("after", "after"));
    const retried = { ...identity, runId: "failed-0" };
    expect(logs.begin(retried).status).toBe("recording");
    logs.append(retried, event("retry", "retry"));
    logs.finish(retried);
    code(() => logs.append(identity, event("limit", "x".repeat(4096))), "ACCOUNT_LIMIT");
    expect(archive(logs).events.map((row) => row.content)).toEqual(["after"]);
    expect(archive(logs, retried).events[0]!.content).toBe("retry");
  });

  test("failed initialization preserves unowned files and recounts surviving bytes before another append", () => {
    const directory = root();
    const options = { maxRunBytes: 20_000, maxAccountBytes: 6000 };
    const logs = store(directory, options);
    logs.begin(identity);
    const activeManifest = join(runDirectory(directory), "manifest.json");
    const failed = { ...identity, runId: "unpublished-with-unowned-file" };
    let failedDirectory = "";
    const originalRename = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to !== activeManifest) {
        failedDirectory = dirname(String(to));
        writeFileSync(join(failedDirectory, "unowned.bin"), "f".repeat(6000), { mode: 0o600 });
        throw new Error("synthetic initial manifest rename failure");
      }
      return originalRename(from, to);
    });
    try { code(() => logs.begin(failed), "WRITE_FAILED"); }
    finally { rename.mockRestore(); }
    expect(readFileSync(join(failedDirectory, "unowned.bin"), "utf8")).toBe("f".repeat(6000));
    code(() => logs.append(identity, event("after", "must count retained initialization bytes")), "ACCOUNT_LIMIT");
    const recovery = store(directory, { ...options, authorizeRecovery: () => true });
    expect(recovery.recover(failed).status).toBe("incomplete");
    expect(recovery.manifest(failed).gaps.some((gap) => gap.detail.includes("initialization"))).toBe(true);
    expect(readFileSync(join(failedDirectory, "unowned.bin"), "utf8")).toBe("f".repeat(6000));
    code(() => recovery.begin({ ...identity, runId: "no-budget" }), "ACCOUNT_LIMIT");
  });

  test("failed initialization with refused cleanup is explicitly recoverable after the fault is removed", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    const activeManifest = join(runDirectory(directory), "manifest.json");
    const failed = { ...identity, runId: "unpublished-readonly" };
    let failedDirectory = "";
    const originalRename = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to !== activeManifest) {
        failedDirectory = dirname(String(to));
        chmodSync(failedDirectory, 0o500);
        throw new Error("synthetic initial manifest rename failure");
      }
      return originalRename(from, to);
    });
    try { code(() => logs.begin(failed), "WRITE_FAILED"); }
    finally { rename.mockRestore(); chmodSync(failedDirectory, 0o700); }
    const recovery = store(directory, { authorizeRecovery: () => true });
    const recovered = recovery.recover(failed);
    expect(recovered.status).toBe("incomplete");
    expect(recovered.gaps.some((gap) => gap.detail.includes("initialization"))).toBe(true);
    expect(recovery.begin(failed).status).toBe("incomplete");
    expect(archive(recovery, failed).events).toEqual([]);
    code(() => recovery.finish(failed), "SEALED");
    expect(readdirSync(failedDirectory).some((name) => name.startsWith(".manifest-"))).toBe(true);
  });

  test("failed initialization preserves recovery metadata when the archive parent is unwritable", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    const activeManifest = join(runDirectory(directory), "manifest.json");
    const archiveRoot = join(directory, "run-logs");
    const failed = { ...identity, runId: "unpublished-parent-readonly" };
    const originalRename = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to !== activeManifest) { chmodSync(archiveRoot, 0o500); throw new Error("synthetic initialization fault"); }
      return originalRename(from, to);
    });
    try { code(() => logs.begin(failed), "WRITE_FAILED"); }
    finally { rename.mockRestore(); chmodSync(archiveRoot, 0o700); }
    const recovery = store(directory, { authorizeRecovery: () => true });
    expect(recovery.recover(failed).status).toBe("incomplete");
  });

  test("failed initialization restores recovery metadata if removing its empty directory fails", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    const activeManifest = join(runDirectory(directory), "manifest.json");
    const failed = { ...identity, runId: "unpublished-rmdir-fault" };
    let failedDirectory = "";
    const originalRename = fs.renameSync;
    const originalRmdir = fs.rmdirSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to !== activeManifest) { failedDirectory = dirname(String(to)); throw new Error("synthetic initialization fault"); }
      return originalRename(from, to);
    });
    const rmdir = spyOn(fs, "rmdirSync").mockImplementation((path, options) => {
      if (String(path) === failedDirectory) throw new Error("synthetic directory removal fault");
      return originalRmdir(path, options);
    });
    try { code(() => logs.begin(failed), "WRITE_FAILED"); }
    finally { rename.mockRestore(); rmdir.mockRestore(); }
    code(() => store(directory).recover(failed), "RECOVERY_DENIED");
    const recovery = store(directory, { authorizeRecovery: () => true });
    expect(recovery.recover(failed).status).toBe("incomplete");
    expect(recovery.manifest(failed).gaps[0]!.detail).toContain("initialization");
  });

  test("failed initialization never rolls back a manifest already published before the error", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    const activeManifest = join(runDirectory(directory), "manifest.json");
    const failed = { ...identity, runId: "published-before-error" };
    let published = "";
    const originalRename = fs.renameSync;
    const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      originalRename(from, to);
      if (to !== activeManifest) { published = String(to); throw new Error("synthetic post-rename failure"); }
    });
    try { code(() => logs.begin(failed), "WRITE_FAILED"); }
    finally { rename.mockRestore(); }
    const content = readFileSync(published, "utf8");
    expect(logs.begin(failed).status).toBe("recording");
    expect(readFileSync(published, "utf8")).toBe(content);
    logs.finish(identity);
    const recovery = store(directory, { authorizeRecovery: () => true });
    expect(recovery.recover(failed).status).toBe("incomplete");
    expect(existsSync(published)).toBe(true);
  });

  test("failed initialization cleanup refuses replaced directories and changed account owners", () => {
    for (const replacement of ["directory", "owner"] as const) {
      const directory = root();
      const logs = store(directory);
      logs.begin(identity);
      const activeManifest = join(runDirectory(directory), "manifest.json");
      const failed = { ...identity, runId: "replaced-initialization" };
      let failedDirectory = "";
      const originalRename = fs.renameSync;
      const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to !== activeManifest) {
          failedDirectory = dirname(String(to));
          if (replacement === "directory") {
            originalRename(failedDirectory, `${failedDirectory}-original`);
            mkdirSync(failedDirectory, { mode: 0o700 });
            writeFileSync(join(failedDirectory, "foreign"), "preserve replacement", { mode: 0o600 });
          } else {
            writeFileSync(join(directory, "run-logs", ".writer.json"), JSON.stringify({ ownerId: "f".repeat(64) }));
          }
          throw new Error("synthetic replacement before initial rename");
        }
        return originalRename(from, to);
      });
      try { code(() => logs.begin(failed), "WRITE_FAILED"); }
      finally { rename.mockRestore(); }
      expect(existsSync(failedDirectory)).toBe(true);
      if (replacement === "directory") {
        expect(readFileSync(join(failedDirectory, "foreign"), "utf8")).toBe("preserve replacement");
        expect(readdirSync(`${failedDirectory}-original`)).toHaveLength(1);
      } else {
        expect(readdirSync(failedDirectory)).toHaveLength(1);
        expect(JSON.parse(readFileSync(join(directory, "run-logs", ".writer.json"), "utf8")).ownerId).toBe("f".repeat(64));
      }
    }
  });

  test("failed lock acquisition releases its lock so a fresh instance can recover", () => {
    const directory = root();
    const first = store(directory);
    first.begin(identity);
    first.append(identity, event("1", "retained"));
    first.finish(identity);
    const path = join(runDirectory(directory), "manifest.json");
    const original = readFileSync(path, "utf8");
    writeFileSync(path, "{}");
    const attempted = store(directory);
    code(() => attempted.begin({ ...identity, runId: "new-run" }), "CORRUPT");
    writeFileSync(path, original);
    expect(existsSync(join(directory, "run-logs", ".writer.json"))).toBe(false);
    const fresh = store(directory, { authorizeRecovery: () => true });
    expect(fresh.recover(identity).status).toBe("complete");
    expect(archive(fresh).events[0]!.content).toBe("retained");
  });

  test("failed recovery manifest write releases its lock and permits fresh recovery", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    writer.append(identity, event("1", "retained"));
    const run = runDirectory(directory);
    const recovery = store(directory, { authorizeRecovery: () => true });
    chmodSync(run, 0o500);
    try {
      code(() => recovery.recover(identity), "WRITE_FAILED");
      expect(recovery.manifest(identity).status).toBe("incomplete");
    } finally { chmodSync(run, 0o700); }
    expect(existsSync(join(directory, "run-logs", ".writer.json"))).toBe(false);
    const fresh = store(directory, { authorizeRecovery: () => true });
    expect(fresh.recover(identity).status).toBe("incomplete");
    expect(archive(fresh).events[0]!.content).toBe("retained");
  });

  test("recovery fences the actual account lock owner rather than the run's historical owner", () => {
    const directory = root();
    const historical = store(directory);
    const historicalOwner = historical.begin(identity).ownerId;
    historical.finish(identity);
    const active = store(directory);
    const another = { ...identity, runId: "active-other" };
    const actualOwner = active.begin(another).ownerId;
    expect(actualOwner).not.toBe(historicalOwner);
    const fenced: string[] = [];
    const recovery = store(directory, {
      authorizeRecovery: ({ ownerId }) => { fenced.push(ownerId); return ownerId === actualOwner; },
    });
    expect(recovery.recover(identity).status).toBe("complete");
    expect(fenced).toEqual([actualOwner]);
    code(() => active.append(another, event("1", "fenced owner")), "NOT_OWNER");
  });

  test("recovery refuses same-owner lock replacement during authorization without deleting it", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    const lock = join(directory, "run-logs", ".writer.json");
    const original = readFileSync(lock, "utf8");
    let replacementInode = 0;
    const recovery = store(directory, { authorizeRecovery: () => {
      const replacement = join(directory, "run-logs", ".replacement.tmp");
      writeFileSync(replacement, original, { mode: 0o600 });
      renameSync(replacement, lock);
      replacementInode = lstatSync(lock).ino;
      return true;
    } });
    code(() => recovery.recover(identity), "NOT_OWNER");
    expect(lstatSync(lock).ino).toBe(replacementInode);
    expect(readFileSync(lock, "utf8")).toBe(original);
    expect(writer.manifest(identity).status).toBe("recording");
  });

  test("recovery rechecks full stored identity after the fencing callback", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    const path = join(runDirectory(directory), "manifest.json");
    const recovery = store(directory, { authorizeRecovery: () => {
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      manifest.identity.agentId = "0".repeat(64);
      writeFileSync(path, JSON.stringify(manifest));
      return true;
    } });
    code(() => recovery.recover(identity), "IDENTITY_MISMATCH");
    expect(existsSync(join(directory, "run-logs", ".writer.json"))).toBe(true);
  });

  test("Unicode-leading secret masking never leaves an orphan low surrogate", () => {
    for (const interleave of [false, true]) {
      const directory = root();
      const secret = "🙂-synthetic-secret";
      const logs = store(directory, { knownSecrets: [secret] });
      logs.begin(identity);
      logs.append(identity, event("high", "\ud83d"));
      if (interleave) logs.append(identity, { ...event("other", "other call\n"), callId: "other" });
      logs.append(identity, event("low", "\ude80 safe rocket"));
      logs.append(identity, event("whole", " 🚀 intact rocket"));
      logs.finish(identity);
      const exported = archive(logs);
      const output = exported.events.map((row) => row.content).join("");
      expect(output.isWellFormed()).toBe(true);
      expect(Buffer.from(output, "utf8").toString("utf8")).toBe(output);
      expect(output).toContain("safe rocket");
      expect(output).toContain("🚀 intact rocket");
      expect(exported.manifest.status).toBe("complete");
      for (const segment of exported.manifest.segments) {
        const stored = JSON.parse(readFileSync(join(runDirectory(directory), segment.file), "utf8"));
        const content: string = stored.body.content;
        expect(content.isWellFormed()).toBe(true);
        expect(Buffer.from(content, "utf8").toString("utf8")).toBe(content);
      }
      expect(disk(directory)).not.toContain(secret);
    }
  });

  test("a credential created after construction is masked in a run begun later", () => {
    const directory = root();
    const secrets = ["SYNTHETIC-boot-secret"];
    // The archive is retained and exportable, so the redaction set must be read
    // when a run starts, not sampled once when the process booted.
    const logs = store(directory, { knownSecrets: (): readonly string[] => secrets });
    secrets.push("SYNTHETIC-rotated-secret");
    logs.begin(identity);
    logs.append(identity, event("e1", "token SYNTHETIC-rotated-secret plus SYNTHETIC-boot-secret"));
    logs.finish(identity);
    const output = archive(logs).events.map((row) => row.content).join("");
    expect(output).toContain("token");
    expect(output).not.toContain("SYNTHETIC-rotated-secret");
    expect(output).not.toContain("SYNTHETIC-boot-secret");
    expect(disk(directory)).not.toContain("SYNTHETIC-rotated-secret");
  });

  test("a credential rotated mid-run is masked from the next appended event", () => {
    const directory = root();
    const secrets = ["SYNTHETIC-boot-secret"];
    const logs = store(directory, { knownSecrets: (): readonly string[] => secrets });
    logs.begin(identity);
    logs.append(identity, event("e1", "before SYNTHETIC-boot-secret"));
    secrets.push("SYNTHETIC-midrun-secret");
    logs.append(identity, event("e2", "after SYNTHETIC-midrun-secret"));
    logs.finish(identity);
    const output = archive(logs).events.map((row) => row.content).join("");
    expect(output).toContain("before");
    expect(output).toContain("after");
    expect(output).not.toContain("SYNTHETIC-midrun-secret");
    expect(output).not.toContain("SYNTHETIC-boot-secret");
    expect(disk(directory)).not.toContain("SYNTHETIC-midrun-secret");
  });

  test("two interleaved surrogate pairs preserve music independently of a masked rocket", () => {
    const logs = store(root(), { knownSecrets: ["🙂-synthetic-secret"] });
    logs.begin(identity);
    logs.append(identity, { ...event("a-high", "\ud834"), callId: "A" });
    logs.append(identity, { ...event("b-high", "\ud83d"), callId: "B" });
    logs.append(identity, { ...event("a-low", "\udd1e safe music"), callId: "A" });
    logs.append(identity, { ...event("b-low", "\ude80 safe rocket"), callId: "B" });
    logs.finish(identity);
    const rows = archive(logs).events;
    const music = rows.filter((row) => row.callId === "A").map((row) => row.content).join("");
    const rocket = rows.filter((row) => row.callId === "B").map((row) => row.content).join("");
    expect(music).toBe("𝄞 safe music");
    expect(rocket).toContain("safe rocket");
    for (const content of [music, rocket]) {
      expect(content.isWellFormed()).toBe(true);
      expect(Buffer.from(content, "utf8").toString("utf8")).toBe(content);
    }
  });

  test("surrogate continuation is isolated by source, call and stream in every ordered interleaving", () => {
    const producers = [
      [{ source: "shared", callId: "A", stream: "stdout" }, { source: "shared", callId: "B", stream: "stdout" }],
      [{ source: "left", callId: "same", stream: "stdout" }, { source: "right", callId: "same", stream: "stdout" }],
      [{ source: "shared", callId: "same", stream: "stdout" }, { source: "shared", callId: "same", stream: "stderr" }],
    ] as const;
    // All six merges of A-high/A-low and B-high/B-low preserving producer order.
    const orders = [[0, 1, 2, 3], [0, 1, 3, 2], [0, 2, 1, 3], [1, 0, 2, 3], [1, 0, 3, 2], [1, 3, 0, 2]] as const;
    for (const pair of producers) {
      for (const order of orders) {
        const logs = store(root(), { knownSecrets: ["🙂-synthetic-secret"] });
        logs.begin(identity);
        const frames: CaptureEvent[] = [
          { ...event("a-high", "\ud834"), ...pair[0] },
          { ...event("b-high", "\ud83d"), ...pair[1] },
          { ...event("a-low", "\udd1e safe music"), ...pair[0] },
          { ...event("b-low", "\ude80 safe rocket"), ...pair[1] },
        ];
        for (const index of order) logs.append(identity, frames[index]!);
        logs.finish(identity);
        const exported = archive(logs);
        expect(exported.manifest.status).toBe("complete");
        const reconstructed = pair.map((producer) => exported.events
          .filter((row) => row.source === producer.source && row.callId === producer.callId && row.stream === producer.stream)
          .map((row) => row.content).join(""));
        expect(reconstructed[0]).toBe("𝄞 safe music");
        expect(reconstructed[1]).toContain("safe rocket");
        for (const content of reconstructed) {
          expect(content.isWellFormed()).toBe(true);
          expect(Buffer.from(content, "utf8").toString("utf8")).toBe(content);
        }
      }
    }
  });

  test("broader lanes never synthesize a scalar from another producer's low-only chunk", () => {
    const logs = store(root(), { knownSecrets: ["🙂-synthetic-secret"] });
    logs.begin(identity);
    logs.append(identity, { ...event("a-high", "\ud834"), callId: "A" });
    logs.append(identity, { ...event("b-high", "\ud83d"), callId: "B" });
    logs.append(identity, { ...event("a-low", "\ude42"), callId: "A" });
    logs.append(identity, { ...event("b-low", "\ude80 safe rocket"), callId: "B" });
    logs.finish(identity);
    const rows = archive(logs).events;
    const a = rows.filter((row) => row.callId === "A").map((row) => row.content).join("");
    const b = rows.filter((row) => row.callId === "B").map((row) => row.content).join("");
    expect(a).toBe("\ud834\ude42");
    expect(b).toContain("safe rocket");
    for (const content of [a, b]) {
      expect(content.isWellFormed()).toBe(true);
      expect(Buffer.from(content, "utf8").toString("utf8")).toBe(content);
    }
  });

  test("low-only scalar boundary matrix preserves each producer across broad matching lanes", () => {
    const producers = [
      [{ source: "shared", callId: "A", stream: "stdout" }, { source: "shared", callId: "B", stream: "stdout" }],
      [{ source: "left", callId: "same", stream: "stdout" }, { source: "right", callId: "same", stream: "stdout" }],
      [{ source: "shared", callId: "same", stream: "stdout" }, { source: "shared", callId: "same", stream: "stderr" }],
    ] as const;
    const orders = [[0, 1, 2, 3], [0, 1, 3, 2], [0, 2, 1, 3], [1, 0, 2, 3], [1, 0, 3, 2], [1, 3, 0, 2]] as const;
    for (const pair of producers) for (const high of [0xd834, 0xd83c, 0xd83e]) for (const low of [0xde42, 0xdd1e, 0xde80]) for (const order of orders) {
      const directory = root();
      const logs = store(directory, { knownSecrets: ["🙂-synthetic-secret"] });
      logs.begin(identity);
      const frames: CaptureEvent[] = [
        { ...event("a-high", String.fromCharCode(high)), ...pair[0] },
        { ...event("b-high", "\ud83d"), ...pair[1] },
        { ...event("a-low", String.fromCharCode(low)), ...pair[0] },
        { ...event("b-low", "\ude80 safe rocket"), ...pair[1] },
      ];
      for (const index of order) logs.append(identity, frames[index]!);
      logs.finish(identity);
      const exported = archive(logs);
      expect(exported.manifest.status).toBe("complete");
      expect(exported.manifest.inputBytes).toBe(frames.reduce((total, frame) => total + Buffer.byteLength(frame.content), 0));
      const reconstructed = pair.map((producer) => exported.events
        .filter((row) => row.source === producer.source && row.callId === producer.callId && row.stream === producer.stream)
        .map((row) => row.content).join(""));
      expect(reconstructed[0]).toBe(String.fromCharCode(high, low));
      expect(reconstructed[1]).toContain("safe rocket");
      for (const content of reconstructed) {
        expect(content.isWellFormed()).toBe(true);
        expect(Buffer.from(content, "utf8").toString("utf8")).toBe(content);
      }
      expect(disk(directory)).not.toContain("🙂-synthetic-secret");
    }
  });

  test("broader lanes still match well-formed Unicode and ASCII spans across events", () => {
    for (const [prefix, suffix] of [["🙂-synthetic-", "secret"], ["fixture-", "credential"]]) {
      const directory = root();
      const secret = prefix! + suffix!;
      const logs = store(directory, { knownSecrets: [secret] });
      logs.begin(identity);
      logs.append(identity, { ...event("first", prefix!, "stdout"), callId: "A" });
      logs.append(identity, { ...event("last", suffix!, "stderr"), callId: "B" });
      logs.finish(identity);
      const output = archive(logs).events.map((row) => row.content).join("");
      expect(output).toBe("[REDACTED][REDACTED]");
      expect(output.isWellFormed()).toBe(true);
      expect(Buffer.from(output, "utf8").toString("utf8")).toBe(output);
      expect(disk(directory)).not.toContain(secret);
    }
  });

  test("retry after a failed ownership quota scan cannot forget historical account bytes", () => {
    const directory = root();
    const options = { maxRunBytes: 30_000, maxAccountBytes: 12_000 };
    const first = store(directory, options);
    first.begin(identity);
    first.append(identity, event("first", "x".repeat(6000)));
    first.finish(identity);
    const path = join(runDirectory(directory), "manifest.json");
    const original = readFileSync(path, "utf8");
    writeFileSync(path, "{}");
    const next = store(directory, options);
    const another = { ...identity, runId: "retry" };
    code(() => next.begin(another), "CORRUPT");
    writeFileSync(path, original);
    next.begin(another);
    code(() => next.append(another, event("next", "y".repeat(6000))), "ACCOUNT_LIMIT");
  });

  test("same-instance recovery fences every old account recording, not only the selected run", () => {
    const logs = store(root(), { authorizeRecovery: () => true });
    const another = { ...identity, runId: "other-active" };
    logs.begin(identity);
    logs.begin(another);
    logs.append(another, event("1", "early"));
    logs.recover(identity);
    code(() => logs.append(another, event("2", "old owner")), "NOT_OWNER");
    expect(logs.manifest(another).status).toBe("recording");
  });

  test("a live failure overlay yields to a newer durable authorized recovery manifest", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    writer.append(identity, event("1", "early"));
    const run = runDirectory(directory);
    chmodSync(run, 0o500);
    try { code(() => writer.append(identity, event("2", "lost")), "WRITE_FAILED"); }
    finally { chmodSync(run, 0o700); }
    const recovered = store(directory, { authorizeRecovery: () => true }).recover(identity);
    expect(writer.manifest(identity)).toEqual(recovered);
  });

  test("same-size valid-JSON content corruption is caught by the segment digest", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("1", "EARLY"));
    logs.finish(identity);
    const segment = logs.manifest(identity).segments[0]!;
    const path = join(runDirectory(directory), segment.file);
    const original = readFileSync(path, "utf8");
    const corrupted = original.replace("EARLY", "WRONG");
    expect(Buffer.byteLength(corrupted)).toBe(Buffer.byteLength(original));
    expect(() => JSON.parse(corrupted)).not.toThrow();
    writeFileSync(path, corrupted);
    code(() => Array.from(logs.export(identity).events), "CORRUPT");
  });

  test("archives first/middle/last stdout and stderr beyond a preview and verifies bounded pages", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    const contents = Array.from({ length: 12 }, (_, index) => `${index}:早中晚🙂:${"x".repeat(2048)}\n`);
    contents.forEach((content, index) => logs.append(identity, event(String(index), content, index % 2 ? "stderr" : "stdout")));
    const first = logs.read(identity, { limit: 3 });
    expect(first.events.map((row) => row.content)).toEqual(contents.slice(0, 3));
    expect(first.nextCursor).not.toBeNull();
    logs.finish(identity);
    const exported = archive(logs);
    expect(exported.events.map((row) => row.content)).toEqual(contents);
    expect(exported.events.map((row) => row.sequence)).toEqual(contents.map((_, index) => index));
    expect(exported.events[2]!.streamOffset).toBe(Buffer.byteLength(contents[0]!));
    expect(exported.events[2]!.sourceOffset).toBe(2);
    expect(exported.manifest.inputBytes).toBe(Buffer.byteLength(contents.join("")));
    expect(exported.manifest.status).toBe("complete");
    expect(exported.manifest.pendingBytes).toBe(0);
    expect(logs.read(identity, { cursor: first.nextCursor!, limit: 3 }).events.map((row) => row.content)).toEqual(contents.slice(3, 6));
    code(() => logs.read(identity, { limit: 501 }), "INVALID_ARGUMENT");
    code(() => logs.read(identity, { cursor: "../elsewhere" }), "INVALID_CURSOR");
    for (const segment of exported.manifest.segments) {
      const path = join(runDirectory(directory), segment.file);
      expect(lstatSync(path).size).toBe(segment.bytes);
      expect(segment.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(segment.sourceRefs.length).toBeGreaterThan(0);
    }
  });

  test("does not persist known secrets or their split halves, including interleaved streams and metadata", () => {
    const directory = root();
    const secret = "SYNTHETIC-credential-秘密";
    const logs = store(directory, { knownSecrets: [secret] });
    const privateIdentity = { ...identity, installationId: secret };
    logs.begin(privateIdentity);
    logs.append(privateIdentity, { ...event(secret, "prefix SYNTHETIC-"), callId: secret, source: secret });
    expect(disk(directory)).not.toContain("SYNTHETIC-");
    logs.append(privateIdentity, event("interleaved", "other stream\n", "stderr"));
    logs.append(privateIdentity, event("end", "credential-秘密 suffix🙂", "stdout", secret));
    logs.append(privateIdentity, event("cross-1", "SYNTHETIC-", "stdout"));
    logs.append(privateIdentity, event("cross-2", "credential-秘密", "stderr"));
    logs.append(privateIdentity, event("partial", "SYNTHETIC-", "stderr"));
    logs.markIncomplete(privateIdentity, `operator closed ${secret}`);
    const all = disk(directory);
    for (const value of [secret, "SYNTHETIC-", "credential-秘密"]) expect(all).not.toContain(value);
    const exported = archive(logs, privateIdentity);
    expect(exported.events.map((row) => row.content).join("")).toContain("suffix🙂");
    expect(exported.events.map((row) => row.content).join("")).toContain("[REDACTED]");
    expect(exported.manifest.gaps[0]!.detail).toBe("operator closed [REDACTED]");
    expect(files(directory).join("\n")).not.toContain(secret);
  });

  test("flushes safely at finish and preserves Unicode split between capture chunks", () => {
    const directory = root();
    const logs = store(directory, { knownSecrets: ["unique-secret"] });
    logs.begin(identity);
    logs.append(identity, event("0", "hello \ud83d"));
    logs.append(identity, event("1", "\ude42world unique-"));
    logs.finish(identity);
    const output = archive(logs).events.map((row) => row.content).join("");
    expect(output).toBe("hello 🙂world [REDACTED]");
    expect(disk(directory)).not.toContain("unique-");
  });

  test("deduplicates by namespace and event ID, refuses changed content, and does not recharge replay", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    const original = event("1", "first");
    expect(logs.append(identity, original).duplicate).toBe(false);
    const before = logs.manifest(identity);
    expect(logs.append(identity, original).duplicate).toBe(true);
    expect(logs.manifest(identity)).toEqual(before);
    code(() => logs.append(identity, event("1", "changed")), "EVENT_CONFLICT");
    logs.append(identity, event("1", "another namespace", "stdout", "second"));
    logs.finish(identity);
    const reopened = store(directory);
    expect(archive(reopened).events).toHaveLength(2);
    code(() => reopened.append(identity, original), "SEALED");
    expect(reopened.manifest(identity).inputBytes).toBe(before.inputBytes + Buffer.byteLength("another namespace"));
  });

  test("completed and incomplete logs survive reopen without silent promotion", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("1", "retained"));
    logs.markIncomplete(identity, "adapter disconnected");
    const reopened = store(directory);
    expect(reopened.begin(identity).status).toBe("incomplete");
    expect(archive(reopened).events[0]!.content).toBe("retained");
    code(() => reopened.finish(identity), "SEALED");
    code(() => reopened.append(identity, event("2", "late")), "SEALED");
    expect(reopened.manifest(identity).gaps[0]!.reason).toBe("explicit");
  });

  test("a separate inspector cannot seal or append to a live writer's recording", () => {
    const directory = root();
    const writer = store(directory);
    writer.begin(identity);
    writer.append(identity, event("1", "early"));
    const inspector = store(directory);
    expect(inspector.manifest(identity).status).toBe("recording");
    expect(inspector.read(identity).events[0]!.content).toBe("early");
    expect(inspector.export(identity).manifest.status).toBe("recording");
    code(() => inspector.append(identity, event("2", "not the owner")), "NOT_OWNER");
    code(() => inspector.finish(identity), "NOT_OWNER");
    code(() => inspector.markIncomplete(identity, "not the owner"), "NOT_OWNER");
    writer.append(identity, event("2", "late"));
    writer.finish(identity);
    expect(archive(inspector).events.map((row) => row.content)).toEqual(["early", "late"]);
  });

  test("explicit recovery retains eager-redacted prefixes and reports unknown interrupted capture", () => {
    const directory = root();
    const logs = store(directory, { knownSecrets: ["synthetic-secret"] });
    logs.begin(identity);
    logs.append(identity, event("1", "durable early\n"));
    logs.append(identity, event("2", "synthetic-"));
    expect(logs.manifest(identity).pendingBytes).toBe(0);
    const reopened = store(directory, { knownSecrets: ["synthetic-secret"], authorizeRecovery: () => true });
    const manifest = reopened.recover(identity);
    expect(manifest.status).toBe("incomplete");
    expect(manifest.gaps).toContainEqual(expect.objectContaining({ reason: "interrupted", unknown: true }));
    expect(archive(reopened).events.map((row) => row.content)).toEqual(["durable early\n", "[REDACTED]"]);
    expect(disk(directory)).not.toContain("synthetic-");
    code(() => logs.append(identity, event("3", "stale writer")), "SEALED");
  });

  test("run quota seals an explicit gap, throws a stable error, and retains the early archive", () => {
    const directory = root();
    const logs = store(directory, { maxRunBytes: 12_000 });
    logs.begin(identity);
    logs.append(identity, event("1", "a".repeat(6000)));
    code(() => logs.append(identity, event("2", "b".repeat(6000))), "RUN_LIMIT");
    const reopened = store(directory, { maxRunBytes: 12_000 });
    expect(reopened.manifest(identity).status).toBe("incomplete");
    expect(reopened.manifest(identity).gaps).toContainEqual(expect.objectContaining({ reason: "run_limit", bytes: 6000 }));
    expect(archive(reopened).events[0]!.content).toBe("a".repeat(6000));
    expect(reopened.manifest(identity).inputBytes).toBe(6000);
  });

  test("account quota includes previous runs after reopen and cannot be bypassed by replay", () => {
    const directory = root();
    const options = { maxRunBytes: 30_000, maxAccountBytes: 16_000 };
    const first = store(directory, options);
    first.begin(identity);
    first.append(identity, event("1", "a".repeat(8000)));
    first.finish(identity);
    const second = store(directory, options);
    const another = { ...identity, runId: "run-2" };
    second.begin(another);
    code(() => second.append(another, event("2", "b".repeat(8000))), "ACCOUNT_LIMIT");
    expect(second.manifest(another).gaps[0]!.reason).toBe("account_limit");
    expect(archive(second).events[0]!.content).toHaveLength(8000);
  });

  test("creates only private log paths and never changes account-root permissions", () => {
    const directory = root();
    chmodSync(directory, 0o755);
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("1", "private"));
    logs.finish(identity);
    expect(lstatSync(directory).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(directory, "run-logs")).mode & 0o777).toBe(0o700);
    expect(lstatSync(runDirectory(directory)).mode & 0o777).toBe(0o700);
    for (const path of files(directory)) expect(lstatSync(path).mode & 0o777).toBe(0o600);
  });

  test("refuses missing, unwritable, traversing, symlinked and nonprivate storage", () => {
    const directory = root();
    code(() => store(join(directory, "missing")).begin(identity), "UNSAFE_STORAGE");
    const readonly = join(directory, "readonly");
    mkdirSync(readonly, { mode: 0o500 });
    code(() => store(readonly).begin(identity), "UNSAFE_STORAGE");
    chmodSync(readonly, 0o700);
    code(() => store(`${directory}/../${directory.split("/").at(-1)}`).begin(identity), "UNSAFE_STORAGE");
    const linked = join(directory, "linked");
    symlinkSync(root(), linked);
    code(() => store(linked).begin(identity), "UNSAFE_STORAGE");
    const archive = join(directory, "run-logs");
    mkdirSync(archive, { mode: 0o755 });
    code(() => store(directory).begin(identity), "UNSAFE_STORAGE");
    expect(lstatSync(archive).mode & 0o777).toBe(0o755);
  });

  test("every operation checks full identity and refuses substituted manifests", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    for (const changed of [
      { provider: "other" }, { installationId: "other" }, { bindingEpoch: 8 },
      { agentId: "other" }, { taskId: "other" }, { runId: "other" }, { attemptId: "other" },
    ]) {
      const wrong = { ...identity, ...changed };
      for (const operation of [
        () => logs.append(wrong, event("1", "private")), () => logs.finish(wrong),
        () => logs.markIncomplete(wrong, "no"), () => logs.manifest(wrong),
        () => logs.read(wrong), () => logs.export(wrong),
      ]) code(operation, "NOT_FOUND");
    }
    const manifestPath = join(runDirectory(directory), "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.identity.agentId = "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    code(() => logs.begin(identity), "IDENTITY_MISMATCH");
    code(() => logs.export(identity), "IDENTITY_MISMATCH");
    code(() => logs.begin({ ...identity, taskId: "../escape" }), "INVALID_ARGUMENT");
  });

  test("refuses directory and file symlink substitution without touching the target", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("1", "retained"));
    const run = runDirectory(directory);
    const external = root();
    const manifestPath = join(run, "manifest.json");
    const original = readFileSync(manifestPath, "utf8");
    const target = join(external, "manifest.json");
    writeFileSync(target, original);
    rmSync(manifestPath);
    symlinkSync(target, manifestPath);
    code(() => logs.append(identity, event("2", "not written")), "UNSAFE_STORAGE");
    expect(readFileSync(target, "utf8")).toBe(original);
    rmSync(manifestPath);
    writeFileSync(manifestPath, original, { mode: 0o600 });
    renameSync(run, `${run}-old`);
    symlinkSync(external, run);
    code(() => logs.read(identity), "UNSAFE_STORAGE");
    expect(readdirSync(external)).toEqual(["manifest.json"]);
  });

  test("export rejects segment tampering and incomplete interrupted writes do not claim an empty complete log", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("1", "earlier"));
    const segment = logs.manifest(identity).segments[0]!;
    writeFileSync(join(runDirectory(directory), ".interrupted.tmp"), "{", { mode: 0o600 });
    const reopened = store(directory, { authorizeRecovery: () => true });
    expect(reopened.recover(identity).status).toBe("incomplete");
    expect(archive(reopened).events[0]!.content).toBe("earlier");
    writeFileSync(join(runDirectory(directory), segment.file), "tampered");
    code(() => archive(reopened), "CORRUPT");
  });

  test("write refusal retains earlier durable data and reports a truthful capture gap on recovery", () => {
    const directory = root();
    const logs = store(directory);
    logs.begin(identity);
    logs.append(identity, event("1", "earlier"));
    const run = runDirectory(directory);
    chmodSync(run, 0o500);
    code(() => logs.append(identity, event("2", "lost")), "WRITE_FAILED");
    chmodSync(run, 0o700);
    const recovered = store(directory, { authorizeRecovery: () => true });
    expect(recovered.recover(identity).status).toBe("incomplete");
    expect(recovered.manifest(identity).gaps[0]!.reason).toBe("interrupted");
    expect(archive(recovered).events[0]!.content).toBe("earlier");
    expect(existsSync(join(run, "manifest.json"))).toBe(true);
  });
});
