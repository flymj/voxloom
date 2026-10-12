import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunAerieProcessPort } from "../src/aerie/process-port.ts";
import type { AerieCliRecord } from "../src/aerie/cli-protocol.ts";

const roots: string[] = [];
afterEach(() => {
  delete process.env.VOXLOOM_PRIVATE_SENTINEL;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-aerie-process-"));
  roots.push(root);
  const project = join(root, "project");
  const dataDir = join(root, "aerie-data");
  const record = join(root, "record.json");
  const executable = join(root, "aerie-fixture");
  mkdirSync(project);
  mkdirSync(dataDir);
  writeFileSync(executable, `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args.includes("large-inventory") || args.includes("large-event")) {
  const inventory = args.includes("large-inventory")
  const servers = Array.from({ length: 1000 }, (_, i) => ({ id: "s" + i + "x".repeat(120), enabled: true, run_scoped: false, status: "connected", available: true }))
  const line = JSON.stringify(inventory
    ? { schema_version: "aerie.cli.output.v1", ok: true, type: "config.mcp.inventory", data: { schema_version: "flyclaw.runtime.mcp-inventory.v1", servers, complete: true, total: servers.length } }
    : { schema_version: "aerie.cli.event.v1", type: "run.event", data: { text: "x".repeat(70_000) } })
  for (let offset = 0; offset < line.length; offset += 16000) {
    process.stdout.write(line.slice(offset, offset + 16000))
    await Bun.sleep(2)
  }
  process.stdout.write("\\n")
} else if (args.includes("stream")) {
  const { existsSync } = await import("node:fs")
  process.stdout.write(JSON.stringify({
    schema_version: "aerie.cli.event.v1",
    type: "run.accepted",
    data: { run_id: "run-1", session_id: "session-1", task_id: "task-1", client_request_id: "request-1" },
  }) + "\\n")
  while (!existsSync(process.env.ACK_FILE)) await Bun.sleep(5)
  process.stdout.write(JSON.stringify({
    schema_version: "aerie.cli.output.v1",
    ok: true,
    type: "run.result",
    data: {
      run_id: "run-1",
      session_id: "session-1",
      task_id: "task-1",
      status: "completed",
      exit_code: 0,
      coding_result: {
        schemaVersion: "aerie.coding-result.v1",
        runId: "run-1",
        status: "completed",
        summary: "分析完成",
        details: "已完成用于验证接单与终态时序的分析。",
        proposedQuality: "complete",
        facts: [],
        evidence: [],
        artifacts: [],
        gaps: [],
        waitingQuestion: null,
        error: null,
      },
    },
  }) + "\\n")
} else if (args.includes("hang")) {
  setInterval(() => {}, 1000)
} else if (args.includes("hang-hard")) {
  await Bun.write(process.env.PID_PATH, String(process.pid))
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1000)
} else {
  const stdin = await new Response(Bun.stdin.stream()).text()
  await Bun.write(process.env.RECORD_PATH, JSON.stringify({
    args,
    cwd: process.cwd(),
    stdin,
    data: process.env.VIBE_CODING_RUNTIME_DATA_DIR,
    ambientSecret: process.env.VOXLOOM_PRIVATE_SENTINEL || "",
  }))
  process.stdout.write(JSON.stringify({
    schema_version: "aerie.cli.output.v1",
    ok: true,
    type: "session.created",
    data: { source_repository_id: "repo-1", session: { session_id: "session-1", repository_id: "repo-1", approval_mode: "request_approval" } },
  }) + "\\n")
}
`);
  chmodSync(executable, 0o755);
  return { project, dataDir, record, executable };
}

describe("Bun Aerie process port", () => {
  test("buffers a fragmented inventory control line above 64KiB", async () => {
    const item = fixture();
    const port = new BunAerieProcessPort({ binary: item.executable });
    const result = await port.execute({ args: ["large-inventory"], cwd: item.project, environment: {}, stdin: "" });
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ kind: "mcp_inventory", inventory: { complete: true, total: 1000 } });
  });

  test("still rejects fragmented non-control lines above 64KiB", async () => {
    const item = fixture();
    const port = new BunAerieProcessPort({ binary: item.executable });
    await expect(port.execute({ args: ["large-event"], cwd: item.project, environment: {}, stdin: "" })).rejects.toThrow(/line|64KiB/);
  });

  test("keeps prompt on stdin and repository root only in cwd", async () => {
    const item = fixture();
    process.env.VOXLOOM_PRIVATE_SENTINEL = "must-not-cross-process-boundary";
    const port = new BunAerieProcessPort({ binary: item.executable });
    const result = await port.execute({
      args: ["session", "create", "--model", "fixture:model", "--json"],
      cwd: item.project,
      environment: {
        RECORD_PATH: item.record,
        VIBE_CODING_RUNTIME_DATA_DIR: item.dataDir,
      },
      stdin: "private task prompt",
    });

    expect(result.exitCode).toBe(0);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ kind: "session_created", sessionId: "session-1" });
    const recorded = JSON.parse(readFileSync(item.record, "utf8"));
    expect(recorded.args).not.toContain("private task prompt");
    expect(recorded.args).not.toContain(item.project);
    expect(recorded.stdin).toBe("private task prompt");
    expect(recorded.cwd).toBe(realpathSync(item.project));
    expect(recorded.data).toBe(item.dataDir);
    expect(recorded.ambientSecret).toBe("");
    delete process.env.VOXLOOM_PRIVATE_SENTINEL;
  });

  test("terminates a command that exceeds its wall-clock deadline", async () => {
    const item = fixture();
    const port = new BunAerieProcessPort({ binary: item.executable });
    await expect(port.execute({
      args: ["hang"],
      cwd: item.project,
      environment: {},
      stdin: "",
      timeoutMs: 50,
    })).rejects.toMatchObject({ code: "aerie_process_timeout" });
  });

  test("an explicitly unbounded process survives the default watchdog", async () => {
    const item = fixture();
    const port = new BunAerieProcessPort({ binary: item.executable });
    const schedule = globalThis.setTimeout;
    let clock = Date.now();
    const wallClock = spyOn(Date, "now").mockImplementation(() => clock);
    // Advance only the old thirty-minute watchdog without delaying the child
    // or changing the timers used for process cleanup.
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...arguments_: unknown[]) => void, milliseconds?: number, ...args: unknown[]) =>
      milliseconds === 1_800_000
        ? schedule(() => { clock += milliseconds; callback(...args); }, 1)
        : schedule(callback, milliseconds, ...args)) as typeof setTimeout);
    try {
      const result = await port.execute({
        args: ["session", "create"],
        cwd: item.project,
        environment: { RECORD_PATH: item.record },
        stdin: "",
        timeoutMs: null,
      });
      expect(result.exitCode).toBe(0);
      expect(result.records[0]).toMatchObject({ kind: "session_created", sessionId: "session-1" });
    } finally {
      timer.mockRestore();
      wallClock.mockRestore();
    }
  });

  test("an explicit deadline beyond the timer range does not expire immediately", async () => {
    const item = fixture();
    const port = new BunAerieProcessPort({ binary: item.executable });
    const result = await port.execute({
      args: ["session", "create"],
      cwd: item.project,
      environment: { RECORD_PATH: item.record },
      stdin: "",
      timeoutMs: 3_000_000_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.records[0]).toMatchObject({ kind: "session_created", sessionId: "session-1" });
  });

  test("long explicit deadlines rearm within the timer range and still terminate on expiry", async () => {
    const item = fixture();
    const port = new BunAerieProcessPort({ binary: item.executable, terminationGraceMs: 20 });
    const controller = new AbortController();
    const schedule = globalThis.setTimeout;
    const fallback = schedule(() => controller.abort(), 1_000);
    let clock = Date.now();
    const delays: number[] = [];
    const wallClock = spyOn(Date, "now").mockImplementation(() => clock);
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...arguments_: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
      if (milliseconds !== undefined && milliseconds > 1_000_000) {
        delays.push(milliseconds);
        return schedule(() => { clock += milliseconds; callback(...args); }, 1);
      }
      return schedule(callback, milliseconds, ...args);
    }) as typeof setTimeout);
    try {
      await expect(port.execute({
        args: ["hang"], cwd: item.project, environment: {}, stdin: "",
        timeoutMs: 3_000_000_000, signal: controller.signal,
      })).rejects.toMatchObject({ code: "aerie_process_timeout" });
      expect(delays).toEqual([2_147_483_647, 852_516_353]);
    } finally {
      controller.abort();
      clearTimeout(fallback);
      timer.mockRestore();
      wallClock.mockRestore();
    }
  });

  test("cancellation terminates and reaps an unbounded process", async () => {
    const item = fixture();
    const pidPath = join(item.dataDir, "cancel.pid");
    const controller = new AbortController();
    const port = new BunAerieProcessPort({ binary: item.executable, terminationGraceMs: 20 });
    const pending = port.execute({
      args: ["hang-hard"],
      cwd: item.project,
      environment: { PID_PATH: pidPath },
      stdin: "",
      timeoutMs: null,
      signal: controller.signal,
    });
    const outcome = pending.then(() => null, (error: unknown) => error);
    const readyDeadline = Date.now() + 2_000;
    while (!existsSync(pidPath) && Date.now() < readyDeadline) await Bun.sleep(5);
    controller.abort();
    expect(await outcome).toMatchObject({ code: "aerie_process_aborted" });
    const pid = Number(readFileSync(pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("a pre-cancelled unbounded call never starts the process", async () => {
    const item = fixture();
    const controller = new AbortController();
    controller.abort();
    const port = new BunAerieProcessPort({ binary: item.executable });
    await expect(port.execute({
      args: ["session", "create"],
      cwd: item.project,
      environment: { RECORD_PATH: item.record },
      stdin: "",
      timeoutMs: null,
      signal: controller.signal,
    })).rejects.toMatchObject({ code: "aerie_process_aborted" });
    expect(existsSync(item.record)).toBe(false);
  });

  test("escalates from SIGTERM to SIGKILL and reaps an uncooperative child", async () => {
    const item = fixture();
    const pidPath = join(item.dataDir, "hard.pid");
    const port = new BunAerieProcessPort({ binary: item.executable, terminationGraceMs: 20 });
    await expect(port.execute({
      args: ["hang-hard"],
      cwd: item.project,
      environment: { PID_PATH: pidPath },
      stdin: "",
      // Allow the fixture interpreter to start before exercising shutdown/streaming.
      timeoutMs: 5_000,
    })).rejects.toMatchObject({ code: "aerie_process_timeout" });
    const pid = Number(readFileSync(pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);

  test("delivers accepted records before the child emits its terminal result", async () => {
    const item = fixture();
    const acknowledgement = join(item.dataDir, "accepted.persisted");
    const observed: AerieCliRecord["kind"][] = [];
    const port = new BunAerieProcessPort({ binary: item.executable });
    const result = await port.execute({
      args: ["stream"],
      cwd: item.project,
      environment: { ACK_FILE: acknowledgement },
      stdin: "",
      // Allow the fixture interpreter to start before exercising shutdown/streaming.
      timeoutMs: 5_000,
      onRecord: async (record) => {
        observed.push(record.kind);
        if (record.kind === "accepted") writeFileSync(acknowledgement, "persisted");
      },
    });
    expect(observed).toEqual(["accepted", "terminal"]);
    expect(result.records.map((record) => record.kind)).toEqual(observed);
  }, 10_000);
});
