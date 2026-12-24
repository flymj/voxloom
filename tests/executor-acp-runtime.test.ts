import { agentRun } from "@aerie/agent-core";
import { HOST_LANGUAGE_RULE } from "../src/runtime/agent-awareness.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess } from "@aerie/agent-core";
import type { RuntimeOutputEvent } from "../src/domain.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { AcpExecutorRuntime, AcpTranscriptStore } from "../src/executor/acp-runtime.ts";
import { DURABLE_SESSION_PREFIX } from "../src/executor/session-store.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Writes a fake ACP CLI script executed via Bun for deterministic protocol testing. */
function writeFakeAcpScript(dir: string, code: string): string {
  const file = join(dir, "fake-acp.ts");
  writeFileSync(file, code, "utf8");
  return file;
}

function makeFakeBin(dir: string, cliName: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, cliName);
  writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(file, 0o755);
  return file;
}

function baseInput(overrides: Partial<GenericRunInput> = {}): GenericRunInput {
  return {
    correlationId: "corr-1",
    sessionScopeId: `${DURABLE_SESSION_PREFIX}conv-1`,
    workspaceId: "ws-1",
    instructionRevision: 3,
    requestedCapabilities: ["read", "write"],
    instructions: ["You are TestBot."],
    modelId: "acp:qodercli",
    message: "Rename yourself to NewBot",
    ...overrides,
  };
}

describe("AcpExecutorRuntime + loopback MCP bridge", () => {
  test("executes ACP run with loopback MCP tool calls, streaming deltas, DWS PATH propagation, and transcript replay", async () => {
    const root = makeTempDir("voxloom-acp-rt-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    const dwsGateDir = join(root, "dws-gate-bin", "run-1");
    const stateFile = join(root, "observed.json");
    const transcriptFile = join(root, "acp-transcripts.json");
    mkdirSync(dwsGateDir, { recursive: true });
    makeFakeBin(binDir, "qodercli");

    const script = writeFakeAcpScript(root, `
import { writeFileSync } from "node:fs";
import * as readline from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const rl = readline.createInterface({ input: process.stdin });
let sessionId = "acp-sess-1";
let mcpServer: { url: string; headers?: Array<{ name: string; value: string }> } | null = null;
const observed: Record<string, unknown> = {
  pathFirst: (process.env.PATH ?? "").split(":")[0],
  hasInternalMode: process.env.VOXLOOM_EXECUTOR_MODE !== undefined,
  hasInternalHostEnv: process.env.VOXLOOM_HOST_ENV !== undefined,
  hasInternalLifeline: process.env.VOXLOOM_EXECUTOR_LIFELINE !== undefined,
  hasInternalPackRoots: process.env.FLYCLAW_AGENT_PACK_ROOTS !== undefined,
  prompts: [],
};

const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const pendingPerms = new Map<number, (result: unknown) => void>();
let outId = 100;

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (typeof msg.id === "number" && msg.result !== undefined && pendingPerms.has(msg.id)) {
    const resolve = pendingPerms.get(msg.id)!;
    pendingPerms.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          mcpCapabilities: { http: true, sse: false },
        },
        agentInfo: { name: "fake-qoder", title: "Fake Qoder", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    observed.cwd = msg.params.cwd;
    observed.mcpServerNames = (msg.params.mcpServers ?? []).map((s: any) => s.name);
    mcpServer = (msg.params.mcpServers ?? []).find((s: any) => s.name === "voxloom") ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    (observed.prompts as unknown[]).push(msg.params.prompt);
    // Ask permission for voxloom MCP tool.
    const permId = outId++;
    const permResult = await new Promise<any>((resolve) => {
      pendingPerms.set(permId, resolve);
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-mcp-1", title: "voxloom/agent_self__update_config", kind: "other" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    });
    observed.mcpPerm = permResult;

    // Emit thinking + native tool + call loopback MCP server (first unauthorized to verify 401, then authorized).
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning rename" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-read", title: "read_file", kind: "read" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-read", status: "completed" } } });

    let mcpAnswer = "no-mcp";
    if (mcpServer) {
      const unauth = await fetch(mcpServer.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      observed.unauthStatus = unauth.status;

      const authHeader = mcpServer.headers?.find((h) => h.name === "Authorization")?.value ?? "";
      const rpc = async (id: number, method: string, params: Record<string, unknown>) => {
        const res = await fetch(mcpServer!.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: authHeader },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        });
        return await res.json();
      };
      await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
      const listed = await rpc(2, "tools/list", {});
      observed.mcpTools = (listed.result?.tools ?? []).map((t: any) => t.name);
      const called = await rpc(3, "tools/call", {
        name: "agent_self__update_config",
        arguments: { displayName: "NewBot" },
      });
      mcpAnswer = called.result?.content?.[0]?.text ?? "empty";
    }

    writeFileSync(stateFile, JSON.stringify(observed), "utf8");

    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: " } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: mcpAnswer } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

    const invoked: Array<{ op: string; args: Record<string, unknown>; clientRequestId: string; subjectId: string; callId: string }> = [];
    const fakeSelfProvider: inProcess.HostCapabilityProvider = {
      provider_id: "voxloom.agent-self",
      revision: "1",
      namespace: "agent_self",
      operations: {
        update_config: {
          description: "Update agent config",
          parameters: { type: "object", properties: { displayName: { type: "string" } } },
        },
        secret_ungranted: {
          description: "Must not be exposed when not granted",
          parameters: { type: "object", properties: {} },
        },
      },
      async invoke(ctx, op, args) {
        invoked.push({ op, args, clientRequestId: ctx.client_request_id, subjectId: ctx.subject_id, callId: ctx.call_id });
        return { updated: true, displayName: args.displayName };
      },
    };

    const spawnFake = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    const transcripts = new AcpTranscriptStore(transcriptFile);
    const runtime = new AcpExecutorRuntime({
      hostEnv: true,
      env: {
        PATH: binDir,
        HOME: root,
        VOXLOOM_EXECUTOR_MODE: "local",
        VOXLOOM_HOST_ENV: "1",
        VOXLOOM_EXECUTOR_LIFELINE: "stdin",
        FLYCLAW_AGENT_PACK_ROOTS: root,
      },
      platform: "darwin",
      transcripts,
      hostProviders: [fakeSelfProvider],
      spawn: spawnFake,
    });

    const outputs: RuntimeOutputEvent[] = [];
    const envelopes: Array<Record<string, unknown>> = [];
    let startedId = "";

    const result1 = await runtime.run({
      input: baseInput({
        attachments: [{ mime: "image/png", filename: "shot.png", dataBase64: "iVBORw0KGgo=" }],
        hostCapabilityBinding: {
          schema_version: "flyclaw.runtime.host-capability-binding.v1",
          subject_id: "voxloom.personal:voxloom:corr-1",
          subject_revision: 3,
          grants: [{ provider_id: "voxloom.agent-self", operations: ["update_config"] }],
        },
      }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:corr-1",
      deadlineAt: Date.now() + 60_000,
      dwsGatePrependPath: [dwsGateDir],
    }, {
      onStarted: ({ runtimeRunId }) => { startedId = runtimeRunId; },
      onOutput: (event) => { outputs.push(event); },
      onEvent: (env) => { envelopes.push(env); },
    });

    expect(startedId).toMatch(/^acp-run-/);
    expect(result1.status).toBe("completed");
    expect(result1.resultText).toBe('Done: {"updated":true,"displayName":"NewBot"}');
    expect(outputs.map((e) => e.kind)).toEqual(["started", "delta", "delta", "accepted"]);
    expect(envelopes.some((e) => e.type === "run.started")).toBe(true);
    expect(envelopes.some((e) => e.type === "model.reasoning.delta")).toBe(true);
    expect(envelopes.some((e) => e.type === "tool.requested" && (e.data as any)?.tool_id === "agent_self.update_config")).toBe(true);
    expect(envelopes.some((e) => e.type === "tool.completed" && (e.data as any)?.tool_id === "agent_self.update_config")).toBe(true);
    expect(envelopes.some((e) => e.type === "tool.requested" && (e.data as any)?.tool_id === "read_file")).toBe(true);
    expect(envelopes.some((e) => e.type === "run.completed")).toBe(true);

    expect(invoked).toHaveLength(1);
    expect(invoked[0]!.op).toBe("update_config");
    expect(invoked[0]!.args).toEqual({ displayName: "NewBot" });
    expect(invoked[0]!.clientRequestId).toBe("voxloom:corr-1");
    expect(invoked[0]!.subjectId).toBe("voxloom.personal:voxloom:corr-1");

    const observed1 = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, any>;
    expect(observed1.pathFirst).toBe(dwsGateDir);
    expect(observed1.hasInternalMode).toBe(false);
    expect(observed1.hasInternalHostEnv).toBe(false);
    expect(observed1.hasInternalLifeline).toBe(false);
    expect(observed1.hasInternalPackRoots).toBe(false);
    expect(observed1.unauthStatus).toBe(401);
    expect(observed1.mcpTools).toEqual(["agent_self__update_config"]);
    expect(observed1.mcpPerm).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    // Image attachment passed as native ACP image prompt block!
    expect(observed1.prompts[0]).toHaveLength(2);
    expect(observed1.prompts[0][1]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });

    // Turn 2 with a brand-new AcpExecutorRuntime (simulating executor restart):
    // must replay Turn 1 from persisted acp-transcripts.json and use updated instructions!
    const runtime2 = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      transcripts: new AcpTranscriptStore(transcriptFile),
      hostProviders: [fakeSelfProvider],
      spawn: spawnFake,
    });
    const result2 = await runtime2.run({
      input: baseInput({
        correlationId: "corr-2",
        instructions: ["You are NewBot."],
        message: "What did you just do?",
      }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:corr-2",
      deadlineAt: Date.now() + 60_000,
    });
    expect(result2.status).toBe("completed");
    const observed2 = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, any>;
    const prompt2Text = String(observed2.prompts[0][0].text);
    expect(prompt2Text.split(agentRun.AGENT_VOICE_INSTRUCTIONS)).toHaveLength(2);
    expect(prompt2Text.split(HOST_LANGUAGE_RULE)).toHaveLength(2);
    expect(prompt2Text).toContain("You are NewBot.");
    expect(prompt2Text).toContain("<voxloom_conversation_history>");
    expect(prompt2Text).toContain("Rename yourself to NewBot");
    expect(prompt2Text).toContain('Done: {"updated":true,"displayName":"NewBot"}');
  });

  test("enforces read-only permissions, degrades cleanly without HTTP MCP, and supports cancellation", async () => {
    const root = makeTempDir("voxloom-acp-ro-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    const permLog = join(root, "perms.json");
    makeFakeBin(binDir, "aerie");

    const script = writeFakeAcpScript(root, `
import { writeFileSync } from "node:fs";
import * as readline from "node:readline";

const permLog = ${JSON.stringify(permLog)};
const rl = readline.createInterface({ input: process.stdin });
const pending = new Map<number, (v: unknown) => void>();
const decisions: Record<string, unknown> = {};
let outId = 500;
let cancelPrompt: (() => void) | null = null;
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (typeof msg.id === "number" && msg.result !== undefined && pending.has(msg.id)) {
    const r = pending.get(msg.id)!;
    pending.delete(msg.id);
    r(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    // Aerie-like CLI: no mcpCapabilities.http
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    decisions.mcpCount = (msg.params.mcpServers ?? []).length;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-ro" } });
    return;
  }
  if (msg.method === "session/cancel") {
    decisions.cancelled = true;
    writeFileSync(permLog, JSON.stringify(decisions), "utf8");
    cancelPrompt?.();
    return;
  }
  if (msg.method === "session/prompt") {
    const ask = (key: string, kind: string) => new Promise<unknown>((resolve) => {
      const id = outId++;
      pending.set(id, (res) => { decisions[key] = res; resolve(res); });
      send({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId: "s-ro",
          toolCall: { toolCallId: key, title: key, kind },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    });
    await ask("readOp", "read");
    await ask("editOp", "edit");
    await ask("execOp", "execute");
    writeFileSync(permLog, JSON.stringify(decisions), "utf8");
    const promptText = String(msg.params.prompt?.[0]?.text ?? "");
    if (promptText.includes("WAIT_FOR_CANCEL")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ro", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } } });
      await new Promise<void>((resolve) => { cancelPrompt = resolve; });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ro", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-ro" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

    const spawnFake = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    const runtime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [],
      spawn: spawnFake,
    });

    const res = await runtime.run({
      input: baseInput({ modelId: "acp:aerie", requestedCapabilities: ["read"], message: "inspect" }),
      workspaceDir,
      wantsWrite: false,
      clientRequestId: "voxloom:ro-1",
      deadlineAt: Date.now() + 30_000,
    });
    expect(res.status).toBe("completed");
    expect(res.resultText).toBe("ok-ro");
    const perms = JSON.parse(readFileSync(permLog, "utf8")) as Record<string, any>;
    expect(perms.mcpCount).toBe(0);
    expect(perms.readOp).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(perms.editOp).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(perms.execOp).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    // Cancellation flow
    let runId = "";
    const running = runtime.run({
      input: baseInput({ modelId: "acp:aerie", correlationId: "corr-cancel", message: "WAIT_FOR_CANCEL" }),
      workspaceDir,
      wantsWrite: false,
      clientRequestId: "voxloom:cancel-1",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: ({ runtimeRunId }) => { runId = runtimeRunId; },
      onOutput: (event) => {
        if (event.kind === "delta") void runtime.cancelRun(runId);
      },
    });
    const cancelledRes = await running;
    expect(cancelledRes.status).toBe("failed");
    expect(cancelledRes.errorText).toBe("cancelled");
    const permsAfterCancel = JSON.parse(readFileSync(permLog, "utf8")) as Record<string, any>;
    expect(permsAfterCancel.cancelled).toBe(true);
  });

  test("handles broken child stdin (EPIPE) without throwing uncaughtException", async () => {
    const root = makeTempDir("voxloom-acp-epipe-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    makeFakeBin(binDir, "qodercli");

    const script = writeFakeAcpScript(root, `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-epipe" } });
    // Exit immediately right after returning sessionId so the upcoming session/prompt write hits EPIPE.
    process.exit(1);
  }
});
`);

    const spawnFake = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on("uncaughtException", onUncaught);
    try {
      const runtime = new AcpExecutorRuntime({
        hostEnv: true,
        env: { PATH: binDir, HOME: root },
        platform: "darwin",
        hostProviders: [],
        spawn: spawnFake,
      });
      const result = await runtime.run({
        input: baseInput({ correlationId: "corr-epipe" }),
        workspaceDir,
        wantsWrite: true,
        clientRequestId: "voxloom:epipe-1",
        deadlineAt: Date.now() + 30_000,
      }, {
        onStarted: async () => {
          // Give the child process a moment to exit before session/prompt writes to child.stdin.
          await Bun.sleep(60);
        },
      });
      await Bun.sleep(50);
      expect(result.status).toBe("failed");
      expect(result.errorText).toMatch(/acp_(?:stdin_error|process_exited)/);
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  test("drains final stdout JSON before exit, decodes split UTF-8 chunks, and rolls stderrTail beyond 8KB", async () => {
    const root = makeTempDir("voxloom-acp-utf8-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    makeFakeBin(binDir, "qodercli");

    const okScript = writeFakeAcpScript(root, `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-utf8" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const chunkPayload = Buffer.from(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s-utf8", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好世界🚀中文完整" } } },
    }) + "\\n", "utf8");
    // Split right inside a 3-byte Chinese UTF-8 sequence.
    const splitAt = chunkPayload.indexOf(Buffer.from("你", "utf8")) + 1;
    process.stdout.write(chunkPayload.subarray(0, splitAt));
    setTimeout(() => {
      process.stdout.write(chunkPayload.subarray(splitAt));
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n", () => {
        process.exit(0);
      });
    }, 15);
  }
});
`);

    const spawnOk = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [okScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    const runtime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [],
      spawn: spawnOk,
    });
    const res = await runtime.run({
      input: baseInput({ correlationId: "corr-utf8" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:utf8-1",
      deadlineAt: Date.now() + 30_000,
    });
    expect(res.status).toBe("completed");
    expect(res.resultText).toBe("你好世界🚀中文完整");

    mkdirSync(join(root, "crash"), { recursive: true });
    const crashScript = writeFakeAcpScript(join(root, "crash"), `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stderr.write("BANNER_NOISE_".repeat(900) + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-crash" } });
    return;
  }
  if (msg.method === "session/prompt") {
    process.stderr.write("FINAL_CRASH_SENTINEL_12345\\n", () => { process.exit(2); });
  }
});
`);
    const runtimeCrash = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [],
      spawn: (_cmd, _args, options) => spawn(process.execPath, [crashScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
    });
    const crashRes = await runtimeCrash.run({
      input: baseInput({ correlationId: "corr-stderr" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:stderr-1",
      deadlineAt: Date.now() + 30_000,
    });
    expect(crashRes.status).toBe("failed");
    expect(crashRes.errorText).toContain("FINAL_CRASH_SENTINEL_12345");
  });

  test("aborts hung session/new immediately via signal, skips session/prompt when cancelled in onStarted, and propagates onStarted failure", async () => {
    const root = makeTempDir("voxloom-acp-abort-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    const logFile = join(root, "prompt-seen.txt");
    makeFakeBin(binDir, "qodercli");

    const hangScript = writeFakeAcpScript(root, `
import { writeFileSync } from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    if (process.env.ACP_TEST_MODE === "hang_session_new") {
      // Never reply to session/new.
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-abort" } });
    return;
  }
  if (msg.method === "session/prompt") {
    writeFileSync(${JSON.stringify(logFile)}, "PROMPT_SENT", "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`);

    const spawnHang = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [hangScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    // Case A: external signal aborts hung session/new promptly instead of waiting 60s.
    const hangRuntime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root, ACP_TEST_MODE: "hang_session_new" },
      platform: "darwin",
      hostProviders: [],
      spawn: spawnHang,
    });
    const abortCtrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => abortCtrl.abort(), 80);
    await expect(hangRuntime.run({
      input: baseInput({ correlationId: "corr-hang-new" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:hang-new",
      deadlineAt: Date.now() + 60_000,
      signal: abortCtrl.signal,
    })).rejects.toThrow("cancelled");
    expect(Date.now() - t0).toBeLessThan(4_000);

    // Case B: cancelled during onStarted must NOT send session/prompt.
    const okRuntime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [],
      spawn: spawnHang,
    });
    const cancelRes = await okRuntime.run({
      input: baseInput({ correlationId: "corr-cancel-onstart" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:cancel-onstart",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: async ({ runtimeRunId }) => {
        await okRuntime.cancelRun(runtimeRunId);
      },
    });
    expect(cancelRes.status).toBe("failed");
    expect(cancelRes.errorText).toBe("cancelled");
    expect(await Bun.file(logFile).exists()).toBe(false);

    // Case C: failure inside onStarted propagates rejection rather than hanging dispatch.
    await expect(okRuntime.run({
      input: baseInput({ correlationId: "corr-onstart-throw" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:onstart-throw",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: async () => { throw new Error("bind_failed"); },
    })).rejects.toThrow("bind_failed");
  });

  if (process.platform !== "win32") {
    test("reaps detached process group grandchildren when an ACP run is aborted", async () => {
      const root = makeTempDir("voxloom-acp-pgroup-");
      const binDir = join(root, "bin");
      const workspaceDir = join(root, "ws");
      const childPidFile = join(root, "grandchild.pid");
      mkdirSync(binDir, { recursive: true });
      const fakeCli = join(binDir, "qodercli");
      writeFileSync(fakeCli, `#!/bin/sh
sleep 60 &
echo $! > ${JSON.stringify(childPidFile)}
wait
`, "utf8");
      chmodSync(fakeCli, 0o755);

      const runtime = new AcpExecutorRuntime({
        hostEnv: true,
        env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: root },
        platform: process.platform,
        hostProviders: [],
      });
      const ctrl = new AbortController();
      const pendingRun = runtime.run({
        input: baseInput({ correlationId: "corr-pgroup" }),
        workspaceDir,
        wantsWrite: true,
        clientRequestId: "voxloom:pgroup",
        deadlineAt: Date.now() + 30_000,
        signal: ctrl.signal,
      });

      // Wait until the grandchild PID file is written.
      let grandchildPid = 0;
      for (let i = 0; i < 60; i++) {
        await Bun.sleep(50);
        if (await Bun.file(childPidFile).exists()) {
          const parsed = Number(readFileSync(childPidFile, "utf8").trim());
          if (Number.isInteger(parsed) && parsed > 1) { grandchildPid = parsed; break; }
        }
      }
      expect(grandchildPid).toBeGreaterThan(1);

      ctrl.abort();
      await expect(pendingRun).rejects.toThrow("cancelled");
      // Confirm grandchild is dead (ESRCH).
      let alive = false;
      for (let i = 0; i < 20; i++) {
        try { process.kill(grandchildPid, 0); alive = true; await Bun.sleep(50); }
        catch { alive = false; break; }
      }
      expect(alive).toBe(false);
    });
  }

  /** A CLI whose n-th process follows the n-th step; the last step repeats. */
  async function runScripted(steps: readonly string[]) {
    const root = makeTempDir("voxloom-acp-retry-");
    const binDir = join(root, "bin");
    const log = join(root, "log.txt");
    makeFakeBin(binDir, "aerie");
    writeFileSync(log, "");
    const script = writeFakeAcpScript(root, `
import { appendFileSync, readFileSync } from "node:fs";
import * as readline from "node:readline";
const log = ${JSON.stringify(log)}, steps = ${JSON.stringify(steps)};
const n = readFileSync(log, "utf8").split("spawn").length - 1;
appendFileSync(log, "spawn\\n");
const step = steps[Math.min(n, steps.length - 1)];
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const text = (value: string) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } } });
if (step === "die") { process.stderr.write("aerie: Machine executor is starting or draining\\n", () => process.exit(5)); }
else readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") {
    if (step === "nomodel") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error", data: { details: "No usable model is configured" } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s" } });
  }
  if (msg.method !== "session/prompt") return;
  appendFileSync(log, "prompt\\n");
  if (step === "exit") process.exit(3);
  if (step === "partial") { text("half"); return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "max_turn_requests" } }); }
  if (step === "ok") { text("done"); return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }); }
  if (step === "spoke429") text("half");
  if (step === "tool429") send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t", title: "bash" } } });
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: step === "401" ? "Internal error: HTTP 401" : "Internal error: HTTP 429" } });
});
`);
    const events: Array<Record<string, any>> = [];
    const runtime = new AcpExecutorRuntime({
      hostEnv: true, env: { PATH: binDir, HOME: root }, platform: "darwin", hostProviders: [], retryDelayMs: 1,
      spawn: (_cmd, _args, options) => spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
    });
    const outcome = await runtime.run({
      input: baseInput({ modelId: "acp:aerie" }), workspaceDir: join(root, "ws"), wantsWrite: true, clientRequestId: "retry-1", deadlineAt: null,
    }, { onEvent: (event) => { events.push(event as Record<string, any>); } }).then((result) => ({ result, error: null }), (error: Error) => ({ result: null, error }));
    const lines = readFileSync(log, "utf8").split("\n");
    return {
      ...outcome, settledStatus: outcome.result === null ? null : runtime.runStatus(outcome.result.runtimeRunId), spawns: lines.filter((line) => line === "spawn").length, prompts: lines.filter((line) => line === "prompt").length,
      last: events.at(-1)!, retries: events.filter((event) => event.type === "acp.retry").length,
    };
  }

  test("retries once when the CLI did not come up, or reported a passing model failure before it did anything", async () => {
    for (const first of ["die", "429"]) {
      const run = await runScripted([first, "ok"]);
      expect(run.result).toMatchObject({ status: "completed", resultText: "done" });
      expect(run.spawns).toBe(2);
      expect(run.retries).toBe(1);
    }
    const still = await runScripted(["429"]);
    expect(still.spawns).toBe(2);
    expect(still.last).toMatchObject({ type: "run.failed", data: { code: "acp_model_rate_limited", agent: "Aerie", http_status: 429, retried: true } });
    const down = await runScripted(["die"]);
    expect(down.spawns).toBe(2);
    expect(down.error).not.toBeNull();
    expect(down.last).toMatchObject({ type: "run.failed", data: { code: "acp_agent_busy", retried: true } });
  });

  test("never sends a prompt twice when work may have happened, and never retries what needs the person", async () => {
    for (const [step, code] of [["spoke429", "acp_model_rate_limited"], ["tool429", "acp_model_rate_limited"], ["exit", "acp_process_exited"], ["401", "acp_model_auth"]] as const) {
      const run = await runScripted([step]);
      expect(run.prompts).toBe(1);
      expect(run.last).toMatchObject({ type: "run.failed", data: { code } });
      expect(run.last.data.retried).toBeUndefined();
    }
    const nomodel = await runScripted(["nomodel"]);
    expect(nomodel.spawns).toBe(1);
    expect(nomodel.error?.message).toContain("No usable model is configured");
    expect(nomodel.last).toMatchObject({ type: "run.failed", data: { code: "acp_model_not_configured" } });
  });

  test("a CLI that stopped short is a partial run that keeps its text", async () => {
    const run = await runScripted(["partial"]);
    expect(run.result).toMatchObject({ status: "partial", resultText: "half" });
    expect(run.settledStatus).toBe("partial");
    expect(run.last).toMatchObject({ type: "run.partial", data: { stop_reason: "max_turn_requests", reason: "runtime_partial" } });
  });

  test("steerDirect softly interrupts an in-flight ACP prompt, merges goal/intention on the same session, coalesces rapid steers, and saves merged transcript", async () => {
    const root = makeTempDir("voxloom-acp-steer-same-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    const transcriptFile = join(root, "acp-transcripts.json");
    const stateFile = join(root, "steer-state.json");
    makeFakeBin(binDir, "qodercli");

    const script = writeFakeAcpScript(root, `
import { writeFileSync } from "node:fs";
import * as readline from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const sessionId = "acp-sess-steer";
const observed = { prompts: [] as string[], cancels: 0 };
let activePromptId: number | null = null;
let promptRound = 0;

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: {} } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptRound += 1;
    const text = String(msg.params.prompt?.[0]?.text ?? "");
    observed.prompts.push(text);
    writeFileSync(stateFile, JSON.stringify(observed), "utf8");
    if (promptRound === 1) {
      activePromptId = msg.id;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "grep_scan", kind: "read" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Searching without token..." } } } });
      return;
    }
    // Round 2: answer with the merged user interjections!
    const hasToken = text.includes("token=ABC123");
    const hasLang = text.includes("请用中文总结");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`merged:token=\${hasToken},lang=\${hasLang}\` } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel") {
    observed.cancels += 1;
    writeFileSync(stateFile, JSON.stringify(observed), "utf8");
    // Emit a trailing chunk after cancel to prove runtime drops post-steer pre-cancel chunks.
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TRAILING-STALE-TEXT" } } } });
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      setTimeout(() => send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }), 35);
    }
  }
});
`);

    let spawns = 0;
    const spawnFake = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) => {
      spawns += 1;
      return spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    };

    const transcripts = new AcpTranscriptStore(transcriptFile);
    const runtime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      transcripts,
      hostProviders: [],
      spawn: spawnFake,
    });

    const outputs: RuntimeOutputEvent[] = [];
    const envelopes: Array<Record<string, unknown>> = [];
    let startedId = "";
    const firstChunk = Promise.withResolvers<void>();

    const runPromise = runtime.run({
      input: baseInput({ correlationId: "corr-steer-same", message: "Import the remote A2A agent" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:steer-same",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: ({ runtimeRunId }) => { startedId = runtimeRunId; },
      onOutput: (event) => {
        outputs.push(event);
        if (event.kind === "delta" && event.delta.includes("Searching without token")) firstChunk.resolve();
      },
      onEvent: (env) => { envelopes.push(env); },
    });

    await firstChunk.promise;
    // Two rapid steers while session/cancel is unwinding coalesce into one merged continuation.
    expect(runtime.steerDirect(startedId, "token=ABC123")).toBe(true);
    expect(runtime.steerDirect(startedId, "请用中文总结")).toBe(true);

    const res = await runPromise;
    expect(res.status).toBe("completed");
    expect(res.resultText).toBe("merged:token=true,lang=true");
    // Same ACP process reused (only 1 spawn)!
    expect(spawns).toBe(1);

    const observed = JSON.parse(readFileSync(stateFile, "utf8")) as { prompts: string[]; cancels: number };
    expect(observed.cancels).toBe(1);
    expect(observed.prompts).toHaveLength(2);
    expect(observed.prompts[1]).toContain("<voxloom_user_interjection>");
    expect(observed.prompts[1]).toContain("token=ABC123");
    expect(observed.prompts[1]).toContain("请用中文总结");

    // Pre-steer output was discarded and trailing post-steer chunk never leaked into outputs.
    expect(outputs.some((e) => e.kind === "delta" && e.delta.includes("TRAILING-STALE-TEXT"))).toBe(false);
    const startedOutputs = outputs.filter((e) => e.kind === "started").map((e) => e.outputId);
    expect(startedOutputs).toHaveLength(2);
    expect(startedOutputs[0]).not.toBe(startedOutputs[1]);
    expect(outputs.some((e) => e.kind === "discarded" && e.outputId === startedOutputs[0])).toBe(true);
    expect(outputs.some((e) => e.kind === "accepted" && e.outputId === startedOutputs[1])).toBe(true);
    expect(envelopes.some((e) => e.type === "run.steered")).toBe(true);

    // Transcript remembers both original request and follow-up interjections.
    const saved = transcripts.getTurns(`${DURABLE_SESSION_PREFIX}conv-1`);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.user).toContain("Import the remote A2A agent");
    expect(saved[0]!.user).toContain("token=ABC123");
    expect(saved[0]!.user).toContain("请用中文总结");
    expect(saved[0]!.assistant).toBe("merged:token=true,lang=true");

    // Late steer after completion is rejected cleanly.
    expect(runtime.steerDirect(startedId, "too late")).toBe(false);
  });

  test("steerDirect respawns a fresh ACP process with merged goal + progress and preserves the loopback MCP bridge when the CLI ignores session/cancel", async () => {
    const root = makeTempDir("voxloom-acp-steer-respawn-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    const stateFile = join(root, "respawn-state.json");
    makeFakeBin(binDir, "qodercli");

    const script = writeFakeAcpScript(root, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { spawns: 0, prompts: [] as string[], mcpResult: "" };
state.spawns += 1;
const mySpawn = state.spawns;
writeFileSync(stateFile, JSON.stringify(state), "utf8");
const sessionId = \`sess-\${mySpawn}\`;
let mcpServer: { url: string; headers?: Array<{ name: string; value: string }> } | null = null;

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: {} } } });
    return;
  }
  if (msg.method === "session/new") {
    mcpServer = (msg.params.mcpServers ?? []).find((s: any) => s.name === "voxloom") ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = String(msg.params.prompt?.[0]?.text ?? "");
    const cur = JSON.parse(readFileSync(stateFile, "utf8"));
    cur.prompts.push(text);
    writeFileSync(stateFile, JSON.stringify(cur), "utf8");
    if (mySpawn === 1) {
      // Simulate a wedged CLI running a slow tool that ignores session/cancel!
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-stuck", title: "slow_grep", kind: "read" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Scanning app.asar..." } } } });
      return;
    }
    // Spawn #2: verify the loopback MCP bridge is still reachable and return merged output!
    let mcpAnswer = "no-mcp";
    if (mcpServer) {
      const auth = mcpServer.headers?.find((h) => h.name === "Authorization")?.value ?? "";
      const call = await fetch(mcpServer.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_self__ping", arguments: {} } }),
      });
      const parsed = await call.json();
      mcpAnswer = parsed.result?.content?.[0]?.text ?? "err";
    }
    const cur2 = JSON.parse(readFileSync(stateFile, "utf8"));
    cur2.mcpResult = mcpAnswer;
    writeFileSync(stateFile, JSON.stringify(cur2), "utf8");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`respawned:\${mcpAnswer}\` } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  // Intentionally ignore session/cancel on spawn #1!
});
`);

    const fakeProvider: inProcess.HostCapabilityProvider = {
      provider_id: "voxloom.agent-self",
      revision: "1",
      namespace: "agent_self",
      operations: {
        ping: { description: "Ping", parameters: { type: "object", properties: {} } },
      },
      async invoke() {
        return { alive: true };
      },
    };

    const spawnFake = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    const runtime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [fakeProvider],
      spawn: spawnFake,
      steerInterruptGraceMs: 120,
    });

    let startedId = "";
    const firstChunk = Promise.withResolvers<void>();
    const runPromise = runtime.run({
      input: baseInput({
        correlationId: "corr-steer-respawn",
        message: "Connect to endpoint 30.21.200.104",
        hostCapabilityBinding: {
          schema_version: "flyclaw.runtime.host-capability-binding.v1",
          subject_id: "voxloom.personal:voxloom:corr-steer-respawn",
          subject_revision: 1,
          grants: [{ provider_id: "voxloom.agent-self", operations: ["ping"] }],
        },
      }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:steer-respawn",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: ({ runtimeRunId }) => { startedId = runtimeRunId; },
      onOutput: (event) => {
        if (event.kind === "delta" && event.delta.includes("Scanning app.asar")) firstChunk.resolve();
      },
    });

    await firstChunk.promise;
    expect(runtime.steerDirect(startedId, "肯定是需要token啊，先用 my-token")).toBe(true);

    const res = await runPromise;
    expect(res.status).toBe("completed");
    expect(res.resultText).toBe('respawned:{"alive":true}');

    const observed = JSON.parse(readFileSync(stateFile, "utf8")) as { spawns: number; prompts: string[]; mcpResult: string };
    expect(observed.spawns).toBe(2);
    expect(observed.prompts).toHaveLength(2);
    // Self-contained restart prompt carries original goal, partial progress, and new user input.
    expect(observed.prompts[1]).toContain("<voxloom_original_request>");
    expect(observed.prompts[1]).toContain("Connect to endpoint 30.21.200.104");
    expect(observed.prompts[1]).toContain("<voxloom_interrupted_progress>");
    expect(observed.prompts[1]).toContain("slow_grep");
    expect(observed.prompts[1]).toContain("Scanning app.asar...");
    expect(observed.prompts[1]).toContain("肯定是需要token啊，先用 my-token");
  });

  test("steerDirect falls back to a fresh session if the CLI rejects a second session/prompt, and real cancelRun stops cleanly after steering", async () => {
    const root = makeTempDir("voxloom-acp-steer-fallback-");
    const binDir = join(root, "bin");
    const workspaceDir = join(root, "ws");
    const modeFile = join(root, "mode.json");
    makeFakeBin(binDir, "qodercli");

    const script = writeFakeAcpScript(root, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";

const modeFile = ${JSON.stringify(modeFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const state = existsSync(modeFile) ? JSON.parse(readFileSync(modeFile, "utf8")) : { spawns: 0 };
state.spawns += 1;
const mySpawn = state.spawns;
writeFileSync(modeFile, JSON.stringify(state), "utf8");
const sessionId = \`sess-\${mySpawn}\`;
let round = 0;
let activeId: number | null = null;

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    round += 1;
    if (mySpawn === 1 && round === 1) {
      activeId = msg.id;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first-attempt" } } } });
      return;
    }
    if (mySpawn === 1 && round === 2) {
      // Simulate a CLI that refuses reusing a cancelled session.
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session_closed_after_cancel" } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fallback-succeeded" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel" && activeId !== null) {
    const id = activeId;
    activeId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);

    const spawnFake = (_cmd: string, _args: readonly string[], options: { cwd: string; env: Record<string, string> }) =>
      spawn(process.execPath, [script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

    const runtime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [],
      spawn: spawnFake,
    });

    let startedId = "";
    const seen = Promise.withResolvers<void>();
    const runPromise = runtime.run({
      input: baseInput({ correlationId: "corr-fallback", message: "Original goal" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:fallback",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: ({ runtimeRunId }) => { startedId = runtimeRunId; },
      onOutput: (event) => { if (event.kind === "delta" && event.delta.includes("first-attempt")) seen.resolve(); },
    });

    await seen.promise;
    expect(runtime.steerDirect(startedId, "Add extra constraint")).toBe(true);
    const res = await runPromise;
    expect(res.status).toBe("completed");
    expect(res.resultText).toBe("fallback-succeeded");
    expect(JSON.parse(readFileSync(modeFile, "utf8")).spawns).toBe(2);

    // Verify real cancelRun while a steered continuation is running cancels the run cleanly.
    const cancelScript = writeFakeAcpScript(root, `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + "\\n"); };
const sessionId = "sess-cancel";
let activeId: number | null = null;
let round = 0;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
  if (msg.method === "session/prompt") {
    round += 1;
    activeId = msg.id;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: \`round-\${round}\` } } } });
    return;
  }
  if (msg.method === "session/cancel" && activeId !== null) {
    const id = activeId;
    activeId = null;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
});
`);
    const cancelRuntime = new AcpExecutorRuntime({
      hostEnv: true,
      env: { PATH: binDir, HOME: root },
      platform: "darwin",
      hostProviders: [],
      spawn: (_cmd, _args, options) => spawn(process.execPath, [cancelScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
    });
    let cancelId = "";
    const r1Seen = Promise.withResolvers<void>();
    const r2Seen = Promise.withResolvers<void>();
    const cancelPromise = cancelRuntime.run({
      input: baseInput({ correlationId: "corr-steer-then-cancel", message: "Start task" }),
      workspaceDir,
      wantsWrite: true,
      clientRequestId: "voxloom:steer-then-cancel",
      deadlineAt: Date.now() + 30_000,
    }, {
      onStarted: ({ runtimeRunId }) => { cancelId = runtimeRunId; },
      onOutput: (event) => {
        if (event.kind === "delta" && event.delta.includes("round-1")) r1Seen.resolve();
        if (event.kind === "delta" && event.delta.includes("round-2")) r2Seen.resolve();
      },
    });
    await r1Seen.promise;
    expect(cancelRuntime.steerDirect(cancelId, "Keep going with X")).toBe(true);
    await r2Seen.promise;
    expect(await cancelRuntime.cancelRun(cancelId)).toBe(true);
    const cancelledRes = await cancelPromise;
    expect(cancelledRes.status).toBe("failed");
    expect(cancelledRes.errorText).toBe("cancelled");
  });
});
