import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { IDENTIFIER_ANNOTATION } from "../src/runtime/identifier-placeholders.ts";
import { AnswerLaneEscalated, RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";

test("completion-only chat switches once with the same prompt, persists the switch and drops primary options", async () => {
  const root = mkdtempSync(join(tmpdir(), "chat-backup-")), paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  const calls: Record<string, unknown>[] = [], events: Record<string, unknown>[] = [];
  const handle = { async dispatch(method: string, params: Record<string, unknown>) {
    if (method === "runtime.config.coding_models") return { status: 200, payload: { ok: true, result: { models: [{ model_id: "primary", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["high"] } }] } } };
    if (method !== "runtime.model.complete_prompt") throw new Error(method);
    calls.push(params);
    return params.model_id === "primary" ? { status: 502, payload: { error: { code: "provider_error", message: "provider request failed" } } }
      : { status: 200, payload: { ok: true, result: { content: "备用回答" } } };
  }, async close() {} };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: {} }, undefined, null]) as RuntimeHost;
  const input = { chatIsolation: true, correlationId: "one", sessionScopeId: "chat", workspaceId: "ws", instructionRevision: 1, requestedCapabilities: ["read"] as const, instructions: ["用中文回答"], modelId: "primary", backupModelId: "backup", thinkingEffort: "high" as const, message: "你好" };
  try {
    const result = await host.run(input, { onEvent: event => { events.push(event); } });
    expect(result.resultText).toBe("备用回答");
    expect(calls.map(call => call.model_id)).toEqual(["primary", "backup"]);
    expect(calls[1]?.messages).toEqual(calls[0]?.messages);
    expect(calls[1]?.options).toEqual({ enable_thinking: false });
    expect(events).toContainEqual(expect.objectContaining({ type: "model.failover", data: expect.objectContaining({ from_model_id: "primary", to_model_id: "backup" }) }));
    expect((await host.run(input)).resultText).toBe("备用回答");
    expect(calls).toHaveLength(2);
    await expect(host.run({ ...input, backupModelId: "different" })).rejects.toThrow("different input");
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
});

test.each(["length", "max_tokens", "max_output_tokens", "incomplete", "error", "failed"])("chat continues an authoritative %s stop on the backup", async reason => {
  const f = chatFixture({ content: "未完成的部分", stop_reason: reason });
  try {
    expect((await f.host.run(f.input)).resultText).toBe("完整回答");
    expect(f.calls).toEqual(["primary", "backup"]);
  } finally { await f.close(); }
});

test.each(["content_filter", "refusal", "safety", "blocked"])("chat switches once after an authoritative %s refusal", async reason => {
  const f = chatFixture({ content: "无法回答", stop_reason: reason });
  try {
    expect((await f.host.run(f.input)).resultText).toBe("完整回答");
    expect(f.calls).toEqual(["primary", "backup"]);
  } finally { await f.close(); }
});

test("a security-classified provider failure permits one backup", async () => {
  const f = chatFixture({ errorCode: "security" });
  try {
    expect((await f.host.run(f.input)).resultText).toBe("完整回答");
    expect(f.calls).toEqual(["primary", "backup"]);
    const db = new Database(join(f.paths.runtimeDataDir, "chat-completions.sqlite"), { readonly: true });
    expect(db.query("SELECT reason FROM chat_completion_failovers").get()).toEqual({ reason: "model_refusal" });
    db.close();
  } finally { await f.close(); }
});

test("a backup refusal terminates without a third request", async () => {
  const f = chatFixture({ content: "primary refusal", stop_reason: "refusal" }, false, "refusal");
  try {
    await expect(f.host.run(f.input)).rejects.toMatchObject({ code: "chat_backup_failed" });
    expect(f.calls).toEqual(["primary", "backup"]);
    await expect(f.host.run(f.input)).rejects.toMatchObject({ code: "chat_backup_failed" });
    expect(f.calls).toEqual(["primary", "backup"]);
  } finally { await f.close(); }
});

test("a successful question stays on primary and backup failure never switches again", async () => {
  const question = chatFixture({ content: "请提供文件名", stop_reason: "stop" });
  try { expect((await question.host.run(question.input)).resultText).toBe("请提供文件名"); expect(question.calls).toEqual(["primary"]); }
  finally { await question.close(); }
  const failed = chatFixture({ content: "", stop_reason: "incomplete" }, true);
  try {
    await expect(failed.host.run(failed.input)).rejects.toThrow();
    await expect(failed.host.run(failed.input)).rejects.toThrow();
    expect(failed.calls).toEqual(["primary", "backup"]);
  }
  finally { await failed.close(); }
});

test.each(["authentication_error", "invalid_api_key", "insufficient_quota", "provider_unavailable"])("another provider can recover primary %s", async code => {
  const f = chatFixture({ errorCode: code });
  try { expect((await f.host.run(f.input)).resultText).toBe("完整回答"); expect(f.calls).toEqual(["primary", "backup"]); }
  finally { await f.close(); }
});

test.each(["cancelled", "budget_exceeded", "deadline_exceeded", "approval_required", "permission_denied", "execution_authority_mismatch", "runtime_contract_invalid"])("chat does not switch on %s", async code => {
  const f = chatFixture({ errorCode: code });
  try { await expect(f.host.run(f.input)).rejects.toThrow(); expect(f.calls).toEqual(["primary"]); }
  finally { await f.close(); }
});

test("unconfigured Agents retain their existing completion behavior", async () => {
  const f = chatFixture({ content: "原有回答", stop_reason: "length" });
  try { expect((await f.host.run({ ...f.input, backupModelId: null })).resultText).toBe("原有回答"); expect(f.calls).toEqual(["primary"]); }
  finally { await f.close(); }
});

test("safety fallback restores mapped identifiers before saving and replaying", async () => {
  const f = chatFixture({ content: "primary refusal", stop_reason: "refusal" }, false, "stop", "id 【ID_0001】 and 【ID_0001】");
  try {
    const input = { ...f.input, message: "value 12345678" }, events: Record<string, unknown>[] = [], deltas: string[] = [];
    const first = await f.host.run(input, {
      onEvent: event => { events.push(event); },
      onOutput: async event => { if (event.kind === "delta") deltas.push(event.delta); },
    });
    expect(first.resultText).toBe("id 12345678 and 12345678");
    expect(deltas.join("")).toBe("id 12345678 and 12345678");
    expect(f.requests[0]?.userContent).toBe("value 12345678");
    expect(f.requests[1]?.userContent).toBe("value 【ID_0001】");
    expect(f.requests[1]?.messages).not.toContain("12345678");
    expect(JSON.stringify(events.filter(event => ["model.failover", "model.placeholder_restore"].includes(String(event.type))))).not.toContain("12345678");
    expect(f.calls).toEqual(["primary", "backup"]);
    expect(f.requests[1]?.messages).not.toEqual(f.requests[0]?.messages);
    expect(f.requests[1]?.systemPrompt).toContain("identifiers");
    expect(f.requests[1]?.systemPrompt).toBe(`${f.requests[0]?.systemPrompt}\n\n${IDENTIFIER_ANNOTATION}`);
    expect(f.requests[1]?.systemPrompt).not.toContain("ignore");
    await f.restart();
    const replayDeltas: string[] = [];
    expect((await f.host.run(input, { onOutput: async event => { if (event.kind === "delta") replayDeltas.push(event.delta); } })).resultText).toBe("id 12345678 and 12345678");
    expect(replayDeltas.join("")).toBe("id 12345678 and 12345678");
    expect(f.calls).toHaveLength(2);
  } finally { await f.close(); }
});

test("unresolved identifier tokens are reported without invented originals", async () => {
  const f = chatFixture({ content: "primary refusal", stop_reason: "refusal" }, false, "stop", "missing 【ID_9999】");
  try {
    const events: Record<string, unknown>[] = [];
    const result = await f.host.run({ ...f.input, message: "value 12345678" }, { onEvent: event => { events.push(event); } });
    expect(result.resultText).toBe("missing 【ID_9999】");
    const restore = events.find(event => event.type === "model.placeholder_restore");
    expect(restore?.data).toEqual({ unresolved: 2 });
    expect(JSON.stringify(restore)).not.toContain("12345678");
  } finally { await f.close(); }
});

test("crash replay restores identifiers from durable mappings without another request", async () => {
  const f = chatFixture({ content: "primary refusal", stop_reason: "refusal" }, false, "refusal");
  const input = { ...f.input, message: "value 12345678" };
  try {
    await expect(f.host.run(input)).rejects.toMatchObject({ code: "chat_backup_failed" });
    const db = new Database(join(f.paths.runtimeDataDir, "chat-completions.sqlite"));
    const saved = db.query("SELECT runtime_run_id,sequence FROM chat_completion_failovers").get() as { runtime_run_id: string; sequence: number } | null;
    expect(saved).not.toBeNull();
    db.transaction(() => {
      db.query("UPDATE chat_completion_failovers SET terminal_error=NULL WHERE runtime_run_id=?").run(saved!.runtime_run_id);
      db.query("DELETE FROM chat_completion_deltas WHERE runtime_run_id=?").run(saved!.runtime_run_id);
      db.query("INSERT INTO chat_completion_deltas(runtime_run_id,sequence,delta,occurred_at) VALUES(?,?,?,?)")
        .run(saved!.runtime_run_id, saved!.sequence + 1, "id 【ID_00", Date.now());
      db.query("INSERT INTO chat_completion_deltas(runtime_run_id,sequence,delta,occurred_at) VALUES(?,?,?,?)")
        .run(saved!.runtime_run_id, saved!.sequence + 2, "01】 and 【ID_0001】", Date.now());
    }).immediate();
    db.close();
    await f.restart();
    const deltas: string[] = [];
    expect((await f.host.run(input, { onOutput: async event => { if (event.kind === "delta") deltas.push(event.delta); } })).resultText).toBe("id 12345678 and 12345678");
    expect(deltas.join("")).toBe("id 12345678 and 12345678");
    expect(f.calls).toHaveLength(2);
    const afterReplay: string[] = [];
    expect((await f.host.run(input, { afterSequence: saved!.sequence + 3, onOutput: async event => { if (event.kind === "delta") afterReplay.push(event.delta); } })).resultText).toBe("id 12345678 and 12345678");
    expect(afterReplay).toEqual([]);
    expect(f.calls).toHaveLength(2);
    const finalized = new Database(join(f.paths.runtimeDataDir, "chat-completions.sqlite"), { readonly: true });
    expect(finalized.query("SELECT answer FROM chat_completions WHERE runtime_run_id=?").get(saved!.runtime_run_id)).toEqual({ answer: "id 12345678 and 12345678" });
    expect(finalized.query("SELECT delta FROM chat_completion_deltas WHERE runtime_run_id=? ORDER BY sequence").all(saved!.runtime_run_id)).toEqual([{ delta: "id 12345678 and 12345678" }]);
    finalized.close();
  } finally { await f.close(); }
});

test.each(["missing-without-deltas", "missing-with-deltas", "partial-with-deltas"])("%s durable identifier mapping fails closed", async scenario => {
  const f = chatFixture({ content: "primary refusal", stop_reason: "refusal" }, false, "refusal");
  const input = { ...f.input, message: "value 12345678 and 999999" };
  try {
    await expect(f.host.run(input)).rejects.toMatchObject({ code: "chat_backup_failed" });
    const db = new Database(join(f.paths.runtimeDataDir, "chat-completions.sqlite"));
    const saved = db.query("SELECT runtime_run_id,sequence FROM chat_completion_failovers").get() as { runtime_run_id: string; sequence: number } | null;
    expect(saved).not.toBeNull();
    db.transaction(() => {
      db.query("UPDATE chat_completion_failovers SET terminal_error=NULL WHERE runtime_run_id=?").run(saved!.runtime_run_id);
      db.query("DELETE FROM chat_completion_deltas WHERE runtime_run_id=?").run(saved!.runtime_run_id);
      if (scenario.startsWith("missing")) db.query("DELETE FROM chat_completion_placeholders WHERE runtime_run_id=?").run(saved!.runtime_run_id);
      else db.query("DELETE FROM chat_completion_placeholders WHERE runtime_run_id=? AND placeholder=?").run(saved!.runtime_run_id, "【ID_0002】");
      if (scenario.endsWith("with-deltas")) {
        db.query("INSERT INTO chat_completion_deltas(runtime_run_id,sequence,delta,occurred_at) VALUES(?,?,?,?)")
          .run(saved!.runtime_run_id, saved!.sequence + 1, "id 【ID_00", Date.now());
        db.query("INSERT INTO chat_completion_deltas(runtime_run_id,sequence,delta,occurred_at) VALUES(?,?,?,?)")
          .run(saved!.runtime_run_id, saved!.sequence + 2, "01】 and 【ID_0002】", Date.now());
      }
    }).immediate();
    db.close();
    await f.restart();
    const deltas: string[] = [];
    await expect(f.host.run(input, { onOutput: async event => { if (event.kind === "delta") deltas.push(event.delta); } }))
      .rejects.toMatchObject({ code: "chat_backup_failed" });
    expect(deltas).toEqual([]);
    expect(f.calls).toEqual(["primary", "backup"]);
  } finally { await f.close(); }
});

function chatFixture(primary: Record<string, unknown>, backupFails = false, backupStopReason = backupFails ? "incomplete" : "stop", backupContent = backupFails ? "" : "完整回答") {
  const root = mkdtempSync(join(tmpdir(), "chat-backup-stop-")), paths = resolvePaths(root), calls: string[] = [];
  const requests: Array<{ modelId: string; messages: string; systemPrompt: string; userContent: unknown }> = [];
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  const handle = { async dispatch(method: string, params: Record<string, unknown>) {
    if (method !== "runtime.model.complete_prompt") throw new Error(method);
    calls.push(String(params.model_id));
    const messages = params.messages as Array<{ role: string; content: unknown }>;
    requests.push({ modelId: String(params.model_id), messages: JSON.stringify(params.messages), systemPrompt: String(messages[0]?.content ?? ""), userContent: messages[1]?.content });
    if (params.model_id === "primary" && typeof primary.errorCode === "string") return { status: 502, payload: { error: { code: primary.errorCode, message: primary.errorCode } } };
    return { status: 200, payload: { ok: true, result: params.model_id === "primary" ? primary : { content: backupContent, stop_reason: backupStopReason } } };
  }, async close() {} };
  const makeHost = () => Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: {} }, undefined, null]) as RuntimeHost;
  let host = makeHost();
  const input = { chatIsolation: true, correlationId: "one", sessionScopeId: "chat", workspaceId: "ws", instructionRevision: 1, requestedCapabilities: ["read"] as const, instructions: ["用中文回答"], modelId: "primary", backupModelId: "backup", message: "你好" };
  return { get host() { return host; }, input, calls, requests, paths, async restart() { await host.close(); host = makeHost(); }, async close() { await host.close(); rmSync(root, { recursive: true, force: true }); } };
}

test.each(["buffered", "streaming"])("QA escalation preserves a consumed backup across the general run and replay (%s)", async mode => {
  const streaming = mode === "streaming";
  const root = mkdtempSync(join(tmpdir(), "qa-backup-escalation-")), paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb), models: string[] = [];
  const requests: Array<{ model: string; phase: string; content: string }> = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { model: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[]; stream?: boolean };
    models.push(body.model);
    if (body.model === "primary") return Response.json({ error: { message: "primary unavailable" } }, { status: 503 });
    let confirmation: Record<string, unknown> | null = null;
    try { confirmation = JSON.parse(String(body.messages.findLast(message => message.role === "user")?.content)); } catch {}
    const checkedAnswer = checkedDeliveryAnswer(body.messages, body.tools);
    const isConfirmation = (body.tools?.length ?? 0) === 0 && typeof confirmation?.final_answer === "string" && Array.isArray(confirmation.goals) && Array.isArray(confirmation.actions);
    const qa = JSON.stringify(body.messages).includes("voxloom_escalate");
    const content = checkedAnswer ?? (isConfirmation ? '{"aligned":true,"gaps":[]}' : qa ? '{"voxloom_escalate":"需要工具"}' : "已完成处理。");
    requests.push({ model: body.model, phase: checkedAnswer !== null ? "final_delivery" : isConfirmation ? "completion_confirmation" : qa ? "qa" : "task", content });
    if (!body.stream) return Response.json({ id: "c", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
    return new Response(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  let host: RuntimeHost | null = null;
  try {
    host = await RuntimeHost.start({ paths, sessionStore: registry });
    await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "openai", base_url: `${provider.url.origin}/v1`, api_key: "fixture" });
    for (const name of ["primary", "backup"]) await host.config("runtime.config.upsert_model", { model_id: name, provider_id: "fixture", upstream_model: name, label: name, api_format: "openai", capabilities: ["text_generation", "tool_use"] });
    const input = { correlationId: "same-task", sessionScopeId: "qa-task", workspaceId: "ws", instructionRevision: 1, requestedCapabilities: ["read"] as const, instructions: ["根据请求处理。"], modelId: "primary", backupModelId: "backup", message: "请完成处理。" };
    await expect(host.run({ ...input, answerLane: { discloseSources: false, discloseCodePaths: false } })).rejects.toBeInstanceOf(AnswerLaneEscalated);
    const beforeGeneral = models.length;
    const output: string[] = [];
    const runOptions = streaming ? { onOutput: async (event: { kind: string; delta?: string }) => { if (event.kind === "delta") output.push(event.delta ?? ""); } } : undefined;
    const completed = await host.run(input, runOptions);
    expect(completed.status, JSON.stringify({ completed, requests })).toBe("completed");
    expect(models.slice(beforeGeneral).every(model => model === "backup")).toBe(true);
    if (streaming) {
      expect(output.join("")).toBe("已完成处理。");
      expect(requests).toContainEqual({ model: "backup", phase: "final_delivery", content: "已完成处理。" });
    }
    const beforeReplay = models.length;
    expect((await host.run(input)).runtimeRunId).toBe(completed.runtimeRunId);
    expect(models).toHaveLength(beforeReplay);
    await expect(host.run({ ...input, backupModelId: "changed" })).rejects.toThrow("different input");
  } finally { await host?.close(); registry.close(); provider.stop(true); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
