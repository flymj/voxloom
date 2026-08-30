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

describe("Aerie CLI protocol", () => {
  test("parses durable session, accepted, run, resume, resend, and cancel records", () => {
    expect(parseAerieJsonLine(output("session.created", {
      source_repository_id: "repo-1",
      session: { session_id: "session-1", approval_mode: "request_approval" },
    }))).toMatchObject({
      kind: "session_created",
      sourceRepositoryId: "repo-1",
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
      output("session.created", { source_repository_id: "repo", session: { session_id: "session-1" } }),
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
