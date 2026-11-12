import type { FinalizedPresentation } from "../contracts.ts";
import type { WorkbenchApprovalCard, WorkbenchTaskState, WorkbenchTaskStatus } from "./private-store.ts";

export const WORKBENCH_CLIENT_ID = "voxloom-workbench";
export const WORKBENCH_ROBOT_CODE = "workbench";
export const WORKBENCH_TEMPLATE_ID = "workbench-stream";
export const WORKBENCH_CONTENT_KEY = "content";
export const WORKBENCH_DEFAULT_PORT = 47_823;
export const WORKBENCH_SENDER_ID = "local-operator";
export const WORKBENCH_SENDER_NAME = "我";

export function isWorkbenchOperator(senderId: string): boolean {
  return senderId === WORKBENCH_SENDER_ID;
}

export interface WorkbenchIngestInput {
  connectionId: string;
  conversationId: string;
  text: string;
  conversationTitle?: string;
  senderId?: string;
  senderDisplayName?: string;
}

export function workbenchConversationId(agentId: string): string {
  return `agent:${agentId}`;
}

export function parseWorkbenchAgentId(conversationId: string): string | null {
  if (!conversationId.startsWith("agent:")) return null;
  const agentId = conversationId.slice("agent:".length);
  return agentId === "" ? null : agentId;
}

export function mintWorkbenchToken(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

export interface WorkbenchStoredMessage {
  messageId: string;
  direction: "inbound" | "assistant";
  actorId: string;
  actorDisplayName: string;
  text: string;
  messageType: string;
  occurredAt: number;
  /** An approval card of a private task (messageType `approval_card`); host-rendered data, shown as text. */
  card?: WorkbenchApprovalCard;
}

/** What a conversation is doing right now, so a reload shows it at once. */
export interface WorkbenchLiveState {
  /** An ordinary conversation still waiting for its reply (set when a message is accepted, cleared when output arrives). */
  busy: { label: string; since: number } | null;
  /** A private task that has not ended. */
  task: WorkbenchTaskStatus | null;
  /** The answer text a private task has streamed so far; never stored, gone once the stored message arrives. */
  stream: { streamId: string; content: string } | null;
}

export type WorkbenchPushEvent =
  | {
    type: "snapshot";
    conversationId: string;
    messages: WorkbenchStoredMessage[];
    busy?: WorkbenchLiveState["busy"];
    task?: WorkbenchLiveState["task"];
    stream?: WorkbenchLiveState["stream"];
  }
  | {
    type: "start";
    conversationId: string;
    streamId: string;
    content: string;
    title: string;
    generationMeta?: string;
  }
  | {
    type: "delta";
    conversationId: string;
    streamId: string;
    content: string;
    final: boolean;
    error: boolean;
    generationMeta?: string;
  }
  | {
    type: "message";
    conversationId: string;
    providerMessageId: string;
    content: string;
    format: "text" | "markdown";
  }
  | {
    type: "inbound";
    conversationId: string;
    inboxId: string;
    text: string;
    senderId: string;
    senderDisplayName: string;
  }
  | {
    type: "status";
    conversationId: string;
    phase: "thinking";
    label: string;
  }
  | {
    // A private task's running state; `done` clears it (result, failure or cancel delivered).
    type: "status";
    conversationId: string;
    phase: "task";
    requestId: string;
    state: WorkbenchTaskState | "done";
    since: number;
    step: string;
    /** Up to two earlier progress sentences, shown dimmer under the step; absent from older hosts. */
    recent?: string[];
  }
  | {
    type: "approval";
    conversationId: string;
    card: WorkbenchApprovalCard;
  }
  // No longer emitted; kept so clients built against the event type still compile.
  | {
    type: "peer";
    conversationId: string;
    agentId: string;
    displayName: string;
    text: string;
  }
  | {
    type: "finalized";
    conversationId: string;
    providerMessageId: string;
    presentation: FinalizedPresentation;
  };

export class WorkbenchHub {
  readonly #subscribers = new Map<string, Set<(event: WorkbenchPushEvent) => void>>();

  subscribe(
    conversationId: string,
    listener: (event: WorkbenchPushEvent) => void,
  ): () => void {
    let set = this.#subscribers.get(conversationId);
    if (set === undefined) {
      set = new Set();
      this.#subscribers.set(conversationId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.#subscribers.delete(conversationId);
    };
  }

  publish(event: WorkbenchPushEvent): void {
    for (const listener of this.#subscribers.get(event.conversationId) ?? []) {
      listener(event);
    }
  }
}
