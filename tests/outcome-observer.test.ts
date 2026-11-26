import { expect, test } from "bun:test";

import {
  OUTCOME_SECTION_GUARD, RunOutcomeCollector, classifyFailure, outcomeHint, outcomeTargetKey, relativeOutcomeTime, renderOutcomeLine,
  type OutcomeObservation,
} from "../src/knowledge/outcome-observer.ts";

function failedEvent(tool: string, errorCode: string, summary: string, extra: Record<string, unknown> = {}) {
  return { type: "tool.failed", data: { tool_id: tool, status: "failed", error_code: errorCode, summary, output: "", ...extra } };
}

function observe(tool: string, errorCode: string, summary: string, extra?: Record<string, unknown>): OutcomeObservation | null {
  const collector = new RunOutcomeCollector();
  collector.observeEvent(failedEvent(tool, errorCode, summary, extra));
  return collector.drain()[0] ?? null;
}

test("classification table: every code has at least two samples", () => {
  const table: Array<[string, string, string, string]> = [
    ["permission_denied", "web_fetch", "http_error", "HTTP 403 Forbidden"],
    ["permission_denied", "docs__search", "mcp_tool_failed", "401 unauthorized: login_required"],
    ["permission_denied", "agent_self.read", "scope_required", ""],
    ["not_found", "knowloom__get_document", "mcp_tool_failed", "document not_found in kb"],
    ["not_found", "web_fetch", "http_error", "HTTP 404"],
    ["not_found", "docs__open", "mcp_tool_failed", "文档不存在"],
    ["rate_limited", "docs__search", "mcp_tool_failed", "HTTP 429 too many requests"],
    ["rate_limited", "web_search", "http_error", "rate limit exceeded"],
    ["unreachable", "docs__search", "mcp_tool_failed", "upstream returned 503 Service Unavailable"],
    ["unreachable", "web_fetch", "process_execution_failed", "connect ECONNREFUSED 10.0.0.1:443"],
    ["unreachable", "docs__search", "mcp_timeout", ""],
    ["other_failure", "docs__search", "mcp_tool_failed", "something odd happened"],
    ["other_failure", "robot_push.send", "failed", "boom"],
  ];
  for (const [code, tool, errorCode, summary] of table) {
    const observation = observe(tool, errorCode, summary, tool === "web_fetch" ? { arguments: { url: "https://a.example.com/x" } } : {});
    expect(observation?.outcome, `${tool} ${summary}`).toBe("failed");
    expect(observation?.code, `${tool} ${errorCode} ${summary}`).toBe(code as never);
  }
  expect(classifyFailure("", "ECONNREFUSED")).toBe("unreachable");
  expect(classifyFailure("mcp_tool_failed", "port 14030 listening")).toBe("other_failure");
});

test("cancelled, invalid-argument and untargeted failures are skipped", () => {
  expect(observe("docs__search", "cancelled", "")).toBeNull();
  expect(observe("docs__search", "invalid_arguments", "bad")).toBeNull();
  expect(observe("voxloom_admin.update_agent", "admin_invalid_arguments", "bad")).toBeNull();
  expect(observe("voxloom_admin.invoke", "host_capability_failed", "Host capability operation failed")).toBeNull();
  expect(observe("voxloom_admin.invoke", "x", "boom")).toBeNull();
  expect(observe("agent_self.update_config", "self_invalid_input", "bad")).toBeNull();
  expect(observe("agent_self.update_config", "self_stale_revision", "stale")).toBeNull();
  expect(observe("docs__search", "mcp_tool_failed", "invalid argument: question")).toBeNull();
  expect(observe("docs__search", "mcp_tool_failed", "缺少必填参数 question")).toBeNull();
  expect(observe("write_file", "process_execution_failed", "ENOENT 404 not found")).toBeNull();
  expect(observe("bash", "failed", "exit 1")).toBeNull();
  const collector = new RunOutcomeCollector();
  collector.observeEvent({ type: "tool.cancelled", data: { tool_id: "docs__search", error_code: "cancelled" } });
  collector.observeEvent({ type: "tool.unknown_outcome", data: { tool_id: "docs__search" } });
  collector.observeEvent({ type: "tool.waiting_approval", data: { tool_id: "docs__search" } });
  expect(collector.drain()).toEqual([]);
});

test("target resolution: mcp, web host, knowledge, machine, capability", () => {
  expect(observe("docs__search", "mcp_tool_failed", "503")?.target).toEqual({ kind: "mcp", id: "docs:search", label: "MCP docs:search" });
  const web = observe("web_fetch", "http_error", "403", { arguments: { url: "https://Docs.Example.com:8443/a/b?token=secret#frag" } });
  expect(web?.target).toEqual({ kind: "web", id: "docs.example.com", label: "web docs.example.com" });
  expect(outcomeTargetKey(observe("web_fetch", "x", "403", { arguments: { url: "https://docs.example.com/other?q=1" } })!.target)).toBe(outcomeTargetKey(web!.target));
  expect(observe("web_search", "x", "boom")?.target.id).toBe("web");
  expect(observe("knowloom__query", "mcp_tool_failed", "404", { arguments: { kb_id: "kb-1" } })?.target).toMatchObject({ kind: "knowledge", id: "kb-1" });
  expect(observe("list_kbs", "x", "timeout")?.target).toMatchObject({ kind: "knowledge", id: "knowloom" });
  expect(observe("machines.exec", "x", "timeout", { arguments: { machineId: "m1" } })?.target).toMatchObject({ kind: "machine", id: "m1" });
  expect(observe("voxloom_admin.list_users", "x", "503")?.target).toMatchObject({ kind: "capability", id: "voxloom_admin.list_users" });
});

test("arguments come from model.tool.request.completed by call id, and secrets are masked in the excerpt", () => {
  const collector = new RunOutcomeCollector();
  collector.observeEvent({ type: "model.tool.request.completed", data: { call_id: "c1", name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com/p?x=1" }) } });
  collector.observeEvent({ type: "tool.failed", data: { request_id: "c1", tool_id: "web_fetch", error_code: "http_error",
    summary: "403 for https://example.com/p?access_token=abcdef123456 Bearer abcdefghijklmnop " + "z".repeat(300) } });
  const [observation] = collector.drain();
  expect(observation!.target.id).toBe("example.com");
  expect(observation!.excerpt.length).toBeLessThanOrEqual(120);
  expect(observation!.excerpt).not.toContain("abcdef123456");
  expect(observation!.excerpt).not.toContain("?");
});

test("trace steps classify like events", () => {
  const collector = new RunOutcomeCollector();
  collector.observeTraceStep({ kind: "model.tool.request.completed", detail: { name: "web_fetch", call_id: "c9", arguments: { url: "https://t.example.org/a" } } });
  collector.observeTraceStep({ kind: "tool.failed", detail: { request_id: "c9", tool_id: "web_fetch", projected_tool_name: "web_fetch", error_code: "http_error", summary: "429" } });
  expect(collector.drain()[0]).toMatchObject({ target: { id: "t.example.org" }, code: "rate_limited", outcome: "failed" });
});

test("a later success replaces an earlier failure of the same target within a run", () => {
  const collector = new RunOutcomeCollector();
  collector.observeEvent(failedEvent("docs__search", "mcp_tool_failed", "503"));
  collector.observeEvent(failedEvent("docs__other", "mcp_tool_failed", "503"));
  collector.observeEvent({ type: "tool.completed", data: { tool_id: "docs__search", status: "completed" } });
  const drained = collector.drain();
  expect(drained.map(o => `${o.target.id}:${o.outcome}`).sort()).toEqual(["docs:other:failed", "docs:search:succeeded"]);
  expect(drained.find(o => o.outcome === "succeeded")).toMatchObject({ code: null, excerpt: "" });
  expect(collector.drain()).toEqual([]);
});

test("native CLI results", () => {
  const collector = new RunOutcomeCollector();
  collector.observeNativeCli({ cli: "dws", argv: ["--json", "doc", "list"], status: "failed", returncode: 1, stderr: "HTTP 403 forbidden\n" });
  collector.observeNativeCli({ cli: "dws", argv: ["calendar", "x"], status: "completed", returncode: 0, stderr: "" });
  collector.observeNativeCli({ cli: "dws", argv: ["cancelled"], status: "cancelled", returncode: null, stderr: "" });
  const drained = collector.drain();
  expect(drained).toHaveLength(2);
  expect(drained.find(o => o.target.id === "dws doc")).toMatchObject({ code: "permission_denied", target: { kind: "cli", label: "CLI dws doc" } });
});

test("hints and line rendering", () => {
  expect(OUTCOME_SECTION_GUARD).toContain("不是禁止");
  expect(outcomeHint("unreachable")).toContain("可以再试");
  expect(outcomeHint("permission_denied")).toContain("不要重复请求");
  const now = 10_000_000_000;
  const line = renderOutcomeLine({ label: "MCP docs:search", code: "unreachable", failures: 3, lastFailedAt: now - 2 * 3_600_000, lastSucceededAt: null }, now);
  expect(line).toBe("- 2 小时前 MCP docs:search 失败（unreachable）×3：可能是暂时故障，可以再试一次；若再失败，换别的途径并说明情况，不要反复重试。");
  expect(renderOutcomeLine({ label: "x", code: "not_found", failures: 1, lastFailedAt: now, lastSucceededAt: 5 }, now)).toContain("（此前曾恢复过）");
});

test("relative time buckets", () => {
  const now = 1_000_000_000_000;
  expect(relativeOutcomeTime(now - 10_000, now)).toBe("刚刚");
  expect(relativeOutcomeTime(now - 5 * 60_000, now)).toBe("5 分钟前");
  expect(relativeOutcomeTime(now - 3 * 3_600_000, now)).toBe("3 小时前");
  expect(relativeOutcomeTime(now - 30 * 3_600_000, now)).toBe("昨天");
  expect(relativeOutcomeTime(now - 4 * 86_400_000, now)).toBe("4 天前");
});
