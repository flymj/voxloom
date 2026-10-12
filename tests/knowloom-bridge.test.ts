import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  KnowLoomBridge,
  listKnowLoomKbReleases,
  parseKbTable,
  type FetchLike,
} from "../src/knowledge/knowloom-bridge.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const KB_TABLE = [
  "# Registered knowledge bases (2)",
  "",
  "| Name | KB ID | State | Queryable | Docs | Recipe | Path |",
  "|---|---|---|---|---|---|---|",
  "| Team Docs | `kb_team` | ready | yes | 12 | default | `/kb/team` |",
  "| Drafts | `kb_draft` | building | no | 0 | default | `/kb/draft` |",
].join("\n");

function jsonResponse(body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  };
}

interface RecordedCall {
  method: string;
  params: Record<string, unknown> | undefined;
  headers: Record<string, string>;
}

function fakeMcpServer(): { fetchFn: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: FetchLike = async (_url, init) => {
    const payload = JSON.parse(init.body) as {
      id?: number;
      method: string;
      params?: Record<string, unknown>;
    };
    calls.push({ method: payload.method, params: payload.params, headers: init.headers });
    if (payload.method === "initialize") {
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            protocolVersion: "2025-06-18",
            serverInfo: { name: "knowloom", version: "9.9" },
          },
        },
        { "mcp-session-id": "session-a" },
      );
    }
    if (payload.method === "notifications/initialized") {
      return { ok: true, status: 202, headers: { get: () => null }, text: async () => "" };
    }
    if (payload.method === "tools/list") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: payload.id,
        result: { tools: [{ name: "query" }, { name: "list_kbs" }] },
      });
    }
    if (payload.method === "tools/call") {
      const name = String(payload.params?.name ?? "");
      const text = name === "list_kbs" ? KB_TABLE : `answer for ${name}`;
      return jsonResponse({
        jsonrpc: "2.0",
        id: payload.id,
        result: { content: [{ type: "text", text }], isError: false },
      });
    }
    throw new Error(`unexpected method ${payload.method}`);
  };
  return { fetchFn, calls };
}

test("parses the knowloom kb table into structured rows", () => {
  const kbs = parseKbTable(KB_TABLE);
  expect(kbs).toEqual([
    {
      name: "Team Docs",
      kbId: "kb_team",
      state: "ready",
      queryable: true,
      docs: 12,
      recipe: "default",
      path: "/kb/team",
    },
    {
      name: "Drafts",
      kbId: "kb_draft",
      state: "building",
      queryable: false,
      docs: 0,
      recipe: "default",
      path: "/kb/draft",
    },
  ]);
});

test("initializes once and calls knowloom tools over streamable HTTP", async () => {
  const server = fakeMcpServer();
  const bridge = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: server.fetchFn,
  });
  const status = await bridge.status();
  expect(status).toMatchObject({
    reachable: true,
    serverName: "knowloom",
    serverVersion: "9.9",
    tools: ["list_kbs", "query"],
  });
  const listed = await bridge.listKbs();
  expect(listed.kbs.map((kb) => kb.kbId)).toEqual(["kb_team", "kb_draft"]);
  expect(listed.markdown).toBe(KB_TABLE);
  const answer = await bridge.query({
    question: "如何部署?",
    kb: "kb_team",
    mode: "deep",
    topK: 5,
  });
  expect(answer).toBe("answer for query");
  const initializations = server.calls.filter((call) => call.method === "initialize");
  expect(initializations.length).toBe(1);
  const toolCalls = server.calls.filter((call) => call.method === "tools/call");
  const queryCall = toolCalls[toolCalls.length - 1]!;
  expect(queryCall.params).toMatchObject({
    name: "query",
    arguments: { question: "如何部署?", kb: "kb_team", mode: "deep", top_k: 5 },
  });
  // The session header from initialize is echoed on later calls.
  expect(queryCall.headers["mcp-session-id"]).toBe("session-a");
});

test("rejects invalid query input before touching the endpoint", async () => {
  const server = fakeMcpServer();
  const bridge = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: server.fetchFn,
  });
  await expect(bridge.query({ question: " ", kb: "kb_team" })).rejects.toThrow(
    "question is required",
  );
  await expect(
    bridge.query({ question: "q", kb: "kb_team", mode: "creative" }),
  ).rejects.toThrow("mode must be");
  await expect(
    bridge.search({ question: "q", kb: "kb_team", topK: 99 }),
  ).rejects.toThrow("topK must be between 1 and 50");
  expect(server.calls.length).toBe(0);
});

test("status reports unreachable endpoints without throwing", async () => {
  const bridge = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:1/mcp/",
    fetchFn: async () => {
      throw new Error("connection refused");
    },
  });
  const status = await bridge.status();
  expect(status.reachable).toBe(false);
  expect(status.detail).toContain("connection refused");
});

test("surfaces knowloom tool errors as failures", async () => {
  const bridge = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: async (_url, init) => {
      const payload = JSON.parse(init.body) as { id?: number; method: string };
      if (payload.method === "initialize") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: payload.id,
          result: { serverInfo: { name: "knowloom", version: "9.9" } },
        });
      }
      if (payload.id === undefined) {
        return { ok: true, status: 202, headers: { get: () => null }, text: async () => "" };
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: payload.id,
        result: { isError: true, content: [{ type: "text", text: "KB not found: nope" }] },
      });
    },
  });
  await expect(bridge.query({ question: "q", kb: "nope" })).rejects.toThrow(
    "KB not found: nope",
  );
});

test("lists importable releases under a kb workspace builds directory", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-kb-"));
  roots.push(root);
  const older = join(root, "builds", "build_a");
  const newer = join(root, "builds", "build_b");
  mkdirSync(older, { recursive: true });
  mkdirSync(newer, { recursive: true });
  mkdirSync(join(root, "builds", "not-a-release"), { recursive: true });
  writeFileSync(
    join(older, "release_manifest.json"),
    JSON.stringify({ build_id: "build_a", created_at: "2026-08-01T00:00:00Z" }),
  );
  writeFileSync(
    join(newer, "release_manifest.json"),
    JSON.stringify({ build_id: "build_b", created_at: "2026-08-20T00:00:00Z" }),
  );
  const releases = listKnowLoomKbReleases(root);
  expect(releases.map((release) => release.buildId)).toEqual(["build_b", "build_a"]);
  expect(releases[0]!.releaseDir).toBe(newer);
  expect(listKnowLoomKbReleases(join(root, "missing"))).toEqual([]);
});

test("sends a bearer token when authorization is configured", async () => {
  const server = fakeMcpServer();
  const bridge = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    authorization: "tenant-secret-token-value-32chars!",
    fetchFn: server.fetchFn,
  });
  await bridge.listKbs();
  expect(server.calls[0]!.headers.authorization).toBe("Bearer tenant-secret-token-value-32chars!");
});

function initializedThen(onCall: (payload: { id?: number; method: string }) => ReturnType<FetchLike>): FetchLike {
  return async (_url, init) => {
    const payload = JSON.parse(init.body) as { id?: number; method: string };
    if (payload.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { serverInfo: { name: "knowloom", version: "1" } } });
    if (payload.id === undefined) return { ok: true, status: 202, headers: { get: () => null }, text: async () => "" };
    return onCall(payload);
  };
}

test("keeps the bridge's error vocabulary on top of the generic client", async () => {
  const rpcError = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: initializedThen(async (payload) => jsonResponse({ jsonrpc: "2.0", id: payload.id, error: { code: -32000, message: "kb is locked" } })),
  });
  await expect(rpcError.query({ question: "q", kb: "kb" })).rejects.toThrow("KnowLoom MCP tools/call failed: kb is locked");
  const refused = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    authorization: "tenant-secret-token-value-32chars!",
    fetchFn: async () => ({ ok: false, status: 401, headers: { get: () => null }, text: async () => "denied" }),
  });
  await expect(refused.listKbs()).rejects.toThrow("KnowLoom MCP endpoint answered status 401");
  const down = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    authorization: "tenant-secret-token-value-32chars!",
    fetchFn: async () => {
      throw new Error("connect refused for Bearer tenant-secret-token-value-32chars!");
    },
  });
  const status = await down.status();
  expect(status.reachable).toBe(false);
  expect(status.detail).toContain("KnowLoom MCP endpoint is unreachable: connect refused");
  expect(status.detail).not.toContain("tenant-secret-token-value-32chars!");
  const empty = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: initializedThen(async (payload) => jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { content: [] } })),
  });
  await expect(empty.listKbs()).rejects.toThrow("KnowLoom tool returned no text content");
  const invalid = new KnowLoomBridge({ endpoint: "not a url", fetchFn: fakeMcpServer().fetchFn });
  expect((await invalid.status()).reachable).toBe(false);
});

test("tool errors keep their full multi-line text; SSE bodies without a content type are understood", async () => {
  const text = `KB not found: nope\n${"detail ".repeat(100)}`;
  const failing = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: initializedThen(async (payload) => jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { isError: true, content: [{ type: "text", text }] } })),
  });
  await expect(failing.query({ question: "q", kb: "nope" })).rejects.toThrow(text);
  const sse = new KnowLoomBridge({
    endpoint: "http://127.0.0.1:8100/mcp/",
    fetchFn: initializedThen(async (payload) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: { content: [{ type: "text", text: "streamed" }] } })}\n\n`,
    })),
  });
  expect(await sse.query({ question: "q", kb: "kb" })).toBe("streamed");
});

test("redirects only fail credentialed requests", async () => {
  const seen: Array<string | undefined> = [];
  const fetchFn: FetchLike = async (_url, init) => {
    seen.push(init.redirect);
    return { ok: false, status: 500, headers: { get: () => null }, text: async () => "" };
  };
  await new KnowLoomBridge({ endpoint: "http://127.0.0.1:8100/mcp/", fetchFn }).status();
  await new KnowLoomBridge({ endpoint: "http://127.0.0.1:8100/mcp/", authorization: "tenant-secret-token-value-32chars!", fetchFn }).status();
  expect(seen).toEqual(["follow", "error"]);
});
