import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PersistenceConflictError,
  Registry,
  RevisionConflictError,
} from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];

afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createRegistry(): Registry {
  const root = mkdtempSync(join(tmpdir(), "voxloom-registry-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  return registry;
}

function mentionedEvent(transportEventId = "m1") {
  return {
    provider: "dingtalk" as const,
    connectionId: "c1",
    transportEventId,
    conversationId: "g1",
    conversationKind: "group" as const,
    conversationTitle: "G",
    senderId: "u1",
    senderDisplayName: "U",
    mentioned: true,
    messageType: "text" as const,
    text: "hi",
    occurredAt: 1,
    receivedAt: 2,
  };
}

describe("registry", () => {
  test("deduplicates one transport event transactionally", () => {
    const registry = createRegistry();

    expect(registry.acceptEvent(mentionedEvent()).inserted).toBe(true);
    expect(registry.acceptEvent(mentionedEvent()).inserted).toBe(false);
    expect(registry.count("inbox")).toBe(1);
    expect(registry.countDuplicateDeliveries("dingtalk", "c1", "m1")).toBe(1);
  });

  test("rejects stale Agent mutations", () => {
    const registry = createRegistry();
    const agent = registry.createAgent({
      displayName: "A",
      instructions: "Answer.",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });

    registry.setAgentEnabled(agent.agentId, false, agent.revision);

    expect(() =>
      registry.setAgentEnabled(agent.agentId, true, agent.revision),
    ).toThrow(RevisionConflictError);
  });

  test("rebinds without changing workspace identity", () => {
    const registry = createRegistry();
    const firstAgent = registry.createAgent({
      displayName: "A",
      instructions: "A",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    const secondAgent = registry.createAgent({
      displayName: "B",
      instructions: "B",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    registry.createConnection({
      connectionId: "c1",
      displayName: "D",
      clientId: "app-1",
      robotCode: "robot-1",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });

    const first = registry.bindGroup("c1", "g1", firstAgent.agentId, null);
    const rebound = registry.bindGroup(
      "c1",
      "g1",
      secondAgent.agentId,
      first.revision,
    );

    expect(rebound.workspaceId).toBe(first.workspaceId);
    expect(rebound.installationId).toBe(first.installationId);
    expect(rebound.agentId).toBe(secondAgent.agentId);
  });

  test("reclaims an expired inbox lease", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());

    expect(registry.claimInbox("worker-a", 10, 100)?.inboxId).toBe(
      accepted.inboxId,
    );
    expect(registry.claimInbox("worker-b", 50, 100)).toBeNull();
    expect(registry.claimInbox("worker-b", 111, 100)?.inboxId).toBe(
      accepted.inboxId,
    );
  });

  test("persists one generic Runtime session per scope revision", () => {
    const registry = createRegistry();
    const record = {
      sessionScopeId: "scope-1",
      instructionRevision: 1,
      repositoryId: "repository-1",
      runtimeSessionId: "session-1",
      createdAt: 10,
    };

    expect(registry.recordRuntimeSession(record)).toEqual(record);
    expect(registry.recordRuntimeSession(record)).toEqual(record);
    expect(registry.getRuntimeSession("scope-1", 1)).toEqual(record);
    expect(() =>
      registry.recordRuntimeSession({ ...record, runtimeSessionId: "session-2" }),
    ).toThrow(PersistenceConflictError);
  });

  test("retries outbound without reopening the completed inbox", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());
    registry.completeInbox(accepted.inboxId);
    const outbound = registry.enqueueOutbound({
      inboxId: accepted.inboxId,
      connectionId: "c1",
      conversationId: "g1",
      inboundTransportEventId: "m1",
      body: { text: "answer", format: "text" },
      availableAt: 10,
    });

    expect(registry.claimOutbound("sender-a", 10, 100)?.outboundId).toBe(
      outbound.outboundId,
    );
    registry.retryOutbound(outbound.outboundId, "timeout", 20);
    expect(registry.claimOutbound("sender-b", 19, 100)).toBeNull();
    expect(registry.claimOutbound("sender-b", 20, 100)?.body.text).toBe("answer");
    registry.completeOutbound(outbound.outboundId, "provider-1");
    expect(registry.getInbox(accepted.inboxId)?.status).toBe("completed");
  });

  test("treats outbound scheduling time as retry metadata, not message identity", () => {
    const registry = createRegistry();
    const accepted = registry.acceptEvent(mentionedEvent());
    const input = {
      inboxId: accepted.inboxId,
      connectionId: "c1",
      conversationId: "g1",
      inboundTransportEventId: "m1",
      body: { text: "answer", format: "text" as const },
      availableAt: 10,
    };

    const first = registry.enqueueOutbound(input);
    const replay = registry.enqueueOutbound({ ...input, availableAt: 99 });

    expect(replay.outboundId).toBe(first.outboundId);
    expect(replay.availableAt).toBe(10);
  });

  test("rate-limits setup hints and unbinds with a revision check", () => {
    const registry = createRegistry();
    const agent = registry.createAgent({
      displayName: "A",
      instructions: "A",
      modelId: "fixture:model",
      capabilityPacks: ["assistant"],
    });
    registry.createConnection({
      connectionId: "c1",
      displayName: "D",
      clientId: "app-1",
      robotCode: "robot-1",
      secretRef: "dingtalk/c1",
      secretGeneration: 1,
    });
    registry.discover({
      provider: "dingtalk",
      connectionId: "c1",
      conversationId: "g1",
      conversationKind: "group",
      displayName: "G",
      seenAt: 1,
    });

    expect(registry.claimSetupHint("dingtalk", "c1", "g1", 100, 50)).toBe(true);
    expect(registry.claimSetupHint("dingtalk", "c1", "g1", 120, 50)).toBe(false);
    expect(registry.claimSetupHint("dingtalk", "c1", "g1", 151, 50)).toBe(true);

    const installation = registry.bindGroup("c1", "g1", agent.agentId, null);
    const unbound = registry.unbindGroup(
      installation.installationId,
      installation.revision,
    );
    expect(unbound.enabled).toBe(false);
    expect(() =>
      registry.unbindGroup(installation.installationId, installation.revision),
    ).toThrow(RevisionConflictError);
  });
});
