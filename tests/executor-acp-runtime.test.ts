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
});
