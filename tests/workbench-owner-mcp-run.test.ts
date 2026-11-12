// An owner's own Workbench task with an Agent that has a user-configured MCP server: the real ledger, coordinator, service and mount host;
// only the executor link (the run itself) and the upstream MCP server are doubles.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { ChannelTaskLedger } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { decideWorkbenchAdmission, resolveWorkbenchSender } from "../src/accounts/personal-tools/channel-admission.ts";
import { failureText } from "../src/accounts/personal-tools/channel-messages.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { createMcpMountHost, type McpMountHost } from "../src/mcp/mount-host.ts";
import { writeSettings } from "../src/config/settings.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) { try { await cleanup(); } catch { /* best effort */ } } });

async function scenario(options: { admissionReturnsLate?: boolean; publisher?: "real" | "refuses"; mountThrows?: Error } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wb-owner-mcp-"))), paths = resolvePaths(root);
  cleanups.push(() => removeBuiltinFixture(root));
  const registry = Registry.open(paths.registryDb), accounts = registry.accounts(); cleanups.push(() => registry.close());
  const owner = (await accounts.register({ username: "owner", password: "Password-123456" })).user;
  const tenant = prepareAccountTenant(paths, owner.userId), ownerRegistry = Registry.open(tenant.paths.registryDb); cleanups.push(() => ownerRegistry.close());
  const agent = ownerRegistry.createAgent({ displayName: "Notes helper", instructions: "Be brief.", modelId: "fixture.model", mcpServers: ["quotes"] });
  const upstream = startMockMcpServer(); cleanups.push(() => upstream.stop());
  writeSettings(tenant.paths, { mcpServers: [{ serverId: "quotes", label: "Quotes", url: upstream.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString() } as never] });
  CredentialStore.open(tenant.paths.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "fixture", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const credentials = CredentialStore.open(paths.credentialsFile), workspaces = new WorkspaceManager(paths.workspacesDir); cleanups.push(() => workspaces.close());
  const real = createMcpMountHost({ paths, credentials }); cleanups.push(() => real.close());
  const mcp: McpMountHost = options.mountThrows === undefined ? real : { ...real, prepare: async () => { throw options.mountThrows; } };
  const runs: Array<Record<string, any>> = [];
  const finish = Promise.withResolvers<{ status: string; resultText: string }>(); cleanups.push(() => finish.resolve({ status: "cancelled", resultText: "" }));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: id => accounts.getUser(id)?.enabled === true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, loadAgent: () => ownerRegistry.getAgent(agent.agentId), mcp,
      executor: { boundaryVerified: () => true, link: () => ({
        isLive: () => true, dispatchRun: async input => { runs.push(input); return { runRef: "run", runtimeRunId: "rt", taskId: "task" }; },
        resumeRun: async () => ({ runtimeRunId: "rt", taskId: "task" }), runStatus: async () => ({ status: "completed" }),
        cancelRun: async () => {}, awaitRun: () => finish.promise, releaseRun: () => {},
      }) } },
  });
  cleanups.push(async () => { await service.drain(); service.close(); });
  service.executorCallbacks();
  // Admission handing its task back late is what a loaded host looks like: the run is already underway when the channel records the task.
  const tasks = new Proxy(service, { get: (target, key) => {
    const value = (target as any)[key];
    if (key === "admitChannelTask" && options.admissionReturnsLate === true) return async (...args: any[]) => { const view = await value.apply(target, args); await Bun.sleep(150); return view; };
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const coordinator = new ChannelTaskCoordinator({ ledger, tasks, resolveSender: (sender, intake) => resolveWorkbenchSender(sender, intake, id => accounts.getUser(id)?.enabled === true),
    admission: ({ userId, intake }) => decideWorkbenchAdmission({ userId, intake, userEnabled: true }),
    loadAgent: () => ownerRegistry.getAgent(agent.agentId), policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }) });
  service.setChannelPublisher(options.publisher === "refuses" ? { protectKnowledge: () => { throw new Error("db path /secret/place token=abc123"); } } as never : coordinator);
  ledger.submitIntake({ provider: "workbench", hostAccountId: owner.userId, connectionId: "wb-connection", installationId: "wb-inst", conversationId: `agent:${agent.agentId}`, conversationKind: "direct",
    messageId: "m1", sender: { clientId: "wb-connection", corpId: owner.userId, subjectKind: "account", subjectId: owner.userId, displayName: "Owner" },
    agentOwnerId: owner.userId, agentId: agent.agentId, agentRevision: agent.revision, text: "look it up" });
  const settled = async () => {
    for (let n = 0; n < 400; n += 1) {
      await coordinator.tick();
      const row = ledger.listIntake({ limit: 1 })[0]!;
      if (row.requestId !== null) {
        const view = await service.task(owner.userId, row.requestId);
        if (runs.length > 0 || view.status === "failed") return { requestId: row.requestId, view };
      }
      await Bun.sleep(10);
    }
    throw new Error("the task neither ran nor failed");
  };
  const trace = async (requestId: string, finished = false) => {
    for (let n = 0; ; n += 1) {
      const steps = (await service.trace(owner.userId, requestId, { after: 0, limit: 200 })).steps;
      if (!finished || steps.some(step => step.kind === "task.finished") || n > 200) return steps;
      await Bun.sleep(10);
    }
  };
  return { runs, settled, trace };
}

test("the owner's own Workbench task with a configured MCP server is mounted and dispatched", async () => {
  const f = await scenario();
  const { requestId, view } = await f.settled();
  expect(view.status).not.toBe("failed");
  expect(f.runs).toHaveLength(1);
  expect((await f.trace(requestId)).some(step => step.kind === "mcp.attached")).toBe(true);
}, 30_000);

test("the run waits for the channel to record its task before writing the visibility fence, even when admission hands the task back late", async () => {
  const f = await scenario({ admissionReturnsLate: true });
  const { requestId, view } = await f.settled();
  expect((await f.trace(requestId)).filter(step => step.level === "error").map(step => step.kind)).toEqual([]);
  expect(view.status).not.toBe("failed");
  expect(f.runs).toHaveLength(1);
}, 30_000);

test("a failed visibility fence says so in the trace and to the owner, without the error's text", async () => {
  const f = await scenario({ publisher: "refuses" });
  const { requestId, view } = await f.settled();
  expect(view.status).toBe("failed");
  const steps = await f.trace(requestId, true);
  const failed = steps.find(step => step.kind === "mcp.mount_failed");
  expect(failed?.detail).toEqual({ reason: "personal_mcp_visibility_unavailable", error: "Error" });
  expect(JSON.stringify(steps)).not.toContain("abc123");
  expect(JSON.stringify(steps)).not.toContain("/secret/place");
  expect(steps.find(step => step.kind === "task.finished")?.detail).toMatchObject({ reason: "personal_mcp_visibility_unavailable" });
  expect(failureText("personal_mcp_visibility_unavailable", "abcd1234")).toContain("personal_mcp_visibility_unavailable");
  expect(f.runs).toEqual([]);
}, 30_000);

test("a mount that fails names the stage and the error class only, never the message", async () => {
  const error = Object.assign(new TypeError("could not reach https://user:hunter2@mcp.internal/rpc?token=abc123"), { code: "ECONNREFUSED" });
  const f = await scenario({ mountThrows: error });
  const { requestId, view } = await f.settled();
  expect(view.status).toBe("failed");
  const steps = await f.trace(requestId, true);
  expect(steps.find(step => step.kind === "mcp.mount_failed")?.detail).toEqual({ reason: "personal_mcp_mount_failed", error: "TypeError", code: "ECONNREFUSED" });
  expect(JSON.stringify(steps)).not.toContain("hunter2");
  expect(JSON.stringify(steps)).not.toContain("abc123");
  expect(steps.find(step => step.kind === "task.finished")?.detail).toMatchObject({ reason: "personal_mcp_mount_failed" });
  expect(failureText("personal_mcp_mount_failed", "abcd1234")).toContain("personal_mcp_mount_failed");
}, 30_000);
