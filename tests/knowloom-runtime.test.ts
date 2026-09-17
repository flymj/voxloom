import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  aerieRepositoryId,
  appendKnowloomInstruction,
  canonicalAerieDataDir,
  KNOWLOOM_HTTP_SERVER_KEYS,
  knowloomMcpServerConfig,
  knowloomToolInstruction,
  normalizeKnowloomKbIds,
  persistAerieKnowloomMcp,
  shouldReuseKnowloomProbe,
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

test("upsert config plus persisted record match agent-core normalizeServer HTTP fields", async () => {
  const source = readFileSync(
    join(import.meta.dir, "../node_modules/@aerie/agent-core/src/rpc-server/mcp-integrations.ts"),
    "utf8",
  );
  expect(source).toContain('transport: serverType === "sse" ? "sse" : "streamable_http"');
  expect(source).toContain('headers: stringMapping(raw["headers"])');
  expect(source).toContain('join(canonical, "coding", "mcp-integrations.json")');

  const config = knowloomMcpServerConfig("http://127.0.0.1:8100/mcp/");
  expect(config.type).toBe("http");
  expect(config.url).toBe("http://127.0.0.1:8100/mcp/");

  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-contract-"));
  roots.push(root);
  await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:8100/mcp/",
    listTools: async () => [
      { name: "query", description: "", inputSchema: { type: "object", properties: {} } },
    ],
  });
  const server = (JSON.parse(
    readFileSync(join(root, "coding", "mcp-integrations.json"), "utf8"),
  ) as { repositories: Record<string, { servers: Record<string, Record<string, unknown>> }> })
    .repositories.repo_a?.servers.knowloom;
  expect(server).toBeDefined();
  for (const key of KNOWLOOM_HTTP_SERVER_KEYS) {
    expect(server).toHaveProperty(key);
  }
  expect(server).toMatchObject({
    id: "knowloom",
    label: "KnowLoom",
    enabled: true,
    timeout: 30,
    tool_prefix: "knowloom",
    default_risk_level: "medium",
    status: "connected",
    transport: "streamable_http",
    url: "http://127.0.0.1:8100/mcp/",
    headers: {},
    resources: [],
    resource_templates: [],
  });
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

  expect(await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "",
    listTools: async () => {
      throw new Error("should not probe");
    },
  })).toBe("skipped");
  expect(existsSync(join(root, "coding", "mcp-integrations.json"))).toBe(false);

  expect(await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:1/mcp/",
    listTools: async () => {
      throw new Error("knowloom unreachable");
    },
  })).toBe("failed");
  const payload = JSON.parse(
    readFileSync(join(root, "coding", "mcp-integrations.json"), "utf8"),
  ) as { repositories: Record<string, { servers: Record<string, Record<string, unknown>> }> };
  expect(payload.repositories.repo_a?.servers.knowloom).toMatchObject({
    status: "failed",
    error: "knowloom unreachable",
    tools: [],
  });
});

test("skips a second probe when the same connected or recently failed record exists", async () => {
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
  expect(await persistAerieKnowloomMcp({
    dataDir: root,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:8100/mcp/",
  })).toBe("unchanged");
  expect(probes).toBe(1);

  const failedRoot = mkdtempSync(join(tmpdir(), "voxloom-knowloom-failed-"));
  roots.push(failedRoot);
  const now = 1_000_000;
  await persistAerieKnowloomMcp({
    dataDir: failedRoot,
    repositoryId: "repo_b",
    url: "http://127.0.0.1:1/mcp/",
    now: () => now,
    listTools: async () => {
      throw new Error("down");
    },
  });
  expect(await persistAerieKnowloomMcp({
    dataDir: failedRoot,
    repositoryId: "repo_b",
    url: "http://127.0.0.1:1/mcp/",
    now: () => now + 1_000,
  })).toBe("unchanged");
});

test("redacts credentials before truncating a failed discovery error", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-redaction-"));
  roots.push(root);
  const token = "secret_bearer_value_".repeat(3);
  await persistAerieKnowloomMcp({
    dataDir: root, repositoryId: "repo_a", url: "http://127.0.0.1:1/mcp/",
    authorization: token,
    listTools: async () => { throw new Error("x".repeat(1_990) + token); },
  });
  const payload = JSON.parse(readFileSync(join(root, "coding", "mcp-integrations.json"), "utf8"));
  const error = payload.repositories.repo_a.servers.knowloom.error;
  expect(error).not.toContain("secret_");
  expect(error).toContain("[redacted]");
});

test("reuses a failed probe only inside the reuse window", () => {
  expect(shouldReuseKnowloomProbe({
    previous: { url: "http://127.0.0.1:8100/mcp/", status: "failed", probed_at: 100 },
    url: "http://127.0.0.1:8100/mcp/",
    now: 200,
    reuseMs: 1_000,
  })).toBe(true);
  expect(shouldReuseKnowloomProbe({
    previous: { url: "http://127.0.0.1:8100/mcp/", status: "failed", probed_at: 100 },
    url: "http://127.0.0.1:8100/mcp/",
    now: 2_000,
    reuseMs: 1_000,
  })).toBe(false);
  expect(shouldReuseKnowloomProbe({
    previous: {
      url: "http://127.0.0.1:8100/mcp/",
      status: "connected",
      tools: [{ name: "query" }],
    },
    url: "http://127.0.0.1:8100/mcp/",
  })).toBe(true);
});

test("canonical data dir follows symlinks so persist matches agent-core", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-link-"));
  roots.push(root);
  const real = join(root, "real-data");
  const link = join(root, "link-data");
  mkdirSync(real, { recursive: true });
  symlinkSync(real, link);
  expect(canonicalAerieDataDir(link)).toBe(realpathSync(real));

  await persistAerieKnowloomMcp({
    dataDir: link,
    repositoryId: "repo_a",
    url: "http://127.0.0.1:8100/mcp/",
    listTools: async () => [
      { name: "query", description: "", inputSchema: { type: "object", properties: {} } },
    ],
  });
  expect(existsSync(join(real, "coding", "mcp-integrations.json"))).toBe(true);
});

test("locked persist keeps sibling servers under concurrent writers", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-knowloom-lock-"));
  roots.push(root);
  mkdirSync(join(root, "coding"), { recursive: true });
  writeFileSync(join(root, "coding", "mcp-integrations.json"), JSON.stringify({
    schema_version: "flyclaw.coding.mcp.v1",
    repositories: {
      repo_a: { servers: { other: { id: "other", url: "http://127.0.0.1:9/" } } },
    },
  }));

  await Promise.all([
    persistAerieKnowloomMcp({
      dataDir: root,
      repositoryId: "repo_a",
      url: "http://127.0.0.1:8100/mcp/",
      listTools: async () => {
        await Bun.sleep(40);
        return [{ name: "query", description: "", inputSchema: { type: "object", properties: {} } }];
      },
    }),
    persistAerieKnowloomMcp({
      dataDir: root,
      repositoryId: "repo_a",
      url: "http://127.0.0.1:8100/mcp/",
      listTools: async () => {
        await Bun.sleep(40);
        return [{ name: "search", description: "", inputSchema: { type: "object", properties: {} } }];
      },
    }),
  ]);
  const payload = JSON.parse(
    readFileSync(join(root, "coding", "mcp-integrations.json"), "utf8"),
  ) as { repositories: Record<string, { servers: Record<string, Record<string, unknown>> }> };
  expect(payload.repositories.repo_a?.servers.other).toMatchObject({ id: "other" });
  const knowloom = payload.repositories.repo_a?.servers.knowloom;
  expect(String(knowloom?.id ?? "")).toBe("knowloom");
  const tools = Array.isArray(knowloom?.tools) ? knowloom.tools : [];
  const toolName = isRecord(tools[0]) ? String(tools[0].name ?? "") : "";
  if (toolName !== "query" && toolName !== "search") {
    throw new Error(`unexpected KnowLoom tool ${toolName}`);
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
