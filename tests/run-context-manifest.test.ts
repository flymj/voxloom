import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { instructionBlock, orderInstructionBlocks, type ContextManifest } from "../src/domain.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function manifestOf(over: Partial<ContextManifest> = {}): ContextManifest {
  return {
    schema: "voxloom.context-manifest.v1", correlationId: "inbox-1", runtimeSessionId: "s1", sessionGeneration: 2, runtimeRunId: null,
    requestedMode: "plan", accessMode: "read_only", capabilitiesDigest: "sha256:x", textGuards: [],
    blocks: [{ name: "agent_instructions", digest: sha("a"), bytes: 1, stability: "prefix" }], prefixDigest: sha("a"), suffixDigest: sha(""),
    sessionWindow: { count: 0, bytes: 0, messageIds: [], sameRuntimeSession: 0, dedupedMessageIds: [] },
    memory: { profile: 0, retrieval: 0 }, skills: 0, mcpServers: 0, attachments: 0, files: 0, model: "m", ...over,
  };
}

test("registry stores a run context manifest, updates it with the run id, and migrates a v75 registry", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-manifest-reg-"));
  const file = resolvePaths(root).registryDb;
  try {
    const registry = Registry.open(file);
    expect(registry.getRunContextManifest("inbox-1")).toBeNull();
    registry.recordRunContextManifest({ inboxId: "inbox-1", installationId: "inst", manifest: manifestOf() });
    registry.recordRunContextManifest({ inboxId: "inbox-1", installationId: "inst", manifest: manifestOf({ runtimeRunId: "run-9" }) });
    expect(registry.getRunContextManifest("inbox-1")).toEqual(manifestOf({ runtimeRunId: "run-9" }));
    expect(registry.countRunsInRuntimeSession([], "s1")).toBe(0);
    registry.close();
    const db = new Database(file);
    db.exec("DROP TABLE run_context_manifests; UPDATE schema_meta SET version=75");
    db.close();
    const upgraded = Registry.open(file);
    try {
      expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
      upgraded.recordRunContextManifest({ inboxId: "inbox-2", installationId: null, manifest: manifestOf({ correlationId: "inbox-2" }) });
      expect(upgraded.getRunContextManifest("inbox-2")?.correlationId).toBe("inbox-2");
    } finally { upgraded.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("RuntimeHost reports and persists a ContextManifest with block digests, host blocks and the run id", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-manifest-host-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const submissions: Record<string, unknown>[] = [];
  const receipts = new Map<string, string>();
  const runFor = (runId: string) => ({ run_id: runId, session_id: "session-m", client_request_id: [...receipts].find(([, id]) => id === runId)?.[0],
    mcp_scope: { schema_version: "flyclaw.runtime.mcp-scope.v1", server_ids: [] } });
  const handle = {
    async dispatch(method: string, params: Record<string, unknown>) {
      if (method === "runtime.coding.lookup_submission") {
        const runId = receipts.get(String(params.client_request_id));
        if (runId !== undefined) return { status: 200, payload: { ok: true, result: { receipt: { run_id: runId }, run: runFor(runId) } } };
        return { status: 404, payload: { ok: false, error: { code: "not_found" } } };
      }
      const result = method === "runtime.coding.capabilities"
        ? { runtime_protocol_capabilities: ["runtime.mcp-scope.v1"], mcp_scope_capability: {
          schema_version: "flyclaw.runtime.mcp-scope.v1", max_servers: 64, max_server_id_length: 128,
          empty_selection: "deny_all", unscoped_run_scoped_servers: "hidden", child_scope: "inherit_or_narrow" } }
        : method === "runtime.coding.mcp_status"
          ? { inventory: { schema_version: "flyclaw.runtime.mcp-inventory.v1", complete: true, total: 0, servers: [] } }
        : method === "runtime.coding.register_repository" ? { repository: { repository_id: "repo-m" } }
        : method === "runtime.coding.create_session" ? { session: { session_id: "session-m", capability_defaults: ["read"] } }
        : method === "runtime.coding.submit_run"
          ? (() => { submissions.push(params); const runId = `run-m-${submissions.length}`; receipts.set(String(params.client_request_id), runId); return { receipt: { run_id: runId }, run: runFor(runId) }; })()
        : method === "runtime.coding.get_run" ? { run: runFor(String(params.run_id)), task: { status: "completed", message: "回答", error: "" } }
        : (() => { throw new Error(`Unexpected Runtime dispatch: ${method}`); })();
      return { status: 200, payload: { ok: true, result } };
    },
    async *followRunEvents() {},
    async close() {},
  };
  const host = Reflect.construct(RuntimeHost, [handle, { paths, sessionStore: registry }, undefined, null]) as RuntimeHost;
  const seen: ContextManifest[] = [];
  const blocks = [instructionBlock("agent_instructions", "你是助手"), instructionBlock("conversation_identity", "对话身份")];
  try {
    await host.run({
      sessionScopeId: "scope-m", workspaceId: "ws-m", instructionRevision: 1, requestedCapabilities: ["read"],
      instructions: blocks.map(block => block.text), instructionBlocks: blocks,
      sessionWindow: [{ messageId: "msg-1", runtimeRunId: null, direction: "inbound", bytes: 10 }],
      modelId: "fixture:model", message: "你好", correlationId: "inbox-m",
      textGuards: { incompleteTurn: true, language: false, fragmentary: false, emptyDeliveryWording: true, conversationCollapse: false },
    }, { onContextManifest: (manifest) => { seen.push({ ...manifest }); } });
    expect(seen).toHaveLength(1);
    const manifest = seen[0]!;
    expect(manifest.schema).toBe("voxloom.context-manifest.v1");
    expect(manifest.runtimeRunId).toBeNull();
    expect(manifest.requestedMode).toBe("general");
    expect(manifest.accessMode).toBe("read_only");
    expect(manifest.textGuards).toEqual(["incompleteTurn", "emptyDeliveryWording"]);
    expect(manifest.blocks.map(block => block.name)).toEqual(["agent_instructions", "awareness", "conversation_identity"]);
    const submitted = submissions[0]!.instructions as string[];
    expect(manifest.blocks.map(block => block.stability)).toEqual(["prefix", "prefix", "prefix"]);
    expect(manifest.prefixDigest).toBe(sha(manifest.blocks.map(block => block.digest).join("")));
    expect(manifest.suffixDigest).toBe(sha(""));
    expect(manifest.blocks.map(block => block.digest)).toEqual(submitted.map(sha));
    expect(manifest.blocks.map(block => block.bytes)).toEqual(submitted.map(text => Buffer.byteLength(text, "utf8")));
    expect(manifest.sessionWindow).toEqual({ count: 1, bytes: 10, messageIds: ["msg-1"], sameRuntimeSession: 0, dedupedMessageIds: [] });
    expect(JSON.stringify(manifest)).not.toContain("你是助手");
    const stored = registry.getRunContextManifest("inbox-m")!;
    expect(stored.runtimeRunId).toBe("run-m-1");
    expect(stored.blocks).toEqual(manifest.blocks);
    expect(stored.sessionGeneration).toBe(manifest.sessionGeneration);
    // A throwing observer never fails the run.
    await host.run({
      sessionScopeId: "scope-m", workspaceId: "ws-m", instructionRevision: 1, requestedCapabilities: ["read"],
      instructions: ["x"], modelId: "fixture:model", message: "再来", correlationId: "inbox-m2",
    }, { onContextManifest: () => { throw new Error("boom"); } });
    expect(registry.getRunContextManifest("inbox-m2")!.blocks.map(block => block.name)).toEqual(["instruction_0", "awareness"]);
    // The cached prefix and the readable Skills do not depend on what the user says: ordinary, product and connection requests alike.
    const turns: ContextManifest[] = [];
    const from = submissions.length;
    for (const [index, message] of ["选择比怎么计算？", "VoxLoom 怎么配置定时任务？", "帮我接一下 Gerrit"].entries()) {
      await host.run({
        sessionScopeId: "scope-m", workspaceId: "ws-m", instructionRevision: 1, requestedCapabilities: ["read"],
        instructions: ["x"], modelId: "fixture:model", message, correlationId: `inbox-prefix-${index}`,
      }, { onContextManifest: (item) => { turns.push({ ...item }); } });
    }
    expect(new Set(turns.map(item => item.prefixDigest)).size).toBe(1);
    const scopes = submissions.slice(from).map(params => (params.skill_scope as { roots: string[] }).roots);
    expect(scopes).toHaveLength(3);
    expect(scopes[0]!.some(root => root.endsWith("/voxloom-connect-services"))).toBe(true);
    expect(scopes[1]).toEqual(scopes[0]!);
    expect(scopes[2]).toEqual(scopes[0]!);
    // A failing manifest record is visible (trace callback + warn) and the submit still proceeds.
    const originalRecord = registry.recordRunContextManifest.bind(registry);
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
    const failures: Array<{ code: string; inboxId: string }> = [];
    registry.recordRunContextManifest = () => { throw Object.assign(new Error("disk full with body 你是助手"), { code: "SQLITE_FULL" }); };
    const before = submissions.length;
    try {
      await host.run({
        sessionScopeId: "scope-m", workspaceId: "ws-m", instructionRevision: 1, requestedCapabilities: ["read"],
        instructions: ["x"], modelId: "fixture:model", message: "第三次", correlationId: "inbox-m3",
      }, { onContextManifestRecordFailed: (info) => { failures.push(info); } });
    } finally { console.warn = warn; registry.recordRunContextManifest = originalRecord; }
    expect(submissions.length).toBe(before + 1);
    expect(failures.length).toBeGreaterThanOrEqual(1);
    expect(failures[0]).toEqual({ code: "SQLITE_FULL", inboxId: "inbox-m3" });
    expect(warned.join("\n")).toContain("inbox-m3");
    expect(warned.join("\n")).not.toContain("你是助手");
  } finally {
    await host.close();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sender_identity is a suffix block right after the prefix; conversation_identity stays prefix", () => {
  expect(instructionBlock("conversation_identity", "c").stability).toBe("prefix");
  expect(instructionBlock("sender_identity", "s").stability).toBe("suffix");
  const ordered = orderInstructionBlocks([
    instructionBlock("memory_retrieval", "m"), instructionBlock("recent_conversation", "r"), instructionBlock("sender_identity", "s"),
    instructionBlock("conversation_identity", "c"), instructionBlock("agent_instructions", "a"), instructionBlock("routine", "t"),
  ]);
  expect(ordered.map(block => block.name)).toEqual(["agent_instructions", "routine", "conversation_identity", "sender_identity", "recent_conversation", "memory_retrieval"]);
});
