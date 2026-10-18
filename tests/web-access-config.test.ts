import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import {
  readInjectedBraveApiKey,
  readInjectedExaApiKey,
} from "../src/secrets/credential-store.ts";
import {
  appendWebAccessInstruction,
  resolveWebAccessConfig,
  webAccessMcpServerConfig,
  webAccessToolInstruction,
  webAccessProviderChain,
} from "../src/web/access-config.ts";

test("readInjectedBraveApiKey reads only the VoxLoom env var", () => {
  expect(readInjectedBraveApiKey({ VOXLOOM_BRAVE_API_KEY: " k1 " })).toBe("k1");
  expect(readInjectedBraveApiKey({ VOXLOOM_BRAVE_API_KEY: "  " })).toBeNull();
  expect(readInjectedBraveApiKey({ BRAVE_API_KEY: "other" })).toBeNull();
  expect(readInjectedBraveApiKey({})).toBeNull();
});

test("readInjectedExaApiKey reads only the VoxLoom env var", () => {
  expect(readInjectedExaApiKey({ VOXLOOM_EXA_API_KEY: " k1 " })).toBe("k1");
  expect(readInjectedExaApiKey({ VOXLOOM_EXA_API_KEY: "  " })).toBeNull();
  expect(readInjectedExaApiKey({ EXA_API_KEY: "other" })).toBeNull();
  expect(readInjectedExaApiKey({})).toBeNull();
});

test("resolveWebAccessConfig starts keyless and retains configured fallback keys", () => {
  expect(
    resolveWebAccessConfig({ enabled: false, exaApiKey: "k", braveApiKey: "b" }),
  ).toMatchObject({
    enabled: false,
    exaApiKey: null,
    braveApiKey: null,
    mode: "keyless",
    reason: "disabled",
  });
  expect(
    resolveWebAccessConfig({ enabled: true, exaApiKey: null, braveApiKey: null }),
  ).toEqual({
    enabled: true,
    exaApiKey: null,
    braveApiKey: null,
    mode: "keyless",
  });
  expect(
    resolveWebAccessConfig({ enabled: true, exaApiKey: " k ", braveApiKey: null }),
  ).toEqual({
    enabled: true,
    exaApiKey: "k",
    braveApiKey: null,
    mode: "keyless",
  });
  expect(
    resolveWebAccessConfig({ enabled: true, exaApiKey: null, braveApiKey: " b " }),
  ).toEqual({
    enabled: true,
    exaApiKey: null,
    braveApiKey: "b",
    mode: "keyless",
  });
});

test("web access MCP config is a bearer-protected loopback HTTP server", () => {
  expect(webAccessMcpServerConfig("http://127.0.0.1:1234/mcp", "tok")).toEqual({
    type: "http",
    url: "http://127.0.0.1:1234/mcp",
    enabled: true,
    timeout: 30,
    label: "VoxLoom Web",
    tool_prefix: "voxloom_web",
    headers: { authorization: "Bearer tok" },
  });
});

test("web access instruction is appended only when enabled", () => {
  const config = resolveWebAccessConfig({
    enabled: true,
    exaApiKey: "k",
    braveApiKey: null,
  });
  const instruction = webAccessToolInstruction(config.mode);
  expect(instruction).toContain("WEB ACCESS");
  expect(instruction).toContain("web_search");
  expect(instruction).toContain("web_fetch");
  expect(instruction).toContain("Exa Search");
  expect(appendWebAccessInstruction(["Be concise."], null)).toEqual([
    "Be concise.",
  ]);
  expect(
    appendWebAccessInstruction(["Be concise."], { ...config, enabled: false }),
  ).toEqual(["Be concise."]);
  expect(appendWebAccessInstruction(["Be concise."], config)).toEqual([
    "Be concise.",
    instruction,
  ]);
});

test("settings carry a webAccessEnabled flag that defaults to on", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-web-settings-"));
  try {
    const paths = resolvePaths(root);
    expect(readSettings(paths).webAccessEnabled).toBe(true);
    const updated = writeSettings(paths, { webAccessEnabled: false });
    expect(updated.webAccessEnabled).toBe(false);
    expect(readSettings(paths).webAccessEnabled).toBe(false);
    expect(() =>
      writeSettings(paths, { webAccessEnabled: "yes" as unknown as boolean }),
    ).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("web access status lists keyless first and no providers when disabled", () => {
  const config = resolveWebAccessConfig({ enabled: true, exaApiKey: "e", braveApiKey: "b" });
  expect(webAccessProviderChain(config)).toEqual(["keyless", "exa", "brave"]);
  expect(webAccessProviderChain({ ...config, enabled: false })).toEqual([]);
});
