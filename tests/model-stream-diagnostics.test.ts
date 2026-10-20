import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLlmProxy, type LlmProxyHandle } from "../src/admin/llm-proxy.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { startModelRelay } from "../src/executor/model-connection.ts";
import { resetLoggerForTest, setLogWriterForTest } from "../src/observability/logger.ts";
import { RunTraceProjector } from "../src/trace/run-trace.ts";
import { sanitizeRuntimeEvent } from "../src/telemetry/normalize.ts";

const API_KEY = "sk-ant-SECRETAPIKEY0123456789";
const URL_SECRET = "SECRETQUERYVALUE";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); resetLoggerForTest(); });

function captureLog(): string[] {
  resetLoggerForTest();
  const lines: string[] = [];
  cleanups.push(setLogWriterForTest(line => lines.push(line)));
  return lines;
}

/** Upstream that sends message_start then destroys the socket. */
function dyingUpstream() {
  const gate = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
      controller.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
      await gate.promise;
      void server.stop(true);
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  cleanups.push(() => { gate.resolve(); void server.stop(true); });
  return { server, kill: () => gate.resolve() };
}

async function drain(response: Response, kill: () => void): Promise<string> {
  const reader = response.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toContain("message_start");
  kill();
  let tail = "";
  for (;;) { const part = await reader.read(); if (part.done) break; tail += new TextDecoder().decode(part.value); }
  return tail;
}

function causeOf(tail: string): Record<string, unknown> {
  const data = tail.split("\n").find(line => line.startsWith("data: "))!;
  const parsed = JSON.parse(data.slice(6)) as { type: string; error: { type: string; message: string; voxloom_cause: Record<string, unknown> } };
  expect(parsed.type).toBe("error");
  expect(parsed.error).toMatchObject({ type: "upstream_error", message: "Upstream model stream failed" });
  return parsed.error.voxloom_cause;
}

test("llm-proxy reports a killed upstream with a cause, one structured log line and no secrets", async () => {
  const lines = captureLog();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-diag-proxy-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const { server, kill } = dyingUpstream();
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{
    providerId: "fixture", label: "Fixture", baseUrl: `${server.url.origin}/v1?key=${URL_SECRET}`, apiKey: API_KEY, apiFormat: "anthropic", models: ["m"], sharedModels: ["m"],
  }] });
  const proxy: LlmProxyHandle = startLlmProxy(root);
  cleanups.push(() => proxy.stop());
  const token = proxy.issueToken("executor");
  const response = await fetch(`${proxy.url}/p/fixture/messages`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model: "m", stream: true }),
  });
  const tail = await drain(response, kill);
  const cause = causeOf(tail);
  expect(cause).toMatchObject({ hop: "llm-proxy", local_idle_timeout: false });
  expect(typeof cause.code).toBe("string");
  expect(cause.bytes as number).toBeGreaterThan(0);
  expect(cause.chunks as number).toBeGreaterThanOrEqual(1);
  expect(typeof cause.elapsed_ms).toBe("number");
  const failed = lines.map(l => JSON.parse(l)).filter(r => r.msg === "model_stream_failed");
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ level: "warn", hop: "llm-proxy", provider_id: "fixture", model: "m", base_url_host: server.url.host, status: 200 });
  for (const text of [tail, lines.join("")]) for (const forbidden of [API_KEY, token, URL_SECRET, "message_start"]) expect(text).not.toContain(forbidden);
});

test("executor relay reports a killed proxy with an executor-relay cause and one log line", async () => {
  const lines = captureLog();
  const { server, kill } = dyingUpstream();
  const relay = startModelRelay({ fetchToken: async () => ({ token: "proxy-token-SECRET", url: `${server.url.origin}` }) });
  cleanups.push(() => relay.stop());
  const response = await fetch(`${relay.url}/p/fixture/messages?key=${URL_SECRET}`, {
    method: "POST", headers: { authorization: `Bearer ${relay.secret}` }, body: "{}",
  });
  const tail = await drain(response, kill);
  const cause = causeOf(tail);
  expect(cause).toMatchObject({ hop: "executor-relay", local_idle_timeout: false });
  expect(cause.bytes as number).toBeGreaterThan(0);
  expect(cause.chunks as number).toBeGreaterThanOrEqual(1);
  const failed = lines.map(l => JSON.parse(l)).filter(r => r.msg === "model_stream_failed");
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ hop: "executor-relay", base_url_host: server.url.host });
  for (const text of [tail, lines.join("")]) for (const forbidden of ["proxy-token-SECRET", relay.secret, URL_SECRET]) expect(text).not.toContain(forbidden);
});

test("a fixture attempt.failed event carrying secret-shaped fields leaks nothing into trace or telemetry", () => {
  const data = {
    status: 0, provider_id: "fixture", upstream_model: "m", base_url_host: "api.example.com", backoff_ms: 1000, retry_decision: "retry",
    transport_cause: { hop: "llm-proxy", name: "Error", code: "ECONNRESET", local_idle_timeout: false, elapsed_ms: 5, since_last_chunk_ms: 5, bytes: 9, chunks: 1,
      message: `GET https://x/?key=${URL_SECRET} with ${API_KEY}` },
    upstream_error: { type: "api_error", message: `bad ${API_KEY}` },
    response_headers: { "x-api-key": API_KEY, authorization: `Bearer ${API_KEY}`, "request-id": "req_1" },
    api_key: API_KEY, authorization: `Bearer ${API_KEY}`, url: `https://x/?key=${URL_SECRET}`,
  };
  const raw = { run_id: "r1", sequence: 1, contract_version: 2, type: "model.request.attempt.failed", data, occurred_at: 1_700_000_000 };
  const steps = [...new RunTraceProjector().push(raw)];
  const telemetry = sanitizeRuntimeEvent(raw);
  for (const text of [JSON.stringify(steps), JSON.stringify(telemetry)]) for (const forbidden of [API_KEY, "SECRETAPIKEY", URL_SECRET]) expect(text).not.toContain(forbidden);
  expect(telemetry.data).toMatchObject({ transport_hop: "llm-proxy", transport_code: "ECONNRESET", bytes: 9, chunks: 1 });
});
