import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { resolveKnowLoomScopeSources } from "../src/knowledge/endpoint.ts";
import { listUserKnowledgeSources, resolveUserKnowledgeSources } from "../src/knowledge/knowledge-sources.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { listMcpServers } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TOKEN = "T".repeat(40);
const URL_OK = "https://kb.example.internal/mcp";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-ksm-"));
  roots.push(dir);
  const paths = resolvePaths(dir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const settingsFile = join(dir, "settings.json");
  const tokenFile = join(dir, "token.txt");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  return { dir, paths, credentials, settingsFile, tokenFile };
}

/** A settings file as written before the migration: legacy `knowledgeSources`, token under `knowledge-source:<id>`. */
function legacyInstall() {
  const f = fixture();
  writeFileSync(f.settingsFile, JSON.stringify({
    schemaVersion: 1,
    knowledgeSources: [{ sourceId: "team", label: "Team KB", url: URL_OK }],
  }), { mode: 0o600 });
  f.credentials.putKnowledgeSourceToken("team", TOKEN);
  return f;
}

test("reading a legacy settings file exposes the sources as knowloom-profile MCP servers without touching the file", () => {
  const f = legacyInstall();
  const before = readFileSync(f.settingsFile, "utf8");
  const settings = readSettings(f.paths);
  expect(settings.mcpServers).toEqual([{
    serverId: "team",
    label: "Team KB",
    url: "https://kb.example.internal/mcp/",
    transport: "streamable-http",
    auth: { kind: "bearer" },
    timeoutMs: 30_000,
    readOnly: true,
    trusted: false,
    profile: "knowloom",
    migratedFrom: "knowledgeSources",
    createdAt: expect.any(String),
  }]);
  expect(settings.knowledgeSources).toEqual([{ sourceId: "team", label: "Team KB", url: "https://kb.example.internal/mcp/" }]);
  expect(readFileSync(f.settingsFile, "utf8")).toBe(before);
  // Stable across reads, and the legacy credential already resolves.
  expect(readSettings(f.paths).mcpServers[0]?.createdAt).toBe(settings.mcpServers[0]?.createdAt);
  expect(resolveUserKnowledgeSources(f.paths, f.credentials)).toEqual([
    { sourceId: "team", label: "Team KB", url: "https://kb.example.internal/mcp/", token: TOKEN },
  ]);
});

test("the first write persists the migrated form and drops the legacy key", () => {
  const f = legacyInstall();
  writeSettings(f.paths, { webAccessEnabled: true });
  const persisted = JSON.parse(readFileSync(f.settingsFile, "utf8")) as Record<string, unknown>;
  expect(persisted).not.toHaveProperty("knowledgeSources");
  expect(persisted.mcpServers).toMatchObject([{ serverId: "team", profile: "knowloom", migratedFrom: "knowledgeSources", auth: { kind: "bearer" } }]);
  expect(persisted.webAccessEnabled).toBe(true);
  expect(readFileSync(f.settingsFile, "utf8")).not.toContain(TOKEN);
  expect(readSettings(f.paths).knowledgeSources).toHaveLength(1);
  // A legacy-shaped patch still works and only replaces the knowloom-profile servers.
  writeSettings(f.paths, { knowledgeSources: [] });
  expect(readSettings(f.paths).mcpServers).toEqual([]);
});

test("the credential moves from knowledge-source:<id> to mcp:<id> on first access and stays readable", () => {
  const f = legacyInstall();
  const raw = () => readFileSync(f.paths.credentialsFile, "utf8");
  expect(raw()).toContain("knowledge-source:team");
  const listed = listMcpServers(f.paths, f.credentials);
  expect(listed).toMatchObject([{ serverId: "team", profile: "knowloom", migratedFrom: "knowledgeSources", credentialConfigured: true }]);
  expect(JSON.stringify(listed)).not.toContain(TOKEN);
  expect(raw()).not.toContain("knowledge-source:team");
  expect(raw()).toContain("mcp:team");
  expect(f.credentials.getMcpCredential("team")).toMatchObject({ kind: "bearer", accessToken: TOKEN });
  expect(f.credentials.getKnowledgeSourceToken("team")).toBe(TOKEN);
  expect(resolveUserKnowledgeSources(f.paths, f.credentials)[0]?.token).toBe(TOKEN);
  // Removing the server removes whichever family still holds the secret.
  const second = legacyInstall();
  second.credentials.deleteMcpCredential("team");
  expect(second.credentials.getKnowledgeSourceToken("team")).toBeNull();
});

test("an existing MCP server wins over a legacy entry with the same id", () => {
  const f = fixture();
  writeFileSync(f.settingsFile, JSON.stringify({
    schemaVersion: 1,
    knowledgeSources: [{ sourceId: "dup", label: "Legacy", url: URL_OK }],
    mcpServers: [{ serverId: "dup", label: "Generic", url: "https://mcp.example.com/api", createdAt: "2026-01-01T00:00:00.000Z" }],
  }));
  const settings = readSettings(f.paths);
  expect(settings.mcpServers).toHaveLength(1);
  expect(settings.mcpServers[0]).toMatchObject({ label: "Generic", auth: { kind: "none" } });
  expect(settings.mcpServers[0]?.transport === "streamable-http" ? settings.mcpServers[0].profile : undefined).toBeUndefined();
  expect(settings.knowledgeSources).toEqual([]);
});

test("knowledge source aliases round-trip through mcp list, with a deprecation note", async () => {
  const f = fixture();
  const base = ["--data-dir", f.dir];
  const added = await runCli([...base, "knowledge", "source", "add", "--id", "team", "--label", "Team", "--url", URL_OK, "--token-file", f.tokenFile, "--json"]);
  expect(added.code).toBe(0);
  expect(added.stderr).toContain("voxloom mcp");
  expect(added.stdout).not.toContain(TOKEN);
  const mcp = JSON.parse((await runCli([...base, "mcp", "list", "--json"])).stdout) as Array<Record<string, unknown>>;
  expect(mcp).toMatchObject([{ serverId: "team", profile: "knowloom", auth: { kind: "bearer" }, readOnly: true, credentialConfigured: true }]);
  expect((await runCli([...base, "mcp", "list"])).stdout).toMatch(/PROFILE[\s\S]*knowloom/u);
  expect(f.credentials.getMcpCredential("team")).toMatchObject({ kind: "bearer", accessToken: TOKEN });
  expect(readFileSync(f.settingsFile, "utf8")).not.toContain("knowledgeSources");
  const listed = JSON.parse((await runCli([...base, "knowledge", "source", "list", "--json"])).stdout);
  expect(listed).toEqual([{ sourceId: "team", label: "Team", url: "https://kb.example.internal/mcp/", tokenConfigured: true }]);
  // Removing through either surface is visible in the other.
  expect((await runCli([...base, "mcp", "remove", "--id", "team", "--json"])).code).toBe(0);
  expect(JSON.parse((await runCli([...base, "knowledge", "source", "list", "--json"])).stdout)).toEqual([]);
  expect(f.credentials.getKnowledgeSourceToken("team")).toBeNull();
});

test("mcp add --profile knowloom becomes a u:<id> scope source and is never mounted into runs", async () => {
  const f = fixture();
  const base = ["--data-dir", f.dir];
  writeSettings(f.paths, { knowloomMcpUrl: "" });
  const added = await runCli([...base, "mcp", "add", "--id", "mine", "--label", "Mine", "--url", URL_OK, "--profile", "knowloom", "--bearer-file", f.tokenFile, "--json"]);
  expect(added.code).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({ serverId: "mine", profile: "knowloom", auth: { kind: "bearer" }, credentialConfigured: true });
  expect(added.stdout).not.toContain(TOKEN);
  const resolved = resolveKnowLoomScopeSources(f.paths, CredentialStore.open(f.paths.credentialsFile));
  expect([...resolved.sources.keys()]).toEqual(["u:mine"]);
  expect(resolved.sources.get("u:mine")).toMatchObject({ kind: "user", label: "Mine", url: "https://kb.example.internal/mcp/", token: TOKEN, kbIds: null });
  expect(listUserKnowledgeSources(f.paths, f.credentials)).toMatchObject([{ sourceId: "mine", tokenConfigured: true }]);
  const host = createMcpMountHost({ paths: f.paths, credentials: f.credentials });
  expect(await host.prepare({ runRef: "run-1", serverIds: ["mine"], confirmation: {} as never, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID })).toBeNull();
  await host.close();
});

test("mcp add --profile knowloom enforces the KnowLoom shape", async () => {
  const f = fixture();
  const add = (...extra: string[]) => runCli(["--data-dir", f.dir, "mcp", "add", "--id", "p", "--label", "P", ...extra, "--profile", "knowloom"]).then(
    (result) => result,
    (error: Error) => ({ code: 2, stdout: "", stderr: error.message }),
  );
  expect((await add("--url", "https://kb.example.internal/other")).code).not.toBe(0);
  expect((await add("--url", URL_OK, "--auth", "none")).code).not.toBe(0);
  expect((await add("--url", URL_OK, "--allow-write")).code).not.toBe(0);
  expect((await add("--url", URL_OK, "--allow", "query")).code).not.toBe(0);
  expect(readSettings(f.paths).mcpServers).toEqual([]);
  const bearerFile = join(f.dir, "bearer.txt");
  writeFileSync(bearerFile, "test-bearer-token-123", "utf8");
  expect((await add("--url", "http://kb.example.internal/mcp", "--bearer-file", bearerFile)).code).toBe(0);
  expect(readSettings(f.paths).mcpServers).toHaveLength(1);
  expect(readSettings(f.paths).mcpServers[0]).toMatchObject({ serverId: "p", profile: "knowloom", url: "http://kb.example.internal/mcp/", readOnly: true });
  expect((await runCli(["--data-dir", f.dir, "mcp", "add", "--id", "p", "--label", "P", "--url", URL_OK, "--profile", "other"]).catch((error: Error) => ({ code: 2, stdout: "", stderr: error.message }))).code).not.toBe(0);
});
