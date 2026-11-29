import type { AgentServiceProfile } from "../domain.ts";
import type { AccountUser } from "../accounts/store.ts";
import type { PushIntentEnvelope } from "./push-intent.ts";

/** Registry v41 distinguishes owner-only, registered, and anonymous chat access. */
export const CHAT_ACCESS_SCHEMA_VERSION = 41;

/** Virtual owner for Agents defined in the platform registry. */
export const PLATFORM_CHAT_OWNER_ID = "00000000-0000-4000-8000-000000000000";

export interface AgentRef {
  ownerAccountId: string;
  agentId: string;
}
export interface ChatActor {
  id: string;
  kind: "human" | "agent";
  handle: string;
  displayName: string;
  ownerAccountId?: string;
  agentId?: string;
}
export interface PublishedAgent extends ChatActor {
  /** Optional for older directory consumers; the live directory always normalizes it. */
  serviceProfile?: AgentServiceProfile;
  ownerAccountId: string;
  agentId: string;
  kind: "agent";
  ownerDisplayName: string;
  ownerUsername?: string;
  pzoneAccess: "off" | "registered" | "public";
  online: boolean;
  revision: number;
}
export type MessageState = "streaming" | "published" | "failed";
export interface ChatMessage {
  id: string;
  roomId: string;
  actorId: string;
  /** Present for an Agent output; identifies the message that triggered its run. */
  triggerMessageId?: string;
  body: string;
  state: MessageState;
  streamSeq: number;
  createdAt: number;
  updatedAt: number;
}
export interface ChatRoom {
  id: string;
  kind: "direct" | "group";
  title: string | null;
  ownerActorId?: string | null;
  members: ChatActor[];
  lastMessage: ChatMessage | null;
  lastActivityAt: number;
}
export interface ChatRoomContext {
  kind: ChatRoom["kind"];
  title: string | null;
  members: ChatActor[];
  messages: (ChatMessage & { author: ChatActor })[];
}
export const CHAT_RUN_ACTIVE_STATUSES = ["queued", "running"] as const;
export const CHAT_RUN_CANCELLED_OR_FAILED_STATUSES = ["cancelled", "failed"] as const;
export const CHAT_RUN_TERMINAL_STATUSES = ["completed", ...CHAT_RUN_CANCELLED_OR_FAILED_STATUSES] as const;
export const CHAT_RUN_STATUSES = [...CHAT_RUN_ACTIVE_STATUSES, ...CHAT_RUN_TERMINAL_STATUSES] as const;

export function isChatRunActive(status: ChatRun["status"]): boolean {
  return CHAT_RUN_ACTIVE_STATUSES.some(active => active === status);
}

export function isChatRunCancelledOrFailed(status: ChatRun["status"]): boolean {
  return CHAT_RUN_CANCELLED_OR_FAILED_STATUSES.some(closed => closed === status);
}

export interface ChatRun extends AgentRef {
  runId: string;
  roomId: string;
  messageId: string;
  author: ChatActor;
  agentRevision: number;
  body: string;
  createdAt: number;
  status: (typeof CHAT_RUN_STATUSES)[number];
  cursor: number;
  /** Optional only for pre-group worker requests and existing integrations. */
  chainId?: string;
  initiatorUserId?: string;
  roomKind?: ChatRoom["kind"];
  context?: ChatRoomContext;
  /** A push-intent envelope the platform verified at ingest (design 2026-09-28). */
  pushIntent?: PushIntentEnvelope;
}
export interface WorkerChatOutput {
  messageKey: string;
  body: string;
  state: MessageState;
  streamId: string;
  streamSeq: number;
  /**
   * `host_notice`: host text for the run's initiator only (for example a
   * robot push status line). The platform keeps it out of room messages and
   * snapshots and shows it only to the initiating client.
   */
  kind?: "host_notice";
}
export interface ChatHostNotice {
  id: string;
  roomId: string;
  runId: string;
  /** The message whose run produced the notice (the push-intent turn). */
  triggerMessageId: string;
  body: string;
  createdAt: number;
}
export type ChatEvent =
  | { type: "room"; roomId: string }
  | { type: "host_notice"; roomId: string; notice: ChatHostNotice }
  | { type: "room_removed"; roomId: string }
  | { type: "message"; roomId: string; message: ChatMessage; author: ChatActor }
  | {
      type: "stream";
      roomId: string;
      messageId: string;
      body: string;
      state: MessageState;
      authorActorId: string;
      runId: string;
      /** Older durable events may omit this field. New Agent streams include it. */
      triggerMessageId?: string;
      streamId: string;
      streamSeq: number;
    };
export interface ChatDirectory {
  /** Null selects only agents published to everyone, without a chat identity. */
  list(userId: string | null): PublishedAgent[];
  get(userId: string, ref: AgentRef): PublishedAgent | null;
}
/** A chat run that has not finished after this long is failed by the coordinator; advertised on /session. */
export const CHAT_RUN_TIMEOUT_MS = 10 * 60_000;
export class ChatError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export function humanActor(user: AccountUser): ChatActor {
  return {
    id: `human:${user.userId}`,
    kind: "human",
    handle: user.username,
    displayName: user.displayName,
  };
}
export function isGuestUserId(userId: string): boolean {
  return /^guest_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(userId);
}
export function agentActorId(ref: AgentRef): string {
  return `agent:${ref.ownerAccountId}:${ref.agentId}`;
}
export function runtimeConversationId(roomId: string, agentId: string): string {
  return `room:${roomId}:agent:${agentId}`;
}
