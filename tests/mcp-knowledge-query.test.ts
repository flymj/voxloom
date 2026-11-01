import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { queryVisibleKnowledge } from "../src/knowledge/knowledge-visible-api.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kb-query-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(join(root, "user"));
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(join(paths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "https://kb.example/mcp" }));
  return { paths, credentials: CredentialStore.open(paths.credentialsFile) };
}
function fake(calls: string[]) {
  return async (_url: string | URL | Request, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    calls.push(body.method === "tools/call" ? `call:${body.params?.name}:${JSON.stringify(body.params?.arguments)}` : body.method);
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "knowloom", version: "1" } } });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search" }] } });
    if (body.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "authorized answer" }], isError: false } });
    return new Response(null, { status: 404 });
  };
}
const asFetch = (fn: ReturnType<typeof fake>) => fn as unknown as import("../src/knowledge/knowloom-bridge.ts").FetchLike;

test("query uses the account's authorized KnowLoom source and returns only the answer", async () => {
  const f = fixture(), calls: string[] = [];
  const result = await queryVisibleKnowledge({ ...f, fetchImpl: asFetch(fake(calls)) }, "kb_team", "What changed?");
  expect(result).toEqual({ ref: "kb_team", kbId: "kb_team", text: "authorized answer" });
  expect(calls).toContain('call:search:{"question":"What changed?","kb":"kb_team","top_k":6}');
  expect(calls).not.toContain("https://kb.example/mcp");
});

test("a restricted provisioned source refuses a KB outside its grant before any network call", async () => {
  const f = fixture(), calls: string[] = [];
  writeFileSync(join(f.paths.root, "provisions.json"), JSON.stringify({ schemaVersion: 1, revision: 1, providers: [], channels: [],
    knowledge: [{ knowledgeId: "team", label: "Team", url: "https://kb.example/mcp", token: "source-token", kbIds: ["kb_allowed"] }] }));
  await expect(queryVisibleKnowledge({ ...f, fetchImpl: asFetch(fake(calls)) }, "p:team/kb_other", "q")).rejects.toThrow();
  expect(calls).toEqual([]);
});
