import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings } from "../src/config/settings.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA } from "../src/knowledge/endpoint.ts";
import { handleKnowledgeVisibleRequest } from "../src/knowledge/knowledge-visible-api.ts";
import type { FetchLike } from "../src/knowledge/knowloom-bridge.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { mkdirSync, writeFileSync } from "node:fs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const SELF_URL = "http://127.0.0.1:49152/mcp/";
const P_URL = "https://prov.example.test/mcp/";
const U_URL = "https://user.example.test/mcp/";
const SELF_TOKEN = "s".repeat(40);
const P_TOKEN = "p".repeat(40);
const U_TOKEN = "u".repeat(40);

function table(rows: Array<[string, string]>): string {
  return ["| Name | KB ID | State | Queryable | Docs | Recipe | Path |", "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(([name, id]) => `| ${name} | ${id} | ready | yes | 3 | r | /secret/path |`)].join("\n");
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-visible-"));
  roots.push(dir);
  mkdirSync(join(dir, "knowloom"), { recursive: true });
  writeFileSync(join(dir, "knowloom", "endpoint.json"), JSON.stringify({ schema: KNOWLOOM_ENDPOINT_SCHEMA, url: SELF_URL, token: SELF_TOKEN }), { mode: 0o600 });
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const provision = { knowledgeId: "eng", label: "Eng docs", url: P_URL, token: P_TOKEN, kbIds: ["kb_p1"] };
  writeSharedProvisionsRoot(dir, {
    schemaVersion: 1, revision: 1, providers: [], channels: [], knowledge: [provision],
  } as never);
  writeSettings(paths, { knowloomMcpUrl: "", knowledgeSources: [{ sourceId: "mine", label: "Mine", url: U_URL }] });
  credentials.putKnowledgeSourceToken("mine", U_TOKEN);
  const host = { userId: "fixture-user", snapshot: async () => ({ status: "ready" as const, entitlements: [provision], sourceVersions: {}, version: "fixture-authority-v1", issues: [] }) };
  return { paths, credentials, host };
}

const mcp = (downUrl: string | null): FetchLike => async (url, init) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
  if (url === downUrl) return new Response("down", { status: 503 });
  const auth = new Headers(init?.headers as Record<string, string>).get("authorization");
  const expected = url === SELF_URL ? SELF_TOKEN : url === P_URL ? P_TOKEN : U_TOKEN;
  if (auth !== `Bearer ${expected}`) return new Response("no", { status: 401 });
  if (body.id === undefined) return new Response("", { status: 202 });
  const rows: Array<[string, string]> = url === SELF_URL ? [["Own", "kb_own"]] : url === P_URL ? [["P1", "kb_p1"], ["P2", "kb_p2"]] : [["U1", "kb_u1"]];
  const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { content: [{ type: "text", text: table(rows) }] };
  return Response.json({ jsonrpc: "2.0", id: body.id, result });
};

const get = (f: ReturnType<typeof fixture>, fetchImpl: FetchLike, method = "GET", path = "/api/admin/v1/knowledge/visible") =>
  handleKnowledgeVisibleRequest(new Request(`http://x${path}`, { method }), { ...f, fetchImpl });

test("lists self, provisioned (filtered by kbIds) and user KBs with ref ids and no secrets", async () => {
  const f = fixture();
  const response = (await get(f, mcp(null)))!;
  expect(response.status).toBe(200);
  const text = await response.text();
  for (const secret of [SELF_TOKEN, P_TOKEN, U_TOKEN, SELF_URL, P_URL, U_URL, "/secret/path"]) expect(text).not.toContain(secret);
  const body = JSON.parse(text) as { kbs: Array<Record<string, unknown>>; sources: Array<Record<string, unknown>> };
  expect(body.kbs.map((kb) => kb.ref)).toEqual(["kb_own", "u:mine/kb_u1", "p:eng/kb_p1"]);
  expect(body.kbs.find((kb) => kb.ref === "p:eng/kb_p1")).toEqual({ ref: "p:eng/kb_p1", source: "provisioned", sourceId: "p:eng", label: "Eng docs", kbId: "kb_p1", name: "P1", queryable: true, docs: 3 });
  expect(body.sources.map((s) => [s.sourceId, s.kind, s.available])).toEqual([["self", "self", true], ["u:mine", "user", true], ["p:eng", "provisioned", true]]);
});

test("an unreachable source is marked unavailable without rows and does not fail the listing", async () => {
  const f = fixture();
  const body = await (await get(f, mcp(U_URL)))!.json() as { kbs: Array<{ ref: string }>; sources: Array<{ sourceId: string; available: boolean }> };
  expect(body.kbs.map((kb) => kb.ref)).toEqual(["kb_own", "p:eng/kb_p1"]);
  expect(body.sources.find((s) => s.sourceId === "u:mine")!.available).toBe(false);
});

test("only GET on the exact route is served", async () => {
  const f = fixture();
  expect((await get(f, mcp(null), "POST"))!.status).toBe(405);
  expect(await get(f, mcp(null), "GET", "/api/admin/v1/knowledge/sources")).toBeNull();
});
