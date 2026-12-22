import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../src/config/paths.ts";
import { AnswerLaneEscalated, RuntimeHost } from "../../src/runtime/runtime-host.ts";
import { Registry } from "../../src/storage/registry.ts";
import { checkedDeliveryAnswer } from "../helpers/checked-delivery.ts";
import { irrevocableOnlyRuntime } from "../helpers/irrevocable-only-runtime.ts";

// Other Runtime tests inject a process-wide model gateway. A fresh process is
// required here to exercise the real HTTP provider instead of that replay seam.
const streaming = process.argv[2] !== "buffered";
// A Runtime without verbatim delivery asks a model to deliver a streamed answer; that call must stay on the consumed backup.
const irrevocable = process.argv[2] === "streaming-irrevocable";
if (irrevocable) irrevocableOnlyRuntime();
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
  await assert.rejects(host.run({ ...input, answerLane: { discloseSources: false, discloseCodePaths: false } }), AnswerLaneEscalated);
  const beforeGeneral = models.length, output: string[] = [];
  const runOptions = streaming ? { onOutput: async (event: { kind: string; delta?: string }) => { if (event.kind === "delta") output.push(event.delta ?? ""); } } : undefined;
  const completed = await host.run(input, runOptions);
  const diagnostic = JSON.stringify({ completed, requests, models });
  assert.equal(completed.status, "completed", diagnostic);
  assert.equal(completed.resultText, "已完成处理。", diagnostic);
  assert.ok(models.length > beforeGeneral, diagnostic);
  assert.ok(requests.some(request => request.phase === "task" && request.model === "backup"), diagnostic);
  assert.ok(models.slice(beforeGeneral).every(model => model === "backup"), diagnostic);
  if (streaming) {
    assert.equal(output.join(""), "已完成处理。", diagnostic);
    assert.deepEqual(requests.filter(request => request.phase === "final_delivery"), irrevocable ? [{ model: "backup", phase: "final_delivery", content: "已完成处理。" }] : [], diagnostic);
  }
  const beforeReplay = models.length;
  assert.equal((await host.run(input)).runtimeRunId, completed.runtimeRunId);
  assert.equal(models.length, beforeReplay);
  await assert.rejects(host.run({ ...input, backupModelId: "changed" }), /different input/);
} finally { await host?.close(); registry.close(); provider.stop(true); rmSync(root, { recursive: true, force: true }); }
