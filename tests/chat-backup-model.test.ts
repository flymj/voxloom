import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { AnswerLaneEscalated, RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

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

test.each(["cancelled", "permission_denied", "execution_authority_mismatch"])("chat does not switch on %s", async code => {
  const f = chatFixture({ errorCode: code });
  try { await expect(f.host.run(f.input)).rejects.toThrow(); expect(f.calls).toEqual(["primary"]); }
  finally { await f.close(); }
});

test("unconfigured Agents retain their existing completion behavior", async () => {
  const f = chatFixture({ content: "原有回答", stop_reason: "length" });
  try { expect((await f.host.run({ ...f.input, backupModelId: null })).resultText).toBe("原有回答"); expect(f.calls).toEqual(["primary"]); }
  finally { await f.close(); }
});

function chatFixture(primary: Record<string, unknown>, backupFails = false, backupStopReason = backupFails ? "incomplete" : "stop") {
  const root = mkdtempSync(join(tmpdir(), "chat-backup-stop-")), paths = resolvePaths(root), calls: string[] = [];
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  const handle = { async dispatch(method: string, params: Record<string, unknown>) {
    if (method !== "runtime.model.complete_prompt") throw new Error(method);
    calls.push(String(params.model_id));
    if (params.model_id === "primary" && typeof primary.errorCode === "string") return { status: 502, payload: { error: { code: primary.errorCode, message: primary.errorCode } } };
    return { status: 200, payload: { ok: true, result: params.model_id === "primary" ? primary : { content: backupFails ? "" : "完整回答", stop_reason: backupStopReason } } };
  }, async close() {} };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: {} }, undefined, null]) as RuntimeHost;
  const input = { chatIsolation: true, correlationId: "one", sessionScopeId: "chat", workspaceId: "ws", instructionRevision: 1, requestedCapabilities: ["read"] as const, instructions: ["用中文回答"], modelId: "primary", backupModelId: "backup", message: "你好" };
  return { host, input, calls, async close() { await host.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("QA escalation preserves a consumed backup across the general run and replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "qa-backup-escalation-")), paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb), models: string[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { model: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[]; stream?: boolean };
    models.push(body.model);
    if (body.model === "primary") return Response.json({ error: { message: "primary unavailable" } }, { status: 503 });
    const qa = JSON.stringify(body.messages).includes("voxloom_escalate");
    const content = qa ? '{"voxloom_escalate":"需要工具"}' : "已完成处理。";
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
    const completed = await host.run(input);
    expect(completed.status).toBe("completed");
    expect(models.slice(beforeGeneral).every(model => model === "backup")).toBe(true);
    const beforeReplay = models.length;
    expect((await host.run(input)).runtimeRunId).toBe(completed.runtimeRunId);
    expect(models).toHaveLength(beforeReplay);
    await expect(host.run({ ...input, backupModelId: "changed" })).rejects.toThrow("different input");
  } finally { await host?.close(); registry.close(); provider.stop(true); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
