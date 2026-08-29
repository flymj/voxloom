import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BunAerieProcessPort } from "../src/aerie/process-port.ts";

const roots: string[] = [];
afterEach(() => {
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
if (args.includes("hang")) {
  setInterval(() => {}, 1000)
} else {
  const stdin = await new Response(Bun.stdin.stream()).text()
  await Bun.write(process.env.RECORD_PATH, JSON.stringify({ args, cwd: process.cwd(), stdin, data: process.env.VIBE_CODING_RUNTIME_DATA_DIR }))
  process.stdout.write(JSON.stringify({
    schema_version: "aerie.cli.output.v1",
    ok: true,
    type: "session.created",
    data: { source_repository_id: "repo-1", session: { session_id: "session-1", approval_mode: "request_approval" } },
  }) + "\\n")
}
`);
  chmodSync(executable, 0o755);
  return { project, dataDir, record, executable };
}

describe("Bun Aerie process port", () => {
  test("keeps prompt on stdin and repository root only in cwd", async () => {
    const item = fixture();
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
});
