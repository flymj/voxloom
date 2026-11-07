import { expect, test } from "bun:test";

import {
  appendKnowloomInstruction,
  knowloomMcpServerConfig,
  knowloomToolInstruction,
  normalizeKnowloomKbIds,
} from "../src/knowledge/knowloom-runtime.ts";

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
  expect(extra).not.toContain("knowloom query --kb");
  // The instruction must name every tool the scoped proxy actually exposes
  // (knowloom-scope-server.ts definitions), not a stale subset.
  expect(extra).toContain("(list_kbs, search, query, get_document, list_documents)");
  expect(extra).toContain("Do not use a CLI, filesystem, alternate MCP server, or direct HTTP to bypass this scope");
  // Bypassing the scope through another executor is still bypassing the scope.
  expect(extra).toContain("do not delegate knowledge retrieval to a sub-agent or another tool");
  expect(extra).toContain("report that knowledge retrieval is unavailable");
  const bound = knowloomToolInstruction(["kb_a"]);
  if (bound === null) throw new Error("expected KnowLoom instruction");
  expect(appendKnowloomInstruction(["Be concise."], ["kb_a"])).toEqual([
    "Be concise.",
    bound,
  ]);
  const withBrief = knowloomToolInstruction(["kb_a"], "已绑定知识库\n- 工艺手册");
  expect(withBrief).toContain("已绑定知识库");
  expect(withBrief).toContain("工艺手册");
  expect(knowloomToolInstruction(["kb_a"], "  ")).toBe(bound);
});

test("KnowLoom MCP config is an enabled HTTP server", () => {
  expect(knowloomMcpServerConfig("http://127.0.0.1:8100/mcp/")).toEqual({
    type: "http",
    url: "http://127.0.0.1:8100/mcp/",
    enabled: true,
    timeout: 180,
    label: "KnowLoom",
    tool_prefix: "knowloom",
  });
  expect(knowloomMcpServerConfig("http://127.0.0.1:8100/mcp/", "token")).toEqual({
    type: "http",
    url: "http://127.0.0.1:8100/mcp/",
    enabled: true,
    timeout: 180,
    label: "KnowLoom",
    tool_prefix: "knowloom",
    headers: { Authorization: "Bearer token", "x-voxloom-knowledge-token": "token" },
    bearerToken: "token",
  });
});

test("the account-wide public disk-write path is gone and cannot regress", async () => {
  // Pre-scope builds persisted the account KnowLoom bearer into the PUBLIC
  // coding/mcp-integrations.json per repository. Those helpers must stay
  // deleted; retirement of legacy entries happens on the trusted Aerie
  // control bridge (see tests/aerie-coding-runtime.test.ts), never by
  // writing credentials to public disk state from this module.
  const module = await import("../src/knowledge/knowloom-runtime.ts");
  for (const retired of [
    "persistAerieKnowloomMcp",
    "shouldReuseKnowloomProbe",
    "canonicalAerieDataDir",
    "aerieRepositoryId",
    "KNOWLOOM_HTTP_SERVER_KEYS",
    "KNOWLOOM_PROBE_REUSE_MS",
  ]) {
    expect(Object.keys(module)).not.toContain(retired);
  }
});
