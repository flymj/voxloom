import { describe, expect, test } from "bun:test";

import {
  parseAerieJsonLine,
  parseAerieTranscript,
} from "../src/aerie/cli-protocol.ts";

const output = (type: string, data: Record<string, unknown>, ok = true) =>
  JSON.stringify({ schema_version: "aerie.cli.output.v1", ok, type, data });
const event = (type: string, data: Record<string, unknown>) =>
  JSON.stringify({ schema_version: "aerie.cli.event.v1", type, data });
const codingResult = (
  runId: string,
  status: "completed" | "failed" | "waiting_user" | "cancelled" = "completed",
) => ({
  schemaVersion: "aerie.coding-result.v1",
  runId,
  status,
  summary: status === "completed" ? "done" : "",
  details: status === "completed" ? "done" : "",
  proposedQuality: status === "completed" ? "complete" : null,
  facts: [],
  evidence: [],
  artifacts: [],
  gaps: [],
  waitingQuestion: status === "waiting_user" ? "Need input" : null,
  error: status === "failed"
    ? { code: "failed", message: "failed", retryable: false }
    : null,
});

const scope = (server_ids: string[] = []) => ({ schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids });
const inventoryRow = (id: string) => ({ id, enabled: true, run_scoped: false, status: "connected", available: true });
const inventory = (servers: Record<string, unknown>[] = [inventoryRow("public")]) => ({ schema_version: "flyclaw.runtime.mcp-inventory.v1", servers, complete: true, total: servers.length });

describe("Aerie CLI protocol", () => {
  test("parses strict scope evidence on accepted, run, resend and nested resume", () => {
    const accepted = { run_id: "run-1", session_id: "session-1", task_id: "task-1", client_request_id: "request", mcp_scope: scope(["private"]) };
    expect(parseAerieJsonLine(event("run.accepted", accepted))).toMatchObject({ mcpScope: scope(["private"]) });
    for (const type of ["run.result", "resend.result", "resume.result"]) {
      const run = { ...accepted, status: "completed", result_message: "done" };
      const data = type === "resume.result"
        ? { session_id: "session-1", run, exit_code: 0, coding_result: codingResult("run-1") }
        : { ...run, replaces_run_id: "old", exit_code: 0, coding_result: codingResult("run-1") };
      expect(parseAerieJsonLine(output(type, data))).toMatchObject({ mcpScope: scope(["private"]) });
    }
    for (const mcp_scope of [null, scope(["duplicate", "duplicate"]), scope(["bad space"]), scope(Array.from({ length: 65 }, (_, i) => `s${i}`)), { ...scope(), token: "SECRET" }]) {
      expect(() => parseAerieJsonLine(event("run.accepted", { ...accepted, mcp_scope }))).toThrow();
      expect(() => parseAerieJsonLine(output("run.result", { ...accepted, status: "completed", exit_code: 0, coding_result: codingResult("run-1"), mcp_scope }))).toThrow();
      expect(() => parseAerieJsonLine(output("resume.result", { session_id: "session-1", run: { ...accepted, status: "completed", mcp_scope }, exit_code: 0, coding_result: codingResult("run-1") }))).toThrow();
    }
  });

  test("parses bounded private control receipts as terminal records", () => {
    expect(JSON.stringify(parseAerieTranscript(output("config.mcp.inventory", inventory())))).toBe(JSON.stringify([{ kind: "mcp_inventory", inventory: inventory() }]));
    expect(parseAerieTranscript(output("config.mcp.upsert", { id: "private", status: "upserted" }))).toEqual([{ kind: "mcp_upsert", id: "private", status: "upserted" }]);
    expect(() => parseAerieTranscript([output("config.mcp.inventory", inventory()), event("run.event", {})].join("\n"))).toThrow("after terminal");
    expect(() => parseAerieTranscript([output("config.mcp.upsert", { id: "private", status: "upserted" }), output("config.mcp.inventory", inventory())].join("\n"))).toThrow("after terminal");
  });

  test("rejects incomplete, duplicate, malformed or secret-bearing control data safely", () => {
    const invalid = [
      { ...inventory(), complete: false }, { ...inventory(), total: 2 },
      inventory([inventoryRow("same"), inventoryRow("same")]),
      inventory(Array.from({ length: 1001 }, (_, i) => inventoryRow(`s${i}`))),
      inventory([{ ...inventoryRow("public"), enabled: false }]),
      inventory([{ ...inventoryRow("public"), status: "SECRET" }]),
      inventory([{ ...inventoryRow("public"), headers: { Authorization: "SECRET" } }]),
      { ...inventory(), config: "SECRET" },
    ];
    for (const data of invalid) {
      let error: unknown;
      try { parseAerieJsonLine(output("config.mcp.inventory", data)); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("SECRET");
      expect((error as Error).cause).toBeUndefined();
    }
    for (const data of [{ id: "private", status: "failed" }, { id: "private", status: "upserted", config: "SECRET" }]) {
      expect(() => parseAerieJsonLine(output("config.mcp.upsert", data))).toThrow();
    }
    expect(() => parseAerieJsonLine(output("config.mcp.inventory", inventory(), false))).toThrow();
  });

  test("malformed control envelope diagnostics never echo untrusted keys, schemas or types", () => {
    for (const line of [
      output("SECRET-TYPE", {}),
      JSON.stringify({ schema_version: "SECRET-SCHEMA", ok: true, type: "config.mcp.inventory", data: {} }),
      JSON.stringify({ schema_version: "aerie.cli.output.v1", ok: true, type: "config.mcp.inventory", data: inventory(), "SECRET-KEY": true }),
      '{"schema_version":"aerie.cli.output.v1","SECRET":',
    ]) {
      let caught: unknown;
      try { parseAerieJsonLine(line); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(Error);
      expect(String(caught)).not.toContain("SECRET");
      expect((caught as Error).cause).toBeUndefined();
    }
  });

  test("allows inventory up to 256KiB but retains the 64KiB limit for all other envelopes", () => {
    const large = output("config.mcp.inventory", inventory(Array.from({ length: 1000 }, (_, i) => inventoryRow(`s${i}-${"x".repeat(120)}`))));
    expect(Buffer.byteLength(large)).toBeGreaterThan(64 * 1024);
    expect(parseAerieJsonLine(large).kind).toBe("mcp_inventory");
    expect(() => parseAerieJsonLine(large + " ".repeat(256 * 1024))).toThrow("line");
    expect(() => parseAerieJsonLine(event("run.event", { text: "x".repeat(70_000) }))).toThrow("64KiB");
    expect(() => parseAerieJsonLine(output("config.mcp.upsert", { id: "private", status: "upserted" }) + " ".repeat(70_000))).toThrow("64KiB");
  });

  test("parses durable session, accepted, run, resume, resend, and cancel records", () => {
    expect(parseAerieJsonLine(output("session.created", {
      source_repository_id: "repo-1",
      session: { session_id: "session-1", repository_id: "repo-child", approval_mode: "request_approval" },
    }))).toMatchObject({
      kind: "session_created",
      sourceRepositoryId: "repo-1",
      repositoryId: "repo-child",
      sessionId: "session-1",
      approvalMode: "request_approval",
    });
    expect(parseAerieTranscript(output("session.list", {
      sessions: [{ session_id: "session-1", repository_id: "repo-worktree" }],
    }))).toEqual([{
      kind: "session_list",
      sessions: [{ sessionId: "session-1", repositoryId: "repo-worktree" }],
    }]);
    expect(parseAerieJsonLine(event("run.accepted", {
      run_id: "run-1",
      session_id: "session-1",
      task_id: "task-1",
      client_request_id: "voxloom:task-1:g0",
    }))).toEqual({
      kind: "accepted",
      runId: "run-1",
      sessionId: "session-1",
      taskId: "task-1",
      clientRequestId: "voxloom:task-1:g0",
    });
    expect(parseAerieJsonLine(output("run.result", {
      run_id: "run-1",
      session_id: "session-1",
      task_id: "task-1",
      status: "completed",
      result_message: "done",
      result_error: "",
      exit_code: 0,
      resume_id: "run-1",
      coding_result: codingResult("run-1"),
    }))).toMatchObject({
      kind: "terminal",
      command: "run",
      state: "completed",
      runId: "run-1",
      resultText: "done",
    });
    expect(parseAerieJsonLine(output("resume.result", {
      session_id: "session-1",
      run: { run_id: "run-1", task_id: "task-1", status: "completed", result_message: "done" },
      exit_code: 0,
      resume_id: "run-1",
      resumed: true,
      coding_result: codingResult("run-1"),
    }))).toMatchObject({
      kind: "terminal",
      command: "resume",
      state: "completed",
      runId: "run-1",
      resumeId: "run-1",
    });
    expect(parseAerieJsonLine(output("resume.result", {
      session_id: "session-1",
      exit_code: 130,
      resume_id: "run-omitted",
      coding_result: codingResult("run-omitted", "cancelled"),
      output_omitted: "machine envelope exceeded the bounded line budget",
    }, false))).toMatchObject({
      kind: "terminal",
      command: "resume",
      state: "cancelled",
      runId: "run-omitted",
      resumeId: "run-omitted",
      exitCode: 130,
      codingResult: { status: "cancelled" },
    });
    expect(parseAerieTranscript([
      event("run.accepted", {
        run_id: "run-2",
        session_id: "session-1",
        task_id: "task-2",
        client_request_id: "voxloom:task-1:resend:run-1",
        replaces_run_id: "run-1",
      }),
      output("resend.result", {
        run_id: "run-2",
        session_id: "session-1",
        task_id: "task-2",
        status: "completed",
        result_message: "done after upgrade",
        result_error: "",
        replaces_run_id: "run-1",
        exit_code: 0,
        resume_id: "run-2",
        delivery: { status: "completed", agent_run_id: "run-2" },
        coding_result: codingResult("run-2"),
      }),
    ].join("\n"))).toEqual([
      expect.objectContaining({
        kind: "accepted",
        runId: "run-2",
        replacesRunId: "run-1",
      }),
      expect.objectContaining({
        kind: "terminal",
        command: "resend",
        state: "completed",
        runId: "run-2",
        replacesRunId: "run-1",
      }),
    ]);
    expect(parseAerieJsonLine(output("cancel.result", {
      run_id: "run-1",
      session_id: "session-1",
      status: "cancelled",
      exit_code: 130,
    }, false))).toMatchObject({
      kind: "terminal",
      command: "cancel",
      state: "cancelled",
      exitCode: 130,
    });
    expect(parseAerieTranscript(output("worktree.merge", {
      merge: {
        merged: true,
        merged_head: "abc1234",
        removed: true,
        branch_deleted: true,
      },
    }))).toEqual([{
      kind: "worktree_merged",
      merged: true,
      mergedHead: "abc1234",
      removed: true,
      branchDeleted: true,
    }]);
  });

  test("rejects repository identities outside the control-write argv grammar", () => {
    // The repository ID re-enters argv as `--repository <id>` on the
    // credential-bearing `aerie config mcp` lane, so it must match the
    // Runtime store grammar (alnum first, then [A-Za-z0-9_.:-], max 128).
    // A leading dash would be parsed as a flag by the Aerie CLI.
    const invalid = ["-x", "", "r".repeat(129), "repo id", "repo/child", "../escape"];
    for (const repository_id of invalid) {
      for (const line of [
        output("session.created", { source_repository_id: "repo-1", session: { session_id: "session-1", repository_id } }),
        output("session.list", { sessions: [{ session_id: "session-1", repository_id }] }),
      ]) {
        let caught: unknown;
        try { parseAerieJsonLine(line); } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(Error);
        // One fixed diagnostic: the rejected value is never echoed back.
        expect(String(caught)).toBe("Error: Aerie CLI protocol error: invalid envelope data");
        expect((caught as Error).cause).toBeUndefined();
      }
    }
    // Boundary acceptance: 128 grammar characters parse.
    expect(parseAerieJsonLine(output("session.created", {
      source_repository_id: "repo-1",
      session: { session_id: "session-1", repository_id: `r${"a".repeat(127)}` },
    }))).toMatchObject({ kind: "session_created", repositoryId: `r${"a".repeat(127)}` });
  });

  test("maps the versioned waiting result without flattening it to failure", () => {
    expect(parseAerieJsonLine(output("run.result", {
      run_id: "run-1",
      session_id: "session-1",
      task_id: "task-1",
      status: "waiting_user",
      exit_code: 3,
      coding_result: codingResult("run-1", "waiting_user"),
    }, false))).toMatchObject({ state: "waiting" });
  });

  test("rejects unknown schemas, non-JSON, duplicate terminals, oversized lines, and output after terminal", () => {
    expect(() => parseAerieJsonLine("not json")).toThrow("valid JSON");
    expect(() => parseAerieJsonLine(JSON.stringify({
      schema_version: "aerie.cli.output.v2",
      ok: true,
      type: "run.result",
      data: {},
    }))).toThrow("schema");
    expect(() => parseAerieTranscript([
      output("session.created", { source_repository_id: "repo", session: { session_id: "session-1", repository_id: "repo-1" } }),
      output("session.created", { source_repository_id: "repo", session: { session_id: "session-2" } }),
    ].join("\n"))).toThrow("terminal");
    expect(() => parseAerieTranscript([
      output("run.result", {
        run_id: "run-1", session_id: "session-1", task_id: "task-1", status: "completed", exit_code: 0,
        coding_result: codingResult("run-1"),
      }),
      event("run.accepted", {
        run_id: "run-1", session_id: "session-1", task_id: "task-1", client_request_id: "request-1",
      }),
    ].join("\n"))).toThrow("after terminal");
    expect(() => parseAerieTranscript(`${"x".repeat(70_000)}\n`)).toThrow("line");
  });

  test("rejects contradictory ok flags and duplicate or mismatched acceptance identities", () => {
    expect(() => parseAerieJsonLine(output("run.result", {
      run_id: "run-1", session_id: "session-1", task_id: "task-1", status: "completed", exit_code: 0,
      coding_result: codingResult("run-1"),
    }, false))).toThrow("ok flag");
    const accepted = event("run.accepted", {
      run_id: "run-1", session_id: "session-1", task_id: "task-1", client_request_id: "request-1",
    });
    expect(() => parseAerieTranscript([accepted, accepted, output("run.result", {
      run_id: "run-1", session_id: "session-1", task_id: "task-1", status: "completed", exit_code: 0,
      coding_result: codingResult("run-1"),
    })].join("\n"))).toThrow("acceptance");
    expect(() => parseAerieTranscript([accepted, output("run.result", {
      run_id: "run-2", session_id: "session-1", task_id: "task-1", status: "completed", exit_code: 0,
      coding_result: codingResult("run-2"),
    })].join("\n"))).toThrow("identity");
    expect(() => parseAerieTranscript([
      event("run.accepted", {
        run_id: "run-2", session_id: "session-1", task_id: "task-2",
        client_request_id: "resend-1", replaces_run_id: "run-1",
      }),
      output("resend.result", {
        run_id: "run-2", session_id: "session-1", task_id: "task-2",
        status: "completed", exit_code: 0, replaces_run_id: "run-other",
        coding_result: codingResult("run-2"),
      }),
    ].join("\n"))).toThrow("predecessor");
  });

  test("requires a valid coding result with matching identity and exit code", () => {
    const base = {
      run_id: "run-1", session_id: "session-1", task_id: "task-1",
      status: "completed", exit_code: 0,
    };
    expect(() => parseAerieJsonLine(output("run.result", base))).toThrow("coding result");
    expect(() => parseAerieJsonLine(output("run.result", {
      ...base,
      coding_result: codingResult("run-other"),
    }))).toThrow("run ID");
    expect(() => parseAerieJsonLine(output("run.result", {
      ...base,
      exit_code: 5,
      coding_result: codingResult("run-1"),
    }, false))).toThrow("exit code");
  });
});
