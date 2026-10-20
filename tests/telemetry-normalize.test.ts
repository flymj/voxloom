import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { modelRequestReceipt } from "../node_modules/@aerie/agent-core/src/agent-run/harness/model-request-receipts.ts";
async function module() {
  expect(await Bun.file(resolve(import.meta.dir, "../src/telemetry/normalize.ts")).exists()).toBe(true);
  return import("../src/telemetry/normalize.ts");
}
// Runtime event-journal.ts stores occurred_at as Date.now() / 1000.
const event = (type: string, data: unknown, sequence = 1) => ({ run_id: "raw-run", sequence, cursor: sequence + 10, projection_position: sequence + 20, contract_version: 2, type, data, occurred_at: 1800000000 + sequence / 1000 });

test("Runtime Unix seconds normalize explicitly to rounded Unix milliseconds", async () => {
  const { sanitizeRuntimeEvent } = await module();
  const now = Date.now();
  for (const [seconds, milliseconds] of [[now / 1000, now], [1800000000.123, 1800000000123], [0, 0], [1, 1000], [1.0004, 1000], [1.0005, 1001], [1800000000000, 1800000000000000]]) {
    expect(sanitizeRuntimeEvent({ ...event("run.started", {}), occurred_at: seconds }).occurredAt).toBe(milliseconds!);
  }
});

test("Runtime timestamps reject non-finite, negative and unsafe milliseconds", async () => {
  const { sanitizeRuntimeEvent } = await module();
  for (const occurred_at of [NaN, Infinity, -Infinity, -1, -0.0001, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER / 1000 + 1, "1800000000.123", null]) {
    expect(() => sanitizeRuntimeEvent({ ...event("run.started", {}), occurred_at })).toThrow("Invalid Runtime telemetry envelope");
  }
});

test("telemetry counts OpenAI cache as a subset rather than adding it twice", async () => {
  const { normalizeUsage } = await module();
  const value = normalizeUsage({ status: "observed", input_tokens: 100, output_tokens: 20, total_tokens: 120, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 70, cache_write_tokens: 0, reasoning_tokens: 10 });
  expect(value).toMatchObject({ availability: "observed", inputTokens: 100, outputTokens: 20, normalizedInputTokens: 100, normalizedTotalTokens: 120, cacheReadTokens: 70, cacheHitRatio: 0.7, reasoningTokens: 10 });
});

test("telemetry adds Anthropic cache separately and preserves the reported total", async () => {
  const { normalizeUsage } = await module();
  expect(normalizeUsage({ status: "observed", input_tokens: 10, output_tokens: 5, total_tokens: 15, cache_semantics: "separate_from_input", cache_status: "observed", cache_read_tokens: 8, cache_write_tokens: 2 })).toMatchObject({ availability: "observed", normalizedInputTokens: 20, normalizedTotalTokens: 25, reportedTotalTokens: 15, cacheHitRatio: 0.4 });
});

test("unknown usage and missing cache are not fabricated zero quantities", async () => {
  const { normalizeUsage } = await module();
  expect(normalizeUsage({ status: "unknown", input_tokens: 999 })).toMatchObject({ availability: "unknown", inputTokens: null, outputTokens: null, normalizedTotalTokens: null, minimumTotalTokens: null });
  expect(normalizeUsage({ status: "observed", input_tokens: 10, output_tokens: 5, cache_semantics: "separate_from_input", cache_status: "unavailable" })).toMatchObject({ availability: "partial", normalizedInputTokens: null, normalizedTotalTokens: null, minimumTotalTokens: 15, cacheReadTokens: null, cacheHitRatio: null });
  expect(normalizeUsage({ status: "observed", input_tokens: 10, output_tokens: 5, cache_semantics: "subset_of_input", cache_status: "unavailable" })).toMatchObject({ availability: "observed", normalizedTotalTokens: 15, cacheHitRatio: null });
});

test("cache-minimum arithmetic is one shared helper with identical semantics on both sides", async () => {
  const { normalizeUsage, usageMinimums, safeIntegerOrNull } = await module();
  // separate_from_input with unknown input: known cache tokens remain a lower bound.
  // The query-side accumulator pins the same 15/10 through this single helper.
  const value = normalizeUsage({ status: "observed", output_tokens: 5, cache_semantics: "separate_from_input", cache_status: "observed", cache_read_tokens: 8, cache_write_tokens: 2 });
  expect(value.minimumTotalTokens).toBe(15);
  const minimums = usageMinimums({ inputTokens: null, outputTokens: 5, cacheSemantics: "separate_from_input", cacheReadTokens: 8, cacheWriteTokens: 2 });
  expect(minimums.minimumInput).toBe(10n);
  expect(minimums.minimumTotal).toBe(15n);
  expect(safeIntegerOrNull(minimums.minimumTotal)).toBe(15);
  // subset semantics never add cache tokens on top of input.
  expect(normalizeUsage({ status: "observed", input_tokens: 10, output_tokens: 5, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 8, cache_write_tokens: 2 }).minimumTotalTokens).toBe(15);
  expect(usageMinimums({ inputTokens: 10, outputTokens: 5, cacheSemantics: "subset_of_input", cacheReadTokens: 8, cacheWriteTokens: 2 }).minimumTotal).toBe(15n);
  // Overflow stays an explicit null on the number side, never a rounded value.
  const huge = usageMinimums({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER, cacheSemantics: "subset_of_input", cacheReadTokens: null, cacheWriteTokens: null });
  expect(huge.minimumTotal).toBe(BigInt(Number.MAX_SAFE_INTEGER) * 2n);
  expect(safeIntegerOrNull(huge.minimumTotal)).toBeNull();
  // Unknown everything stays unknown.
  expect(usageMinimums({ inputTokens: null, outputTokens: null, cacheSemantics: "unknown", cacheReadTokens: null, cacheWriteTokens: null }).minimumTotal).toBeNull();
});

test("telemetry rejects invalid numeric fields without inventing cost or currency", async () => {
  const { normalizeUsage } = await module();
  expect(normalizeUsage({ status: "observed", input_tokens: -1, output_tokens: "2", cache_semantics: "subset_of_input", cost_microunits: -10 })).toMatchObject({ availability: "unknown", inputTokens: null, outputTokens: null, reportedCostMicrounits: null, currency: null });
  expect(normalizeUsage({ status: "observed", input_tokens: 0, output_tokens: 0, cache_semantics: "subset_of_input", cache_status: "observed", cache_read_tokens: 0, cache_write_tokens: 0, cost_microunits: 12 })).toMatchObject({ availability: "observed", normalizedTotalTokens: 0, cacheHitRatio: null, reportedCostMicrounits: 12, currency: null });
});

test("real Runtime receipts for yes/no prompts have identical content-free projections", async () => {
  const { sanitizeRuntimeEvent } = await module();
  // Use the actual pure producer, not a receipt ID guessed to be opaque.
  const receipt = (content: string) => {
    const request = { run_id: "raw-run", request_id: "answer", model_binding: "p:m", purpose: "answer", messages: [{ role: "user", content }], options: {}, tool_schemas: [], tool_exposure_digest: "private-tool-digest", request_artifact_handle: "private-request-artifact" };
    return modelRequestReceipt(request, { url: "https://provider.invalid", headers: {}, payload: { model: "m", messages: request.messages }, timeout: 30 }, { provider_id: "p", upstream_model: "m", api_format: "openai-chat", provider_attempt: 1, provider_request_artifact_handle: "private-provider-artifact" });
  };
  const yes = receipt("yes"), no = receipt("no");
  expect(yes.receipt_id).not.toBe(no.receipt_id);
  expect(yes.request_digest).not.toBe(no.request_digest);
  const first = sanitizeRuntimeEvent(event("model.request.receipt", yes));
  const second = sanitizeRuntimeEvent({ ...event("model.request.receipt", no), cursor: 99, projection_position: 199 });
  expect(first.data).toEqual({ run_id: "raw-run", request_id: "answer", provider_id: "p", provider_attempt: 1, model_binding: "p:m", upstream_model: "m", api_format: "openai-chat", purpose: "answer", tool_count: 0 });
  expect({ ...second, sourceCursor: first.sourceCursor, projectionPosition: first.projectionPosition }).toEqual(first);
  expect(JSON.stringify(first)).not.toContain("private-");
});

test("event projection retains source identity but never prompt or tool-body content", async () => {
  const { sanitizeRuntimeEvent } = await module();
  const value = sanitizeRuntimeEvent(event("model.request.receipt", { request_id: "request-1", receipt_id: "receipt-1", provider_id: "p", provider_attempt: 2, model_binding: "p:m", upstream_model: "m", api_format: "anthropic", purpose: "answer", messages: ["private-prompt"], api_key: "private-key", provider_request_artifact_handle: "private-artifact" }));
  expect(value).toMatchObject({ rawRunId: "raw-run", sequence: 1, sourceCursor: 11, projectionPosition: 21, contractVersion: 2, kind: "model.request.receipt", occurredAt: 1800000000001, data: { request_id: "request-1", provider_id: "p", provider_attempt: 2 } });
  expect(value.data).not.toHaveProperty("receipt_id");
  expect(JSON.stringify(value)).not.toContain("private-");
  const tool = sanitizeRuntimeEvent(event("tool.completed", { tool_call_id: "call-1", name: "read_file", status: "completed", result: "private-body", arguments: "private-args", error: "private-error" }));
  expect(tool.data).toEqual({ tool_call_id: "call-1", name: "read_file", status: "completed" });
  expect(sanitizeRuntimeEvent(event("run.output.delta", { delta: "private-output" })).data).toEqual({});
});

test.each(["completed", "failed", "cancelled"])("real tool.%s payload retains tool_id and safe error_code only", async status => {
  const { sanitizeRuntimeEvent } = await module();
  // coding-adapter.ts toolResultEvent: request_id identifies the invocation;
  // tool_id is the tool name, not tool_call_id/name from older fixtures.
  const value = sanitizeRuntimeEvent(event(`tool.${status}`, {
    request_id: "call-1", tool_id: "read_file", status, error_code: "workspace_binding_required",
    output: { text: "private-output" }, summary: "private-summary", evidence_handles: ["private-evidence"],
    artifact_handles: ["private-artifact"], transition: "private-transition", checkpoint_id: "private-checkpoint",
  }));
  expect(value.data).toEqual({ request_id: "call-1", tool_id: "read_file", status, error_code: "workspace_binding_required" });
});

test.each([0, 400, 429])("real provider attempt failure preserves status %s as numeric status_code", async status => {
  const { sanitizeRuntimeEvent } = await module();
  // gateway.ts model.request.attempt.failed uses numeric status, whereas
  // model.usage and attempt.completed use string status labels.
  const data = { run_id: "raw-run", request_id: "answer", provider_attempt: 2, api_format: "openai-chat", endpoint_kind: "openai-chat", status, provider_code: "unsupported_parameter", provider_param: "thinking", learned_fact: "private-learned-fact", message: "private-error", body: "private-body" };
  expect(sanitizeRuntimeEvent(event("model.request.attempt.failed", data)).data).toEqual({
    run_id: "raw-run", request_id: "answer", provider_attempt: 2, api_format: "openai-chat", endpoint_kind: "openai-chat", status_code: status, provider_code: "unsupported_parameter",
  });
  expect(sanitizeRuntimeEvent(event("model.request.attempt.failed", { ...data, status_code: 200 })).data.status_code).toBe(status);
});

test("provider attempt completion keeps string status separate from numeric failure status", async () => {
  const { sanitizeRuntimeEvent } = await module();
  expect(sanitizeRuntimeEvent(event("model.request.attempt.completed", { run_id: "raw-run", request_id: "answer", provider_attempt: 2, api_format: "openai-chat", endpoint_kind: "openai-chat", status: "completed", learned_fact: "supports_openai_chat_thinking_block=false:private-fact" })).data).toEqual({
    run_id: "raw-run", request_id: "answer", provider_attempt: 2, api_format: "openai-chat", endpoint_kind: "openai-chat", status: "completed",
  });
  expect(sanitizeRuntimeEvent(event("model.usage", { status: "observed", input_tokens: 10 })).data.status).toBe("observed");
  expect(sanitizeRuntimeEvent(event("model.usage", { status: 429 })).data).toEqual({});
});

test("error codes are bounded code tokens rather than freeform provider data", async () => {
  const { sanitizeRuntimeEvent } = await module();
  for (const code of ["unsupported_parameter", "InvalidParameter", "rate-limit.error", "429"]) {
    expect(sanitizeRuntimeEvent(event("model.request.attempt.failed", { provider_code: code })).data.provider_code).toBe(code);
    expect(sanitizeRuntimeEvent(event("tool.failed", { error_code: code })).data.error_code).toBe(code);
  }
  for (const code of ["", "private error message", "https://private.example", "private/path", "private:token", "private\nmessage", "a".repeat(129), 400, { message: "private" }]) {
    expect(sanitizeRuntimeEvent(event("model.request.attempt.failed", { provider_code: code, provider_param: "private", learned_fact: "private" })).data).toEqual({});
    expect(sanitizeRuntimeEvent(event("tool.failed", { error_code: code })).data).toEqual({});
  }
  for (const status of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(sanitizeRuntimeEvent(event("model.request.attempt.failed", { status })).data).toEqual({});
  }
});

test("metadata event kinds match precisely and unknown contracts remain uninterpreted", async () => {
  const { sanitizeRuntimeEvent } = await module();
  const kinds = ["model.request.receipt", "model.request.started", "model.request.attempt.failed", "model.request.attempt.completed", "model.usage", "model.stop", "model.error", "tool.requested", "tool.policy_decided", "tool.waiting_approval", "tool.queued_resource", "tool.started", "tool.progress", "tool.completed", "tool.failed", "tool.cancelled", "run.started", "run.completed", "run.failed", "run.cancelled", "run.suspended"];
  for (const kind of kinds) {
    expect(sanitizeRuntimeEvent(event(kind, { request_id: "request-1" })).data).toEqual({ request_id: "request-1" });
    for (const suffix of [".malicious", "_malicious", "malicious"]) {
      expect(sanitizeRuntimeEvent(event(kind + suffix, { request_id: "private-identifier", provider_code: "private-code", status: 429 })).data).toEqual({});
    }
    expect(sanitizeRuntimeEvent({ ...event(kind, { request_id: "private-identifier", tool_id: "private-tool", error_code: "private-code", status: 429 }), contract_version: 99 })).toMatchObject({ unsupportedContract: true, contractVersion: 99, kind, data: {} });
  }
  for (const kind of ["tool.unknown", "tool.", "model.request.unknown", "model.content.delta", "run.output.delta"]) {
    expect(sanitizeRuntimeEvent(event(kind, { request_id: "private-identifier", name: "private-name" }))).toMatchObject({ kind, unsupportedContract: false, data: {} });
  }
});

test("event validation preserves integer contract versions and exposes unsupported versions", async () => {
  const { sanitizeRuntimeEvent } = await module();
  const newer = sanitizeRuntimeEvent({ ...event("model.usage", { status: "observed", input_tokens: 100 }), contract_version: 99 });
  expect(newer).toMatchObject({ contractVersion: 99, unsupportedContract: true, data: {} });
  for (const patch of [{ sequence: 0 }, { occurred_at: NaN }, { run_id: "" }, { contract_version: "2" }]) expect(() => sanitizeRuntimeEvent({ ...event("model.usage", {}), ...patch })).toThrow();
});

test("harness intervention events keep identifier-shaped reason fields and counters, never free text", async () => {
  const { sanitizeRuntimeEvent } = await module();
  expect(sanitizeRuntimeEvent(event("model.retry", { code: "provider_timeout", scene: "answer", attempt: 2, message: "private prose" })).data).toEqual({ code: "provider_timeout", scene: "answer", attempt: 2 });
  expect(sanitizeRuntimeEvent(event("run.output.discarded", { output_id: "out-1", reason_code: "incomplete_turn" })).data).toEqual({ output_id: "out-1", reason_code: "incomplete_turn" });
  const partial = sanitizeRuntimeEvent(event("run.partial", { reason: "model_incomplete_turn", final_answer: "secret answer", next_step: "do x", reason_codes: ["a"] }));
  expect(partial.data).toEqual({ reason: "model_incomplete_turn" });
  expect(JSON.stringify(partial)).not.toContain("secret");
  expect(sanitizeRuntimeEvent(event("phase.changed", { phase: "verify", reason: "tests ran with prose", turn: 3 })).data).toEqual({ phase: "verify", turn: 3 });
  expect(sanitizeRuntimeEvent(event("phase.changed", { phase: "verify", reason: "tests_ran", turn: 3 })).data).toEqual({ phase: "verify", reason: "tests_ran", turn: 3 });
  expect(sanitizeRuntimeEvent(event("some.unlisted.kind", { reason: "x", turn: 1 })).data).toEqual({});
});

test("run_queued keeps reason and a queued_behind count, never the run ids; absent fields are marked missing", async () => {
  const { sanitizeRuntimeEvent } = await module();
  const queued = sanitizeRuntimeEvent(event("run_queued", { reason: "same_asker", queued_behind: ["run-1", "run-2"], run: { prompt: "secret body" } }));
  expect(queued.data).toEqual({ reason: "same_asker", queued_behind_count: 2 });
  const bare = sanitizeRuntimeEvent(event("run_queued", {}));
  expect(bare.data).toEqual({ missing: "reason" });
  const lane = sanitizeRuntimeEvent(event("run_queued", { reason: "global_cap", queued_behind: [], lane_reason: "global_cap" }));
  expect(lane.data).toEqual({ reason: "global_cap", queued_behind_count: 0, lane_reason: "global_cap" });
});

test("run.started keeps execution/access mode identifiers and only the names of enabled boolean text guards", async () => {
  const { sanitizeRuntimeEvent } = await import("../src/telemetry/normalize.ts");
  const started = sanitizeRuntimeEvent({ run_id: "run-1", sequence: 1, occurred_at: 1_800_000_000, contract_version: 2, type: "run.started",
    data: { domain: "coding", execution_mode: "controlled_write", approval_mode: "full_access", text_guards: { language: true, fragmentary: false, bad: "x" }, system_prompt: "SECRET" } });
  expect(started.data).toMatchObject({ domain: "coding", execution_mode: "controlled_write", approval_mode: "full_access", text_guards: "language" });
  expect(JSON.stringify(started)).not.toContain("SECRET");
});

test("transport diagnostics flatten to scalars for attempt.failed and model.error without message text", async () => {
  const { sanitizeRuntimeEvent } = await module();
  const data = {
    provider_id: "anthropic", upstream_model: "claude-x", base_url_host: "api.anthropic.com", backoff_ms: 1000, retry_decision: "retry", status: 0, message: "private-error",
    transport_cause: { hop: "executor-relay", name: "Error", code: "ECONNRESET", local_idle_timeout: false, elapsed_ms: 12000, since_last_chunk_ms: 11900, bytes: 676, chunks: 2 },
    upstream_error: { type: "x", message: "private-upstream-message" }, response_headers: { authorization: "Bearer sk-ant-SECRETVALUE0000" },
  };
  for (const kind of ["model.request.attempt.failed", "model.error"]) {
    const out = sanitizeRuntimeEvent(event(kind, data)).data;
    expect(out).toMatchObject({
      provider_id: "anthropic", upstream_model: "claude-x", base_url_host: "api.anthropic.com", backoff_ms: 1000, retry_decision: "retry",
      transport_hop: "executor-relay", transport_name: "Error", transport_code: "ECONNRESET", local_idle_timeout: false,
      elapsed_ms: 12000, since_last_chunk_ms: 11900, bytes: 676, chunks: 2,
    });
    const text = JSON.stringify(out);
    for (const forbidden of ["private-error", "private-upstream-message", "SECRETVALUE", "authorization"]) expect(text).not.toContain(forbidden);
  }
});
