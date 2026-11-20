import { CredentialStore } from "../src/secrets/credential-store.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { resolvePaths, type VoxLoomPaths } from "../src/config/paths.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { writeSettings, type McpServerConfig } from "../src/config/settings.ts";
import type { InstallationSharedMcpServer } from "../src/domain.ts";
import type { McpMountHost } from "../src/mcp/mount-host.ts";
import type { McpGrantRestriction } from "../src/mcp/mount-server.ts";
import { sharedMcpFingerprint } from "../src/mcp/shared-mcp.ts";
import { createSharedMcpConfirmationRouter } from "../src/dispatch/shared-mcp-confirm.ts";
import { staleSharedServerIds, validSharedEntries } from "../src/dispatch/shared-mcp-run.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const server = (patch: Partial<import("../src/config/settings.ts").McpHttpServerConfig> = {}) => ({
  serverId: "crm", label: "CRM", url: "https://crm.example.test/mcp", transport: "streamable-http" as const,
  auth: { kind: "none" as const }, readOnly: true, createdAt: new Date().toISOString(), ...patch,
});
const SOURCE = "11111111-1111-4111-8111-111111111111";
const GRANT = { url: "http://127.0.0.1:4242/mcp", token: "T".repeat(43), servers: [{ serverId: "crm", label: "CRM", readOnly: true, tools: [{ name: "lookup", tier: "read" as const }] }] };

function setup(options: { noPrivateIntake?: boolean; privateQuestion?: boolean; readOnly?: boolean; writeTool?: boolean; inheritWeb?: boolean; kind?: "group" | "direct"; shared?: boolean; mentioned?: boolean; web?: boolean; staleFingerprint?: boolean; prepareThrows?: boolean; bound?: boolean; mode?: "none" | "mcp" | "mcp_shared_only" | "account"; source?: string | null; localAccountId?: string; sourceConfig?: ReturnType<typeof server>; onStale?: (installation: unknown, serverIds: string[]) => void } = {}) {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-shared-mcp-")));
  roots.push(root);
  const paths: VoxLoomPaths = resolvePaths(root);
  writeSettings(paths, { mcpServers: [server()] });
  const kind = options.kind ?? "group";
  const boundInitial = f.bind("conv", "Assistant", "Answer", { conversationKind: kind });
  // QA-lane S2: 「仅问答」 is the installation's task mode (the R13 Agent flag is deprecated).
  const initial = options.readOnly === true ? f.registry.setInstallationTaskMode(boundInitial.installationId, "answer_only", boundInitial.revision) : boundInitial;
  const bound = options.inheritWeb === true ? initial : f.registry.setInstallationWebAccess(initial.installationId, options.web ? "on" : "off", initial.revision);
  const config = options.sourceConfig ?? server();
  if (options.source && options.localAccountId === undefined) writeSettings(prepareAccountTenant(paths, options.source).paths, { mcpServers: [config] });
  const entry: InstallationSharedMcpServer = { serverId: "crm", tools: [{ name: "lookup", access: "read" }, ...(options.writeTool === true ? [{ name: "create", access: "write" as const }] : [])], fingerprint: options.staleFingerprint ? "stale" : sharedMcpFingerprint({ ...config, auth: config.auth }), confirmedAt: 1 };
  const sharing = options.shared === false ? bound : f.registry.setInstallationGroupSharing(bound.installationId, { mode: options.mode ?? "mcp", sourceAccountId: options.source ?? null, pluginIds: options.mode === "account" ? ["a1"] : [] }, bound.revision, "operator");
  const installation = options.shared === false ? bound : options.mode === "none" ? sharing : f.registry.setInstallationSharedMcp(sharing.installationId, [entry], sharing.revision);
  const connection = f.registry.getConnection("c1")!;
  const event = normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: kind === "direct" ? "1" : "2", conversationId: "conv", msgId: "msg-1", senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "查一下客户" }, isInAtList: options.mentioned !== false,
  }), 1, connection).event;
  const prepares: Array<{ runRef: string; serverIds: readonly string[]; ownerAccountId: string; restrict?: McpGrantRestriction | undefined; confirmation?: unknown }> = [];
  let closes = 0;
  const host = {
    list: () => [{ serverId: "crm", label: "CRM", readOnly: true, credentialConfigured: true }],
    tools: async () => ({ ok: false as const, reason: "failed" as const }),
    prepare: async (input: (typeof prepares)[number]) => {
      prepares.push(input);
      if (options.prepareThrows) throw new Error("upstream down");
      return { grant: GRANT, close: async () => { closes++; } };
    },
    close: async () => {},
  } as unknown as McpMountHost;
  const intents: SubmitIntakeInput[] = [];
  let inspected = 0;
  const confirmations = createSharedMcpConfirmationRouter({ send: prompt => dispatcher.sendSharedMcpPrompt(prompt), audit: () => {}, countApprovedSince: () => 0 });
  const traces = new PersonalTraceStore(root);
  const dispatcher: Dispatcher = new Dispatcher({
    ...f.dependencies, paths, trace: traces, sharedMcp: { host, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, confirmations, ...(options.onStale === undefined ? {} : { onFingerprintStale: options.onStale as never }), ...(options.localAccountId === undefined ? {} : { localAccountId: options.localAccountId }), hostLabelFor: id => (id === SOURCE ? "小王" : null) },
    ...(options.noPrivateIntake ? {} : { privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: {
      hasPrivateQuestion: () => options.privateQuestion === true,
      inspectSender: () => { inspected++; return ({ bound: options.bound === true, services: [] }) as never; },
      async submit(input) { intents.push(input); return { created: true, intakeId: "intake-1" }; },
    } } }),
  });
  const traceOf = (inboxId: string) => traces.readFrom({ ownerKind: "installation", ownerId: installation.installationId, fileId: inboxId }).steps;
  return { f, paths, installation, event, prepares, inspected: () => inspected, closes: () => closes, dispatcher, intents, traceOf, traces };
}

test("an open sender's group request mounts the shared grant under the share's confirmed levels, with configured web access", async () => {
  const h = setup({ bound: false, web: true });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  const prepare = h.prepares[0]!;
  expect(prepare).toMatchObject({ ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID, serverIds: ["crm"] });
  expect(prepare.runRef).toBe(h.f.runtime.calls[0]!.correlationId);
  expect(prepare.confirmation).toBeUndefined();
  expect(prepare.restrict).toMatchObject({ maxWriteCalls: 4, maxHighCalls: 2, maxCalls: 16, maxResultChars: 32_768, context: { installationId: h.installation.installationId, senderId: h.event.senderId } });
  expect(prepare.restrict).not.toHaveProperty("readOnly");
  expect([...prepare.restrict!.tools.get("crm")!]).toEqual([["lookup", "read"]]);
  const run = h.f.runtime.calls[0]!;
  expect(run.externalMcp).toEqual(GRANT);
  // The shared_read run is bound to the requester frozen at submit (session-merge precondition).
  expect(run.askerSubjectId).toBe(h.event.senderId);
  expect(run.webAccessEnabled).toBe(true);
  expect(run.requestedCapabilities).toEqual(["read"]);
  expect(run.instructions.join("\n")).toContain("本群共享工具");
  expect(run.instructions.join("\n")).toContain("只读：crm__lookup");
  expect(run.instructions.join("\n")).toContain("crm__lookup");
  expect(h.closes()).toBe(1);
});

test("web access stays as configured when no shared grant is mounted", async () => {
  const h = setup({ shared: false });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls[0]).not.toHaveProperty("externalMcp");
  expect(h.f.runtime.calls[0]!.webAccessEnabled).toBe(h.installation.webAccess === "on");
});

test("the lease is closed when the run fails", async () => {
  const h = setup();
  h.f.runtime.runStatus = "failed";
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  expect(h.closes()).toBe(1);
});

test("the lease is closed when the runtime throws", async () => {
  const h = setup();
  h.f.runtime.beforeRun = () => { throw new Error("runtime crashed"); };
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  expect(h.closes()).toBe(1);
});

test("no shared grant is prepared for a direct chat", async () => {
  const h = setup({ kind: "direct" });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls.every(call => call.externalMcp === undefined)).toBe(true);
});

test("no shared grant is prepared for an unmentioned group message", async () => {
  const h = setup({ mentioned: false });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls).toEqual([]);
});

test("an unmentioned message in an adaptive group still gets no shared grant", async () => {
  const h = setup({ mentioned: false });
  h.f.registry.setInstallationReplyMode(h.installation.installationId, "adaptive", h.installation.revision);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls.every(call => call.externalMcp === undefined)).toBe(true);
});

test("no shared grant is prepared for a paused installation", async () => {
  const h = setup();
  h.f.registry.pauseInstallation(h.installation.installationId, h.installation.revision);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls.every(call => call.externalMcp === undefined)).toBe(true);
});

test("a registered sender runs as themselves: the group's shared grant is not mounted by the dispatcher (the task mounts its own layer)", async () => {
  const h = setup({ bound: true });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.intents).toHaveLength(1);
  expect(h.f.runtime.calls).toEqual([]);
});

test("an empty share list does not prepare", async () => {
  const h = setup({ shared: false });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls).toHaveLength(1);
});

test("a changed server fingerprint does not prepare", async () => {
  const h = setup({ staleFingerprint: true });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls[0]).not.toHaveProperty("externalMcp");
});

test("the guard revokes after the share list is cleared or the conversation is rebound", async () => {
  const h = setup();
  let guard!: NonNullable<McpGrantRestriction["guard"]>;
  h.f.runtime.beforeRun = () => { guard = h.prepares[0]!.restrict!.guard!; };
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(guard("crm", null)).toBe(true);
  expect(guard("crm", "lookup")).toBe(true);
  expect(guard("crm", "delete")).toBe(false);
  expect(guard("other", null)).toBe(false);
  const current = h.f.registry.getInstallation(h.installation.installationId)!;
  const cleared = h.f.registry.setInstallationSharedMcp(h.installation.installationId, [], current.revision);
  expect(guard("crm", null)).toBe(false);
  expect(guard("crm", "lookup")).toBe(false);
  // Restore the share, then rebind: the epoch changed, so the earlier grant stays dead.
  h.f.registry.setInstallationSharedMcp(h.installation.installationId, h.installation.sharedMcp, cleared.revision);
  expect(guard("crm", "lookup")).toBe(true);
  const restored = h.f.registry.getInstallation(h.installation.installationId)!;
  const other = h.f.registry.createAgent({ displayName: "Other", instructions: "x", modelId: "fixture:model" });
  h.f.registry.rebindInstallation(h.installation.installationId, other.agentId, restored.revision);
  expect(guard("crm", "lookup")).toBe(false);
});

test("the guard checks the tool's captured access: a read share that turns into a write share revokes the run", async () => {
  const h = setup();
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  const guard = h.prepares[0]!.restrict!.guard!;
  expect(guard("crm", "lookup")).toBe(true);
  const current = h.f.registry.getInstallation(h.installation.installationId)!;
  h.f.registry.setInstallationSharedMcp(h.installation.installationId,
    [{ ...current.sharedMcp[0]!, tools: [{ name: "lookup", access: "write" }] }], current.revision);
  expect(guard("crm", "lookup")).toBe(false);
});

test("the guard revokes when the server configuration changes", async () => {
  const h = setup();
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  const guard = h.prepares[0]!.restrict!.guard!;
  expect(guard("crm", "lookup")).toBe(true);
  writeSettings(h.paths, { mcpServers: [server({ url: "https://elsewhere.example.test/mcp" })] });
  expect(guard("crm", "lookup")).toBe(false);
});

test("a failing prepare runs normally without shared tools or forced web-off", async () => {
  const h = setup({ prepareThrows: true });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(h.f.runtime.calls[0]).not.toHaveProperty("externalMcp");
  expect(h.f.runtime.calls[0]!.webAccessEnabled).toBe(h.installation.webAccess === "on");
  expect(h.closes()).toBe(0);
});

test("validSharedEntries keeps only active entries", () => {
  const config = server();
  const bearer = server({ serverId: "keyed", auth: { kind: "bearer" } });
  const entry = (c: { serverId: string; url: string; auth: McpServerConfig["auth"] }, fingerprint = sharedMcpFingerprint(c)): InstallationSharedMcpServer => ({ serverId: c.serverId, tools: [{ name: "a", access: "read" }], fingerprint, confirmedAt: 1 });
  const parsed = [config, bearer] as unknown as McpServerConfig[];
  const installation = { sharedMcp: [entry(config), entry(bearer), entry({ ...config, serverId: "gone" }), { ...entry(config), fingerprint: "stale" }] };
  expect(validSharedEntries(installation, parsed, id => id === "crm").map(e => e.serverId)).toEqual(["crm"]);
  expect(validSharedEntries(installation, parsed, () => true).map(e => e.serverId)).toEqual(["crm", "keyed"]);
});

test("a group with no share never mounts the shared grant; plugins and MCP tools can be shared together (R6-3)", async () => {
  const none = setup({ mode: "none" });
  none.f.registry.acceptEvent(none.event);
  await none.dispatcher.tick();
  expect(none.prepares).toEqual([]);
  expect(none.f.runtime.calls.every(call => call.externalMcp === undefined)).toBe(true);
  const both = setup({ mode: "account" });
  both.f.registry.acceptEvent(both.event);
  await both.dispatcher.tick();
  expect(both.prepares).toHaveLength(1);
});

test("mode mcp with source X mounts X's scope (X's server config), not the platform's same-id server", async () => {
  const sourceConfig = server({ url: "https://x-crm.example.test/mcp" });
  const h = setup({ source: SOURCE, sourceConfig });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  expect(h.prepares[0]!.ownerAccountId).toBe(SOURCE);
  const guard = h.prepares[0]!.restrict!.guard!;
  expect(guard("crm", "lookup")).toBe(true);
  // Changing X's server (fingerprint) revokes; so does withdrawing/changing the source.
  writeSettings(prepareAccountTenant(h.paths, SOURCE).paths, { mcpServers: [server({ url: "https://other.example.test/mcp" })] });
  expect(guard("crm", "lookup")).toBe(false);
  writeSettings(prepareAccountTenant(h.paths, SOURCE).paths, { mcpServers: [sourceConfig] });
  expect(guard("crm", "lookup")).toBe(true);
  const current = h.f.registry.getInstallation(h.installation.installationId)!;
  h.f.registry.setInstallationGroupSharing(h.installation.installationId, { mode: "none", sourceAccountId: null, pluginIds: [] }, current.revision, "operator");
  expect(guard("crm", "lookup")).toBe(false);
});

test("a platform-scope server with the same id does not satisfy a source share", async () => {
  // X's tenant has a different URL than the one the entry was confirmed against.
  const h = setup({ source: SOURCE, sourceConfig: server({ url: "https://x-crm.example.test/mcp" }) });
  writeSettings(prepareAccountTenant(h.paths, SOURCE).paths, { mcpServers: [] });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toEqual([]);
});

test("in an account worker a source equal to the local account resolves to the process scope", async () => {
  const h = setup({ source: SOURCE, localAccountId: SOURCE });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  expect(h.prepares[0]!.ownerAccountId).toBe(PLATFORM_OWNER_ACCOUNT_ID);
});

for (const bound of [false, true]) {
  test(`a group that shares plugins routes by the sender like any other group (bound=${bound}); no capability source is submitted`, async () => {
    const h = setup({ bound, mode: "account", source: SOURCE, web: true });
    h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
    // A registered sender runs as themselves (the plugin layer is mounted in THEIR run); an open sender gets the read-only shared route with no plugin access.
    expect(h.intents).toHaveLength(bound ? 1 : 0);
    for (const intent of h.intents) expect("capabilitySource" in intent).toBe(false);
    expect(h.f.runtime.calls).toHaveLength(bound ? 0 : 1);
  });
}

test("the guard survives a credential rotation by the source but revokes on an auth-kind or header-name change", async () => {
  const sourceConfig = server({ url: "https://x-crm.example.test/mcp", auth: { kind: "bearer" }, secretHeaderNames: ["X-API-Key"] });
  const h = setup({ source: SOURCE, sourceConfig });
  const sourcePaths = prepareAccountTenant(h.paths, SOURCE).paths;
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.prepares).toHaveLength(1);
  const guard = h.prepares[0]!.restrict!.guard!;
  expect(guard("crm", "lookup")).toBe(true);
  // X rotates the stored values: settings (names, kind, url) are unchanged, so the run keeps its lease without a reconfirm
  const store = CredentialStore.open(sourcePaths.credentialsFile);
  store.putMcpCredential("crm", { kind: "bearer", accessToken: "first-bearer-value-1", headers: { "X-API-Key": "first-key-value-0001" } });
  store.putMcpCredential("crm", { kind: "bearer", accessToken: "second-bearer-value-2", headers: { "X-API-Key": "second-key-value-0002" } });
  expect(guard("crm", "lookup")).toBe(true);
  // a new secret header name, a plain header name, or another auth kind is a different identity
  for (const changed of [
    server({ url: sourceConfig.url, auth: { kind: "bearer" }, secretHeaderNames: ["X-API-Key", "X-Tenant"] }),
    server({ url: sourceConfig.url, auth: { kind: "bearer" }, secretHeaderNames: ["X-API-Key"], headers: { "x-mode": "demo" } }),
    server({ url: sourceConfig.url, auth: { kind: "headers" }, secretHeaderNames: ["X-API-Key"] }),
    server({ url: sourceConfig.url, auth: { kind: "bearer" } }),
  ]) {
    writeSettings(sourcePaths, { mcpServers: [changed] });
    expect(guard("crm", "lookup")).toBe(false);
    writeSettings(sourcePaths, { mcpServers: [sourceConfig] });
    expect(guard("crm", "lookup")).toBe(true);
  }
});

test("a group run leaves an installation trace: one authority.resolved, the effective web access, mcp.attached, settled and delivery", async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  const h = setup({ web: true, source: SOURCE });
  try {
    h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
  } finally { console.log = original; }
  const inboxId = h.f.runtime.calls[0]!.correlationId!;
  const steps = h.traceOf(inboxId);
  const kinds = steps.map(step => step.kind);
  expect(kinds.filter(kind => kind === "authority.resolved")).toHaveLength(1);
  expect(kinds).toEqual(expect.arrayContaining(["channel.ingress", "route.decided", "run.prepared", "mcp.attached", "run.settled", "channel.delivered"]));
  expect(kinds.indexOf("route.decided")).toBe(kinds.indexOf("channel.ingress") + 1);
  expect(kinds).not.toContain("intent.classified");
  const by = (kind: string) => steps.find(step => step.kind === kind)!.detail as Record<string, any>;
  expect(by("channel.ingress")).toMatchObject({ provider: "dingtalk", conversation_kind: "group", subject_id: h.event.senderId, inbox_id: inboxId });
  expect(by("authority.resolved")).toMatchObject({ principal: { kind: "account", account_id: SOURCE }, requester: { kind: "channel_member", subject_id: h.event.senderId } });
  expect(by("route.decided")).toEqual({ route: "shared_read", reason: "sender_open", publicReadConversation: true, answerOnly: false });
  expect(by("run.prepared")).toMatchObject({ web_access: { effective: true, source: "installation" }, mcp_servers: ["crm"], knowloom_kbs: 0, capabilities: ["read"], workspace: { dirs: 0, write: false } });
  expect(by("mcp.attached")).toMatchObject({ count: 1 });
  expect(by("run.settled")).toMatchObject({ outcome: "completed" });
  expect(steps.filter(step => step.kind === "channel.delivered").map(step => (step.detail as any).kind)).toContain("final");
  // The R8 stdout stopgap is replaced by the trace step.
  expect(logs.join("\n")).not.toContain("web_access.resolved");
});

test("a run that throws leaves run.error with the code", async () => {
  const h = setup();
  h.f.runtime.beforeRun = () => { throw new Error("runtime crashed"); };
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  const files = h.traces.listOwners("installation", h.installation.installationId);
  expect(files).toHaveLength(1);
  const steps = h.traceOf(files[0]!.fileId);
  expect(steps.find(step => step.kind === "run.error")).toMatchObject({ level: "error", detail: { code: "unexpected_error", message: expect.stringContaining("runtime crashed") } });
});

test("a message handed to the private-task path writes run.handoff with the intake id", async () => {
  const h = setup({ bound: true });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.intents).toHaveLength(1);
  const inboxId = h.intents[0]!.inboxId!;
  const steps = h.traceOf(inboxId);
  expect(steps.map(step => step.kind)).toEqual(expect.arrayContaining(["channel.ingress", "route.decided", "run.handoff"]));
  expect(steps.find(step => step.kind === "route.decided")!.detail).toEqual({ route: "self_task", reason: "sender_registered", publicReadConversation: false, answerOnly: false });
  expect(steps.find(step => step.kind === "run.handoff")!.detail).toMatchObject({ to: "private_task", intake_id: "intake-1", correlation_id: inboxId, outcome: "submitted" });
  expect(steps.some(step => step.kind === "authority.resolved")).toBe(false);
});

test("R6-1: a shared server whose fingerprint changed under a confirmed write level is reported once per message, and only then", async () => {
  const stale: string[][] = [];
  const h = setup({ staleFingerprint: true, onStale: (_i, ids) => { stale.push(ids); } });
  // read-only shares have nothing to invalidate: the hook is not even asked
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(stale).toEqual([]);
  // a confirmed write level on the stale server (host scope confirms itself)
  const current = h.f.registry.getInstallation(h.installation.installationId)!;
  h.f.registry.setInstallationSharedMcp(current.installationId, [{ serverId: "crm", tools: [{ name: "lookup", access: "read" }, { name: "submit", access: "write" }], fingerprint: "stale", confirmedAt: 2 }], current.revision);
  h.f.registry.acceptEvent({ ...h.event, transportEventId: "evt-2" });
  await h.dispatcher.tick();
  expect(stale).toEqual([["crm"]]);
  // the legacy path is unchanged: the stale entry is dropped, nothing mounts for it
  expect(h.prepares).toEqual([]);
});

test("R6-1: staleSharedServerIds names exactly the entries in needs_reconfirm", () => {
  const config = server();
  const mk = (fingerprint: string, serverId = "crm") => ({ serverId, tools: [{ name: "a", access: "read" as const }], fingerprint, confirmedAt: 1 });
  const dependency = { host: { list: () => [{ serverId: "crm", credentialConfigured: true }] }, ownerAccountId: PLATFORM_OWNER_ACCOUNT_ID } as never;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-stale-ids-")));
  roots.push(root);
  const paths = resolvePaths(root);
  writeSettings(paths, { mcpServers: [config] });
  const base = { groupShareMode: "mcp" as const, shareSourceAccountId: null };
  expect(staleSharedServerIds(dependency, paths, { ...base, sharedMcp: [mk(sharedMcpFingerprint({ ...config, auth: config.auth }))] })).toEqual([]);
  expect(staleSharedServerIds(dependency, paths, { ...base, sharedMcp: [mk("old"), mk("x", "gone")] })).toEqual(["crm"]);
  expect(staleSharedServerIds(dependency, paths, { ...base, groupShareMode: "account" as never, sharedMcp: [mk("old")] })).toEqual(["crm"]);
});

// ---- R13: a read-only Agent answers everyone on the shared read route ----
const READ_ONLY_DETAIL = { route: "shared_read", reason: "installation_answer_only", publicReadConversation: true, answerOnly: true };

for (const [label, options] of [
  ["a registered member in a group", { bound: true }],
  ["an outsider in a group", { bound: false }],
  ["a direct chat", { kind: "direct" as const, bound: true }],
] as const) {
  test(`S2: an answer-only installation routes ${label} to shared_read (installation_answer_only): no task intent, read capability, run.prepared.answer_only`, async () => {
    const h = setup({ readOnly: true, ...options });
    h.f.registry.acceptEvent(h.event);
    await h.dispatcher.tick();
    expect(h.intents).toEqual([]);
    expect(h.f.runtime.calls).toHaveLength(1);
    const run = h.f.runtime.calls[0]!;
    expect(run.requestedCapabilities).toEqual(["read"]);
    expect(run).not.toHaveProperty("hostGrant");
    expect(run.instructions.join("\n")).toContain("仅问答模式");
    expect(run.instructions.join("\n")).not.toContain("引导你注册");
    const steps = h.traceOf(h.f.runtime.calls[0]!.correlationId);
    expect(steps.find(step => step.kind === "route.decided")!.detail).toEqual(READ_ONLY_DETAIL);
    expect(steps.find(step => step.kind === "run.prepared")!.detail).toMatchObject({ answer_only: true, capabilities: ["read"] });
    expect(steps.some(step => step.kind === "run.handoff")).toBe(false);
  });
}

test("R13: a read-only Agent mounts the group's shared MCP with read tools only; a write-only share mounts nothing", async () => {
  const mixed = setup({ readOnly: true, writeTool: true });
  mixed.f.registry.acceptEvent(mixed.event);
  await mixed.dispatcher.tick();
  expect(mixed.prepares).toHaveLength(1);
  expect([...mixed.prepares[0]!.restrict!.tools.get("crm")!]).toEqual([["lookup", "read"]]);
  expect(mixed.prepares[0]).not.toHaveProperty("layers");
  // Not read-only: the same share still carries the write tool.
  const open = setup({ writeTool: true, bound: false });
  open.f.registry.acceptEvent(open.event);
  await open.dispatcher.tick();
  expect([...open.prepares[0]!.restrict!.tools.get("crm")!].map(([name]) => name).sort()).toEqual(["create", "lookup"]);
});

test("R13: a read-only Agent's web access follows 'off' for inherit and 'on' when the conversation turns it on", async () => {
  const inherit = setup({ readOnly: true, inheritWeb: true, shared: false });
  inherit.f.registry.acceptEvent(inherit.event);
  await inherit.dispatcher.tick();
  expect(inherit.f.runtime.calls[0]!.webAccessEnabled).toBe(false);
  expect(inherit.traceOf(inherit.f.runtime.calls[0]!.correlationId).find(step => step.kind === "run.prepared")!.detail).toMatchObject({ web_access: { effective: false, source: "installation_answer_only" } });
  const on = setup({ readOnly: true, web: true, shared: false });
  on.f.registry.acceptEvent(on.event);
  await on.dispatcher.tick();
  expect(on.f.runtime.calls[0]!.webAccessEnabled).toBe(true);
});

for (const bound of [false, true]) test(`shared-only group never admits a private task (bound=${bound})`, async () => {
  const h = setup({ mode: "mcp_shared_only", bound });
  h.f.registry.acceptEvent(h.event); await h.dispatcher.tick();
  expect(h.intents).toEqual([]);
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(h.prepares).toHaveLength(1);
  expect(h.f.runtime.calls[0]!.externalMcp).toEqual(GRANT);
  const instructions = h.f.runtime.calls[0]!.instructions.join("\n");
  expect(h.inspected()).toBe(0);
  expect(instructions).toContain("不会创建个人任务");
  expect(instructions).toContain("在原群");
  expect(instructions).not.toContain("请私聊我（点我的头像）");
});
test("shared-only round-trips and survives MCP edits; narrowing preserves tools and withdrawal revokes the grant", async () => {
  const h = setup({ mode: "mcp_shared_only", bound: true });
  let current = h.f.registry.getInstallation(h.installation.installationId)!;
  expect(current.groupShareMode).toBe("mcp_shared_only");
  expect(current.shareSource).toMatchObject({ sharedOnly: true });
  h.f.registry.acceptEvent(h.event); await h.dispatcher.tick();
  const guard = h.prepares[0]!.restrict!.guard!;
  expect(guard("crm", "lookup")).toBe(true);
  current = h.f.registry.setInstallationGroupSharing(current.installationId, { mode: "mcp", sourceAccountId: null, pluginIds: [] }, current.revision, "operator");
  expect(current.sharedMcp).toHaveLength(1); expect(guard("crm", "lookup")).toBe(true);
  h.f.registry.setInstallationGroupSharing(current.installationId, { mode: "none", sourceAccountId: null, pluginIds: [] }, current.revision, "operator");
  expect(guard("crm", "lookup")).toBe(false);
});
test("shared-only does not change direct chats or mention-only admission", async () => {
  const direct = setup({ mode: "mcp_shared_only", bound: true, kind: "direct" });
  direct.f.registry.acceptEvent(direct.event); await direct.dispatcher.tick();
  expect(direct.intents).toHaveLength(1); expect(direct.prepares).toEqual([]);
  const quiet = setup({ mode: "mcp_shared_only", bound: true, mentioned: false });
  quiet.f.registry.acceptEvent(quiet.event); await quiet.dispatcher.tick();
  expect(quiet.intents).toEqual([]); expect(quiet.f.runtime.calls).toEqual([]);
});

test("shared-only wins over an old personal question and uses only the configured source scope", async () => {
  const h = setup({ mode: "mcp_shared_only", bound: true, privateQuestion: true, source: SOURCE });
  h.f.registry.acceptEvent(h.event); await h.dispatcher.tick();
  expect(h.intents).toEqual([]); expect(h.prepares).toHaveLength(1);
  expect(h.prepares[0]!.ownerAccountId).toBe(SOURCE);
});
test("shared-only stays on the group route with no tool grant or private_task compatibility mode", async () => {
  const h = setup({ bound: true, shared: false });
  let current = h.f.registry.setInstallationGroupSharing(h.installation.installationId, { mode: "mcp_shared_only", sourceAccountId: null, pluginIds: [] }, h.installation.revision, "operator");
  h.f.registry.setInstallationTaskMode(current.installationId, "private_task", current.revision);
  h.f.registry.acceptEvent(h.event); await h.dispatcher.tick();
  expect(h.intents).toEqual([]); expect(h.f.runtime.calls).toHaveLength(1); expect(h.prepares).toEqual([]);
  expect(h.f.runtime.calls[0]!.instructions.join("\n")).toContain("在原群");
});

test("shared-only never degrades to writable foreground when the private ledger is unavailable", async () => {
  const h = setup({ mode: "mcp_shared_only", noPrivateIntake: true, bound: true });
  h.f.registry.acceptEvent(h.event); await h.dispatcher.tick();
  expect(h.intents).toEqual([]); expect(h.f.runtime.calls).toHaveLength(1);
  const run = h.f.runtime.calls[0]!;
  expect(run.requestedCapabilities).toEqual(["read"]);
  expect(run.pluginResources).toBeUndefined();
  expect(run.hostGrant).toBeUndefined();
  expect(h.prepares).toHaveLength(1); expect(run.externalMcp).toEqual(GRANT);
  expect(run.instructions.join("\n")).toContain("不会创建个人任务");
});

test("shared-only refuses mismatched channel recipient facts instead of falling back to host execution", async () => {
  const h = setup({ mode: "mcp_shared_only", noPrivateIntake: true });
  h.f.registry.acceptEvent({ ...h.event, recipientClientId: "wrong-client" }); await h.dispatcher.tick();
  expect(h.f.runtime.calls).toEqual([]); expect(h.intents).toEqual([]); expect(h.prepares).toEqual([]);
});

test("text guards come from the trusted installation record and are traced as a guards.source step", async () => {
  const h = setup({ shared: false });
  const on = h.f.registry.setInstallationTextGuards(h.installation.installationId, { incompleteTurn: true, language: false, fragmentary: false, emptyDeliveryWording: false, conversationCollapse: false }, h.f.registry.getInstallation(h.installation.installationId)!.revision);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.f.runtime.calls[0]!.textGuards).toEqual(on.textGuards);
  const step = h.traceOf(h.f.runtime.calls[0]!.correlationId!).find(item => item.kind === "guards.source")!;
  expect(step.detail).toMatchObject({ source: "installation", installationId: h.installation.installationId, revision: on.revision, enabled: ["incompleteTurn"] });
});

test("a default installation sends no text guards and traces an empty source list", async () => {
  const h = setup({ shared: false });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.f.runtime.calls[0]).not.toHaveProperty("textGuards");
  const step = h.traceOf(h.f.runtime.calls[0]!.correlationId!).find(item => item.kind === "guards.source")!;
  expect(step.detail).toMatchObject({ source: "installation", enabled: [] });
});

test("the run input carries named instruction blocks equal to instructions, a session window, and a context.manifest trace step", async () => {
  const h = setup({ shared: false });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  const call = h.f.runtime.calls[0]!;
  // The fake runtime resolves the memory slot (as the host does) in both lists; the blocks are the instructions.
  expect(call.instructionBlocks!.map(block => block.text)).toEqual(call.instructions);
  expect(call.instructionBlocks![0]!.name).toBe("agent_instructions");
  // Stable prefix first (ending with the conversation identity), per-Run suffix after it.
  const stabilities = call.instructionBlocks!.map(block => block.stability);
  expect(stabilities).toEqual([...stabilities].sort((a, b) => (a === b ? 0 : a === "prefix" ? -1 : 1)));
  expect(call.instructionBlocks!.filter(block => block.stability === "prefix").at(-1)!.name).toBe("conversation_identity");
  expect(call.sessionWindow).toEqual([]);
  const step = h.traceOf(call.correlationId!).find(item => item.kind === "context.manifest")!;
  expect(step.detail).toMatchObject({ schema: "voxloom.context-manifest.v1", correlationId: call.correlationId });
  expect((step.detail as { blocks: Array<{ name: string }> }).blocks.map(block => block.name)).toContain("agent_instructions");
});
