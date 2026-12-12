import { afterEach, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readSharedProvisionsRoot, writeProvisionsRoot, writeSharedProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings } from "../src/config/settings.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import {
  KNOWLOOM_ENDPOINT_SCHEMA,
  readTenantKnowLoomEndpoint,
  resolveKnowLoomEndpoint,
} from "../src/knowledge/endpoint.ts";
import * as endpoints from "../src/knowledge/endpoint.ts";
const resolveKnowLoomScopeConnection = endpoints.resolveKnowLoomScopeConnection;

const roots: string[] = [];

test("platform provider provisions do not invalidate the platform knowledge connection or grant tenant sources", () => {
  const root = tenant(), paths = resolvePaths(root, {});
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:8100/mcp/" });
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "bailian", label: "Bailian", baseUrl: "https://example.com/v1", apiKey: "private-key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }], knowledge: [{ knowledgeId: "eng", label: "Engineering", source: { accountId: "11111111-1111-4111-8111-111111111111" }, kbIds: ["kb1"], groupIds: ["group1"] }] });
  const resolved = endpoints.resolveKnowLoomScopeSources(paths, CredentialStore.open(paths.credentialsFile));
  expect(resolved.self?.url).toBe("http://127.0.0.1:8100/mcp/");
  expect(resolved.sources.size).toBe(0);
  expect(JSON.stringify(resolved)).not.toContain("private-key");
  writeFileSync(join(root, "provisions.json"), JSON.stringify({ providers: [{ invalid: true }] }));
  expect(() => endpoints.resolveKnowLoomScopeSources(paths, CredentialStore.open(paths.credentialsFile))).toThrow("Knowledge connection unavailable");
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tenant(): string {
  const root = mkdtempSync(join(tmpdir(), "voxloom-endpoint-"));
  roots.push(root);
  mkdirSync(join(root, "knowloom"), { recursive: true, mode: 0o700 });
  return root;
}

test("reads a loopback tenant endpoint and ignores a configured hatch when empty", () => {
  const root = tenant();
  writeFileSync(join(root, "knowloom", "endpoint.json"), `${JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA,
    url: "http://127.0.0.1:49152/mcp/",
    token: "a".repeat(32),
  })}\n`, { mode: 0o600 });
  expect(readTenantKnowLoomEndpoint(root)).toEqual({
    url: "http://127.0.0.1:49152/mcp/",
    token: "a".repeat(32),
  });
  const paths = resolvePaths(root, {});
  writeFileSync(join(root, "settings.json"), `${JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" })}\n`);
  expect(resolveKnowLoomEndpoint(paths).url).toBe("http://127.0.0.1:49152/mcp/");
});

test("tenant endpoint display trims and adds only the trailing slash, preserving an explicit default port", () => {
  const root = tenant();
  writeFileSync(join(root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA,
    url: "  http://127.0.0.1:80/mcp  ",
    token: "a".repeat(32),
  }));
  expect(readTenantKnowLoomEndpoint(root)).toEqual({
    url: "http://127.0.0.1:80/mcp/",
    token: "a".repeat(32),
  });
});

test("normalizes authority MCP endpoints without accepting credentials or redirects", () => {
  const normalize = (endpoints as unknown as { normalizeKnowLoomMcpUrl(value: string): string | null }).normalizeKnowLoomMcpUrl;
  expect(normalize("http://127.0.0.1:49152/mcp")).toBe("http://127.0.0.1:49152/mcp/");
  expect(normalize("http://127.0.0.1:49152/mcp/")).toBe("http://127.0.0.1:49152/mcp/");
  expect(normalize("http://127.0.0.1:80/mcp")).toBe("http://127.0.0.1:80/mcp/");
  expect(normalize("http://127.0.0.1:49152/other")).toBeNull();
  expect(normalize("http://user:pass@127.0.0.1:49152/mcp")).toBeNull();
  expect(normalize("http://127.0.0.1:49152/mcp?next=https://example.test")).toBeNull();
  expect(normalize("https://127.0.0.1:49152/mcp")).toBeNull();
  expect(normalize("http://localhost:49152/mcp")).toBeNull();
});

test("explicit knowloomMcpUrl wins and does not send the tenant token", () => {
  const root = tenant();
  writeFileSync(join(root, "knowloom", "endpoint.json"), `${JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA,
    url: "http://127.0.0.1:49152/mcp/",
    token: "a".repeat(32),
  })}\n`, { mode: 0o600 });
  const paths = resolvePaths(root, {});
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:8100/mcp/" });
  expect(resolveKnowLoomEndpoint(paths)).toEqual({
    url: "http://127.0.0.1:8100/mcp/",
    token: null,
  });
  writeSettings(paths, { knowloomMcpUrl: "" });
  expect(resolveKnowLoomEndpoint(paths)).toEqual({
    url: "http://127.0.0.1:49152/mcp/", token: "a".repeat(32),
  });
});

test("rejects non-loopback, short tokens, and symlinks", () => {
  const root = tenant();
  writeFileSync(join(root, "knowloom", "endpoint.json"), `${JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA,
    url: "http://10.0.0.1:8100/mcp/",
    token: "a".repeat(32),
  })}\n`);
  expect(readTenantKnowLoomEndpoint(root).url).toBe("");
  writeFileSync(join(root, "knowloom", "endpoint.json"), `${JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA,
    url: "http://127.0.0.1:8100/mcp/",
    token: "short",
  })}\n`);
  expect(readTenantKnowLoomEndpoint(root).token).toBeNull();
  const linked = join(root, "knowloom", "linked.json");
  symlinkSync(join(root, "knowloom", "endpoint.json"), linked);
  rmSync(join(root, "knowloom", "endpoint.json"));
  writeFileSync(join(root, "knowloom", "real.json"), "{}");
  symlinkSync(join(root, "knowloom", "real.json"), join(root, "knowloom", "endpoint.json"));
  expect(readTenantKnowLoomEndpoint(root).url).toBe("");
});

test("does not read another tenant through a symlinked knowledge directory", () => {
  const alice = tenant();
  const bob = tenant();
  writeFileSync(join(bob, "knowloom", "endpoint.json"), JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA,
    url: "http://127.0.0.1:49152/mcp/",
    token: "b".repeat(32),
  }), { mode: 0o600 });
  rmSync(join(alice, "knowloom"), { recursive: true });
  symlinkSync(join(bob, "knowloom"), join(alice, "knowloom"));
  expect(readTenantKnowLoomEndpoint(alice)).toEqual({ url: "", token: null });
});

test("scope connection versions detect token ABA without exposing credential-derived fingerprints", () => {
  expect(typeof resolveKnowLoomScopeConnection).toBe("function");
  const root = tenant(), paths = resolvePaths(root, {});
  writeSettings(paths, { knowloomMcpUrl: "" });
  const path = join(root, "knowloom", "endpoint.json");
  let version = 1;
  const write = (token: string) => {
    writeFileSync(path, JSON.stringify({
      schema: KNOWLOOM_ENDPOINT_SCHEMA, url: "http://127.0.0.1:49152/mcp/", token,
    }), { mode: 0o600 });
    // Give each fixture mutation a distinct filesystem stamp even on coarse clocks.
    utimesSync(path, version, version++);
  };
  write("a".repeat(32));
  const first = resolveKnowLoomScopeConnection(paths);
  expect(resolveKnowLoomScopeConnection(paths)).toEqual(first);
  write("b".repeat(32));
  // No reader observes the intermediate token. The source file version must
  // still distinguish this later restoration from the original connection.
  write("a".repeat(32));
  const restored = resolveKnowLoomScopeConnection(paths);
  expect(restored.url).toBe(first.url); expect(restored.token).toBe(first.token);
  expect(restored.version).not.toBe(first.version);
  expect(restored.version).not.toContain("a".repeat(32));
  expect(restored.version).not.toContain(root);
});

test("scope connection versions detect configured URL ABA and missing-file restoration", () => {
  const root = tenant(), paths = resolvePaths(root, {});
  const initial = resolveKnowLoomScopeConnection(paths);
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:49153/mcp/" });
  const configured = resolveKnowLoomScopeConnection(paths);
  expect(configured.version).not.toBe(initial.version);
  rmSync(join(root, "settings.json"));
  const restoredDefault = resolveKnowLoomScopeConnection(paths);
  expect(restoredDefault.url).toBe(initial.url);
  expect(restoredDefault.version).not.toBe(configured.version);
  // Root identity no longer carries mtime (sibling journals must not fence
  // live reads), so returning to the byte-identical absent-settings source
  // returns to the same version; every state CHANGE is still distinguished.
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:49153/mcp/" });
  expect(resolveKnowLoomScopeConnection(paths).version).not.toBe(restoredDefault.version);
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:49154/mcp/" });
  const first = resolveKnowLoomScopeConnection(paths);
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:49155/mcp/" });
  writeSettings(paths, { knowloomMcpUrl: first.url });
  expect(resolveKnowLoomScopeConnection(paths).version).not.toBe(first.version);
});

test("existing connection sources ignore unrelated sibling journal creation", () => {
  const root = tenant(), paths = resolvePaths(root, {});
  writeSettings(paths, { knowloomMcpUrl: "" });
  writeFileSync(join(root, "knowloom", "endpoint.json"), JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA, url: "http://127.0.0.1:49152/mcp/", token: "a".repeat(32),
  }), { mode: 0o600 });
  const before = resolveKnowLoomScopeConnection(paths);
  writeFileSync(join(root, "other.sqlite-journal"), "unrelated");
  writeFileSync(join(root, "knowloom", "other.tmp"), "unrelated");
  expect(resolveKnowLoomScopeConnection(paths)).toEqual(before);
});

test("scope connection rejects symlinked authority sources with fixed public errors", () => {
  const root = tenant(), paths = resolvePaths(root, {}), outside = tenant();
  writeSettings(resolvePaths(outside, {}), { knowloomMcpUrl: "http://127.0.0.1:49152/mcp/" });
  symlinkSync(join(outside, "settings.json"), join(root, "settings.json"));
  expect(() => resolveKnowLoomScopeConnection(paths)).toThrow("Knowledge connection unavailable");
});

test("scope sources combine self, explicitly entitled provisioned and user entries and version on provisions changes", () => {
  const root = tenant();
  writeFileSync(join(root, "knowloom", "endpoint.json"), `${JSON.stringify({
    schema: KNOWLOOM_ENDPOINT_SCHEMA, url: "http://127.0.0.1:49152/mcp/", token: "a".repeat(32),
  })}\n`, { mode: 0o600 });
  const paths = resolvePaths(root, {});
  const credentials = CredentialStore.open(paths.credentialsFile);
  writeSettings(paths, { knowloomMcpUrl: "" });
  const provision = (kbIds: string[]) => writeSharedProvisionsRoot(root, {
    schemaVersion: 1, revision: 1, providers: [], channels: [],
    knowledge: [{ knowledgeId: "eng", label: "Eng", url: "https://prov.example.test/mcp/", token: "p".repeat(40), kbIds }],
  } as never);
  provision(["kb1"]);
  writeSettings(paths, { knowloomMcpUrl: "", knowledgeSources: [{ sourceId: "mine", label: "Mine", url: "https://user.example.test/mcp" }] });
  credentials.putKnowledgeSourceToken("mine", "u".repeat(40));
  const hostEntitlements = () => readSharedProvisionsRoot(root).knowledge;
  const first = endpoints.resolveKnowLoomScopeSources(paths, credentials, { entitlements: hostEntitlements });
  expect(first.self).toMatchObject({ url: "http://127.0.0.1:49152/mcp/", token: "a".repeat(32) });
  expect([...first.sources.keys()]).toEqual(["p:eng", "u:mine"]);
  expect(first.sources.get("p:eng")).toMatchObject({ kind: "provisioned", label: "Eng", token: "p".repeat(40), kbIds: ["kb1"] });
  expect(first.sources.get("u:mine")).toMatchObject({ kind: "user", token: "u".repeat(40), kbIds: null });
  expect(endpoints.resolveKnowLoomScopeSources(paths, credentials, { entitlements: hostEntitlements }).version).toBe(first.version);
  provision(["kb1"]);
  const second = endpoints.resolveKnowLoomScopeSources(paths, credentials, { entitlements: hostEntitlements });
  expect(second.version).not.toBe(first.version);
  expect(second.sources.get("p:eng")!.version).not.toBe(first.sources.get("p:eng")!.version);
  expect(second.sources.get("u:mine")!.version).toBe(first.sources.get("u:mine")!.version);
});

test("tenant provision cache never grants p sources without current host entitlements", () => {
  const root = tenant(), paths = resolvePaths(root, {});
  const cached = { knowledgeId: "platform", label: "Cached", url: "http://127.0.0.1:49153/mcp/", token: "old".repeat(20), kbIds: ["manual"] };
  writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, providers: [], channels: [], knowledge: [cached] });
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:49152/mcp/", knowledgeSources: [{ sourceId: "mine", label: "Mine", url: "https://user.example.test/mcp" }] });
  const credentials = CredentialStore.open(paths.credentialsFile);
  credentials.putKnowledgeSourceToken("mine", "u".repeat(40));

  const denied = endpoints.resolveKnowLoomScopeSources(paths, credentials);
  expect(denied.self?.url).toBe("http://127.0.0.1:49152/mcp/");
  expect([...denied.sources.keys()]).toEqual(["u:mine"]);
  expect(denied.sources.has("p:platform")).toBe(false);

  const current = { ...cached, label: "Current", url: "http://127.0.0.1:49154/mcp/", token: "new".repeat(20) };
  const allowed = endpoints.resolveKnowLoomScopeSources(paths, credentials, { entitlements: () => [current] });
  expect(allowed.sources.get("p:platform")).toMatchObject({ label: "Current", url: current.url, token: current.token, kbIds: ["manual"] });
  expect(endpoints.resolveKnowLoomScopeSources(paths, credentials, { entitlements: () => [] }).sources.has("p:platform")).toBe(false);
  expect(() => endpoints.resolveKnowLoomScopeSources(paths, credentials, { entitlements: () => { throw new Error("authority unavailable"); } })).toThrow("Knowledge connection unavailable");
});

test("scope sources: no tenant endpoint means no self source", () => {
  const root = tenant();
  const paths = resolvePaths(root, {});
  writeSettings(paths, { knowloomMcpUrl: "" });
  const resolved = endpoints.resolveKnowLoomScopeSources(paths, CredentialStore.open(paths.credentialsFile));
  expect(resolved.self).toBeNull();
  expect(resolved.sources.size).toBe(0);
});

test("repeated CredentialStore.open never churns credentials.json ctime or trips scope source versions", async () => {
  const root = tenant(), paths = resolvePaths(root, {});
  const credentials = CredentialStore.open(paths.credentialsFile);
  writeSettings(paths, { knowloomMcpUrl: "http://127.0.0.1:49152/mcp/", knowledgeSources: [{ sourceId: "mine", label: "Mine", url: "https://user.example.test/mcp" }] });
  credentials.putKnowledgeSourceToken("mine", "u".repeat(40));
  const before = endpoints.resolveKnowLoomScopeSources(paths, credentials);
  const beforeCtime = lstatSync(paths.credentialsFile, { bigint: true }).ctimeNs;
  await Bun.sleep(15);
  // Concurrent read-only opens (e.g. 60s redaction refresh or sibling tasks) must not chmod an already-0600 file.
  expect(CredentialStore.open(paths.credentialsFile).secretValues().length).toBeGreaterThan(0);
  expect(lstatSync(paths.credentialsFile, { bigint: true }).ctimeNs).toBe(beforeCtime);
  expect(endpoints.resolveKnowLoomScopeSources(paths, credentials).version).toBe(before.version);
  // Loose permissions are still tightened on open.
  chmodSync(paths.credentialsFile, 0o644);
  CredentialStore.open(paths.credentialsFile);
  expect(lstatSync(paths.credentialsFile).mode & 0o777).toBe(0o600);
});
