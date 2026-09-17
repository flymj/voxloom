import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import {
  KNOWLOOM_ENDPOINT_SCHEMA,
  readTenantKnowLoomEndpoint,
  resolveKnowLoomEndpoint,
} from "../src/knowledge/endpoint.ts";

const roots: string[] = [];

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
