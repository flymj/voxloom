import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdminService } from "../src/admin/admin-service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { CodingTaskService } from "../src/coding/task-service.ts";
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
      capabilityPacks: ["assistant", "coding"],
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
    expect(JSON.stringify(value.service.listChannels())).not.toContain(
      "admin-secret",
    );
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
      codingWorkspaceId: null,
      expectedRevision: null,
    });
    const second = value.service.bindInstallation({
      connectionId: "c1",
      conversationId: "group-b",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      codingWorkspaceId: null,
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
      capabilityPacks: ["assistant", "coding"],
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
    const codingWorkspace = value.service.createCodingWorkspace({
      displayName: "Repository",
      rootPath: value.codeRoot,
    });
    const installation = value.service.bindInstallation({
      connectionId: "c1",
      conversationId: "group-a",
      agentId: agent.agentId,
      agentRevisionPolicy: "follow_latest",
      pinnedAgentRevision: null,
      codingWorkspaceId: codingWorkspace.codingWorkspaceId,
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
    expect(value.service.taskDetail(task.taskId)).toMatchObject({
      task: {
        actorId: "sensitive-actor",
        request: "sensitive coding request",
      },
    });
  } finally {
    value.workspaces.close();
    value.registry.close();
  }
});
