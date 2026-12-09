// R6-2 world: a DingTalk group whose operator shared an MCP server, a registered member and an open member, and the REAL chain
// Dispatcher -> ledger -> ChannelTaskCoordinator -> PersonalToolsService -> McpMountHost + mount proxy -> mock upstream.
// The executor link is a recording stub: the test plays the model by driving the grant the service handed to it.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelTaskCoordinator } from "../../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender } from "../../src/accounts/personal-tools/channel-ledger.ts";
import { createPersonalSharedMcp } from "../../src/accounts/personal-tools/shared-mcp-layer.ts";
import { PersonalToolsService, type PersonalExecutorLink } from "../../src/accounts/personal-tools/service.ts";
import { prepareAccountTenant } from "../../src/accounts/tenant-layout.ts";
import { normalizeDingTalkCallback } from "../../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../../src/config/paths.ts";
import { writeProvisionsRoot } from "../../src/config/provisions.ts";
import { writeSettings, type McpServerConfig } from "../../src/config/settings.ts";
import { Dispatcher } from "../../src/dispatch/dispatcher.ts";
import { createLedgerIntakePort } from "../../src/dispatch/private-task-intake.ts";
import { createSharedMcpConfirmationRouter } from "../../src/dispatch/shared-mcp-confirm.ts";
import type { InstallationSharedMcpServer } from "../../src/domain.ts";
import { createMcpAuditSink } from "../../src/mcp/audit-sink.ts";
import { createMcpMountHost } from "../../src/mcp/mount-host.ts";
import type { McpAuditLine } from "../../src/mcp/mount-server.ts";
import { sharedMcpFingerprint } from "../../src/mcp/shared-mcp.ts";
import { PersonalTraceStore } from "../../src/trace/trace-store.ts";
import { CredentialStore } from "../../src/secrets/credential-store.ts";
import { startMockMcpServer, type MockMcpServer } from "../fixtures/mcp-server.ts";
import { makeDispatchFixture } from "./dispatch-fixture.ts";

export const MEMBER_ACCOUNT = "44444444-4444-4444-8444-444444444444";
export const SHARE_SOURCE = "55555555-5555-4555-8555-555555555555";
export type Level = "read" | "write" | "high";
export const REGISTERED_STAFF = "staff-1";
export const OPEN_STAFF = "staff-9";

export interface GroupSelfRunOptions {
  /** Confirmed level per tool of the shared `quotes` server. Default: get_quote read, submit_order write, purge_all high. */
  confirmed?: Record<string, Level>;
  /** Share source account (its tenant serves the server); null = the host's own scope. */
  source?: string | null;
  /** The member's own MCP servers (their tenant): `quotes` pointing at the same upstream, as `own-quotes` or `quotes`. */
  ownServer?: { serverId: string } | undefined;
  /** Staff ids the host vouches for (registered). */
  registered?: string[];
}

export async function groupSelfRunWorld(cleanups: Array<() => void | Promise<void>>, options: GroupSelfRunOptions = {}) {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "group-self-run-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const mock = startMockMcpServer({ extraTools: [{ name: "purge_all", description: "Purge everything", annotations: { destructiveHint: true } }] });
  cleanups.push(() => mock.stop());
  const server = (serverId: string): McpServerConfig => ({
    serverId, label: "Quotes", url: mock.url, transport: "streamable-http", auth: { kind: "bearer" }, readOnly: false, trusted: false, timeoutMs: 5000, createdAt: new Date().toISOString(),
  });
  const source = options.source === undefined ? null : options.source;
  // The shared server lives in the share source's scope (a tenant), or the host's own scope when there is no source.
  const sourcePaths = source === null ? paths : prepareAccountTenant(paths, source).paths;
  writeSettings(sourcePaths, { mcpServers: [server("quotes")] });
  CredentialStore.open(sourcePaths.credentialsFile).putMcpCredential("quotes", { kind: "bearer", accessToken: mock.accessToken });
  const memberPaths = prepareAccountTenant(paths, MEMBER_ACCOUNT).paths;
  if (options.ownServer !== undefined) {
    writeSettings(memberPaths, { mcpServers: [server(options.ownServer.serverId)] });
    CredentialStore.open(memberPaths.credentialsFile).putMcpCredential(options.ownServer.serverId, { kind: "bearer", accessToken: mock.accessToken });
  }

  // ---- installation: a group sharing `quotes` with the confirmed levels
  const confirmed: Record<string, Level> = options.confirmed ?? { get_quote: "read", submit_order: "write", purge_all: "high" };
  const bound = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  // The personal run resolves the Agent's model from the shared catalog; the fixture's default id is not in it.
  const agentNow = f.registry.getAgent(bound.agentId)!;
  f.registry.updateAgent(agentNow.agentId, agentNow.revision, { modelId: "fixture.model" });
  const sharing = f.registry.setInstallationGroupSharing(bound.installationId, { mode: "mcp", sourceAccountId: source, pluginIds: [] }, bound.revision, "operator");
  const entry: InstallationSharedMcpServer = {
    serverId: "quotes", tools: Object.entries(confirmed).map(([name, access]) => ({ name, access })).sort((a, b) => a.name < b.name ? -1 : 1),
    fingerprint: sharedMcpFingerprint(server("quotes")), confirmedAt: 1,
  };
  const installation = f.registry.setInstallationSharedMcp(sharing.installationId, [entry], sharing.revision);

  // ---- the personal side: service with a real mount host, the shared layer port, and a recording executor link
  const mountAudit: McpAuditLine[] = [];
  const sink = createMcpAuditSink(f.registry, { stdout: false });
  const credentials = CredentialStore.open(paths.credentialsFile);
  const personalHost = createMcpMountHost({ paths, credentials, audit: line => { mountAudit.push(line); sink(line); } });
  cleanups.push(() => personalHost.close());
  const registered = new Set(options.registered ?? [REGISTERED_STAFF]);
  const dispatches: Array<Parameters<PersonalExecutorLink["dispatchRun"]>[0]> = [];
  const state = { await: Promise.withResolvers<{ status: string; resultText?: string }>() };
  const link: PersonalExecutorLink = {
    isLive: () => true,
    dispatchRun: async (args) => {
      dispatches.push(args);
      void args.personal?.bind({ runtimeRunId: `rt-${dispatches.length}`, executionRunId: `task-${dispatches.length}` });
      return { runRef: `ref-${dispatches.length}`, runtimeRunId: `rt-${dispatches.length}`, taskId: `task-${dispatches.length}` };
    },
    resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
    runStatus: async () => ({ status: "completed" }),
    cancelRun: async () => {},
    awaitRun: () => state.await.promise,
    releaseRun: () => {},
  };
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: id => id === MEMBER_ACCOUNT,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths, loadAgent: (_p, ref) => f.registry.getAgent(ref.agentId),
      executor: { link: () => link, boundaryVerified: () => true },
      mcp: personalHost,
    },
    sharedMcp: createPersonalSharedMcp({
      paths, host: personalHost,
      installation: (hostAccountId, installationId) => hostAccountId === PLATFORM_OWNER_ACCOUNT_ID ? f.registry.getInstallation(installationId) : null,
      hourly: {
        count: (installationId, sinceMs, level) => f.registry.countSharedMcpWrites(installationId, { outcome: "approved", since: sinceMs, level }),
        record: (installationId, detail) => f.registry.recordSharedMcpWrite(installationId, detail),
      },
      accountLabel: () => "小王",
    }),
  });
  cleanups.push(() => service.close());
  service.executorCallbacks();
  const protectedRequests: string[] = [];
  service.setChannelPublisher({ protectKnowledge: (_user: string, requestId: string) => { protectedRequests.push(requestId); } } as never);

  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const memberOf = (sender: ChannelSender) => registered.has(sender.subjectId) ? { userId: MEMBER_ACCOUNT } : null;
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "t",
    loadAgent: ref => f.registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] as never }),
    resolveSender: memberOf,
    admission: () => ({ allowed: true }),
  });

  // ---- the group side: the dispatcher routes by who the sender is
  const confirmations = createSharedMcpConfirmationRouter({
    send: prompt => dispatcher.sendSharedMcpPrompt(prompt),
    audit: (id, detail) => { f.registry.recordSharedMcpWrite(id, detail); },
    countApprovedSince: (id, since, level) => f.registry.countSharedMcpWrites(id, { outcome: "approved", since, level }),
  });
  const groupHost = createMcpMountHost({ paths, credentials, confirmation: confirmations.port, audit: line => { mountAudit.push(line); sink(line); } });
  cleanups.push(() => groupHost.close());
  const traces = new PersonalTraceStore(root);
  const dispatcher: Dispatcher = new Dispatcher({
    ...f.dependencies, paths, trace: traces,
    sharedMcp: { host: groupHost, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmations, hostLabel: "平台" },
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: createLedgerIntakePort(ledger, input => registered.has(input.sender.subjectId)
      ? { bound: true, personalExecution: true, selfRoute: "sender_registered" } : { bound: false, personalExecution: false, selfRoute: "sender_open" }) },
  });
  const connection = f.registry.getConnection("c1")!;
  const event = (msgId: string, text: string, staffId = REGISTERED_STAFF) => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: staffId, senderId: `open-${staffId}`,
    senderCorpId: "corp-1", senderNick: staffId === REGISTERED_STAFF ? "小王" : "路人", msgtype: "text", text: { content: text }, isInAtList: true,
  }), 1, connection).event;
  const until = async (check: () => boolean, label = "condition") => { for (let i = 0; i < 500 && !check(); i += 1) { await coordinator.tick().catch(() => {}); await Bun.sleep(10); } if (!check()) throw new Error(`timeout: ${label}`); };
  /** One group message through the dispatcher and the coordinator until the personal run is dispatched (or the intake settles). */
  const send = async (msgId: string, text: string, staffId = REGISTERED_STAFF) => {
    const before = dispatches.length;
    const accepted = f.registry.acceptEvent(event(msgId, text, staffId));
    await dispatcher.tick();
    return { inboxId: accepted.inboxId, before };
  };
  const rpc = async (grant: { url: string; token: string }, method: string, params?: unknown) => {
    const response = await fetch(grant.url, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await response.json() as { result?: any }).result;
  };
  const call = async (grant: { url: string; token: string }, name: string) => {
    const result = await rpc(grant, "tools/call", { name, arguments: { symbol: "AAPL" } });
    return { isError: result?.isError === true, text: String(result?.content?.[0]?.text ?? "") };
  };
  const upstream = (tool: string) => mock.calls.filter(item => item.tool === tool).length;
  return {
    f, root, paths, mock, installation, service, ledger, coordinator, dispatcher, dispatches, mountAudit, protectedRequests, registered, state,
    event, send, until, rpc, call, upstream, confirmations, source, traces,
    /** Steps of the group-run trace of one inbound message (installation layout). */
    groupTrace: (inboxId: string) => traces.readFrom({ ownerKind: "installation", ownerId: installation.installationId, fileId: inboxId }).steps,
    finish: () => { state.await.resolve({ status: "completed", resultText: "RESULT" }); state.await = Promise.withResolvers(); },
  };
}
export type GroupSelfRunWorld = Awaited<ReturnType<typeof groupSelfRunWorld>>;
export type { MockMcpServer };
