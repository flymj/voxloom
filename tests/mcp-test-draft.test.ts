import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { createMcpHttpHandler } from "../src/mcp/servers-http.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const stop of cleanups.splice(0).reverse()) stop(); });

function setup(extraTools: Array<{ name: string; annotations?: Record<string, unknown> }> = []) {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-draft-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const upstream = startMockMcpServer(extraTools.length === 0 ? {} : { extraTools });
  cleanups.push(() => upstream.stop());
  const handler = createMcpHttpHandler({
    paths, credentials, principal: "operator", agentsUsing: () => [],
    // Deterministic public answer for documentation example hosts; literal loopback stays literal.
    resolveHost: async () => ["93.184.216.34"],
  });
  const draft = async (payload: unknown) => {
    // The mock upstream is loopback; every draft explicitly acknowledges a private endpoint.
    const body = payload !== null && typeof payload === "object"
      ? { acknowledged: ["private"], ...(payload as Record<string, unknown>) }
      : payload;
    const response = await handler(new Request("http://console.test/api/admin/v1/mcp/test-draft", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: response!.status, body: await response!.json() as any };
  };
  return { paths, credentials, upstream, draft };
}

test("draft with a valid bearer lists tools with hints and tiers, and persists nothing", async () => {
  const f = setup();
  const { status, body } = await f.draft({ label: "Quotes", url: f.upstream.url, auth: { kind: "bearer" }, bearer: f.upstream.accessToken, readOnly: true });
  expect(status).toBe(200);
  expect(body).toMatchObject({ ok: true, suggestedId: "quotes", serverInfo: { name: "mock-mcp", version: "1.2.3" } });
  const quote = body.tools.find((t: any) => t.name === "get_quote");
  expect(quote).toMatchObject({ readOnlyHint: true, destructiveHint: null, openWorldHint: null, tier: "read", share: "read", description: "Read a quote" });
  const order = body.tools.find((t: any) => t.name === "submit_order");
  expect(order).toMatchObject({ readOnlyHint: null, tier: "denied", share: "write" });
  expect(JSON.stringify(body)).not.toContain(f.upstream.accessToken);
  expect(readSettings(f.paths).mcpServers).toHaveLength(0);
  expect(f.credentials.getMcpCredential("draft")).toBeNull();
  expect(() => readdirSync(join(f.paths.root, "control", "mcp-status"))).toThrow();
});

test("wrong bearer is unauthorized, a closed port is unreachable, missing bearer is not_authenticated", async () => {
  const f = setup();
  const wrong = await f.draft({ label: "Quotes", url: f.upstream.url, auth: { kind: "bearer" }, bearer: "wrong-token-value" });
  expect(wrong.body).toMatchObject({ ok: false, reason: "unauthorized", tools: [] });
  const dead = await f.draft({ label: "Dead", url: "http://127.0.0.1:1/mcp", auth: { kind: "none" } });
  expect(dead.body).toMatchObject({ ok: false, reason: "unreachable" });
  const none = await f.draft({ label: "Quotes", url: f.upstream.url, auth: { kind: "bearer" } });
  expect(none.body).toMatchObject({ ok: false, reason: "not_authenticated" });
});

test("oauth drafts are refused with 422 and invalid bodies with 400", async () => {
  const f = setup();
  const oauth = await f.draft({ label: "X", url: f.upstream.url, auth: { kind: "oauth" } });
  expect(oauth.status).toBe(422);
  expect(oauth.body.code).toBe("draft_oauth_unsupported");
  const bad = await f.draft({ label: "X", url: f.upstream.url, auth: { kind: "none" }, extra: 1 });
  expect(bad.status).toBe(400);
  expect(bad.body.code).toBe("invalid_request");
  const noAck = await f.draft({ label: "X", url: f.upstream.url, auth: { kind: "none" }, acknowledged: [] });
  expect(noAck.status).toBe(409);
  expect(noAck.body).toMatchObject({ code: "confirmation_required", changes: ["private"] });
});

test("suggestedId is kebab-cased from the label or host and deduplicated against existing ids", async () => {
  const f = setup();
  writeSettings(f.paths, { mcpServers: [
    { serverId: "my-docs", label: "x", url: f.upstream.url, transport: "streamable-http", auth: { kind: "none" }, readOnly: true, createdAt: "2026-01-01T00:00:00.000Z" },
    { serverId: "my-docs-2", label: "x", url: f.upstream.url, transport: "streamable-http", auth: { kind: "none" }, readOnly: true, createdAt: "2026-01-01T00:00:00.000Z" },
  ] as never });
  const a = await f.draft({ label: "My Docs!", url: f.upstream.url, auth: { kind: "none" } });
  expect(a.body.suggestedId).toBe("my-docs-3");
  const b = await f.draft({ label: "行情", url: "https://quotes.example.com/mcp", auth: { kind: "none" } });
  expect(b.body.suggestedId).toBe("quotes-example");
});

test("draft tools carry level, levelSource and reason, and honour tools.levels without persisting anything", async () => {
  const f = setup([{ name: "wipe_all", annotations: { destructiveHint: true } }, { name: "send_mail", annotations: { openWorldHint: true } }]);
  const { body } = await f.draft({ label: "Quotes", url: f.upstream.url, auth: { kind: "bearer" }, bearer: f.upstream.accessToken, readOnly: false, tools: { levels: { get_quote: "high" } } });
  const tool = (name: string) => body.tools.find((t: any) => t.name === name);
  expect(tool("get_quote")).toMatchObject({ level: "high", levelSource: "override", readOnlyHint: true });
  expect(tool("get_quote").reason).toBeUndefined();
  expect(tool("submit_order")).toMatchObject({ level: "write", levelSource: "undeclared", tier: "write" });
  expect(tool("wipe_all")).toMatchObject({ level: "high", levelSource: "annotation", reason: "destructive", destructiveHint: true, tier: "write", share: "write" });
  expect(tool("send_mail")).toMatchObject({ level: "high", reason: "external_send", openWorldHint: true });
  expect(tool("broken")).toMatchObject({ level: "read", levelSource: "annotation" });
  expect(readSettings(f.paths).mcpServers).toHaveLength(0);
  // a read-only draft hides high tools like any write tool
  const ro = await f.draft({ label: "Quotes", url: f.upstream.url, auth: { kind: "bearer" }, bearer: f.upstream.accessToken, readOnly: true });
  expect(ro.body.tools.find((t: any) => t.name === "wipe_all")).toMatchObject({ level: "high", tier: "denied", share: "write" });
});
