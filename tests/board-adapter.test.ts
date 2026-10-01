import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { BoardChannelService, boardConversationId, boardTaskKeys } from "../src/channels/board/adapter.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vox-board-adapter-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = Registry.open(join(root, "registry.sqlite"));
  cleanups.push(() => registry.close());
  const credentials = CredentialStore.open(join(root, "secrets.json"));
  const boards = new BoardChannelService({ registry, credentials, now: () => 123 });
  const agent = registry.createAgent({ displayName: "Shared", modelId: "fixture:model" });
  return { root, registry, credentials, boards, agent };
}

test("board is a real internal provider with independent same-Agent chat and board installations", () => {
  const { registry, boards, agent } = fixture();
  const chat = registry.createConnection({ provider: "chat", displayName: "Chat", clientId: "chat-fixture",
    robotCode: "chat", secretRef: "synthetic/chat", secretGeneration: 1 });
  const first = boards.createBoard({ displayName: "Ops" });
  const second = boards.createBoard({ displayName: "Other board" });
  const conversationId = boardConversationId(first.boardId, agent.agentId);
  registry.discover({ provider: "chat", connectionId: chat.connectionId, conversationId, conversationKind: "direct", displayName: "Chat", seenAt: 123 });
  const chatBinding = registry.bindGroup(chat.connectionId, conversationId, agent.agentId, null);
  const a = boards.bindAgent({ boardId: first.boardId, agentId: agent.agentId, expectedRevision: null });
  const b = boards.bindAgent({ boardId: second.boardId, agentId: agent.agentId, expectedRevision: null });
  expect(first.provider).toBe("board");
  expect(registry.getConnection(first.boardId)?.defaultAgentId).toBeNull();
  expect(new Set([a.installationId, b.installationId, chatBinding.installationId]).size).toBe(3);
  expect(new Set([a.workspaceId, b.workspaceId, chatBinding.workspaceId]).size).toBe(3);
  expect(new Set(boards.listBoards())).toEqual(new Set([first, second]));
  expect(boards.getBoard(chat.connectionId)).toBeNull();
  expect(JSON.stringify(first)).not.toMatch(/secret|credential|webhook/i);
  expect(registry.getInstallation(chatBinding.installationId)).toEqual(chatBinding);
});

test("one board has independent Agent slots, retained identity and explicit CAS rebind epochs", () => {
  const { registry, boards, agent } = fixture();
  const board = boards.createBoard({ displayName: "Ops" });
  const other = registry.createAgent({ displayName: "Other", modelId: "fixture:model", capabilityPacks: ["exec"] });
  const a = boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  const b = boards.bindAgent({ boardId: board.boardId, agentId: other.agentId, expectedRevision: null });
  expect(new Set(boards.listAgents(board.boardId))).toEqual(new Set([a, b]));
  expect(a.conversationId).not.toBe(b.conversationId);
  const unbound = boards.unbindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: a.revision });
  expect(unbound.state).toBe("unbound_retained");
  expect(boards.getBinding({ boardId: board.boardId, agentId: agent.agentId })).toEqual(unbound);
  expect(() => boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null })).toThrow(/revision/i);
  expect(() => boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: a.revision })).toThrow(/revision/i);
  const rebound = boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: unbound.revision });
  expect(rebound.installationId).toBe(a.installationId);
  expect(rebound.workspaceId).toBe(a.workspaceId);
  expect(rebound.bindingEpoch).toBeGreaterThan(a.bindingEpoch);
  expect(boards.getBinding({ boardId: board.boardId, agentId: other.agentId })).toEqual(b);
  const again = boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: rebound.revision });
  expect(again.bindingEpoch).toBe(rebound.bindingEpoch + 1);
  const scope = { provider: "board" as const, boardId: board.boardId, installationId: a.installationId, bindingEpoch: a.bindingEpoch, agentId: agent.agentId, operatorId: "owner" };
  const keys = boardTaskKeys({ scope, taskId: "task-1" });
  expect(keys).not.toEqual(boardTaskKeys({ scope: { ...scope, bindingEpoch: again.bindingEpoch }, taskId: "task-1" }));
  expect(keys).not.toEqual(boardTaskKeys({ scope, taskId: "task-2" }));
  for (const key of Object.values(keys)) {
    expect(key).toContain(board.boardId);
    expect(key).toContain(a.installationId);
    expect(key).toContain("task-1");
  }
});

test("QCA, foreign channels, forged fields and implicit reactivation are refused", () => {
  const { registry, boards, agent } = fixture();
  const board = boards.createBoard({ displayName: "Ops" });
  const qca = registry.createAgent({ displayName: "Remote", modelId: "fixture:model", kind: "qca", qcaAgentId: "agent_fixture", qcaEnvironmentId: "env_fixture" });
  expect(() => boards.bindAgent({ boardId: board.boardId, agentId: qca.agentId, expectedRevision: null })).toThrow(/local|QCA/i);
  expect(boards.listAgents(board.boardId)).toEqual([]);
  expect(() => boards.createBoard({ displayName: "Forged", provider: "chat" } as never)).toThrow();
  expect(() => boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId } as never)).toThrow();
  const chat = registry.createConnection({ provider: "chat", displayName: "Chat", clientId: "other-chat", robotCode: "chat", secretRef: "synthetic/chat", secretGeneration: 1 });
  expect(() => boards.bindAgent({ boardId: chat.connectionId, agentId: agent.agentId, expectedRevision: null })).toThrow(/board/i);
});

test("board identity and slots survive a real Registry reopen", () => {
  const { root, registry, credentials, boards, agent } = fixture();
  const board = boards.createBoard({ displayName: "Durable" });
  const binding = boards.bindAgent({ boardId: board.boardId, agentId: agent.agentId, expectedRevision: null });
  const reopened = Registry.open(join(root, "registry.sqlite"));
  try {
    const service = new BoardChannelService({ registry: reopened, credentials });
    expect(service.getBoard(board.boardId)).toEqual(board);
    expect(service.getBinding({ boardId: board.boardId, agentId: agent.agentId })).toEqual(binding);
    expect(credentials.getDingTalkSecret(registry.getConnection(board.boardId)!.secretRef).generation).toBe(1);
  } finally { reopened.close(); }
});
