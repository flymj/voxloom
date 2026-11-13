import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import {
  handleKnowledgeSourcesRequest,
  listUserKnowledgeSources,
  resolveUserKnowledgeSources,
  testUserKnowledgeSource,
  upsertUserKnowledgeSource,
} from "../src/knowledge/knowledge-sources.ts";
import type { FetchLike } from "../src/knowledge/knowloom-bridge.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TOKEN = "A".repeat(40);
const URL_OK = "https://kb.example.internal/mcp";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-ks-"));
  roots.push(dir);
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  return { dir, paths, credentials, ctx: { paths, credentials } };
}

function put(id: string, url: string, label = "L") {
  return { sourceId: id, label, url };
}

test("settings URL validation matrix", () => {
  const { paths } = fixture();
  const set = (url: string) => writeSettings(paths, { knowledgeSources: [put("a", url)] });
  expect(set("https://kb.example.com/mcp").knowledgeSources[0]?.url).toBe("https://kb.example.com/mcp/");
  expect(set("http://127.0.0.1:8100/mcp/").knowledgeSources[0]?.url).toBe("http://127.0.0.1:8100/mcp/");
  expect(set("http://localhost:1/x/mcp").knowledgeSources[0]?.url).toBe("http://localhost:1/x/mcp/");
  expect(set("http://[::1]:1/mcp").knowledgeSources).toHaveLength(1);
  expect(set("http://kb.example.com:8100/mcp").knowledgeSources[0]?.url).toBe("http://kb.example.com:8100/mcp/");
  expect(() => set("ftp://kb.example.com/mcp")).toThrow();
  expect(() => set("https://u:p@kb.example.com/mcp")).toThrow();
  expect(() => set("https://kb.example.com/mcp?x=1")).toThrow();
  expect(() => set("https://kb.example.com/mcp#x")).toThrow();
  expect(() => set("https://kb.example.com/other")).toThrow();
  expect(() => writeSettings(paths, { knowledgeSources: [put("A!", URL_OK)] })).toThrow();
  expect(() => writeSettings(paths, { knowledgeSources: [put("a", URL_OK), put("a", URL_OK)] })).toThrow();
  const many = Array.from({ length: 33 }, (_, index) => put(`s${index}`, URL_OK));
  expect(() => writeSettings(paths, { knowledgeSources: many })).toThrow();
  expect(readSettings(paths).knowledgeSources).toHaveLength(1);
});

test("token lives outside settings and never appears in GET", async () => {
  const { paths, credentials, ctx } = fixture();
  const response = await handleKnowledgeSourcesRequest(
    new Request("http://x/api/admin/v1/knowledge/sources/team", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Team", url: URL_OK, token: TOKEN }),
    }),
    ctx,
  );
  expect(response?.status).toBe(201);
  expect(readFileSync(join(paths.root, "settings.json"), "utf8")).not.toContain(TOKEN);
  const listed = await handleKnowledgeSourcesRequest(new Request("http://x/api/admin/v1/knowledge/sources"), ctx);
  const text = await listed!.text();
  expect(text).not.toContain(TOKEN);
  expect(JSON.parse(text).sources).toEqual([
    { sourceId: "team", label: "Team", url: "https://kb.example.internal/mcp/", tokenConfigured: true },
  ]);
  expect(credentials.getKnowledgeSourceToken("team")).toBe(TOKEN);
  expect(resolveUserKnowledgeSources(paths, credentials)[0]?.token).toBe(TOKEN);
  // Update without token keeps the token.
  upsertUserKnowledgeSource(paths, credentials, { sourceId: "team", label: "T2", url: URL_OK });
  expect(listUserKnowledgeSources(paths, credentials)[0]).toMatchObject({ label: "T2", tokenConfigured: true });
});

test("create without token is 400; bad token and bad body rejected", async () => {
  const { ctx, paths } = fixture();
  const send = (body: unknown) => handleKnowledgeSourcesRequest(
    new Request("http://x/api/admin/v1/knowledge/sources/team", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx,
  );
  expect((await send({ label: "T", url: URL_OK }))?.status).toBe(400);
  expect((await send({ label: "T", url: URL_OK, token: "short" }))?.status).toBe(400);
  expect((await send({ label: "T", url: URL_OK, token: TOKEN, extra: 1 }))?.status).toBe(400);
  expect((await send({ label: "T", url: "ftp://kb.example.com/mcp", token: TOKEN }))?.status).toBe(400);
  expect((await send({ label: "T", url: "http://kb.example.com:8100/mcp", token: TOKEN }))?.status).toBe(201);
  expect(readSettings(paths).knowledgeSources).toHaveLength(1);
});

test("remove deletes the token", async () => {
  const { ctx, credentials } = fixture();
  upsertUserKnowledgeSource(ctx.paths, credentials, { sourceId: "team", label: "T", url: URL_OK, token: TOKEN });
  const response = await handleKnowledgeSourcesRequest(
    new Request("http://x/api/admin/v1/knowledge/sources/team", { method: "DELETE" }),
    ctx,
  );
  expect(response?.status).toBe(200);
  expect(credentials.getKnowledgeSourceToken("team")).toBeNull();
  expect(readSettings(ctx.paths).knowledgeSources).toHaveLength(0);
  const again = await handleKnowledgeSourcesRequest(
    new Request("http://x/api/admin/v1/knowledge/sources/team", { method: "DELETE" }),
    ctx,
  );
  expect(again?.status).toBe(404);
});

const TABLE = [
  "| Name | KB ID | State | Queryable | Docs | Recipe | Path |",
  "|---|---|---|---|---|---|---|",
  "| Handbook | hb | ready | yes | 7 | r | /p |",
].join("\n");

function rpcFetch(handler: (method: string, headers: Record<string, string>) => { status?: number; body: unknown }): FetchLike {
  return async (_url, init) => {
    const payload = JSON.parse(init.body) as { method: string };
    const out = handler(payload.method, init.headers);
    const status = out.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => (typeof out.body === "string" ? out.body : JSON.stringify(out.body)),
    };
  };
}

test("test probe covers ok, unauthorized, unreachable and invalid responses", async () => {
  const { paths, credentials } = fixture();
  upsertUserKnowledgeSource(paths, credentials, { sourceId: "team", label: "T", url: URL_OK, token: TOKEN });
  let seenAuth = "";
  const ok = await testUserKnowledgeSource(paths, credentials, "team", rpcFetch((method, headers) => {
    seenAuth = headers.authorization ?? "";
    if (method === "initialize") return { body: { jsonrpc: "2.0", id: 1, result: { serverInfo: {} } } };
    if (method === "tools/call") return { body: { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: TABLE }] } } };
    return { body: "" };
  }));
  expect(seenAuth).toBe(`Bearer ${TOKEN}`);
  expect(ok).toEqual({ ok: true, kbs: [{ kbId: "hb", name: "Handbook", queryable: true, docs: 7 }] });

  const failures = [
    [await testUserKnowledgeSource(paths, credentials, "team", rpcFetch(() => ({ status: 401, body: `denied ${TOKEN} kb.example.internal` }))), "unauthorized"],
    [await testUserKnowledgeSource(paths, credentials, "team", async () => { throw new Error(`connect ECONNREFUSED kb.example.internal ${TOKEN}`); }), "unreachable"],
    [await testUserKnowledgeSource(paths, credentials, "team", rpcFetch(() => ({ body: "not json at all" }))), "invalid_response"],
    [await testUserKnowledgeSource(paths, credentials, "team", rpcFetch((m) => m === "initialize"
      ? { body: { jsonrpc: "2.0", id: 1, result: {} } }
      : { body: { jsonrpc: "2.0", id: 2, result: { isError: true, content: [{ type: "text", text: `boom ${TOKEN}` }] } } })), "invalid_response"],
  ] as const;
  for (const [result, reason] of failures) {
    expect(result).toEqual({ ok: false, reason });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain("kb.example.internal");
  }
});

test("route handler returns null for foreign paths", async () => {
  const { ctx } = fixture();
  for (const path of ["/api/admin/v1/knowledge/visible", "/api/admin/v1/agents", "/api/admin/v1/knowledge/sources/a/b/c", "/"]) {
    expect(await handleKnowledgeSourcesRequest(new Request(`http://x${path}`), ctx)).toBeNull();
  }
});

test("CLI knowledge source add/list/remove/test", async () => {
  const { dir, paths } = fixture();
  const tokenFile = join(dir, "token.txt");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const base = ["--data-dir", dir, "knowledge", "source"];
  const added = await runCli([...base, "add", "--id", "team", "--label", "Team", "--url", URL_OK, "--token-file", tokenFile, "--json"]);
  expect(added.code).toBe(0);
  expect(added.stdout).not.toContain(TOKEN);
  expect(CredentialStore.open(paths.credentialsFile).getKnowledgeSourceToken("team")).toBe(TOKEN);
  const both = await runCli([...base, "add", "--id", "x", "--label", "X", "--url", URL_OK, "--token", TOKEN, "--token-file", tokenFile]);
  expect(both.code).not.toBe(0);
  const listed = await runCli([...base, "list", "--json"]);
  expect(JSON.parse(listed.stdout)).toEqual([
    { sourceId: "team", label: "Team", url: "https://kb.example.internal/mcp/", tokenConfigured: true },
  ]);
  const removed = await runCli([...base, "remove", "--id", "team", "--json"]);
  expect(removed.code).toBe(0);
  expect(JSON.parse((await runCli([...base, "list", "--json"])).stdout)).toEqual([]);
  expect((await runCli([...base, "test", "--id", "team"])).code).not.toBe(0);
});
