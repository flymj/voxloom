import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { WorkbenchAdapter } from "../src/channels/workbench/adapter.ts";
import { ensureWorkbenchConnection } from "../src/channels/workbench/ensure.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolveWorkbenchGroupSource, resolveWorkbenchShareChoices } from "../src/channels/workbench/group-sharing.ts";
import { writeSettings } from "../src/config/settings.ts";
import { startMockMcpServer } from "./fixtures/mcp-server.ts";
import { createChannelDeliverySend, PrivateTaskDeliveryPump } from "../src/dispatch/private-task-delivery.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { WorkbenchRooms } from "../src/channels/workbench/rooms.ts";
import { AgentCatalog } from "../src/accounts/agent-catalog.ts";

/** `lend`: the owner's share also lends the Agent's own knowledge base and the read tools of its own MCP server. */
async function scenario(lend: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wb-group-e2e-"))), paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb), accounts = registry.accounts();
  const register = async (username: string) => (await accounts.register({ username, password: "Password-123456" })).user;
  const owner = await register("owner"), member = await register("member"), other = await register("other");
  const tenant = prepareAccountTenant(paths, owner.userId), ownerRegistry = Registry.open(tenant.paths.registryDb);
  const agent = ownerRegistry.createAgent({ displayName: "Release helper", instructions: "Keep the release identity.", modelId: "fixture.model",
    ...(lend ? { knowloomKbs: ["u:src/handbook"], mcpServers: ["quotes"] } : {}) });
  const upstream = lend ? startMockMcpServer() : null;
  if (upstream !== null) {
    writeSettings(tenant.paths, { mcpServers: [{ serverId: "quotes", label: "Quotes", url: upstream.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, timeoutMs: 5000, createdAt: new Date().toISOString() } as never] });
    CredentialStore.open(tenant.paths.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: upstream.accessToken });
  }
  const group = accounts.createGroup({ name: "Engineering" });
  accounts.setGroupMembers(group.groupId, [owner.userId, member.userId, other.userId]);
  accounts.setWorkbenchAgentShare(owner.userId, agent.agentId, [group.groupId], []);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "fixture", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const ledger = ChannelTaskLedger.open(root), credentials = CredentialStore.open(paths.credentialsFile), workspaces = new WorkspaceManager(paths.workspacesDir);
  const rooms = new WorkbenchRooms({ registry, catalog: new AgentCatalog(paths, accounts), ledger: () => ledger,
    shareInGroup: (groupId, ref) => accounts.workbenchShareInGroup(groupId, ref) });
  const resolveSource = (intake: Parameters<typeof resolveWorkbenchGroupSource>[1]) => intake.conversationId.startsWith("roomtask:") ? rooms.resolveSource(intake) : resolveWorkbenchGroupSource(accounts, intake);
  const connection = ensureWorkbenchConnection(registry, credentials);
  const leaf = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ connectionId: "leaf", agents: [], teams: [] }) });
  const workers = { ensure: async () => ({ origin: `http://127.0.0.1:${leaf.port}`, token: "leaf" }), reconcile: async () => {}, close: async () => {} };
  const adapter = new WorkbenchAdapter({ paths, registry, credentials, workspaces, accountWorkers: workers, chatWorkers: workers,
    privateTaskLedger: () => ledger, listen: { hostname: "127.0.0.1", port: 0 }, acceptInbound: async () => { throw new Error("Shared calls must use the task ledger"); } });
  const finish = Promise.withResolvers<{ status: string; resultText: string }>();
  const runs: Array<Record<string, any>> = [];
  const lentKnowledge: Array<Record<string, any>> = [], lentMcp: Array<Record<string, any>> = [];
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: id => accounts.getUser(id)?.enabled === true,
    workbenchShareChoices: (request, delegation) => resolveWorkbenchShareChoices({ accounts, rooms }, request, delegation),
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    execution: { paths, loadAgent: () => ownerRegistry.getAgent(agent.agentId),
      // The knowledge and MCP hosts are recording doubles; the access the real preparer would make is reported to the real coordinator.
      knowledge: async input => { lentKnowledge.push(input); await input.beforeAccess?.({ kbIds: [...input.requestedKbIds] } as never); return { grant: { kbIds: [...input.requestedKbIds] }, close: async () => {} } as never; },
      mcp: { prepare: async (input: Record<string, any>) => { lentMcp.push(input); return null; }, list: () => [], tools: async () => ({ ok: false, reason: "failed" }), close: async () => {} } as never,
      executor: { boundaryVerified: () => true, link: () => ({
      isLive: () => true, dispatchRun: async input => { runs.push(input); return { runRef: "shared-run", runtimeRunId: "rt-shared", taskId: "task-shared" }; },
      resumeRun: async () => ({ runtimeRunId: "rt-shared", taskId: "task-shared" }), runStatus: async () => ({ status: "completed" }),
      cancelRun: async () => {}, awaitRun: () => finish.promise, releaseRun: () => {},
    }) } },
  });
  service.executorCallbacks();
  const coordinator: ChannelTaskCoordinator = new ChannelTaskCoordinator({ ledger, tasks: service, resolveSender: () => null,
    resolveCapabilitySource: resolveSource,
    workbenchRoomInput: intake => rooms.inputFor(intake),
    admission: ({ intake }) => "refused" in resolveSource(intake) ? { allowed: false, reason: "share_unavailable" } : { allowed: true },
    loadAgent: () => ownerRegistry.getAgent(agent.agentId), policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
  });
  service.setChannelPublisher(coordinator);
  const pump = new PrivateTaskDeliveryPump({ ledger, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID,
    send: createChannelDeliverySend({} as never, undefined, adapter.privateTaskSink()!, id => registry.getConnection(id)) });
  const until = async (check: () => boolean | Promise<boolean>) => { for (let n = 0; n < 500; n++) { if (await check()) return; await Bun.sleep(10); } throw new Error("Shared task did not settle"); };
  try {
    await adapter.connect(connection);
    const origin = new URL(adapter.openUrl()!).origin;
    const login = async (username: string, userId: string) => {
      const response = await fetch(`${origin}/api/auth/v1/login`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ username, password: "Password-123456" }) });
      expect(response.status).toBe(200);
      return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, "x-voxloom-account-id": userId };
    };
    const memberHeaders = await login("member", member.userId), otherHeaders = await login("other", other.userId);
    const ownerHeaders = await login("owner", owner.userId);
    const call = (path: string, headers = memberHeaders, body?: unknown) => fetch(`${origin}/api/workbench/v1${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...headers, origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const session = await (await call("/session")).json() as { agents: Array<{ agentId: string; displayName: string; shared: boolean }> };
    expect(session.agents).toHaveLength(1);
    expect(session.agents[0]).toMatchObject({ displayName: agent.displayName, shared: true });
    expect((await call(`/shares/${agent.agentId}`, memberHeaders)).status).toBe(404);
    const config = await call(`/shares/${agent.agentId}`, ownerHeaders);
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({ groupIds: [group.groupId], pluginIds: [], groups: [{ groupId: group.groupId, name: group.name }] });
    const save = await fetch(`${origin}/api/workbench/v1/shares/${agent.agentId}`, { method: "PUT", headers: { ...ownerHeaders, origin, "content-type": "application/json" }, body: JSON.stringify({ groupIds: [group.groupId], pluginIds: [], ...(lend ? { knowledge: true, readTools: true } : {}) }) });
    expect(save.status).toBe(200);
    expect(accounts.workbenchShareFor(member.userId, { ownerAccountId: owner.userId, agentId: agent.agentId })).toMatchObject({ knowledge: lend, readTools: lend });
    const opened = await call("/threads", memberHeaders, { agentId: session.agents[0]!.agentId });
    expect(opened.status).toBe(200);
    const { conversationId } = await opened.json() as { conversationId: string };
    const route = `/conversations/${encodeURIComponent(conversationId)}/messages`;
    expect((await call(route, memberHeaders, { text: "check release" })).status).toBe(202);
    await until(async () => { await coordinator.tick(); return runs.length === 1; });
    const intake = ledger.listIntake({ limit: 10 })[0]!;
    expect(intake.userId).toBe(owner.userId);
    expect(runs[0]!.input.agentId).toBe(agent.agentId);
    // The share decides what travels: both choices off, the run has neither; on, it has the Agent's own, under the owner's account.
    expect(runs[0]!.input.knowloomKbs ?? []).toEqual(lend ? ["u:src/handbook"] : []);
    expect(lentKnowledge.map(input => [input.userId, input.requestedKbIds])).toEqual(lend ? [[owner.userId, ["u:src/handbook"]]] : []);
    expect(lentMcp.map(input => [input.ownerAccountId, input.serverIds, input.readCeiling])).toEqual(lend ? [[owner.userId, ["quotes"], true]] : []);
    finish.resolve({ status: "completed", resultText: "Release checked by the shared Agent." });
    await until(async () => {
      await coordinator.tick(); await pump.tick();
      const body = await (await call(route)).json() as { messages: Array<{ text: string }> };
      return body.messages.some(row => row.text.includes("Release checked"));
    });
    const history = await (await call(route)).json() as { messages: Array<{ direction: string; text: string }> };
    expect(history.messages.some(row => row.direction === "inbound" && row.text === "check release")).toBe(true);
    expect(ledger.listDeliveries({ intakeId: intake.intakeId }).every(row => row.audience !== "public")).toBe(true);
    expect((await call(route, otherHeaders)).status).toBe(404);
    const otherThread = await (await call("/threads", otherHeaders, { agentId: session.agents[0]!.agentId })).json() as { conversationId: string; messages: unknown[] };
    expect(otherThread.conversationId).not.toBe(conversationId);
    expect(otherThread.messages).toEqual([]);
    const discussionResponse = await call("/rooms", memberHeaders, { title: "发布讨论", groupId: group.groupId, memberIds: [other.userId], agentRefs: [{ ownerAccountId: owner.userId, agentId: agent.agentId }] });
    expect(discussionResponse.status).toBe(201);
    const discussion = await discussionResponse.json() as { room: { agentId: string; conversationId: string; roomId: string; members: Array<{ kind: string; handle: string }> } };
    const roomRoute = `/conversations/${encodeURIComponent(discussion.room.conversationId)}/messages`;
    expect((await call(roomRoute, ownerHeaders)).status).toBe(404);
    expect((await call(roomRoute, memberHeaders, { text: "先一起讨论发布计划" })).status).toBe(202);
    expect(ledger.listIntake({ limit: 10 })).toHaveLength(1);
    const roomAgent = discussion.room.members.find(value => value.kind === "agent")!;
    expect((await call(roomRoute, otherHeaders, { text: `@${roomAgent.handle} 检查当前发布状态` })).status).toBe(202);
    await until(async () => { await coordinator.tick(); await pump.tick(); return runs.length === 2; });
    const roomIntake = ledger.listIntake({ limit: 10 }).find(row => row.conversationId.startsWith("roomtask:"))!;
    expect(roomIntake.userId).toBe(owner.userId);
    expect(roomIntake.sender.subjectId).toBe(other.userId);
    expect(runs[1]!.input.instructions.join("\n")).toContain("本讨论群");
    expect(runs[1]!.input.knowloomKbs ?? []).toEqual(lend ? ["u:src/handbook"] : []);
    expect(lentKnowledge).toHaveLength(lend ? 2 : 0);
    expect(lentMcp.map(input => [input.ownerAccountId, input.readCeiling])).toEqual(lend ? [[owner.userId, true], [owner.userId, true]] : []);
    await until(async () => { await coordinator.tick(); await pump.tick(); const view = await (await call(roomRoute, memberHeaders)).json() as { messages: Array<{ text: string }> }; return view.messages.some(row => row.text.includes("Release checked")); });
    const sharedHistory = await (await call(roomRoute, otherHeaders)).json() as { messages: Array<{ text: string }> };
    expect(sharedHistory.messages.some(row => row.text === "先一起讨论发布计划")).toBe(true);
    const privateHistory = await (await call(route)).json() as { messages: Array<{ text: string }> };
    expect(privateHistory.messages.some(row => row.text.includes("先一起讨论"))).toBe(false);
    expect((await call(route, { ...memberHeaders, "x-voxloom-account-id": other.userId })).status).toBe(409);
    const csrf = await fetch(`${origin}/api/workbench/v1${route}`, { method: "POST", headers: { ...memberHeaders, origin: "http://wrong.invalid", "content-type": "application/json" }, body: JSON.stringify({ text: "forged" }) });
    expect(csrf.status).toBe(403);
    accounts.setGroupMembers(group.groupId, [owner.userId, other.userId]);
    expect((await call(route)).status).toBe(404);
    expect((await (await call("/session")).json() as { agents: unknown[] }).agents).toEqual([]);
    expect((await call(roomRoute)).status).toBe(404);
  } finally {
    finish.resolve({ status: "cancelled", resultText: "" });
    await service.drain(); service.close(); await adapter.disconnect(connection.connectionId); leaf.stop(true);
    ledger.close(); workspaces.close(); ownerRegistry.close(); registry.close(); upstream?.stop(); removeBuiltinFixture(root);
  }
}

test("signed-in Group members call an owner Agent through Workbench and receive isolated results", () => scenario(false), 20_000);
test("with the owner's share lending knowledge and read tools, a 1:1 shared run and a room run get the Agent's own, under the owner's account, and still deliver to the requester and the room", () => scenario(true), 20_000);
