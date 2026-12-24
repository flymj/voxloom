// Step trace core: Runtime run-stream projection, bounds and secret masks.
import { describe, expect, test } from "bun:test";
import { boundTraceDetail, boundTraceStep, maskSecrets, RunTraceProjector, TRACE_LIMITS, traceFailure, traceWireStepSchema } from "../src/trace/run-trace.ts";

let sequence = 0;
const event = (type: string, data: Record<string, unknown> = {}) => ({ run_id: "coding-run-1", sequence: ++sequence, contract_version: 2, type, data, occurred_at: 1_700_000_000 + sequence });
function project(events: unknown[], projector = new RunTraceProjector()) {
  const steps = events.flatMap(item => projector.push(item));
  return [...steps, ...projector.flush()];
}

describe("RunTraceProjector", () => {
  test("run.started keeps safe profile facts and nothing else", () => {
    sequence = 0;
    const steps = project([event("run.started", {
      model_binding: "fixture:model", harness: { id: "native.v2" }, algorithm: "a1", profile_id: "general", requested_mode: "general", interaction_mode: "chat",
      domain: "general", tool_exposure_count: 12, conversation_memory_bytes: 345, text_guards: { language: true, fragmentary: false, bad: "x" },
      execution_mode: "write", access_mode: "workspace_write", system_prompt: "SECRET PROMPT", token: "sk-abc",
    })]);
    expect(steps[0]!.detail).toEqual({
      model: "fixture:model", harness: "native.v2", algorithm: "a1", profile_id: "general", requested_mode: "general", interaction_mode: "chat", domain: "general",
      execution_mode: "write", access_mode: "workspace_write", tool_exposure_count: 12, conversation_memory_bytes: 345, text_guards: { language: true, fragmentary: false },
    });
    expect(JSON.stringify(steps)).not.toContain("SECRET PROMPT");
  });

  test("a tool turn and a failing turn become readable steps; bookkeeping and deltas do not", () => {
    sequence = 0;
    const steps = project([
      event("run.started", { model_binding: "fixture:model", harness: { id: "native.v2" }, capability_profile_digest: "sha256:abc" }),
      event("harness.snapshot.saved", { snapshot_handle: "artifact://x" }),
      event("model.requested", { request_id: "model-turn-1", tool_count: 29, turn: 1, tool_exposure_digest: "sha256:def" }),
      event("run.output.started", { output_id: "o1" }),
      event("model.reasoning.delta", { delta: "thinking " }), event("model.reasoning.delta", { delta: "hard" }),
      event("model.tool.request.started", { call_id: "c0", name: "read_file" }),
      event("model.tool.arguments.delta", { call_id: "c0", delta: "{}" }),
      event("model.tool.request.completed", { call_id: "c0", name: "read_file", arguments: "{\"path\":\"a.txt\"}" }),
      event("model.stop", { reason: "tool_calls" }),
      event("tool.requested", { tool_id: "read_file", projected_tool_name: "read_file", request_id: "native:1" }),
      event("tool.failed", { tool_id: "read_file", error_code: "model_tool_not_exposed", summary: "not exposed", output: null, artifact_handles: [], checkpoint_id: "" }),
      event("model.content.delta", { delta: "Par" }), event("model.content.delta", { delta: "tial" }),
      event("model.error", { code: "provider_stream_failed", message: "safe", retryable: false }),
      event("run.failed", { code: "provider_stream_failed", message: "upstream 502", provider_code: "", status_code: null }),
    ]);
    expect(steps.map(step => step.kind)).toEqual([
      "run.started", "model.requested", "model.reasoning", "model.tool.request.completed", "model.stop",
      "tool.requested", "tool.failed", "model.text", "model.error", "run.failed", "run.timing",
    ]);
    expect(steps.every(step => step.origin === "runtime")).toBe(true);
    const byKind = Object.fromEntries(steps.map(step => [step.kind, step]));
    expect(byKind["model.reasoning"]!.detail).toEqual({ text: "thinking hard" });
    expect(byKind["model.text"]!.detail).toEqual({ text: "Partial" });
    expect(byKind["model.tool.request.completed"]!.detail).toEqual({ name: "read_file", call_id: "c0", arguments: { path: "a.txt" } });
    expect(byKind["model.tool.request.completed"]!.title).toContain("read_file");
    expect(byKind["tool.failed"]).toMatchObject({ level: "warn", detail: { tool_id: "read_file", error_code: "model_tool_not_exposed", summary: "not exposed" } });
    expect(byKind["run.failed"]).toMatchObject({ level: "error", title: "运行失败：provider_stream_failed", detail: { code: "provider_stream_failed", message: "upstream 502" } });
    // Digests and handles are noise in a trace.
    expect(JSON.stringify(steps)).not.toMatch(/digest|snapshot_handle|artifact:\/\//);
    expect(byKind["run.failed"]!.at).toBe((1_700_000_000 + 16) * 1000);
    expect(byKind["run.failed"]!.runtimeSequence).toBe(16);
  });

  test("steps say what a call worked on and how long it took, and the end says where the time went", () => {
    let seq = 0;
    const at = (seconds: number, type: string, data: Record<string, unknown> = {}) => ({ sequence: ++seq, type, occurred_at: 1_700_000_000 + seconds, data });
    const call = (id: string, command: string) => at(4, "model.tool.request.completed", { call_id: id, name: "bash", arguments: JSON.stringify({ command, purpose: "p" }) });
    const steps = project([
      at(0, "run.started"), at(1, "model.requested", { turn: 1 }),
      call("c0", "git log -5"), call("c1", `curl -H 'Authorization: Bearer abcdefghijkl' ${"x".repeat(200)}`),
      at(4, "model.stop", { reason: "tool_calls" }),
      at(4, "tool.requested", { tool_id: "run_command", projected_tool_name: "bash", request_id: "native:run:1:0:c0" }),
      at(4, "tool.requested", { tool_id: "run_command", projected_tool_name: "bash", request_id: "native:run:1:1:c1" }),
      // Side by side: 2 s and 5 s take 5 s of the clock, not 7.
      at(9, "tool.completed", { tool_id: "run_command", request_id: "native:run:1:0:c0", duration_ms: 2_000 }),
      at(9, "tool.failed", { tool_id: "run_command", request_id: "native:run:1:1:c1", error_code: "timeout", duration_ms: 5_000 }),
      at(9, "run.suspended", { status: "waiting_user" }), at(3_609, "model.requested", { turn: 2 }),
      at(3_611, "model.stop", { reason: "stop" }), at(3_612, "run.completed"),
    ]);
    const titles = steps.map(step => step.title);
    expect(titles).toContain("模型本轮结束（tool_calls，3.0 秒）");
    expect(titles).toContain("工具完成 run_command：git log -5（2.0 秒）");
    const failed = titles.find(title => title.startsWith("工具失败"))!;
    expect(failed).toContain("curl"); expect(failed).toEndWith("…：timeout（5.0 秒）");
    expect(titles.join()).not.toContain("abcdefghijkl");
    expect(steps.at(-1)).toMatchObject({ kind: "run.timing", title: "共 60 分 12 秒：模型 2 次 5.0 秒，工具 2 次 5.0 秒，等人 60 分 0 秒，其他 2.0 秒" });
    expect(steps.at(-1)!.detail).toMatchObject({ model_ms: 5_000, tools_ms: 5_000, waited_ms: 3_600_000, slowest: [expect.stringContaining("curl"), "run_command：git log -5（2.0 秒）"] });
  });

  test("gateway diagnostics survive the private trace while credentials stay masked", () => {
    const steps = project([
      event("model.request.attempt.failed", { request_id: "local-turn-1", provider_request_id: "upstream-123", status: 502, provider_detail: "upstream request timed out after 60 seconds" }),
      event("model.error", { code: "provider_http_error", status_code: 502, request_id: "upstream-123", provider_detail: "upstream connect error", authorization: "Bearer private-credential" }),
    ]);
    expect(steps[0]!.detail).toMatchObject({ provider_request_id: "upstream-123", provider_detail: "upstream request timed out after 60 seconds", status: 502 });
    expect(steps[1]!.detail).toMatchObject({ request_id: "upstream-123", provider_detail: "upstream connect error", authorization: "[masked]" });
    expect(JSON.stringify(steps)).not.toContain("private-credential");
    expect(steps[0]!.title).not.toContain("upstream request timed out");
  });

  test("model failure diagnostics keep transport facts, allowlisted headers and no secrets", () => {
    sequence = 0;
    const failed = {
      status: 0, provider_id: "anthropic", upstream_model: "claude-x", base_url_host: "api.anthropic.com", backoff_ms: 1000, retry_decision: "retry",
      transport_cause: { hop: "llm-proxy", name: "Error", code: "ECONNRESET", local_idle_timeout: false, elapsed_ms: 12000, since_last_chunk_ms: 11900, bytes: 676, chunks: 2, url: "https://h/x?key=SECRETKEY" },
      stream_timing: { elapsed_ms: 12000 },
      upstream_error: { type: "overloaded_error", message: "Overloaded", body: "RAW BODY" },
      response_headers: { "content-type": "text/event-stream", "request-id": "req_1", "anthropic-ratelimit-requests-remaining": "3", authorization: "Bearer sk-ant-SECRETVALUE0000", "set-cookie": "s=1" },
    };
    const steps = project([event("model.request.attempt.failed", failed), event("model.error", { code: "upstream_error", ...failed })]);
    for (const step of steps) {
      expect(step.detail).toMatchObject({
        provider_id: "anthropic", upstream_model: "claude-x", base_url_host: "api.anthropic.com", backoff_ms: 1000, retry_decision: "retry", stream_timing: { elapsed_ms: 12000 },
        transport_cause: { hop: "llm-proxy", name: "Error", code: "ECONNRESET", local_idle_timeout: false, elapsed_ms: 12000, since_last_chunk_ms: 11900, bytes: 676, chunks: 2 },
        upstream_error: { type: "overloaded_error", message: "Overloaded" },
        response_headers: { "content-type": "text/event-stream", "request-id": "req_1", "anthropic-ratelimit-requests-remaining": "3" },
      });
    }
    const text = JSON.stringify(steps);
    for (const forbidden of ["SECRETKEY", "SECRETVALUE", "RAW BODY", "set-cookie", "authorization"]) expect(text).not.toContain(forbidden);
  });

  test("a resumed run replays its stream from the start: steps already seen are skipped", () => {
    sequence = 0;
    const first = [event("run.started", { model_binding: "m" }), event("run.suspended", { status: "waiting_user" })];
    const projector = new RunTraceProjector();
    expect(project(first, projector).map(step => step.kind)).toEqual(["run.started", "run.suspended"]);
    const more = [event("model.requested", { turn: 2 }), event("run.completed", { final_answer: "ok" })];
    expect(project([...first, ...more], projector).map(step => step.kind)).toEqual(["model.requested", "run.completed", "run.timing"]);
  });

  test("an event type this code has never seen still becomes a step", () => {
    sequence = 0;
    const [step] = project([event("tool.sandbox.denied", { tool_id: "shell", reason: "policy" })]);
    expect(step).toMatchObject({ kind: "tool.sandbox.denied", level: "warn", title: "tool.sandbox.denied", detail: { tool_id: "shell", reason: "policy" } });
    expect(project([{ sequence: 99, type: "Not A Kind", data: {} }, null, "x"])).toEqual([]);
  });
});

describe("bounds and masks", () => {
  test("credentials are masked by pattern, by key and by literal", () => {
    expect(maskSecrets("Authorization: Bearer abcdef0123456789xyz")).not.toContain("abcdef0123456789xyz");
    expect(maskSecrets("key sk-abcdefghijklmnopqrstuvwx used")).toBe("key [masked-key] used");
    expect(maskSecrets("https://h/x?access_token=abcdef123456&x=1")).toBe("https://h/x?access_token=[masked]&x=1");
    expect(maskSecrets("open /srv/data/root/file", [["/srv/data/root", "$DATA_ROOT"]])).toBe("open $DATA_ROOT/file");
    const detail = boundTraceDetail({ headers: { authorization: "Bearer abcdef0123456789", cookie: "s=1" }, password: "hunter2-long", note: "token=abcdefghijk" })!;
    expect(detail).toEqual({ headers: { authorization: "[masked]", cookie: "[masked]" }, password: "[masked]", note: "token=[masked]" });
  });
  test("strings, arrays, depth and total size are bounded", () => {
    const long = boundTraceDetail({ text: "x".repeat(10_000) })!;
    expect((long.text as string).length).toBeLessThan(TRACE_LIMITS.stringChars + 40);
    expect(long.text).toContain("…[+6000 chars]");
    const many = boundTraceDetail({ items: Array.from({ length: 100 }, (_, index) => index) })!;
    expect((many.items as unknown[]).length).toBe(TRACE_LIMITS.items + 1);
    const huge = boundTraceDetail(Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`k${index}`, "y".repeat(3_900)])))!;
    expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThanOrEqual(TRACE_LIMITS.detailBytes);
    let deep: unknown = "leaf"; for (let index = 0; index < 20; index++) deep = { deep };
    expect(JSON.stringify(boundTraceDetail({ deep }))).toContain("[…]");
    expect(boundTraceDetail({ control: "a\u0000b\u001bc\nd" })).toEqual({ control: "abc\nd" });
    expect(boundTraceDetail(null)).toBeUndefined(); expect(boundTraceDetail({})).toBeUndefined();
  });
  test("a step is normalized or dropped, and the wire shape refuses a host origin", () => {
    expect(boundTraceStep({ at: 5.4, origin: "host", kind: "Bad Kind", level: "info", title: "x" })).toBeNull();
    expect(boundTraceStep({ at: 5.4, origin: "host", kind: "task.finished", level: "error", title: " a\n b " })).toEqual({ at: 5, origin: "host", kind: "task.finished", level: "error", title: "a b" });
    const wire = { at: 1, origin: "runtime", kind: "run.started", level: "info", title: "t" };
    expect(traceWireStepSchema.safeParse(wire).success).toBe(true);
    expect(traceWireStepSchema.safeParse({ ...wire, origin: "host" }).success).toBe(false);
    expect(traceWireStepSchema.safeParse({ ...wire, extra: 1 }).success).toBe(false);
    expect(traceWireStepSchema.safeParse({ ...wire, detail: { big: "z".repeat(40_000) } }).success).toBe(false);
  });
  test("a caught error becomes a fixed code, with its message only when it is not one", () => {
    expect(traceFailure(new Error("executor_unavailable"))).toEqual({ code: "executor_unavailable" });
    expect(traceFailure(Object.assign(new Error("Personal control operation conflicts."), { code: "CONFLICT" }))).toEqual({ code: "conflict", message: "Personal control operation conflicts." });
    expect(traceFailure(new TypeError("x is not a function"))).toEqual({ code: "unexpected_error", message: "TypeError: x is not a function" });
  });
});
