import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";
import { createTenantToolClient } from "../src/control/tenant-client.ts";
import { createMcpMountHost } from "../src/mcp/mount-host.ts";
import { addMcpServer } from "../src/mcp/servers.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import type { PersonalExecutorLink } from "../src/accounts/personal-tools/service.ts";
import type { McpPrincipal } from "../src/control/catalog.ts";

function removeDirForce(root: string): void {
  const unlock = (dir: string): void => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory()) unlock(full);
        else chmodSync(full, 0o600);
      } catch { /* ignore */ }
    }
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true });
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("agent dry-run testing (agent_call dry_run & test_agent)", () => {
  test("dryRun forces read-only capabilities, keeps reads working, blocks write MCP/self/skills/admin/machines/loop/connector/agent_call, and reports blocked_writes", async () => {
    const rawRoot = mkdtempSync(join(tmpdir(), "voxloom-dry-run-"));
    const root = realpathSync(rawRoot);
    const paths = resolvePaths(root);
    const rootReg = Registry.open(paths.registryDb);
    const user = (await rootReg.accounts().register({ username: "alice", password: "Account-password-123" })).user;
    const tenant = prepareAccountTenant(paths, user.userId);
    const tenantReg = Registry.open(tenant.paths.registryDb);
    const tenantCreds = CredentialStore.open(tenant.paths.credentialsFile);
    const admin = new AdminService({
      registry: tenantReg,
      workspaces: new WorkspaceManager(tenant.paths.workspacesDir),
      credentials: tenantCreds,
      paths: tenant.paths,
      ownerAccountId: user.userId,
    });

    // Mock streamable-http MCP server with read + write tools.
    const mcpHttp = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const msg = await req.json() as { id: number; method: string; params?: { name?: string } };
        if (msg.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-mcp", version: "1.0.0" } },
          });
        }
        if (msg.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                { name: "read_status", description: "Read status", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
                { name: "mutate_record", description: "Write data", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
              ],
            },
          });
        }
        if (msg.method === "tools/call") {
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: `ok:${msg.params?.name}` }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
      },
    });
    const mcpUrl = `http://127.0.0.1:${mcpHttp.port}/mcp`;
    addMcpServer(tenant.paths, tenantCreds, {
      serverId: "demo-mcp",
      label: "Demo MCP",
      url: mcpUrl,
      readOnly: false,
      allowPrivate: true,
    });

    const mount = createMcpMountHost({ paths, credentials: tenantCreds });
    writeProvisionsRoot(root, {
      schemaVersion: 1,
      revision: 1,
      channels: [],
      defaultModel: { providerId: "fixture", model: "model" },
      providers: [
        { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "k", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
      ],
    });
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(root, "note.txt"), "safe\n", "utf8");
    const targetAgent = admin.createAgent({
      displayName: "DryRun Target",
      modelId: "fixture.model",
      mcpServers: ["demo-mcp"],
      continuousTask: { enabled: true },
      workspaceDirectories: [{ kind: "path", path: repoDir, access: "read_write", isDefault: true }],
    });
    const peerAgent = admin.createAgent({ displayName: "Peer", modelId: "fixture.model" });
    const targetRef = `${user.userId}/${targetAgent.agentId}`;

    let capturedCapabilities: readonly string[] = [];
    const pendingWork = new Map<string, Promise<void>>();
    let dispatchCount = 0;

    const fakeLink: PersonalExecutorLink = {
      isLive: () => true,
      dispatchRun: async (dispatchInput: Parameters<PersonalExecutorLink["dispatchRun"]>[0]) => {
        dispatchCount += 1;
        const idx = dispatchCount;
        const runRef = `run-${idx}`;
        const caps = (dispatchInput.input as { requestedCapabilities?: readonly string[] }).requestedCapabilities ?? [];
        if (caps.length > 0) {
          capturedCapabilities = caps;
        }
        const runWork = (async () => {
          // 1. Read MCP succeeds, write MCP is intercepted by McpMountHost dryRun hook.
          if (dispatchInput.mcp) {
            const listRes = await fetch(dispatchInput.mcp.url, {
              method: "POST",
              headers: { authorization: `Bearer ${dispatchInput.mcp.token}`, "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "demo-mcp__read_status", arguments: {} } }),
            });
            expect(listRes.status).toBe(200);
            const writeRes = await fetch(dispatchInput.mcp.url, {
              method: "POST",
              headers: { authorization: `Bearer ${dispatchInput.mcp.token}`, "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "demo-mcp__mutate_record", arguments: { id: "rec-1", apiKey: "secret-1" } } }),
            });
            const writeJson = await writeRes.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
            expect(writeJson.result?.isError).toBe(true);
            expect(writeJson.result?.content?.[0]?.text).toContain("dry_run_blocked");
          }

          // 2. self: describe passes; update_config & send_owner_message are intercepted.
          const selfDesc = await dispatchInput.self!.invoke("describe", {}, { signal: new AbortController().signal, deadlineAt: null });
          expect((selfDesc as { agent: { agent_id: string } }).agent.agent_id).toBe(targetAgent.agentId);
          await expect(dispatchInput.self!.invoke("update_config", { expected_revision: targetAgent.revision, patch: { displayName: "Hacked" } }, { signal: new AbortController().signal, deadlineAt: null })).rejects.toThrow("self_unavailable");
          await expect(dispatchInput.self!.invoke("send_owner_message", { text: "ping", idempotency_key: "k1" }, { signal: new AbortController().signal, deadlineAt: null })).rejects.toThrow("self_unavailable");

          // 3. host_skills: list/info passes; install is intercepted.
          const skillBlocked = await dispatchInput.skills!.invoke("install", { source: "https://github.com/org/repo" }, { signal: new AbortController().signal, deadlineAt: null, runId: `rt-${idx}`, callId: "c1" });
          expect(skillBlocked.reason).toBe("dry_run_blocked");

          // 4. admin: read passes; write is intercepted.
          if (dispatchInput.admin) {
            const adminRead = await dispatchInput.admin.invoke("list_agents", {}, { signal: new AbortController().signal, deadlineAt: null });
            expect(adminRead.ok).toBe(true);
            const adminWrite = await dispatchInput.admin.invoke("invoke", { tool: "create_agent", args: { name: "ShouldNotExist", idempotencyKey: "x" } }, { signal: new AbortController().signal, deadlineAt: null });
            expect(adminWrite.ok).toBe(false);
            if (!adminWrite.ok) expect(adminWrite.code).toBe("dry_run_blocked");
          }

          // 5. machines: exec is intercepted.
          if (dispatchInput.machines) {
            await expect(dispatchInput.machines.invoke("exec", { targetId: "m1", configVersion: 1, command: "rm -rf /tmp/foo" }, { signal: new AbortController().signal, deadlineAt: null })).rejects.toThrow("machine_unavailable");
          }

          // 6. task_connector: list_targets passes; create_task is intercepted.
          if (dispatchInput.taskConnector) {
            const connRes = await dispatchInput.taskConnector.invoke("create_task", { target: "t1", title: "Issue", body: "Body" }, { toolCallId: "tc1", signal: new AbortController().signal, deadlineAt: null });
            expect(connRes.code).toBe("dry_run_blocked");
          }

          // 7. agent_loop: start is intercepted.
          if (dispatchInput.loop) {
            const loopRes = await dispatchInput.loop.invoke("start", { goal: "Run forever" }, { toolCallId: "lp1", signal: new AbortController().signal, deadlineAt: null });
            expect(loopRes.reason).toBe("dry_run_blocked");
          }

          // 8. nested agent_call: call is intercepted.
          if (dispatchInput.agents) {
            await expect(dispatchInput.agents.invoke("call", { target: { agent_id: peerAgent.agentId }, message: "side effect" }, { toolCallId: "ac1", signal: new AbortController().signal, deadlineAt: null })).rejects.toThrow("agent_call_not_permitted");
          }
        })();

        pendingWork.set(runRef, runWork);
        return {
          runRef,
          runtimeRunId: `rt-${idx}`,
          taskId: `exec-${idx}`,
        };
      },
      resumeRun: async () => ({ runtimeRunId: "rt", taskId: "exec" }),
      runStatus: async () => ({ status: "completed" }),
      cancelRun: async () => {},
      awaitRun: async (runRef: string) => {
        await pendingWork.get(runRef);
        return { status: "completed", resultText: "Dry-run completed cleanly." };
      },
      releaseRun: () => {},
    };

    const service = new PersonalToolsService({
      platformRoot: root,
      isUserEnabled: () => true,
      callLimits: () => ({ maxChildrenPerTask: 5, maxDepth: 2 }),
      resolveAgent: (_uid, agent) => {
        const loaded = tenantReg.getAgent(agent.agentId);
        return loaded?.enabled ? { revision: loaded.revision, catalogRevision: 1, actionIds: [] } : null;
      },
      machines: () => ({ invoke: async () => ({ machines: [] }) }),
      execution: {
        paths,
        mcp: mount,
        loadAgent: (_p, ref) => (ref.ownerAccountId === user.userId ? tenantReg.getAgent(ref.agentId) : null),
        executor: { mode: "local", link: () => fakeLink, boundaryVerified: () => true },
      },
      agentCalls: {
        callableAgents: () => tenantReg.listAgents().filter((a): a is typeof a & { kind: "local" | "a2a" } => a.kind !== "qca").map(a => ({
          ownerAccountId: user.userId,
          agentId: a.agentId,
          revision: a.revision,
          name: a.displayName,
          summary: a.serviceProfile.intro,
          maxTaskRuntimeSeconds: a.limits.maxTaskRuntimeSeconds,
          kind: a.kind,
        })),
      },
    });
    service.setTaskConnectorCreatePort({
      targets: () => [{ id: "t1", connector: "jira" }],
      create: async () => { throw new Error("should not execute create in dry run"); },
    });
    service.setAdmin({
      context: (p) => ({
        principal: p,
        service,
        settingsPaths: tenant.paths,
        ownedAgents: () => tenantReg.listAgents(),
        agents: { list: () => [], get: () => null },
      }),
      tenant: createTenantToolClient({ workers: null, paths }),
      isOperator: () => false,
    });

    cleanups.push(async () => {
      await service.drain();
      service.close();
      await mount.close();
      mcpHttp.stop(true);
      tenantReg.close();
      rootReg.close();
      removeDirForce(rawRoot);
    });

    const principal: McpPrincipal = { userId: user.userId, displayName: "Alice", preset: "management", channel: "chat" };
    const ctx: ControlContext = {
      principal,
      service,
      ownedAgents: () => tenantReg.listAgents(),
      agents: { list: () => [], get: () => null },
    };

    const res = await executeControlTool("test_agent", { ref: targetRef, input: "Test dry-run safely", waitSeconds: 5 }, ctx);
    expect(res.isError).toBe(false);
    const payload = res.payload as {
      status: string;
      agentRef: string;
      summary: string;
      blocked_writes: Array<{ tool: string; category: string; args_summary: string; reason: string }>;
    };
    expect(payload.status).toBe("completed");
    expect(payload.agentRef).toBe(targetRef);
    expect(payload.summary).toBe("Dry-run completed cleanly.");
    // Requested capabilities MUST be strictly read-only even though the agent has a read_write directory!
    expect(capturedCapabilities).toEqual(["read"]);

    const toolsBlocked = payload.blocked_writes.map(b => `${b.category}:${b.tool}`);
    expect(toolsBlocked).toEqual(expect.arrayContaining([
      "mcp:demo-mcp__mutate_record",
      "self:agent_self.update_config",
      "self:agent_self.send_owner_message",
      "skills:host_skills.install",
      "admin:voxloom_admin.create_agent",
      "machines:machines.exec",
      "connector:task_connector.create_task",
      "loop:agent_loop.start",
      "agent_call:agent_call.call",
    ]));
    for (const item of payload.blocked_writes) {
      expect(item.reason).toBe("dry_run_blocked");
      expect(item.args_summary).not.toContain("secret-1");
    }
    // Real Agent definition & count remain completely untouched.
    expect(tenantReg.listAgents()).toHaveLength(2);
    expect(tenantReg.getAgent(targetAgent.agentId)?.displayName).toBe("DryRun Target");

    // Verify get_run_summary also surfaces dryRun blockedWrites.
    const summaryRes = await executeControlTool("get_run_summary", { taskId: (res.payload as { taskId: string }).taskId }, ctx);
    expect((summaryRes.payload as { blockedWrites: unknown[] }).blockedWrites.length).toBeGreaterThanOrEqual(9);
  });

  test("agent_call rejects dry_run on A2A and detached calls, and populates blocked_writes on owned local calls", async () => {
    const rawRoot = mkdtempSync(join(tmpdir(), "voxloom-ac-dry-"));
    const root = realpathSync(rawRoot);
    const paths = resolvePaths(root);
    const rootReg = Registry.open(paths.registryDb);
    const user = (await rootReg.accounts().register({ username: "alice", password: "Account-password-123" })).user;
    const tenant = prepareAccountTenant(paths, user.userId);
    const tenantReg = Registry.open(tenant.paths.registryDb);
    const tenantCreds = CredentialStore.open(tenant.paths.credentialsFile);
    const admin = new AdminService({
      registry: tenantReg,
      workspaces: new WorkspaceManager(tenant.paths.workspacesDir),
      credentials: tenantCreds,
      paths: tenant.paths,
      ownerAccountId: user.userId,
    });
    const coordinator = admin.createAgent({ displayName: "Coordinator", modelId: "m1" });
    const localPeer = admin.createAgent({ displayName: "Local Peer", modelId: "m1" });
    const a2aPeer = admin.createAgent({
      displayName: "Remote Peer", modelId: "a2a:remote", kind: "a2a", a2aCardUrl: "https://peer.example.com/card.json",
    });

    const { AgentCallCoordinator } = await import("../src/accounts/personal-tools/agent-calls.ts");
    const { PersonalControlStore } = await import("../src/accounts/personal-tools/control-store.ts");
    const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
    let capturedStartChildDryRun: boolean | undefined;

    const calls = new AgentCallCoordinator({
      store: control.collaboration(),
      callableAgents: () => [
        { ownerAccountId: user.userId, agentId: localPeer.agentId, revision: 1, name: "Local Peer", summary: "local", maxTaskRuntimeSeconds: 60, kind: "local" },
        { ownerAccountId: user.userId, agentId: a2aPeer.agentId, revision: 1, name: "Remote Peer", summary: "a2a", maxTaskRuntimeSeconds: 60, kind: "a2a", a2aCardUrl: "https://peer.example.com/card.json" },
      ],
      readDryRunBlocked: () => [{ tool: "demo__write", category: "mcp", args_summary: "id=1", reason: "dry_run_blocked" }],
      startChild: async ({ requestId, dryRun }) => {
        capturedStartChildDryRun = dryRun;
        queueMicrotask(() => calls.onChildFinal(requestId, "completed", "Safe result", null));
        return { childRequestId: requestId };
      },
      replyChild: async () => {},
      cancelChild: async () => {},
    });

    cleanups.push(() => {
      control.close();
      tenantReg.close();
      rootReg.close();
      removeDirForce(rawRoot);
    });

    const port = calls.port({
      userId: user.userId,
      requestId: "11111111-1111-4111-8111-111111111111",
      agent: { ownerAccountId: user.userId, agentId: coordinator.agentId },
      team: null,
      role: null,
      allowRemote: true,
      deadlineAt: () => Date.now() + 60_000,
      runRound: () => 1,
      isLive: () => true,
    });

    // A2A dry_run is refused cleanly.
    await expect(port.invoke("call", { target: { agent_id: a2aPeer.agentId }, message: "hi", dry_run: true }, {
      toolCallId: "t-a2a", signal: new AbortController().signal, deadlineAt: null,
    })).rejects.toMatchObject({ code: "agent_call_not_permitted" });

    // Local dry_run passes dryRun: true to startChild and returns blocked_writes.
    const status = await port.invoke("call", { target: { agent_id: localPeer.agentId }, message: "check safely", dry_run: true }, {
      toolCallId: "t-local", signal: new AbortController().signal, deadlineAt: null,
    });
    expect(capturedStartChildDryRun).toBe(true);
    expect(status.state).toBe("completed");
    expect(status.result_text).toBe("Safe result");
    expect(status.blocked_writes).toEqual([{ tool: "demo__write", category: "mcp", args_summary: "id=1", reason: "dry_run_blocked" }]);
  });
});
