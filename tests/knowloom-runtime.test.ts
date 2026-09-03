import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  aerieRepositoryId,
  appendKnowloomInstruction,
  knowloomMcpServerConfig,
  knowloomToolInstruction,
  normalizeKnowloomKbIds,
  persistAerieKnowloomMcp,
} from "../src/knowledge/knowloom-runtime.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("normalizes KnowLoom kb ids and skips empty instruction", () => {
  expect(normalizeKnowloomKbIds(undefined)).toEqual([]);
  expect(normalizeKnowloomKbIds("  kb_a  ")).toEqual(["kb_a"]);
  expect(normalizeKnowloomKbIds([" kb_a ", "", "kb_b", "kb_a"])).toEqual(["kb_a", "kb_b"]);
  expect(knowloomToolInstruction([])).toBeNull();
  expect(appendKnowloomInstruction(["Be concise."], [])).toEqual(["Be concise."]);
});

test("appends a private KnowLoom tool instruction for bound kbs", () => {
  const extra = knowloomToolInstruction(["kb_9b2a4a05629b4261a31eafce396d7af5"]);
  expect(extra).toContain("KNOWLOOM");
  expect(extra).toContain("kb_9b2a4a05629b4261a31eafce396d7af5");
  expect(extra).toContain("knowloom query --kb");
  const bound = knowloomToolInstruction(["kb_a"]);
  if (bound === null) throw new Error("expected KnowLoom instruction");
  expect(appendKnowloomInstruction(["Be concise."], ["kb_a"])).toEqual([
    "Be concise.",
    bound,
  ]);
});

test("KnowLoom MCP config is an enabled HTTP server", () => {
  expect(knowloomMcpServerConfig("http://127.0.0.1:8100/mcp/")).toEqual({
    type: "http",
    url: "http://127.0.0.1:8100/mcp/",
    enabled: true,
    timeout: 30,
    label: "KnowLoom",
    tool_prefix: "knowloom",
  });
  expect(aerieRepositoryId("/authorized/repo")).toMatch(/^repo_[0-9a-f]{20}$/);
});

test("persists KnowLoom MCP tools and keeps sibling servers", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-runtime-"));
  roots.push(root);
  const path = join(root, "coding", "mcp-integrations.json");
  mkdirSync(join(root, "coding"), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schema_version: "flyclaw.coding.mcp.v1",
    repositories: {
      repo_other: { servers: { other: { id: "other", url: "http://127.0.0.1:9/" } } },
    },
  }));

  await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_other",
    url: "http://127.0.0.1:8100/mcp/",
    listTools: async () => [
      {
        name: "query",
        description: "Query a knowledge base",
        inputSchema: { type: "object", properties: { kb: { type: "string" } } },
      },
    ],
  });

  const payload = JSON.parse(readFileSync(path, "utf8")) as {
    repositories: Record<string, { servers: Record<string, Record<string, unknown>> }>;
  };
  expect(payload.repositories.repo_other?.servers.other).toMatchObject({ id: "other" });
  expect(payload.repositories.repo_other?.servers.knowloom).toMatchObject({
    id: "knowloom",
    status: "connected",
    url: "http://127.0.0.1:8100/mcp/",
    tools: [{ name: "query" }],
  });
});

test("persist is a no-op without a url and fail-soft when the probe throws", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-runtime-"));
  roots.push(root);

  await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "",
    listTools: async () => {
      throw new Error("should not probe");
    },
  });
  expect(existsSync(join(root, "coding", "mcp-integrations.json"))).toBe(false);

  await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:1/mcp/",
    listTools: async () => {
      throw new Error("knowloom unreachable");
    },
  });
  const payload = JSON.parse(
    readFileSync(join(root, "coding", "mcp-integrations.json"), "utf8"),
  ) as { repositories: Record<string, { servers: Record<string, Record<string, unknown>> }> };
  expect(payload.repositories.repo_a?.servers.knowloom).toMatchObject({
    status: "failed",
    error: "knowloom unreachable",
    tools: [],
  });
});

test("skips a second probe when the same connected KnowLoom record already exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-runtime-"));
  roots.push(root);
  let probes = 0;
  const listTools = async () => {
    probes += 1;
    return [{ name: "query", description: "", inputSchema: { type: "object", properties: {} } }];
  };

  await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:8100/mcp/",
    listTools,
  });
  await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:8100/mcp/",
  });
  expect(probes).toBe(1);
});
