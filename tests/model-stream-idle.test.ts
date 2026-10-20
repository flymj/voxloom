import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startLlmProxy } from "../src/admin/llm-proxy.ts";
import { readProvisionsRoot, withProviderProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { startModelRelay } from "../src/executor/model-connection.ts";

// Regression: Bun.serve's default 10 s idle timeout reset SSE streams that were silent (adaptive thinking).
const SILENT_MS = 12_000;
const roots: string[] = [];
const servers: Array<{ stop(close?: boolean): unknown }> = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function silentUpstream() {
  const encoder = new TextEncoder();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          await new Promise((resolve) => setTimeout(resolve, SILENT_MS));
          controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n'));
          controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  servers.push(upstream);
  return upstream;
}

function expectFullStream(text: string) {
  expect(text).toContain("message_start");
  expect(text).toContain("content_block_delta");
  expect(text).toContain("message_stop");
  expect(text).not.toContain("upstream_error");
}

test("llm-proxy streams survive more than 10 s of upstream silence", async () => {
  const upstream = silentUpstream();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-idle-"));
  roots.push(root);
  writeProvisionsRoot(root, withProviderProvision(readProvisionsRoot(root), {
    providerId: "claude", label: "Claude", baseUrl: `http://127.0.0.1:${upstream.port}`, apiKey: "sk-ant",
    apiFormat: "anthropic", models: ["claude-sonnet"], sharedModels: ["claude-sonnet"],
  }));
  const proxy = startLlmProxy(root);
  servers.push(proxy);
  const response = await fetch(`${proxy.url}/p/claude/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": proxy.issueToken("bob"), "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet", stream: true }),
  });
  expect(response.status).toBe(200);
  expectFullStream(await response.text());
}, 30_000);

test("executor relay streams survive more than 10 s of upstream silence", async () => {
  const upstream = silentUpstream();
  const relay = startModelRelay({
    fetchToken: async () => ({ token: "t", url: `http://127.0.0.1:${upstream.port}` }),
  });
  servers.push({ stop: () => relay.stop() });
  const response = await fetch(`${relay.url}/p/claude/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${relay.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet", stream: true }),
  });
  expect(response.status).toBe(200);
  expectFullStream(await response.text());
}, 30_000);
