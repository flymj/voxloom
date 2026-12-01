import type {
  ChannelConnection,
  ChannelEvent,
  FeedbackEvent,
  OutboundMessage,
} from "../domain.ts";

export interface InboundAcceptance {
  inboxId: string;
  duplicate: boolean;
}

export interface SendTarget {
  connectionId: string;
  conversationId: string;
  inboundTransportEventId: string;
}

export interface MessageTarget extends SendTarget {
  conversationKind: "group" | "direct";
  senderId: string;
  /** Asking user's display name; DingTalk group card delivery turns it into a real @ mention. */
  senderDisplayName?: string;
  addressing?: "conversation" | "originator";
  // null denotes a proactive send: inboundTransportEventId may be a local
  // delivery identity rather than a provider message that can be replied to.
  replyToMessageId?: string | null;
  /** DingTalk topic-group thread mount id; distinct from replyToMessageId (path selection). */
  openRepliedMsgId?: string;
  /** Host-frozen onboarding receiver; adapters must compare the actual bot used for the send. */
  expectedDingTalkBot?: { clientId: string; robotCode: string };
}

export interface ChannelCapabilities {
  /** Verified upper bound for one streaming card's content, tied to this connection/template. */
  streamingMaxChars?: number;
  /** Template renders five independently updated non-streaming progress rows. */
  structuredProgress?: boolean;
  reaction: boolean;
  streamingMessage: boolean;
  directSend: boolean;
  nativeReply: boolean;
  finalizedResultCard: boolean;
  feedbackActions: boolean;
  templateRevision: string | null;
  templateDigest: string | null;
}

export type FinalizedPresentation =
  | { kind: "text"; text: string; format: "text" | "markdown"; title?: string }
  | {
      kind: "result_card";
      title: string;
      body: string;
      responseId: string;
      feedback: readonly ["positive", "negative"];
      generationMeta?: string;
      attachments?: readonly string[];
    };

export interface FinalizedSend {
  target: MessageTarget;
  idempotencyKey: string;
  replyToMessageId: string;
  presentation: FinalizedPresentation;
}

export interface StreamStart {
  progress?: readonly string[];
  target: MessageTarget;
  streamId: string;
  templateId: string;
  contentKey: string;
  content: string;
  title: string;
  feedbackEnabled: boolean;
  /** The card segment awaits a reply; this does not terminate the task. */
  waitingForInput?: boolean;
  questionInteraction?: { token: string; choices: readonly string[] };
  generationMeta?: string;
  attachments?: readonly string[];
}

export interface StreamUpdate {
  progress?: readonly string[];
  connectionId: string;
  streamId: string;
  operationId: string;
  contentKey: string;
  content: string;
  full: boolean;
  final: boolean;
  error: boolean;
  /** Business failure, independent of the transport flag that may hide the body. */
  terminalStatus?: "failed";
  /** Stop the writing indicator while the same task awaits a reply. */
  waitingForInput?: boolean;
  questionInteraction?: { token: string; choices: readonly string[] };
  generationMeta?: string;
  attachments?: readonly string[];
}

export interface StreamedMessagePort {
  capabilities(connectionId: string): ChannelCapabilities;
  react(target: MessageTarget): Promise<string | void>;
  removeReaction(target: MessageTarget, reactionReceipt?: string): Promise<void>;
  startStream(input: StreamStart): Promise<void>;
  updateStream(input: StreamUpdate): Promise<void>;
}

export interface SendReceipt {
  providerMessageId: string;
  mode: "reply_capability" | "native_reply" | "proactive";
}

/** Raw provider outcome of a failed send, for the delivery attempt record: HTTP status and the provider's own error code. */
export interface ChannelSendFailureInfo {
  httpStatus?: number | undefined;
  providerCode?: string | undefined;
  /** The request left the process and no definite answer came back: the message may have been delivered (never set for a call that provably sent nothing). */
  outcomeUnknown?: boolean | undefined;
}

export class ChannelSendError extends Error {
  readonly httpStatus: number | undefined;
  readonly providerCode: string | undefined;
  /** True when the send may have reached the channel although it reported failure. A permanent classification is never unknown. */
  readonly outcomeUnknown: boolean;
  constructor(
    readonly classification: "transient" | "permanent",
    message: string,
    readonly diagnosticCode?: string,
    info: ChannelSendFailureInfo = {},
  ) {
    super(message);
    this.name = "ChannelSendError";
    this.httpStatus = info.httpStatus;
    this.providerCode = info.providerCode;
    this.outcomeUnknown = info.outcomeUnknown === true && classification === "transient";
  }
}

export class ChannelReactionError extends Error {
  constructor(
    readonly outcome: "not_applied" | "unknown",
    message: string,
  ) {
    super(message);
    this.name = "ChannelReactionError";
  }
}

export interface ChannelHealth {
  state: "stopped" | "connecting" | "ready" | "degraded";
  detail: string;
  updatedAt: number;
}

export interface InboundMedia {
  mime: string;
  bytes: Uint8Array;
}

export interface InboundMediaRequest {
  connectionId: string;
  downloadCode: string;
  kind: "image" | "file";
  // Provider message identity some channels need to resolve attachments
  // (Feishu downloads resources relative to the originating message).
  messageId?: string;
}

export interface OutboundFileSend {
  target: MessageTarget;
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export interface ChannelAdapter extends StreamedMessagePort {
  connect(connection: ChannelConnection): Promise<void>;
  disconnect(connectionId: string): Promise<void>;
  send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt>;
  /**
   * A plain conversation message that never becomes a card. Used for the tail
   * of an answer the card cannot render and for a stream whose existing card
   * can no longer be updated: creating another card would duplicate the task.
   */
  sendPlain?(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt>;
  sendFinalized(input: FinalizedSend): Promise<SendReceipt>;
  health(connectionId: string): ChannelHealth;
  // Resolves an inbound attachment reference (for example a DingTalk
  // downloadCode) into raw bytes. Absent on channels without media support.
  fetchInboundMedia?(input: InboundMediaRequest): Promise<InboundMedia>;
  // Delivers a binary file as a native channel file message. Absent on
  // channels without upload support.
  sendFile?(input: OutboundFileSend): Promise<SendReceipt>;
}

export type AcceptInbound = (event: ChannelEvent) => Promise<InboundAcceptance>;
export type AcceptFeedback = (event: FeedbackEvent) => Promise<InboundAcceptance>;


export interface QuestionCardActionEvent {
  /** Authenticated adapter identity, never callback-supplied data. */
  receiver: { clientId: string; robotCode: string };
  connectionId: string;
  providerEventId: string;
  streamId: string;
  actorId: string;
  token: string;
  choiceIndex: number;
  occurredAt: number;
}
export type AcceptQuestionAction = (event: QuestionCardActionEvent) => Promise<{ accepted: boolean; duplicate: boolean }>;
