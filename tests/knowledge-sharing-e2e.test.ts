import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readProvisionsRoot, readSharedProvisionsRoot, withKnowledgeProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA, resolveKnowLoomScopeSources } from "../src/knowledge/endpoint.ts";
import { KNOWLEDGE_STATE_FILE, KnowledgeProvisioner } from "../src/knowledge/knowledge-provisioner.ts";
import { startKnowloomScopeServer } from "../src/knowledge/knowloom-scope-server.ts";
import { createKnowledgeProvisionIssuer } from "../src/knowledge/supervise-client.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL;
  delete process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN;
});

const SUPERVISE_TOKEN = "supervise-secret-token";
const ROOT_TOKEN = "R".repeat(40);
const record = (id: string) => ({ kb_id: id, name: id, document_count: 2, state: "ready", queryable: true, reason_codes: [], active_job_id: null });

function startFakes() {
  // token -> allowlist ("*" for root); principal -> token
  const tokens = new Map<string, string[] | "*">([[ROOT_TOKEN, "*"]]);
  const principals = new Map<string, string>();
  const issued: Array<{ principal: string; kb_ids: string[] }> = [];
  const deleted: string[] = [];
  const searches: Array<{ auth: string; args: Record<string, unknown> }> = [];
  const allKbs = ["kb_a1", "kb_a2"];

  const supervisor = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.headers.get("X-KnowLoom-Supervise-Token") !== SUPERVISE_TOKEN) return new Response("no", { status: 401 });
    const url = new URL(req.url);
    const path = url.pathname;
    const tenantAuthority = /^\/v1\/tenants\/([^/]+)\/authority$/u.exec(path);
    if (req.method === "GET" && tenantAuthority !== null) {
      const accountId = decodeURIComponent(tenantAuthority[1]!);
      return Response.json({
        schema: "knowloom.token-authority.v1",
        source: { kind: "account", accountId },
        issuer: "http://127.0.0.1",
        mcp_url: `http://127.0.0.1:${source.port}/mcp`,
        authority_id: `authority-${accountId}`,
        restricted_tokens: true,
      });
    }
    const issue = /^\/v1\/tenants\/[^/]+\/tokens$/u.exec(path);
    if (req.method === "POST" && issue !== null) {
      const body = await req.json() as { principal: string; kb_ids: string[] };
      const old = principals.get(body.principal);
      if (old !== undefined) tokens.delete(old);
      const token = `T${issued.length}`.padEnd(40, "t");
      tokens.set(token, [...body.kb_ids]);
      principals.set(body.principal, token);
      issued.push({ principal: body.principal, kb_ids: [...body.kb_ids] });
      return Response.json({ token, principal: body.principal, kb_ids: body.kb_ids }, { status: 201 });
    }
    const metadata = /^\/v1\/tenants\/[^/]+\/tokens\/([^/]+)\/metadata$/u.exec(path);
    if (req.method === "GET" && metadata !== null) {
      const principal = decodeURIComponent(metadata[1]!);
      const token = principals.get(principal);
      if (token === undefined) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({
        authority_id: url.searchParams.get("authority_id"), principal,
        kb_ids: tokens.get(token), token_sha256: createHash("sha256").update(token).digest("hex"),
      });
    }
    const revoke = /^\/v1\/tenants\/[^/]+\/tokens\/([^/]+)$/u.exec(path);
    if (req.method === "DELETE" && revoke !== null) {
      const principal = decodeURIComponent(revoke[1]!);
      const token = principals.get(principal);
      if (token === undefined) return Response.json({ error: "not found" }, { status: 404 });
      tokens.delete(token); principals.delete(principal); deleted.push(principal);
      return Response.json({ revoked: true });
    }
    return new Response("nf", { status: 404 });
  } });
  cleanups.push(() => { supervisor.stop(true); });

  const source = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const auth = req.headers.get("authorization") ?? "";
    const allow = tokens.get(auth.replace(/^Bearer /u, ""));
    if (!auth.startsWith("Bearer ") || allow === undefined) return new Response("unauthorized", { status: 401 });
    const body = await req.json() as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    if (body.id === undefined) return new Response("", { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } });
    if (body.method === "tools/list") return reply({ tools: [] });
    const name = body.params?.name;
    const visible = allow === "*" ? allKbs : allKbs.filter((id) => allow.includes(id));
    if (name === "list_kbs") {
      return reply({ content: [{ type: "text", text: JSON.stringify({ schema: "knowloom.kb-list.v1", status: "completed", knowledge_bases: visible.map(record) }) }] });
    }
    if (name === "search") {
      const args = body.params?.arguments ?? {};
      searches.push({ auth, args });
      const kb = typeof args.kb === "string" ? args.kb : null;
      if (kb !== null && !visible.includes(kb)) return reply({ isError: true, content: [{ type: "text", text: "unknown kb" }] });
      return reply({ content: [{ type: "text", text: "hit" }] });
    }
    return reply({ isError: true, content: [{ type: "text", text: "unsupported" }] });
  } });
  cleanups.push(() => { source.stop(true); });

  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_URL = `http://127.0.0.1:${supervisor.port}`;
  process.env.VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN = SUPERVISE_TOKEN;
  return { sourceUrl: `http://127.0.0.1:${source.port}/mcp`, tokens, issued, deleted, searches };
}

test("admin shares a KB through a group; member searches via the proxy; removal revokes", async () => {
  const fakes = startFakes();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-kb-e2e-")));
  const registry = Registry.open(join(root, "registry.db"));
  cleanups.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const accounts = registry.accounts();
  const register = async (username: string) =>
    (await accounts.register({ username, password: "Password-123456" })).user.userId;
  const a = await register("owner-a");
  const b = await register("member-b");

  const aEndpointFile = join(root, "users", a, "knowloom", "endpoint.json");
  mkdirSync(join(root, "users", a, "knowloom"), { recursive: true });
  writeFileSync(aEndpointFile, JSON.stringify({ schema: KNOWLOOM_ENDPOINT_SCHEMA, url: fakes.sourceUrl, token: ROOT_TOKEN }));
  const aEndpointBefore = readFileSync(aEndpointFile, "utf8");
  const bRoot = join(root, "users", b);
  mkdirSync(bRoot, { recursive: true });

  const provisioner = new KnowledgeProvisioner({
    paths: resolvePaths(root), registry,
    issuer: createKnowledgeProvisionIssuer(),
  });

  // 1. group + provision + reconcile
  const group = accounts.createGroup({ name: "Engineering" });
  accounts.setGroupMembers(group.groupId, [b]);
  writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
    knowledgeId: "eng", label: "Eng KB", source: { accountId: a }, kbIds: ["kb_a1"], groupIds: [group.groupId],
  }));
  await provisioner.reconcile();

  // 2. B's account root, state file and the supervisor record
  const shared = readSharedProvisionsRoot(bRoot);
  expect(shared.knowledge).toHaveLength(1);
  const entry = shared.knowledge[0]!;
  expect(entry.knowledgeId).toBe("eng");
  expect(entry.kbIds).toEqual(["kb_a1"]);
  expect(entry.url).toBe(`${fakes.sourceUrl}/`);
  expect(entry.token).not.toBe(ROOT_TOKEN);
  expect(readFileSync(join(root, KNOWLEDGE_STATE_FILE), "utf8")).not.toContain(entry.token);
  expect(fakes.issued).toHaveLength(1);
  expect(fakes.issued[0]!.principal).toMatch(new RegExp(`^voxloom:${b}:eng:.+$`));
  expect(fakes.issued[0]!.kb_ids).toEqual(["kb_a1"]);

  // 3. real scope proxy for B
  const bPaths = resolvePaths(bRoot);
  const bCredentials = CredentialStore.open(bPaths.credentialsFile);
  // The distributed file is only a credential cache. The general scope gets p:
  // exclusively from the root provisioner's current, validated entitlement view.
  expect(resolveKnowLoomScopeSources(bPaths, bCredentials).sources.has("p:eng")).toBe(false);
  const entitlements = () => provisioner.entitlements(b);
  const allowed: readonly string[] = ["p:eng/kb_a1"];
  const proxy = await startKnowloomScopeServer({
    root: bRoot,
    sources: () => resolveKnowLoomScopeSources(bPaths, bCredentials, { entitlements }),
    resolveScope: () => allowed,
  });
  cleanups.push(() => proxy.close());
  const issuedScope = proxy.issueScope({ scopeId: "scope-b", agentId: "agent-b", revision: 1, kbIds: ["p:eng/kb_a1"] });
  let nextId = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${issuedScope.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
    });
    return await response.json() as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: { code: number } };
  };
  const listed = await call("list_kbs", { response_format: "json" });
  const rows = (JSON.parse(listed.result!.content[0]!.text) as { knowledge_bases: Array<{ kb_id: string }> }).knowledge_bases;
  expect(rows.map((row) => row.kb_id)).toEqual(["p:eng/kb_a1"]);

  const hit = await call("search", { question: "needle", kb: "p:eng/kb_a1" });
  expect(hit.error).toBeUndefined();
  expect(hit.result?.isError).toBeUndefined();
  const seen = fakes.searches.at(-1)!;
  expect(seen.args.kb).toBe("kb_a1");
  expect(seen.auth).toBe(`Bearer ${entry.token}`);
  expect(seen.auth).not.toContain(ROOT_TOKEN);

  // 4. restricted token sees only kb_a1 directly at the source; the root sees both
  const direct = async (token: string) => {
    const response = await fetch(`${fakes.sourceUrl}/`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_kbs", arguments: {} } }),
    });
    if (response.status !== 200) return response.status;
    const body = await response.json() as { result: { content: Array<{ text: string }> } };
    return (JSON.parse(body.result.content[0]!.text) as { knowledge_bases: Array<{ kb_id: string }> }).knowledge_bases.map((row) => row.kb_id);
  };
  expect(await direct(entry.token)).toEqual(["kb_a1"]);
  expect(await direct(ROOT_TOKEN)).toEqual(["kb_a1", "kb_a2"]);

  // 5. source replacement and group removal deny the old cached source before
  // reconcile rewrites the tenant file or revokes the upstream bearer.
  const replacement = await register("replacement-c");
  writeProvisionsRoot(root, withKnowledgeProvision(readProvisionsRoot(root), {
    knowledgeId: "eng", label: "Eng KB", source: { accountId: replacement }, kbIds: ["kb_a1"], groupIds: [group.groupId],
  }));
  expect(provisioner.entitlements(b)).toEqual([]);
  expect(readSharedProvisionsRoot(bRoot).knowledge[0]?.token).toBe(entry.token);
  const replaced = await call("search", { question: "needle", kb: "p:eng/kb_a1" });
  expect(replaced.error?.code).toBe(-32001);

  accounts.setGroupMembers(group.groupId, []);
  expect(provisioner.entitlements(b)).toEqual([]);
  expect(readSharedProvisionsRoot(bRoot).knowledge[0]?.token).toBe(entry.token);
  const revokedBeforeReconcile = await call("search", { question: "needle", kb: "p:eng/kb_a1" });
  expect(revokedBeforeReconcile.error?.code).toBe(-32001);
  await provisioner.reconcile();
  expect(fakes.deleted).toEqual([fakes.issued[0]!.principal]);
  expect(await direct(entry.token)).toBe(401);
  expect(readSharedProvisionsRoot(bRoot).knowledge).toEqual([]);
  const denied = await call("search", { question: "needle", kb: "p:eng/kb_a1" });
  expect(denied.error?.code).toBe(-32001);

  // 6. A is untouched
  expect(readFileSync(aEndpointFile, "utf8")).toBe(aEndpointBefore);
  expect(readSharedProvisionsRoot(join(root, "users", a)).knowledge).toEqual([]);
}, 15_000);
