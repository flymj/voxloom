import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ChannelConnection, ConversationInstallation } from "../../domain.ts";
import { opsTaskIdSchema, opsTaskScopeSchema, opsTaskTimeSchema } from "../../ops/ops-task-schema.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import { RevisionConflictError, type Registry } from "../../storage/registry.ts";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const boardSlotSchema = z.object({ boardId: uuid, agentId: uuid }).strict();
export const boardBindSchema = boardSlotSchema.extend({ expectedRevision: revision.nullable() }).strict();
export const boardUnbindSchema = boardSlotSchema.extend({ expectedRevision: revision }).strict();
export const boardCreateSchema = z.object({ displayName: z.string().trim().min(1).max(120)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/u) }).strict();
export type BoardCreateInput = z.input<typeof boardCreateSchema>;
export type BoardSlotInput = z.input<typeof boardSlotSchema>;
export type BoardBindInput = z.input<typeof boardBindSchema>;
export type BoardUnbindInput = z.input<typeof boardUnbindSchema>;
export interface Board {
  provider: "board";
  boardId: string;
  displayName: string;
  enabled: boolean;
  revision: number;
}
export interface BoardAgentBinding {
  boardId: string;
  agentId: string;
  conversationId: string;
  installationId: string;
  workspaceId: string;
  bindingEpoch: number;
  state: ConversationInstallation["state"];
  enabled: boolean;
  revision: number;
}
export interface BoardChannelServiceOptions {
  registry: Registry;
  credentials: CredentialStore;
  now?: () => number;
}

/** Stable slot identity, never shared with another board or channel. */
export function boardConversationId(boardId: string, agentId: string): string {
  const slot = boardSlotSchema.parse({ boardId, agentId });
  return `board:${slot.boardId}:agent:${slot.agentId}`;
}

/** Task-local source and session identities. These are NOT conversation run keys. */
export function boardTaskKeys(input: { scope: z.input<typeof opsTaskScopeSchema>; taskId: string }): {
  sourceKey: string; sessionKey: string;
} {
  const { scope, taskId } = z.object({ scope: opsTaskScopeSchema, taskId: opsTaskIdSchema }).strict().parse(input);
  const identity = `board:${scope.boardId}:installation:${scope.installationId}:epoch:${scope.bindingEpoch}:task:${taskId}`;
  return { sourceKey: `${identity}:source`, sessionKey: `${identity}:session` };
}

/** Internal board configuration only. No webhook, inbox, conversation output or Runtime port. */
export class BoardChannelService {
  constructor(private readonly options: BoardChannelServiceOptions) {}

  createBoard(input: BoardCreateInput): Board {
    const { displayName } = boardCreateSchema.parse(input);
    const connectionId = randomUUID();
    const secretRef = `board/${connectionId}`;
    // Credential mutex precedes the Registry transaction. The identity is internal,
    // not a DingTalk connection; no transport can use it as an external webhook.
    const connection = this.options.credentials.putDingTalkSecretAndCommit(secretRef, randomBytes(32).toString("base64url"),
      secretGeneration => this.options.registry.atomic(() => this.options.registry.createConnection({
        connectionId, provider: "board", displayName, clientId: `voxloom-board:${connectionId}`,
        robotCode: "board", secretRef, secretGeneration,
      })));
    return boardView(connection);
  }

  listBoards(): Board[] {
    return this.options.registry.listConnections().filter(connection => connection.provider === "board").map(boardView);
  }

  getBoard(boardId: string): Board | null {
    const connection = this.options.registry.getConnection(uuid.parse(boardId));
    return connection?.provider === "board" ? boardView(connection) : null;
  }

  listAgents(boardId: string): BoardAgentBinding[] {
    const board = this.requireBoard(boardId);
    return this.options.registry.listInstallations()
      .filter(item => item.provider === "board" && item.connectionId === board.boardId &&
        item.conversationId === boardConversationId(board.boardId, item.agentId))
      .map(bindingView);
  }

  /** Retained slots remain readable after unbinding, including for lost-response recovery. */
  getBinding(input: BoardSlotInput): BoardAgentBinding | null {
    const { boardId, agentId } = boardSlotSchema.parse(input);
    this.requireBoard(boardId);
    const item = this.options.registry.findInstallation("board", boardId, boardConversationId(boardId, agentId));
    if (item === null) return null;
    if (item.agentId !== agentId) throw new Error("Board slot identity mismatch");
    return bindingView(item);
  }

  /** null means a new slot only. EVERY existing slot requires explicit CAS and advances its epoch. */
  bindAgent(input: BoardBindInput): BoardAgentBinding {
    const { boardId, agentId, expectedRevision } = boardBindSchema.parse(input);
    return this.options.registry.atomic(() => {
      const board = this.requireBoard(boardId);
      if (!board.enabled) throw new Error("Board is disabled");
      const agent = this.options.registry.getAgent(agentId);
      if (agent === null || !agent.enabled || agent.kind !== "local") throw new Error("Board requires an active local Agent; QCA is unsupported");
      const previous = this.getBinding({ boardId, agentId });
      if ((previous?.revision ?? null) !== expectedRevision) throw new RevisionConflictError("Board binding revision conflict");
      if (previous !== null) {
        return bindingView(this.options.registry.rebindInstallation(previous.installationId, agentId, expectedRevision!));
      }
      const conversationId = boardConversationId(boardId, agentId);
      this.options.registry.discover({ provider: "board", connectionId: boardId, conversationId,
        conversationKind: "direct", displayName: board.displayName,
        seenAt: opsTaskTimeSchema.parse((this.options.now ?? Date.now)()) });
      return bindingView(this.options.registry.bindGroup(boardId, conversationId, agentId, null));
    });
  }

  unbindAgent(input: BoardUnbindInput): BoardAgentBinding {
    const { boardId, agentId, expectedRevision } = boardUnbindSchema.parse(input);
    return this.options.registry.atomic(() => {
      const binding = this.getBinding({ boardId, agentId });
      if (binding === null) throw new Error("Board binding not found");
      return bindingView(this.options.registry.unbindInstallation(binding.installationId, expectedRevision));
    });
  }

  private requireBoard(boardId: string): Board {
    const board = this.getBoard(boardId);
    if (board === null) throw new Error("Board not found");
    return board;
  }
}

function boardView(connection: ChannelConnection): Board {
  return { provider: "board", boardId: connection.connectionId, displayName: connection.displayName,
    enabled: connection.enabled, revision: connection.revision };
}
function bindingView(item: ConversationInstallation): BoardAgentBinding {
  return { boardId: item.connectionId, agentId: item.agentId, conversationId: item.conversationId,
    installationId: item.installationId, workspaceId: item.workspaceId, bindingEpoch: item.bindingEpoch,
    state: item.state, enabled: item.enabled, revision: item.revision };
}
