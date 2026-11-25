import { z } from "zod";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
import { DynamicKnowledgeService } from "../src/knowledge/dynamic-service.ts";
import type { QcaReadinessReport } from "../src/qca/readiness.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-admin-service-"));
  const codeRoot = mkdtempSync(join(tmpdir(), "voxloom-admin-code-"));
  roots.push(root, codeRoot);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  const credentials = CredentialStore.open(paths.credentialsFile);
  const service = new AdminService({ registry, workspaces, credentials });
  return { root, codeRoot, paths, registry, workspaces, credentials, service };
}

function knowledgeRelease(root: string): string {
  const directory = join(root, "knowledge-release");
  mkdirSync(join(directory, "store"), { recursive: true });
  const runtime = JSON.stringify({ schema_version: 1, build_id: "admin-build" });
  const segments = `${JSON.stringify({
    segment_id: "admin-segment",
    segment_set: "section",
    doc_id: "admin-doc",
    section_id: "admin-section",
    text: "VoxLoom administration knowledge.",
    metadata: { source_locator: { normalized_path: "admin.md" } },
  })}\n`;
  writeFileSync(join(directory, "runtime_manifest.json"), runtime);
  writeFileSync(join(directory, "store", "segments.jsonl"), segments);
  writeFileSync(
    join(directory, "release_manifest.json"),
    JSON.stringify({
      schema_version: 2,
      build_id: "admin-build",
      created_at: "2026-08-21T00:00:00Z",
      payload_checksums: {
        "runtime_manifest.json": createHash("sha256").update(runtime).digest("hex"),
        "store/segments.jsonl": createHash("sha256").update(segments).digest("hex"),
      },
    }),
  );
  return directory;
}

test("shares revision-checked Agent and Channel administration without secret reflection", () => {
  const value = fixture();
  try {
    expect(value.service.overview()).toMatchObject({
      agents: { total: 0, enabled: 0 },
      channels: { total: 0, ready: 0, degraded: 0 },
      installations: { total: 0, active: 0 },
      tasks: { total: 0, states: {} },
    });
    const agent = value.service.createAgent({
      displayName: "研发助手",
      instructions: "Build and verify.",
      modelId: "fixture:model",
    });
    const updated = value.service.updateAgent(agent.agentId, agent.revision, {
      displayName: "研发助手 2",
    });
    expect(updated).toMatchObject({ displayName: "研发助手 2", revision: 2 });
    expect(() =>
      value.service.updateAgent(agent.agentId, agent.revision, {
        displayName: "stale",
      })
    ).toThrow("revision conflict");

    const channel = value.service.createChannel({
      displayName: "Company DingTalk",
      clientId: "admin-client",
      robotCode: "admin-robot",
      clientSecret: "admin-secret",
    });
    expect(channel).toMatchObject({
      displayName: "Company DingTalk",
      secretGeneration: 1,
    });
    value.registry.updateConnectionHealth(
      channel.connectionId,
      "degraded",
      "wss://internal.example?accessToken=should-not-leak",
    );
    for (const publicChannel of [
      value.service.channel(channel.connectionId),
      ...value.service.listChannels(),
    ]) {
      expect(publicChannel).not.toHaveProperty("secretRef");
      expect(publicChannel).not.toHaveProperty("healthDetail");
      expect(JSON.stringify(publicChannel)).not.toContain("should-not-leak");
      expect(JSON.stringify(publicChannel)).not.toContain("admin-secret");
    }
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("keeps per-Agent path disclosure closed unless an operator opens it", () => {
  const value = fixture();
  try {
    const agent = value.service.createAgent({
      displayName: "默认助手",
      instructions: "Answer questions.",
      modelId: "fixture:model",
    });
    expect(agent).toMatchObject({
      discloseKnowledgeSources: false,
      discloseCodePaths: false,
    });

    const opened = value.service.updateAgent(agent.agentId, agent.revision, {
      discloseKnowledgeSources: true,
      discloseCodePaths: true,
    });
    expect(opened).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: true,
      revision: agent.revision + 1,
    });

    // A patch that names one toggle must not silently close the other.
    const partial = value.service.updateAgent(opened.agentId, opened.revision, {
      discloseCodePaths: false,
    });
    expect(partial).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: false,
      revision: opened.revision + 1,
    });

    expect(value.service.agent(agent.agentId)).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: false,
    });
    expect(value.service.listAgents()[0]).toMatchObject({
      discloseKnowledgeSources: true,
      discloseCodePaths: false,
    });
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("counts readiness only for enabled Channels and flags every non-ready state", () => {
  const value = fixture();
  try {
    value.service.createAgent({
      displayName: "Readiness Agent",
      instructions: "Answer.",
      modelId: "fixture:model",
    });
    const stopped = value.registry.createConnection({
      connectionId: "stopped-channel",
      displayName: "Stopped",
      clientId: "stopped-client",
      robotCode: "stopped-robot",
      secretRef: "dingtalk/stopped-channel",
      secretGeneration: 1,
    });
    const disabled = value.registry.createConnection({
      connectionId: "disabled-channel",
      displayName: "Disabled",
      clientId: "disabled-client",
      robotCode: "disabled-robot",
      secretRef: "dingtalk/disabled-channel",
      secretGeneration: 1,
    });
    value.registry.updateConnectionHealth(
      disabled.connectionId,
      "ready",
      "connected",
    );
    value.registry.setConnectionEnabled(
      disabled.connectionId,
      false,
      disabled.revision,
    );

    expect(value.service.overview()).toMatchObject({
      channels: {
        total: 2,
        enabled: 1,
        ready: 0,
        stopped: 1,
        connecting: 0,
        degraded: 0,
        needsAttention: 1,
      },
      nextAction: "review_health",
    });

    value.registry.updateConnectionHealth(
      stopped.connectionId,
      "connecting",
      "opening stream",
    );
    expect(value.service.overview().channels).toMatchObject({
      ready: 0,
      stopped: 0,
      connecting: 1,
      degraded: 0,
      needsAttention: 1,
    });

    value.registry.updateConnectionHealth(
      stopped.connectionId,
      "ready",
      "connected",
    );
    expect(value.service.overview().channels).toMatchObject({
      ready: 1,
      stopped: 0,
      connecting: 0,
      degraded: 0,
      needsAttention: 0,
    });
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("binds one reusable Agent to isolated installations through one service", () => {
  const value = fixture();
  try {
    const agent = value.service.createAgent({
      displayName: "Reusable",
      instructions: "Answer.",
      modelId: "fixture:model",
    });
    value.registry.createConnection({
      connectionId: "c1",
      displayName: "DingTalk",
      clientId: "binding-client",
      robotCode: "binding-robot",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    for (const conversationId of ["group-a", "group-b"]) {
      value.registry.discover({
        provider: "dingtalk",
        connectionId: "c1",
        conversationId,
        conversationKind: "group",
        displayName: conversationId,
        seenAt: 1,
      });
    }
    const first = value.service.bindInstallation({
      connectionId: "c1",
      conversationId: "group-a",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      expectedRevision: null,
    });
    const second = value.service.bindInstallation({
      connectionId: "c1",
      conversationId: "group-b",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      expectedRevision: null,
    });

    expect(first.agentId).toBe(second.agentId);
    expect(first.installationId).not.toBe(second.installationId);
    expect(first.workspaceId).not.toBe(second.workspaceId);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("keeps task list safe and exposes attribution only for exact detail", () => {
  const value = fixture();
  try {
    const agent = value.service.createAgent({
      displayName: "Builder",
      instructions: "Build.",
      modelId: "fixture:model",
    });
    value.registry.createConnection({
      connectionId: "c1",
      displayName: "DingTalk",
      clientId: "task-client",
      robotCode: "task-robot",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "group-a",
      conversationKind: "group",
      displayName: "group-a",
      seenAt: 1,
    });
    const codingWorkspace = value.registry.createCodingWorkspace({
      displayName: "Repository",
      rootPath: value.codeRoot,
    });
    const installation = value.service.bindInstallation({
      connectionId: "c1",
      conversationId: "group-a",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      expectedRevision: null,
    });
    const accepted = value.registry.acceptEvent({
      provider: "dingtalk",
      connectionId: "c1",
      transportEventId: "task-event",
      conversationId: "group-a",
      conversationKind: "group",
      conversationTitle: "group-a",
      senderId: "sensitive-actor",
      senderDisplayName: "Sensitive Actor",
      mentioned: true,
      messageType: "text",
      text: "sensitive coding request",
      occurredAt: 10,
      receivedAt: 10,
    });
    const task = new CodingTaskService(value.registry, value.workspaces).admit({
      installation,
      inbox: value.registry.getInbox(accepted.inboxId)!,
      agent,
      codingWorkspace,
      admittedAt: 20,
      eventSourced: true,
    });

    const aggregate = value.service.listTasks({
      installationId: null,
      state: null,
    });
    const scoped = value.service.listTasks({
      installationId: installation.installationId,
      state: null,
    });
    expect(JSON.stringify(aggregate)).not.toContain("sensitive");
    expect(JSON.stringify(scoped)).not.toContain("sensitive");
    expect(JSON.stringify(scoped)).not.toContain(value.codeRoot);
    const detail = value.service.taskDetail(task.taskId);
    expect(detail).toMatchObject({
      task: {
        actorId: "sensitive-actor",
        request: "sensitive coding request",
      },
      logicalTask: {
        taskId: task.taskId,
        latestAttemptId: `${task.taskId}:attempt:1`,
      },
      attempts: [{
        attempt: {
          attemptId: `${task.taskId}:attempt:1`,
          attemptNumber: 1,
          status: "queued",
        },
        authority: { accessMode: "controlled_write" },
        result: null,
        runs: [],
      }],
    });
    expect(JSON.stringify(detail.attempts)).not.toContain(value.codeRoot);
    expect(detail.incidentTimeline).toMatchObject({
      projection: { lag: 0, divergent: false },
      execution: { lifecycle: "queued", quality: null },
      delivery: { acceptance: "pending", terminal: null },
    });
    expect(detail.incidentTimeline.events.map((event) => event.eventType)).toEqual([
      "CodingTaskAdmitted",
      "CodingAttemptCreated",
      "CodingAttemptQueued",
      "AcceptanceDeliveryRequested",
    ]);
    const other = value.registry.createAgent({ displayName: "Other", instructions: "Independent", modelId: "fixture:model" });
    value.registry.rebindInstallation(installation.installationId, other.agentId, installation.revision);
    expect(value.service.taskDetail(task.taskId).task.request).toBe("sensitive coding request");
    const archived = value.service.listTasks({ installationId: installation.installationId, state: null });
    expect("tasks" in archived && archived.tasks.some(item => item.taskId === task.taskId)).toBe(true);
    expect(() => value.service.retryTask(task.taskId, 1, `${task.taskId}:attempt:1`, 1)).toThrow("binding_changed");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("mutates installation knowledge through revision-checked shared operations", () => {
  const value = fixture();
  try {
    const agent = value.service.createAgent({
      displayName: "Knowledge Agent",
      instructions: "Answer.",
      modelId: "fixture:model",
    });
    value.registry.createConnection({
      connectionId: "knowledge-channel",
      displayName: "DingTalk",
      clientId: "knowledge-client",
      robotCode: "knowledge-robot",
      secretRef: "dingtalk/knowledge-channel",
      secretGeneration: 1,
    });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "knowledge-channel",
      conversationId: "knowledge-group",
      conversationKind: "group",
      displayName: "knowledge-group",
      seenAt: 1,
    });
    const installation = value.service.bindInstallation({
      connectionId: "knowledge-channel",
      conversationId: "knowledge-group",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      expectedRevision: null,
    });

    const bundle = value.service.importStaticKnowledge({
      installationId: installation.installationId,
      releaseDir: knowledgeRelease(value.root),
      label: "Operations",
    });
    expect(bundle).toMatchObject({ label: "Operations", status: "active" });
    expect(JSON.stringify(bundle)).not.toContain("releasePath");
    expect(value.service.disableStaticKnowledge({
      installationId: installation.installationId,
      bundleId: bundle.bundleId,
      expectedRevision: bundle.revision,
    }).status).toBe("disabled");

    const candidate = new DynamicKnowledgeService(
      value.workspaces.open(installation),
    ).propose({ sourceForgetEpoch: 0,
      sourceRuntimeRunId: "knowledge-run",
      question: "What changed?",
      answer: "The operation is durable.",
      // M2-d: an unconfirmed entry expires 30 days after its sources/creation.
      createdAt: Date.now(),
    });
    const edited = value.service.editDynamicKnowledge({
      installationId: installation.installationId,
      candidateId: candidate.candidateId,
      expectedRevision: candidate.revision,
      title: "Durable operation",
      content: "The operation is revision checked.",
    });
    expect(edited.revision).toBe(candidate.revision + 1);
    expect(value.service.confirmDynamicKnowledge({
      installationId: installation.installationId,
      candidateId: candidate.candidateId,
      expectedRevision: edited.revision,
    }).status).toBe("active");
    expect(() => value.service.rejectDynamicKnowledge({
      installationId: installation.installationId,
      candidateId: candidate.candidateId,
      expectedRevision: edited.revision,
    })).toThrow("revision conflict");
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("administers dream schedules and exposes the per-installation dream journal", () => {
  const value = fixture();
  try {
    const agent = value.service.createAgent({
      displayName: "Dreamer",
      instructions: "Answer.",
      modelId: "fixture:model",
      dreamTime: "03:30",
    });
    expect(agent.dreamTime).toBe("03:30");
    value.registry.createConnection({
      connectionId: "dream-channel",
      displayName: "DingTalk",
      clientId: "dream-client",
      robotCode: "dream-robot",
      secretRef: "dingtalk/dream-channel",
      secretGeneration: 1,
    });
    value.registry.discover({
      provider: "dingtalk",
      connectionId: "dream-channel",
      conversationId: "dream-group",
      conversationKind: "group",
      displayName: "dream-group",
      seenAt: 1,
    });

    const installation = value.service.bindInstallation({
      connectionId: "dream-channel",
      conversationId: "dream-group",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      dreamTimeOverride: "none",
      expectedRevision: null,
    });
    expect(installation.dreamTimeOverride).toBe("none");

    const rebound = value.service.rebindInstallation({
      installationId: installation.installationId,
      agentId: agent.agentId,
      expectedRevision: installation.revision,
      dreamTimeOverride: "07:30",
    });
    expect(rebound.dreamTimeOverride).toBe("07:30");

    value.workspaces.open(rebound).recordDreamOutcome({
      journal: {
        dreamDay: "2026-09-01",
        status: "completed",
        rangeStartAt: 1,
        rangeEndAt: 9,
        messageCount: 4,
        chunkCount: 1,
        summary: "沉淀了部署要点",
        entryCount: 2,
        runtimeRunIds: ["run-dream"],
        errorText: "",
      },
      cursor: { recordedAt: 9, messageId: "msg-9" },
      now: 10,
    });
    expect(value.service.dreamJournal(rebound.installationId)).toMatchObject({
      installationId: rebound.installationId,
      dreamState: { lastDreamDay: "2026-09-01" },
      journal: [{ dreamDay: "2026-09-01", status: "completed", entryCount: 2 }],
    });
    expect(() => value.service.dreamJournal(crypto.randomUUID())).toThrow();
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

function catalogReport(): QcaReadinessReport {
  return {
    kind: "qca",
    status: "ready",
    endpointConfigured: true,
    tokenConfigured: true,
    environments: [{ id: "env_00o8t90v62cxtaibrvv3", name: "Default" }],
    agents: [{ id: "agent_00o8tennlspa8gg24bn9", name: "flymj", version: 1 }],
    issues: [],
  };
}

test("qcaCatalog returns the port's report unchanged and does not cache it", async () => {
  const value = fixture();
  const calls: number[] = [];
  // The fixture's own service is built without paths and without this port, so
  // these two construct one from the same handles.
  const admin = new AdminService({
    registry: value.registry,
    workspaces: value.workspaces,
    credentials: value.credentials,
    paths: value.paths,
    qcaReadiness: async () => {
      calls.push(1);
      return catalogReport();
    },
  });
  try {
    expect(await admin.qcaCatalog()).toEqual(catalogReport());
    expect(await admin.qcaCatalog()).toEqual(catalogReport());
    // Two calls must reach the port twice. A cache would offer identifiers the
    // platform no longer lists, which is the silent delegation failure the
    // catalog exists to prevent: pinRemoteDelegate returns null for an agent the
    // platform does not list, and the router degrades to the facade answering
    // inline, with nothing logged.
    expect(calls).toHaveLength(2);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("qcaCatalog rejects when the host cannot reach QCA", async () => {
  const value = fixture();
  const admin = new AdminService({
    registry: value.registry,
    workspaces: value.workspaces,
    credentials: value.credentials,
    paths: value.paths,
  });
  try {
    // qcaCatalog is async, so the guard's throw surfaces as a rejection rather
    // than a synchronous throw. expect(() => …).toThrow would pass vacuously
    // here against a function that never throws synchronously.
    //
    // No unconfigured report is synthesised: inspectQcaReadiness already returns
    // status "unused" for an empty endpoint and token, so the classification has
    // one owner. This guard covers only a host that never wired the port.
    await expect(admin.qcaCatalog()).rejects.toThrow(/unavailable in this host/u);
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("channel health reads stale once the sampler stops refreshing", () => {
  const value = fixture();
  const admin = new AdminService({
    registry: value.registry,
    workspaces: value.workspaces,
    credentials: value.credentials,
  });
  const staleAdmin = new AdminService({
    registry: value.registry,
    workspaces: value.workspaces,
    credentials: value.credentials,
    now: () => Date.now() + 60_000,
  });
  try {
    const channel = value.registry.createConnection({
      connectionId: "stale-channel",
      displayName: "Stale",
      clientId: "stale-client",
      robotCode: "stale-robot",
      secretRef: "dingtalk/stale-channel",
      secretGeneration: 1,
    });
    value.registry.updateConnectionHealth(channel.connectionId, "ready", "ok");
    expect(admin.listChannels()[0]).toMatchObject({
      healthState: "ready",
      healthStale: false,
    });
    expect(staleAdmin.overview()).toMatchObject({
      channels: { total: 1, enabled: 1, ready: 0, stale: 1, needsAttention: 1 },
    });
    expect(staleAdmin.listChannels()[0]).toMatchObject({ healthStale: true });
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});

test("binding a non-self KB ref requires a source the account can resolve", () => {
  const value = fixture();
  const service = new AdminService({ registry: value.registry, workspaces: value.workspaces, credentials: value.credentials, paths: value.paths });
  const base = { displayName: "KB agent", modelId: "fixture:model" };
  expect(service.createAgent({ ...base, knowloomKbs: ["kb_bare"] }).knowloomKbs).toEqual(["kb_bare"]);
  expect(() => service.createAgent({ ...base, knowloomKbs: ["p:eng/kb_1"] })).toThrow(/not available/);
  try { service.createAgent({ ...base, knowloomKbs: ["u:mine/kb_1"] }); } catch (error) {
    expect((error as { code?: string }).code).toBe("kb_source_unknown");
  }
  writeSettings(value.paths, { knowledgeSources: [{ sourceId: "mine", label: "Mine", url: "https://user.example.test/mcp" }] });
  value.credentials.putKnowledgeSourceToken("mine", "u".repeat(40));
  const agent = service.createAgent({ ...base, knowloomKbs: ["u:mine/kb_1"] });
  expect(agent.knowloomKbs).toEqual(["u:mine/kb_1"]);
  expect(() => service.updateAgent(agent.agentId, agent.revision, { knowloomKbs: ["u:mine/kb_1", "p:gone/kb_2"] })).toThrow(/not available/);
  // A source that later disappears never strips or blocks an existing ref.
  writeSettings(value.paths, { knowledgeSources: [] });
  const renamed = service.updateAgent(agent.agentId, agent.revision, { displayName: "Renamed", knowloomKbs: ["u:mine/kb_1"] });
  expect(renamed.knowloomKbs).toEqual(["u:mine/kb_1"]);
});

test("a new qca Agent must use the qca:remote sentinel; stored legacy qca Agents keep updating", () => {
  const { service, registry } = fixture();
  const qca = { displayName: "Q", kind: "qca" as const, qcaAgentId: "agent_x", qcaEnvironmentId: "env_x" };
  expect(() => service.createAgent({ ...qca, modelId: "fixture:model" })).toThrow(z.ZodError);
  expect(service.createAgent({ ...qca, modelId: "qca:remote" }).modelId).toBe("qca:remote");
  // a legacy definition (written straight to the registry) is not rejected on ordinary updates
  const legacy = registry.createAgent({ ...qca, modelId: "legacy:remote" });
  expect(service.updateAgent(legacy.agentId, legacy.revision, { displayName: "Q2" }).displayName).toBe("Q2");
  // converting a local Agent to qca is checked
  const local = service.createAgent({ displayName: "L", modelId: "m" });
  expect(() => service.updateAgent(local.agentId, local.revision, { kind: "qca", qcaAgentId: "agent_y", qcaEnvironmentId: "env_y" })).toThrow(z.ZodError);
});

test("A2A tokens are write-only, scoped to a2a Agents and reported as configured", () => {
  const { service, registry, credentials } = fixture();
  const local = service.createAgent({ displayName: "L", modelId: "m" });
  const remote = service.createAgent({ displayName: "R", modelId: "a2a:remote", kind: "a2a", a2aCardUrl: "https://a.example.com/c", a2aAuth: "bearer" });
  expect(() => service.putA2aToken(local.agentId, "secret-token-1234")).toThrow("not found");
  expect(() => service.deleteA2aToken("missing")).toThrow("not found");
  expect(service.agentView(remote).a2aTokenConfigured).toBe(false);
  expect(service.putA2aToken(remote.agentId, "secret-token-1234")).toEqual({ a2aTokenConfigured: true });
  expect(credentials.getA2aToken(`platform/${remote.agentId}`)).toBe("secret-token-1234");
  const view = service.listAgentViews().find(item => item.agentId === remote.agentId)!;
  expect(view.a2aTokenConfigured).toBe(true);
  expect(JSON.stringify(view)).not.toContain("secret-token-1234");
  expect(service.listAgentViews().find(item => item.agentId === local.agentId)!.a2aTokenConfigured).toBe(false);
  expect(service.deleteA2aToken(remote.agentId)).toEqual({ a2aTokenConfigured: false });
  expect(credentials.getA2aToken(`platform/${remote.agentId}`)).toBeNull();
  registry.close();
});

test("agent working directories are ensured before the write, exposed in the view and never self-applied", () => {
  const value = fixture();
  const admin = new AdminService({ registry: value.registry, workspaces: value.workspaces, credentials: value.credentials, paths: value.paths });
  const external = join(value.codeRoot, "ext", "repo");
  const created = admin.createAgent({
    displayName: "Dirs", modelId: "fixture:model", workspaceDirectories: [{ kind: "path", path: external, access: "read_only" }],
  });
  expect(existsSync(external)).toBe(true);
  expect(existsSync(join(value.paths.agentHomesDir, created.agentId))).toBe(true);
  const view = admin.agentView(created);
  expect(view.workspaceStatus).toMatchObject({ writeAllowed: false });
  expect(view.workspaceStatus!.directories.map(item => [item.kind, item.configuredAccess, item.effectiveAccess, item.exists]))
    .toEqual([["home", "read_write", "read_only", true], ["path", "read_only", "read_only", true]]);
  expect(admin.agentWorkspaceStatus(created.agentId).directories).toHaveLength(2);
  expect(admin.listAgentViews().every(item => item.workspaceStatus !== undefined)).toBe(true);
  // A forbidden path prevents the write.
  expect(() => admin.updateAgent(created.agentId, 1, { workspaceDirectories: [{ kind: "path", path: join(value.root, "control") }] })).toThrow();
  expect(admin.agent(created.agentId).revision).toBe(1);
  expect(() => admin.createAgent({ displayName: "Bad", modelId: "fixture:model", workspaceDirectories: [{ kind: "path", path: value.root }] })).toThrow();
  // Classification: a new directory needs the key, narrowing does not.
  const next = [...created.workspaceDirectories, { kind: "path" as const, path: join(value.codeRoot, "second"), access: "read_write" as const, isDefault: false }];
  expect(() => admin.updateAgentConfirmed({ agentId: created.agentId, expectedRevision: 1, patch: { workspaceDirectories: next }, acknowledged: [] })).toThrow();
  const applied = admin.updateAgentConfirmed({ agentId: created.agentId, expectedRevision: 1, patch: { workspaceDirectories: next }, acknowledged: [`workspaceDirectories+:${join(value.codeRoot, "second")}`] });
  expect(applied.agent.workspaceDirectories).toHaveLength(3);
  expect(existsSync(join(value.codeRoot, "second"))).toBe(true);
  // Since 4bc97eac an Agent may change its own working directories through the same classified path as the owner: a narrowing
  // lands without a key, an addition still needs the owner's acknowledgement.
  expect(() => admin.applyAgentAssistantPatch({
    agentId: created.agentId, expectedRevision: 2, patch: { workspaceDirectories: [...applied.agent.workspaceDirectories, { kind: "path", path: join(value.codeRoot, "third"), access: "read_write", isDefault: false }] } as never, acknowledged: [], source: "self",
  })).toThrow();
  const narrowed = admin.applyAgentAssistantPatch({
    agentId: created.agentId, expectedRevision: 2, patch: { workspaceDirectories: [applied.agent.workspaceDirectories[0]!] } as never, acknowledged: [], source: "self",
  });
  expect(narrowed.agent.revision).toBe(3);
  expect(narrowed.agent.workspaceDirectories).toHaveLength(1);
});
