// Real in-process Runtime + VoxLoom llm-proxy + an upstream that sends message_start and kills the socket on every attempt.
import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The Runtime keeps one process-wide injected gateway that earlier tests in the same `bun test` process may have left behind.
import { configureAdvanceModelGateway } from "../node_modules/@aerie/agent-core/src/rpc-server/run-advance.ts";
import { startLlmProxy } from "../src/admin/llm-proxy.ts";
import { failureText } from "../src/accounts/personal-tools/channel-messages.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { resetLoggerForTest, setLogWriterForTest } from "../src/observability/logger.ts";
import { ModelFailureTracker } from "../src/runtime/model-failure-reason.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { RunTraceProjector, type TraceStepInput } from "../src/trace/run-trace.ts";
import { publicReplyText } from "../src/dispatch/stream-delivery.ts";

const API_KEY = "sk-ant-E2ESECRETAPIKEY0123456789";
const QUERY_SECRET = "E2EQUERYSECRETVALUE";
const PROMPT = "E2E-PRIVATE-PROMPT-TEXT-do-not-leak";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); resetLoggerForTest(); });

/** Raw TCP upstream: 200 + one SSE event, then the socket is destroyed. */
async function killingUpstream(): Promise<{ origin: string; requests: () => number }> {
  let requests = 0;
  const server: Server = createServer(socket => {
    socket.once("data", () => {
      requests += 1;
      socket.write('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n');
      const body = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1,"output_tokens":0}}}\n\n';
      socket.write(`${body.length.toString(16)}\r\n${body}\r\n`);
      setTimeout(() => socket.destroy(), 150);
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests: () => requests };
}

test("a model stream killed after message_start is diagnosable in trace, log and failure text, with no secrets", async () => {
  const lines: string[] = [];
  resetLoggerForTest();
  cleanups.push(setLogWriterForTest(line => lines.push(line)));
  const upstream = await killingUpstream();
  const proxyRoot = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-e2e-proxy-")));
  cleanups.push(() => rmSync(proxyRoot, { recursive: true, force: true }));
  writeProvisionsRoot(proxyRoot, { schemaVersion: 1, revision: 1, channels: [], providers: [{
    providerId: "fixture", label: "Fixture", baseUrl: `${upstream.origin}/v1?key=${QUERY_SECRET}`, apiKey: API_KEY, apiFormat: "anthropic", models: ["claude-e2e"], sharedModels: ["claude-e2e"],
  }] });
  const proxy = startLlmProxy(proxyRoot);
  cleanups.push(() => proxy.stop());
  const proxyToken = proxy.issueToken("executor");

  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-e2e-host-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  configureAdvanceModelGateway(null);
  const host = await RuntimeHost.start({ paths, sessionStore: registry });
  cleanups.push(() => host.close());
  await host.config("runtime.config.upsert_provider", { provider_id: "fixture", label: "Fixture", api_format: "anthropic", base_url: `${proxy.url}/p/fixture`, api_key: proxyToken });
  await host.config("runtime.config.upsert_model", { model_id: "fixture:claude", provider_id: "fixture", upstream_model: "claude-e2e", label: "Claude", api_format: "anthropic", capabilities: ["text_generation"] });

  const projector = new RunTraceProjector();
  const steps: TraceStepInput[] = [];
  const tracker = new ModelFailureTracker();
  const result = await host.run({
    correlationId: "e2e-model-stream", sessionScopeId: "e2e-session", workspaceId: "e2e", instructionRevision: 1, requestedCapabilities: ["read"],
    instructions: ["Be brief"], modelId: "fixture:claude", message: PROMPT,
  }, { onEvent: envelope => {
    tracker.observe(String(envelope.type ?? ""), envelope.data);
    steps.push(...projector.push(envelope));
  } });

  expect(result.status).toBe("failed");
  expect(upstream.requests()).toBeGreaterThanOrEqual(2);

  // Trace: every failed attempt carries the real cause.
  const failedSteps = steps.filter(step => step.kind === "model.request.attempt.failed");
  expect(failedSteps.length).toBeGreaterThanOrEqual(2);
  for (const step of failedSteps) {
    const detail = step.detail as Record<string, any>;
    expect(detail.transport_cause).toMatchObject({ hop: "llm-proxy" });
    expect(typeof detail.transport_cause.name).toBe("string");
    expect(typeof detail.transport_cause.code).toBe("string");
    expect(detail.stream_timing.elapsed_ms).toBeGreaterThan(0);
    expect(detail.stream_timing.bytes).toBeGreaterThan(0);
    // The Runtime dials the proxy: its host (no path, no query) is what the attempt records.
    expect(detail.base_url_host).toBe(new URL(proxy.url).hostname);
    expect(typeof detail.provider_attempt).toBe("number");
  }
  const attempts = failedSteps.map(step => (step.detail as Record<string, any>).provider_attempt as number);
  expect(attempts).toEqual([...attempts].sort((x, y) => x - y));
  expect(new Set(attempts).size).toBe(attempts.length);

  // Log: one model_stream_failed line per failed upstream attempt.
  const failedLogs = lines.map(line => JSON.parse(line)).filter(record => record.msg === "model_stream_failed");
  expect(failedLogs).toHaveLength(upstream.requests());
  expect(failedLogs[0]).toMatchObject({ hop: "llm-proxy", provider_id: "fixture" });

  // Card / reply text.
  const reason = tracker.line();
  expect(reason).toMatch(/^模型流中断：本地代理 \S+ @\d+\.\ds，0 token（已重试 \d+ 次）$/u);
  const card = failureText("upstream_error", "e2e12345") + `\n${reason}`;
  const reply = `${publicReplyText({ status: "failed", resultText: "", errorText: "x" })}\n${reason}`;
  expect(card).toContain(reason!);
  expect(reply).toContain(reason!);

  // No secret anywhere.
  const everything = [JSON.stringify(steps), lines.join("\n"), card, reply];
  for (const text of everything) for (const forbidden of [API_KEY, "E2ESECRETAPIKEY", proxyToken, QUERY_SECRET, PROMPT]) expect(text).not.toContain(forbidden);
}, 90_000);
