import { taskProgressParams } from "./task-progress.ts";
import { normalizeDingTalkQuestionAction } from "./payload.ts";
import {
  DWClient,
  EventAck,
  TOPIC_ROBOT,
  type DWClientDownStream,
} from "dingtalk-stream";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve, sep } from "node:path";
import { InboundMediaError } from "../../media/inbound-media-error.ts";

import type {
  AcceptInbound,
  AcceptFeedback,
  AcceptQuestionAction,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelHealth,
  FinalizedSend,
  InboundMedia,
  InboundMediaRequest,
  MessageTarget,
  OutboundFileSend,
  SendReceipt,
  StreamStart,
  StreamUpdate,
} from "../contracts.ts";
import type { FinalizedPresentation } from "../contracts.ts";
import { ChannelSendError } from "../contracts.ts";
import type { ChannelConnection, OutboundMessage } from "../../domain.ts";
import {
  effectiveCodingCardTemplateId,
  effectiveStreamingCardTemplateId,
} from "../../domain.ts";
import type { CredentialStore } from "../../secrets/credential-store.ts";
import {
  installRedactingConsole,
  redactSensitiveText,
} from "../../secrets/credential-store.ts";
import {
  DingTalkOpenApi,
  DINGTALK_OTO_NOT_ALLOWED,
  DingTalkDeliveryError,
  isOutcomeUnknown,
  loopArrayParam,
  type DingTalkOpenApiPort,
} from "./openapi.ts";
import {
  fetchDingTalkAccessToken,
  type DingTalkAccessTokenInput,
} from "./ipv4-transport.ts";
import {
  taskCardPolicy,
  taskCardVerdictForIdentity,
  type TaskCardVerdict,
} from "../../accounts/personal-tools/run-events/e0-verdict.ts";
import {
  fetchDingTalkMessageFile,
  type MessageFileFetcher,
} from "./media.ts";
import {
  DINGTALK_MEDIA_MAX_BYTES,
  dingTalkImageContentType,
  sanitizeMediaFilename,
} from "./media-upload.ts";
import { normalizeDingTalkCallback } from "./payload.ts";
import { normalizeDingTalkFeedback } from "./payload.ts";
import {
  DiagnosticDingTalkStreamClient,
  formatConnectionDiagnostic,
  type DingTalkConnectionDiagnostic,
  type DingTalkStreamLiveness,
} from "./stream-diagnostics.ts";

/** The raw HTTP status and DingTalk error code of a failed call, for the delivery attempt record. */
function providerInfo(error: unknown): { httpStatus?: number | undefined; providerCode?: string | undefined; outcomeUnknown?: boolean | undefined } {
  // The unknown-outcome mark is set by the OpenAPI client on any error of a call that left the process and was not answered
  // definitely (transport error or timeout after dispatch, unreadable 200, 5xx); a plain transport Error carries only the mark.
  const unknown = isOutcomeUnknown(error) ? { outcomeUnknown: true } : {};
  return error instanceof DingTalkDeliveryError ? { httpStatus: error.httpStatus, providerCode: error.providerCode, ...unknown } : unknown;
}

const TOKEN_CACHE_MS = 90 * 60 * 1_000;
export const DINGTALK_CARD_CALLBACK_TOPIC = "/v1.0/card/instances/callback";

export interface DingTalkStreamFrame {
  headers: { messageId: string };
  data: string;
}

export interface DingTalkStreamClient {
  connected: boolean;
  reconnecting: boolean;
  readonly lastConnectionDiagnostic?: DingTalkConnectionDiagnostic | undefined;
  /** Frame and heartbeat liveness; clients without it are judged by `connected` only. */
  liveness?(): DingTalkStreamLiveness;
  registerCallbackListener(
    topic: string,
    callback: (frame: DingTalkStreamFrame) => void | Promise<void>,
  ): this;
  registerAllEventListener(
    callback: () =>
      | { status: "SUCCESS" | "LATER" }
      | Promise<{ status: "SUCCESS" | "LATER" }>,
  ): this;
  connect(): Promise<void>;
  disconnect(): void;
  socketCallBackResponse(messageId: string, body: unknown): void;
  getAccessToken(): Promise<unknown>;
}

export type DingTalkClientFactory = (
  connection: ChannelConnection,
  clientSecret: string,
) => DingTalkStreamClient;

export type AccessTokenFetcher = (
  input: DingTalkAccessTokenInput,
) => Promise<string>;

interface HealthSink {
  (connectionId: string, health: ChannelHealth): void;
}

export interface DingTalkAdapterOptions {
  /** Recheck host-owned recurring delivery consent immediately before each card network operation. */
  streamDeliveryAllowed?: (streamId: string) => boolean;
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  acceptInbound: AcceptInbound;
  acceptFeedback?: AcceptFeedback;
  acceptQuestionAction?: AcceptQuestionAction;
  openApi?: DingTalkOpenApiPort;
  clientFactory?: DingTalkClientFactory;
  // OpenAPI access tokens go through the IPv4-pinned transport by default
  // (see ipv4-transport.ts); the stream SDK token endpoint is legacy and
  // cannot be pinned.
  accessTokenFetcher?: AccessTokenFetcher;
  messageFileFetcher?: MessageFileFetcher;
  now?: () => number;
  onHealth?: HealthSink;
  /**
   * Heartbeat-stall watchdog timers (default: global setInterval/clearInterval, unref'd).
   * Handles are opaque so tests can inject a fake clock.
   */
  timers?: {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
  /**
   * Heartbeat-stall threshold: reconnect only after no frame, heartbeat or new
   * connection for this long, and only when the client reports heartbeats.
   * Silence alone never reconnects. Default 90_000, or
   * VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS (preferred) /
   * VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS (legacy).
   */
  streamIdleTimeoutMs?: number;
  /**
   * Advertise finalized result cards and feedback actions after the template
   * has been published and verified. This flag does not choose the outbound
   * transport: a resolved card template always uses sendFinalizedCard.
   */
  finalizedCardsEnabled?: boolean;
  // Local markdown image references are only read and uploaded while their
  // realpath stays inside one of these roots; every other reference stays
  // inline so policy rejections and upload failures remain visible to the
  // reader. Defaults to VOXLOOM_DINGTALK_MEDIA_ROOTS (path-delimiter
  // separated); without it local uploads are disabled.
  localMediaRoots?: readonly string[];
  mediaMaxBytes?: number;
  taskCardVerdict?: TaskCardVerdict | null;
  streams?: TaskStreamReceiptStore | null;
}

export interface TaskStreamReceiptStore {
  streamRecord(streamId: string): {
    connectionId: string;
    createState: string;
    providerReceipt: string | null;
  } | null;
  pendingStreamIds?(): readonly string[];
}

interface ConnectionState {
  connection: ChannelConnection;
  client: DingTalkStreamClient;
  clientSecret: string;
  watchdog: unknown;
  /** A forced reconnect is in flight; never start a second one. */
  forcing: boolean;
  /** Forced reconnects since the last proof of life that followed one. */
  forcedAttempts: number;
  nextForceAt: number;
  lastForcedAt: number | null;
  idle: boolean;
}

// The SDK pings every 8 s. This fallback allows roughly 11 missed pongs;
// normal heartbeat termination/reconnect remains owned by the SDK.
export const DEFAULT_STREAM_HEARTBEAT_STALL_MS = 90_000;
const WATCHDOG_INTERVAL_MS = 10_000;
const FORCE_BACKOFF_BASE_MS = 30_000;
const FORCE_BACKOFF_MAX_MS = 5 * 60_000;

function envHeartbeatStallMs(): number | undefined {
  const value = Number(process.env.VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS
    ?? process.env.VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

interface CachedMediaId {
  value: string;
  expiresAt: number;
}

interface StreamMediaState {
  attachments: string[];
  publishedSignature: string;
  updatedAt: number;
}

export function defaultClientFactory(
  connection: Pick<ChannelConnection, "clientId">,
  clientSecret: string,
): DingTalkStreamClient {
  installRedactingConsole([clientSecret]);
  return new DiagnosticDingTalkStreamClient({
    clientId: connection.clientId,
    clientSecret,
    autoReconnect: true,
    // Transport ping/pong: the SDK pings every heartbeat_interval (8 s) and
    // terminates the socket when no pong arrived since the previous ping, so a
    // half-open socket is dropped within 8-16 s and `close` triggers the SDK's
    // own reconnect. The adapter's watchdog is a fallback if that path stalls.
    keepAlive: true,
    debug: false,
    maxPendingCallbackHandlers: 20,
    maxPendingEventHandlers: 20,
  } as unknown as ConstructorParameters<typeof DWClient>[0]) as unknown as DingTalkStreamClient;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MARKDOWN_FENCE_PATTERN = /^ {0,3}(?:```|~~~)/;

export interface MarkdownImageReference {
  match: string;
  url: string;
}

export interface ExtractedMarkdownImages {
  text: string;
  urls: string[];
  references: readonly MarkdownImageReference[];
  textWithRestored(failedUrls: readonly string[]): string;
}

type LineSegment =
  | { kind: "literal"; text: string }
  | { kind: "image"; match: string; url: string; local: boolean };

function skipTitle(line: string, start: number): number {
  const quote = line[start];
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      i += 1;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseImageAt(
  line: string,
  start: number,
): { match: string; url: string; end: number } | null {
  let i = start + 2;
  while (i < line.length && line[i] !== "]") {
    if (line[i] === "\\") i += 1;
    i += 1;
  }
  if (i >= line.length || line[i + 1] !== "(") return null;
  i += 2;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  let url = "";
  if (line[i] === "<") {
    const close = line.indexOf(">", i + 1);
    if (close === -1) return null;
    url = line.slice(i + 1, close);
    i = close + 1;
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
    if (line[i] === "\"" || line[i] === "'") {
      const titleEnd = skipTitle(line, i);
      if (titleEnd === -1) return null;
      i = titleEnd;
    }
  } else {
    let depth = 0;
    let dest = "";
    let closed = false;
    while (i < line.length) {
      const ch = line[i];
      if (ch === undefined) return null;
      if (ch === "\\") {
        const escaped = line[i + 1];
        if (escaped === undefined) return null;
        dest += escaped;
        i += 2;
        continue;
      }
      if (ch === "(") {
        depth += 1;
        dest += ch;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) {
          closed = true;
          break;
        }
        depth -= 1;
        dest += ch;
        i += 1;
        continue;
      }
      if (
        (ch === "\"" || ch === "'") &&
        dest.trim() !== "" &&
        /\s$/.test(dest)
      ) {
        const titleEnd = skipTitle(line, i);
        if (titleEnd === -1) return null;
        i = titleEnd;
        closed = true;
        break;
      }
      dest += ch;
      i += 1;
    }
    if (!closed) return null;
    url = dest.trim();
  }
  if (line[i] !== ")") return null;
  return { match: line.slice(start, i + 1), url, end: i + 1 };
}

function isLocalImageReference(url: string): boolean {
  // Scheme-less and single-slash paths are local. Anything with a scheme
  // (including Windows drive letters like C:\) counts as remote; VoxLoom
  // only deploys on macOS/Linux today.
  if (url === "" || url.startsWith("//")) return false;
  return /^([a-z][a-z0-9+.-]*):/i.exec(url) === null;
}

function scanLineImages(line: string): LineSegment[] {
  const segments: LineSegment[] = [];
  let literal = "";
  const flush = () => {
    if (literal !== "") {
      segments.push({ kind: "literal", text: literal });
      literal = "";
    }
  };
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === undefined) break;
    if (ch === "`") {
      let run = 0;
      while (line[i + run] === "`") run += 1;
      const closer = line.indexOf("`".repeat(run), i + run);
      if (closer === -1) {
        literal += line.slice(i);
        break;
      }
      literal += line.slice(i, closer + run);
      i = closer + run;
      continue;
    }
    if (ch === "\\") {
      literal += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "!") {
      const parsed = parseImageAt(line, i);
      if (parsed !== null) {
        flush();
        const url = parsed.url.trim();
        segments.push({
          kind: "image",
          match: parsed.match,
          url,
          local: isLocalImageReference(url),
        });
        i = parsed.end;
        continue;
      }
    }
    literal += ch;
    i += 1;
  }
  flush();
  return segments;
}

// DingTalk's markdown component cannot render local or intranet image paths,
// so those references are lifted out of the text and delivered as uploaded
// card media instead. Code fences, inline code spans and escaped literals are
// left untouched: quoted markdown examples must survive verbatim.
export function extractLocalMarkdownImages(
  content: string,
): ExtractedMarkdownImages {
  const rendered: LineSegment[][] = [];
  const references: MarkdownImageReference[] = [];
  let fenced = false;
  for (const line of content.split("\n")) {
    if (MARKDOWN_FENCE_PATTERN.test(line)) {
      fenced = !fenced;
      rendered.push([{ kind: "literal", text: line }]);
      continue;
    }
    if (fenced) {
      rendered.push([{ kind: "literal", text: line }]);
      continue;
    }
    const segments = scanLineImages(line);
    for (const segment of segments) {
      if (segment.kind === "image" && segment.local) {
        references.push({ match: segment.match, url: segment.url });
      }
    }
    rendered.push(segments);
  }
  const render = (failed: ReadonlySet<string>) => rendered
    .map((segments) => segments
      .map((segment) => segment.kind === "literal"
        ? segment.text
        : segment.local && !failed.has(segment.url)
        ? ""
        : segment.match)
      .join(""))
    .join("\n");
  return {
    text: render(new Set()),
    urls: references.map((reference) => reference.url),
    references,
    textWithRestored: (failedUrls) => render(new Set(failedUrls)),
  };
}

const STREAM_MEDIA_TTL_MS = 6 * 60 * 60 * 1_000;
const MEDIA_ID_CACHE_MS = STREAM_MEDIA_TTL_MS;
const MEDIA_ID_CACHE_LIMIT = 256;
const STREAM_MEDIA_LIMIT = 128;
const MAX_CARD_IMAGES = 8;
const UPLOAD_CONCURRENCY = 4;

// Local card image uploads stay disabled until the daemon operator opts in
// with VOXLOOM_DINGTALK_MEDIA_ROOTS (path-delimiter separated): the default
// must never expose the whole working tree to card-rendered uploads.
export function defaultDingTalkLocalMediaRoots(): string[] {
  const configured = (process.env.VOXLOOM_DINGTALK_MEDIA_ROOTS ?? "").trim();
  if (configured === "") return [];
  return configured
    .split(delimiter)
    .filter((root) => root.trim() !== "")
    .map(expandLocalPath);
}

function expandLocalPath(value: string): string {
  const expanded = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  return resolve(expanded);
}

function streamMediaSignature(attachments: readonly string[]): string {
  return JSON.stringify(attachments);
}

// Eviction only removes an optimization: the next update recovers with a snapshot.
function rememberTaskStreamValue<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > 128) cache.delete(cache.keys().next().value!);
}

function mergeTaskContent(previous: string | null, input: StreamUpdate): string {
  return previous === null || input.full ? input.content : previous + input.content;
}

/** The verified limit bounds each streaming request, not the accumulated answer. */
function taskContentChunks(content: string, maxChars?: number): string[] {
  if (maxChars === undefined) return [content];
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) {
    throw new ChannelSendError("permanent", "DingTalk task card streaming limit is invalid", "robot_content_rejected");
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < content.length;) {
    let end = Math.min(offset + maxChars, content.length);
    // Do not split a surrogate pair between JSON requests.
    if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1]!) && /[\uDC00-\uDFFF]/u.test(content[end]!)) end -= 1;
    if (end === offset) throw new ChannelSendError("permanent", "DingTalk task card streaming limit cannot fit a character", "robot_content_rejected");
    chunks.push(content.slice(offset, end));
    offset = end;
  }
  return chunks.length === 0 ? [""] : chunks;
}

function taskChunkOperationId(operationId: string, full: boolean, chunks: readonly string[], index: number): string {
  // A lost append base retries as a full snapshot. Its wire payload must not
  // reuse an ID that the provider already acknowledged for an earlier delta.
  const hex = createHash("sha256").update(JSON.stringify([operationId, full, chunks, index])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly #streamDeliveryAllowed: DingTalkAdapterOptions["streamDeliveryAllowed"];
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #acceptInbound: AcceptInbound;
  readonly #acceptFeedback: AcceptFeedback;
  readonly #acceptQuestionAction: AcceptQuestionAction | undefined;
  readonly #openApi: DingTalkOpenApiPort;
  readonly #clientFactory: DingTalkClientFactory;
  readonly #accessTokenFetcher: AccessTokenFetcher;
  readonly #messageFileFetcher: MessageFileFetcher;
  readonly #now: () => number;
  readonly #mediaIds = new Map<string, CachedMediaId>();
  readonly #streamMedia = new Map<string, StreamMediaState>();
  readonly #streamQueues = new Map<string, Promise<unknown>>();
  readonly #localMediaRoots: readonly string[];
  readonly #mediaMaxBytes: number;
  readonly #onHealth: HealthSink | undefined;
  readonly #timers: NonNullable<DingTalkAdapterOptions["timers"]>;
  readonly #heartbeatStallMs: number;
  readonly #finalizedCardsEnabled: boolean;
  readonly #connections = new Map<string, ConnectionState>();
  readonly #tokens = new Map<string, CachedToken>();
  readonly #health = new Map<string, ChannelHealth>();
  readonly #taskStreams = new Map<string, string>();
  readonly #questionMetadata = new Map<string, string>();
  readonly #taskUpdateAt = new Map<string, number>();
  readonly #taskPending = new Map<string, StreamUpdate>();
  // Only acknowledged provider snapshots are a safe base for incremental updates.
  readonly #taskContent = new Map<string, string>();
  readonly #taskProgress = new Map<string, string>();
  readonly #taskAttempt = new Map<string, { operationId: string; snapshot: string; chunks: string[]; full: boolean; nextChunk: number }>();
  readonly #taskCardVerdict: TaskCardVerdict | null;
  readonly #streams: TaskStreamReceiptStore | null;

  constructor(options: DingTalkAdapterOptions) {
    this.#streamDeliveryAllowed = options.streamDeliveryAllowed;
    this.#credentials = options.credentials;
    this.#acceptInbound = options.acceptInbound;
    this.#acceptQuestionAction = options.acceptQuestionAction;
    this.#acceptFeedback = options.acceptFeedback ?? (async () => ({
      inboxId: "feedback-unhandled",
      duplicate: false,
    }));
    this.#openApi = options.openApi ?? new DingTalkOpenApi();
    this.#clientFactory = options.clientFactory ?? defaultClientFactory;
    this.#accessTokenFetcher = options.accessTokenFetcher ?? fetchDingTalkAccessToken;
    this.#messageFileFetcher = options.messageFileFetcher ?? fetchDingTalkMessageFile;
    this.#now = options.now ?? Date.now;
    this.#onHealth = options.onHealth;
    this.#timers = options.timers ?? {
      setInterval: (callback, ms) => {
        const handle = setInterval(callback, ms);
        handle.unref?.();
        return handle;
      },
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    };
    this.#heartbeatStallMs = options.streamIdleTimeoutMs ?? envHeartbeatStallMs() ?? DEFAULT_STREAM_HEARTBEAT_STALL_MS;
    this.#finalizedCardsEnabled = options.finalizedCardsEnabled ?? false;
    this.#localMediaRoots = options.localMediaRoots !== undefined
      ? options.localMediaRoots.map(expandLocalPath)
      : defaultDingTalkLocalMediaRoots();
    this.#mediaMaxBytes = options.mediaMaxBytes ?? DINGTALK_MEDIA_MAX_BYTES;
    this.#taskCardVerdict = options.taskCardVerdict ?? null;
    this.#streams = options.streams ?? null;
  }

  async connect(connection: ChannelConnection): Promise<void> {
    if (connection.provider !== "dingtalk") {
      throw new Error(`unsupported channel provider ${connection.provider}`);
    }
    if (this.#connections.has(connection.connectionId)) {
      throw new Error(`DingTalk connection ${connection.connectionId} is already connected`);
    }
    for (const state of this.#connections.values()) {
      if (state.connection.clientId === connection.clientId) {
        throw new Error(`DingTalk ClientID ${connection.clientId} already has a live client`);
      }
    }

    const credential = this.#credentials.getDingTalkSecret(connection.secretRef);
    if (credential.generation !== connection.secretGeneration) {
      throw new Error(
        `DingTalk credential generation mismatch for ${connection.connectionId}`,
      );
    }
    const clientSecret = credential.value;
    this.#setHealth(connection.connectionId, "connecting", "");
    let state: ConnectionState | null = null;
    try {
      const client = this.#clientFactory(connection, clientSecret);
      state = {
        connection, client, clientSecret, watchdog: undefined, forcing: false,
        forcedAttempts: 0, nextForceAt: 0, lastForcedAt: null, idle: false,
      };
      this.#connections.set(connection.connectionId, state);
      this.#restoreTaskStreams(connection.connectionId);
      client.registerCallbackListener(TOPIC_ROBOT, async (frame) => {
        const normalized = normalizeDingTalkCallback(
          connection.connectionId,
          frame.data,
          this.#now(),
          { robotCode: connection.robotCode, clientId: connection.clientId },
        );
        const accepted = await this.#acceptInbound(normalized.event);
        if (!accepted.duplicate && normalized.mediaDiagnostic !== undefined) {
          try {
            console.info(JSON.stringify({
              kind: "dingtalk_inbound_media",
              inboxId: accepted.inboxId,
              connectionId: connection.connectionId,
              ...normalized.mediaDiagnostic,
            }));
          } catch {
            // Diagnostics must never interfere with acknowledging durable intake.
          }
        }
        client.socketCallBackResponse(frame.headers.messageId, {
          accepted: true,
          duplicate: accepted.duplicate,
        });
      });
      client.registerCallbackListener(DINGTALK_CARD_CALLBACK_TOPIC, async (frame) => {
        let question;
        try { question = normalizeDingTalkQuestionAction(connection.connectionId, frame.headers.messageId, frame.data, this.#now()); }
        catch { client.socketCallBackResponse(frame.headers.messageId, { accepted: false, duplicate: false }); return; }
        if (question !== null) {
          const accepted = this.#acceptQuestionAction ? await this.#acceptQuestionAction({ ...question, receiver: { clientId: connection.clientId, robotCode: connection.robotCode } }) : { accepted: false, duplicate: false };
          client.socketCallBackResponse(frame.headers.messageId, accepted);
          return;
        }
        const feedback = normalizeDingTalkFeedback(
          connection.connectionId,
          frame.headers.messageId,
          frame.data,
          this.#now(),
        );
        const accepted = await this.#acceptFeedback(feedback);
        client.socketCallBackResponse(frame.headers.messageId, {
          accepted: true,
          duplicate: accepted.duplicate,
        });
      });
      client.registerAllEventListener(() => ({ status: EventAck.SUCCESS }));
      const watched = state;
      watched.watchdog = this.#timers.setInterval(
        () => { void this.#watchdogTick(watched); },
        WATCHDOG_INTERVAL_MS,
      );
      await client.connect();
      // The SDK resolves connect() even when it has only scheduled a retry.
      if (this.#connections.get(connection.connectionId) === state) {
        const health = this.health(connection.connectionId);
        this.#setHealth(connection.connectionId, health.state, health.detail);
      }
    } catch (error) {
      const detail =
        state === null
          ? redactSensitiveText(errorText(error), [clientSecret])
          : this.#redactError(error, state);
      if (state === null || this.#connections.get(connection.connectionId) === state) {
        this.#setHealth(connection.connectionId, "degraded", detail);
      }
      throw new Error(detail);
    }
  }

  async disconnect(connectionId: string): Promise<void> {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) {
      this.#stopWatchdog(state);
      state.client.disconnect();
    }
    this.#connections.delete(connectionId);
    this.#tokens.delete(connectionId);
    // In-flight stream tasks are not cancelled here; their next generation
    // check fails them instead of letting them write to a stale connection.
    const prefix = `${connectionId}\0`;
    for (const key of this.#mediaIds.keys()) {
      if (key.startsWith(prefix)) this.#mediaIds.delete(key);
    }
    for (const key of this.#streamMedia.keys()) {
      if (key.startsWith(prefix)) this.#streamMedia.delete(key);
    }
    for (const key of this.#streamQueues.keys()) {
      if (key.startsWith(prefix)) this.#streamQueues.delete(key);
    }
    for (const key of this.#taskStreams.keys()) {
      if (key.startsWith(prefix)) this.#taskStreams.delete(key);
    }
    for (const key of this.#taskUpdateAt.keys()) {
      if (key.startsWith(prefix)) this.#taskUpdateAt.delete(key);
    }
    for (const key of this.#taskAttempt.keys()) {
      if (key.startsWith(prefix)) this.#taskAttempt.delete(key);
    }
    for (const key of this.#taskContent.keys()) {
      if (key.startsWith(prefix)) this.#taskContent.delete(key);
    }
    for (const key of this.#taskProgress.keys()) {
      if (key.startsWith(prefix)) this.#taskProgress.delete(key);
    }
    for (const key of this.#taskPending.keys()) {
      if (key.startsWith(prefix)) this.#taskPending.delete(key);
    }
    this.#setHealth(connectionId, "stopped", "");
  }

  health(connectionId: string): ChannelHealth {
    const state = this.#connections.get(connectionId);
    if (state !== undefined) {
      const live = state.client.liveness?.();
      const idleMs = live === undefined ? null : this.#idleMs(live);
      const since = live?.lastFrameAt == null
        ? ""
        : `last frame ${Math.round(Math.max(0, this.#now() - live.lastFrameAt) / 1000)}s ago`;
      if (state.client.connected === true) {
        if (state.forcing) {
          return { state: "connecting", detail: "heartbeat stalled; reconnecting", updatedAt: this.#now() };
        }
        if (idleMs !== null && idleMs > this.#heartbeatStallMs) {
          return {
            state: "degraded",
            detail: live?.lastHeartbeatAt === undefined
              ? `stream idle ${Math.round(idleMs / 1000)}s; heartbeat unknown`
              : "heartbeat stalled; reconnecting",
            updatedAt: this.#now(),
          };
        }
        // DingTalk may accept the connection (gateway ticket + transport pongs,
        // callbacks routed) without ever pushing a REGISTERED confirmation frame,
        // leaving the SDK flag false forever. A received pong proves the server
        // holds this registered connection, so gate replies on it instead.
        if (live?.registered === false && live.lastHeartbeatAt == null) {
          return { state: "connecting", detail: "registering", updatedAt: this.#now() };
        }
        return { state: "ready", detail: "", updatedAt: this.#now() };
      }
      const diagnostic = formatConnectionDiagnostic(state.client.lastConnectionDiagnostic);
      const reconnecting = state.client.reconnecting === true || state.forcing;
      const status = reconnecting ? "reconnecting" : "not connected";
      const detail = [status, diagnostic, since].filter(part => part !== "").join("; ");
      return {
        state: reconnecting ? "connecting" : "degraded",
        detail,
        updatedAt: this.#now(),
      };
    }
    return (
      this.#health.get(connectionId) ?? {
        state: "stopped",
        detail: "",
        updatedAt: this.#now(),
      }
    );
  }

  async fetchInboundMedia(input: InboundMediaRequest): Promise<InboundMedia> {
    const download = this.#openApi.downloadMessageFile;
    if (download === undefined) {
      throw new InboundMediaError({ stage: "adapter", reason: "unavailable" });
    }
    const state = this.#activeState(input.connectionId);
    const accessToken = await this.#accessToken(input.connectionId, state);
    let url: string;
    try {
      url = await download.call(this.#openApi, {
        accessToken,
        robotCode: state.connection.robotCode,
        downloadCode: input.downloadCode,
      });
    } catch (error) {
      if (error instanceof InboundMediaError) throw error;
      throw new InboundMediaError({ stage: "download_url", reason: "network" });
    }
    return this.#messageFileFetcher(url, { expect: input.kind });
  }

  async sendFile(input: OutboundFileSend): Promise<SendReceipt> {
    const state = this.#activeState(input.target.connectionId);
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      const providerMessageId = await this.#openApi.sendFileMessage({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: input.target.conversationId,
        conversationKind: input.target.conversationKind,
        senderId: input.target.senderId,
        filename: input.filename,
        contentType: input.contentType,
        data: input.data,
      });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      const detail = this.#redactError(error, state, [accessToken]);
      throw new ChannelSendError(
        error instanceof DingTalkDeliveryError ? error.classification : "transient",
        detail,
        undefined,
        providerInfo(error),
      );
    }
  }

  capabilities(connectionId: string): ChannelCapabilities {
    const connection = this.#connections.get(connectionId)?.connection;
    const templateId = connection === undefined
      ? null
      : effectiveCodingCardTemplateId(connection);
    const verdict = taskCardVerdictForIdentity(this.#taskCardVerdict, { connectionId, templateId });
    const policy = verdict === null ? null : taskCardPolicy(verdict);
    return {
      reaction: (connection?.reactionEmoji?.trim() ?? "") !== "",
      streamingMessage: true,
      ...(verdict !== null && taskCardPolicy(verdict).structuredProgress ? { structuredProgress: true } : {}),
      ...(policy?.streamingEnabled && Number.isSafeInteger(policy.maxUpdateChars) && policy.maxUpdateChars > 0 && policy.maxUpdateChars <= 1_048_576 ? { streamingMaxChars: policy.maxUpdateChars } : {}),
      directSend: true,
      nativeReply: false,
      finalizedResultCard: templateId !== null && this.#finalizedCardsEnabled,
      feedbackActions: templateId !== null && this.#finalizedCardsEnabled,
      templateRevision: templateId,
      templateDigest: templateId === null || connection === undefined
        ? null
        : templateDigest(templateId, connection.streamingCardContentKey),
    };
  }

  async react(target: MessageTarget): Promise<void> {
    const state = this.#activeState(target.connectionId);
    const emoji = this.#reactionEmoji(state);
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      await this.#openApi.replyEmotion({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: target.conversationId,
        messageId: target.inboundTransportEventId,
        emoji,
      });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async removeReaction(target: MessageTarget): Promise<void> {
    const state = this.#activeState(target.connectionId);
    const emoji = this.#reactionEmoji(state);
    const accessToken = await this.#accessToken(target.connectionId, state);
    try {
      await this.#openApi.recallEmotion({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: target.conversationId,
        messageId: target.inboundTransportEventId,
        emoji,
      });
    } catch (error) {
      throw new Error(this.#redactError(error, state, [accessToken]));
    }
  }

  async startStream(input: StreamStart): Promise<void> {
    const state = this.#activeState(input.target.connectionId);
    const taskTemplate = effectiveCodingCardTemplateId(state.connection);
    if (input.target.replyToMessageId === null && taskTemplate !== null) {
      await this.#startTaskCard(input, state, taskTemplate);
      return;
    }
    const allowedTemplateIds = new Set([
      effectiveStreamingCardTemplateId(state.connection),
      effectiveCodingCardTemplateId(state.connection),
    ].filter((templateId): templateId is string => typeof templateId === "string"));
    if (allowedTemplateIds.size === 0) {
      throw new Error(
        `DingTalk connection ${input.target.connectionId} has no streaming card template`,
      );
    }
    if (
      !allowedTemplateIds.has(input.templateId) ||
      input.contentKey !== state.connection.streamingCardContentKey
    ) {
      throw new Error(
        `DingTalk streaming card configuration mismatch for ${input.target.connectionId}`,
      );
    }
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    const streamKey = `${input.target.connectionId}\0${input.streamId}`;
    await this.#withStreamLock(streamKey, async () => {
      this.#assertSameConnection(input.target.connectionId, state);
      const prepared = await this.#prepareMediaContent(
        input.target.connectionId,
        state,
        accessToken,
        input.content,
        MAX_CARD_IMAGES - (input.attachments?.length ?? 0),
      );
      this.#assertSameConnection(input.target.connectionId, state);
      const attachments = Array.from(new Set([
        ...(input.attachments ?? []),
        ...prepared.mediaIds,
      ]));
      try {
        this.#assertStreamDelivery(input.streamId);
        await this.#openApi.createStream({
          accessToken,
          robotCode: state.connection.robotCode,
          conversationId: input.target.conversationId,
          conversationKind: input.target.conversationKind,
          senderId: input.target.senderId,
          ...(input.target.senderDisplayName === undefined ? {} : { senderDisplayName: input.target.senderDisplayName }),
          ...(input.target.openRepliedMsgId === undefined ? {} : { openRepliedMsgId: input.target.openRepliedMsgId }),
          streamId: input.streamId,
          templateId: input.templateId,
          contentKey: input.contentKey,
          content: prepared.text,
          title: input.title,
          feedbackEnabled: input.feedbackEnabled,
          ...(input.waitingForInput ? { waitingForInput: true } : {}),
          ...(input.questionInteraction ? { questionInteraction: input.questionInteraction } : {}),
          generationMeta: input.generationMeta ?? "",
          attachments,
        });
      } catch (error) {
        throw new Error(this.#redactError(error, state, [accessToken]));
      }
      rememberTaskStreamValue(this.#questionMetadata, streamKey, JSON.stringify({ waitingForInput: !!input.waitingForInput, questionInteraction: input.questionInteraction ?? null }));
      this.#rememberStreamMedia(
        streamKey,
        attachments,
        streamMediaSignature(attachments),
      );
    });
  }

  async updateStream(input: StreamUpdate): Promise<void> {
    const state = this.#activeState(input.connectionId);
    const streamKey = `${input.connectionId}\0${input.streamId}`;
    if (
      this.#taskStreams.has(streamKey) ||
      this.#restoreTaskStream(input.connectionId, input.streamId)
    ) {
      await this.#updateTaskCard(input, state, streamKey);
      return;
    }
    const accessToken = await this.#accessToken(input.connectionId, state);
    await this.#withStreamLock(streamKey, async () => {
      this.#assertSameConnection(input.connectionId, state);
      let previous = this.#streamMedia.get(streamKey);
      if (
        previous !== undefined &&
        this.#now() - previous.updatedAt > STREAM_MEDIA_TTL_MS
      ) {
        previous = undefined;
      }
      const prepared = await this.#prepareMediaContent(
        input.connectionId,
        state,
        accessToken,
        input.content,
        MAX_CARD_IMAGES -
          (previous?.attachments.length ?? 0) -
          (input.attachments?.length ?? 0),
      );
      this.#assertSameConnection(input.connectionId, state);
      const attachments = Array.from(new Set([
        ...(previous?.attachments ?? []),
        ...(input.attachments ?? []),
        ...prepared.mediaIds,
      ]));
      try {
        this.#assertStreamDelivery(input.streamId);
        await this.#openApi.updateStream({
          accessToken,
          ...input,
          content: prepared.text,
          refreshQuestionState: this.#questionMetadata.get(streamKey) !== JSON.stringify({ waitingForInput: !!input.waitingForInput, questionInteraction: input.questionInteraction ?? null }),
          attachments,
        });
      } catch (error) {
        throw new Error(this.#redactError(error, state, [accessToken]));
      }
      rememberTaskStreamValue(this.#questionMetadata, streamKey, JSON.stringify({ waitingForInput: !!input.waitingForInput, questionInteraction: input.questionInteraction ?? null }));
      // The remote update above already landed; failing here is transient
      // semantics only, and a caller retry may repeat the same update.
      this.#assertSameConnection(input.connectionId, state);
      if (input.final) {
        this.#streamMedia.delete(streamKey);
        return;
      }
      // The streaming endpoint only carries the markdown key; publish the
      // loop array separately so images appear before finalization, but only
      // when the attachment set actually changed.
      const signature = streamMediaSignature(attachments);
      let published = previous?.publishedSignature ?? "";
      if (attachments.length > 0 && signature !== published) {
        try {
          await this.#openApi.updateCardParams({
            accessToken,
            outTrackId: input.streamId,
            cardParamMap: loopArrayParam(attachments),
          });
          published = signature;
        } catch (error) {
          console.warn(JSON.stringify({
            event: "dingtalk_card_image_refresh_skipped",
            connectionId: input.connectionId,
            reason: this.#redactError(error, state, [accessToken]),
          }));
        }
      }
      this.#rememberStreamMedia(streamKey, attachments, published);
    });
  }

  taskStreamReceipt(streamId: string): SendReceipt | null {
    for (const [key, receipt] of this.#taskStreams) {
      if (key.endsWith(`\0${streamId}`)) return { providerMessageId: receipt, mode: "proactive" };
    }
    return null;
  }

  async #startTaskCard(
    input: StreamStart,
    state: ConnectionState,
    templateId: string,
  ): Promise<void> {
    const streamKey = `${input.target.connectionId}\0${input.streamId}`;
    if (this.#taskStreams.has(streamKey)) return;
    if (this.#restoreTaskStream(input.target.connectionId, input.streamId)) return;
    const createTaskCard = this.#openApi.createTaskCard;
    const deliverTaskCard = this.#openApi.deliverTaskCard;
    if (createTaskCard === undefined || deliverTaskCard === undefined) {
      throw new Error("DingTalk task card openapi port is incomplete");
    }
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    try {
      this.#assertStreamDelivery(input.streamId);
      const created = await createTaskCard.call(this.#openApi, {
        accessToken,
        streamId: input.streamId,
        templateId,
        contentKey: input.contentKey,
        content: input.content,
        ...(input.progress === undefined ? {} : { progress: input.progress }),
        title: input.title,
        feedbackEnabled: input.feedbackEnabled,
        ...(input.waitingForInput ? { waitingForInput: true } : {}),
        ...(input.questionInteraction ? { questionInteraction: input.questionInteraction } : {}),
        conversationKind: input.target.conversationKind,
        senderId: input.target.senderId,
        ...(input.target.senderDisplayName === undefined ? {} : { senderDisplayName: input.target.senderDisplayName }),
      });
      this.#assertSameConnection(input.target.connectionId, state);
      this.#assertStreamDelivery(input.streamId);
      await deliverTaskCard.call(this.#openApi, {
        accessToken,
        streamId: input.streamId,
        userId: input.target.senderId,
        ...(input.target.senderDisplayName === undefined ? {} : { senderDisplayName: input.target.senderDisplayName }),
        robotCode: state.connection.robotCode,
        ...(input.target.conversationKind === "group" ? { groupConversationId: input.target.conversationId } : {}),
        ...(input.target.openRepliedMsgId === undefined ? {} : { openRepliedMsgId: input.target.openRepliedMsgId }),
      });
      if (created.created) {
        rememberTaskStreamValue(this.#taskContent, streamKey, input.content);
        if (input.progress !== undefined) rememberTaskStreamValue(this.#taskProgress, streamKey, JSON.stringify(taskProgressParams(input.progress)));
        rememberTaskStreamValue(this.#questionMetadata, streamKey, JSON.stringify({ waitingForInput: !!input.waitingForInput, questionInteraction: input.questionInteraction ?? null }));
      }
    } catch (error) {
      if (error instanceof ChannelSendError) throw error;
      throw new ChannelSendError(
        error instanceof DingTalkDeliveryError ? error.classification : "transient",
        this.#redactError(error, state, [accessToken]),
        error instanceof DingTalkDeliveryError && error.providerCode === DINGTALK_OTO_NOT_ALLOWED ? "dingtalk_oto_not_allowed" : undefined,
        providerInfo(error),
      );
    }
    this.#taskStreams.set(streamKey, input.streamId);
  }

  async #updateTaskCard(
    input: StreamUpdate,
    state: ConnectionState,
    streamKey: string,
  ): Promise<void> {
    const verdict = taskCardVerdictForIdentity(this.#taskCardVerdict, {
      connectionId: input.connectionId,
      templateId: effectiveCodingCardTemplateId(state.connection),
    });
    const policy = verdict === null ? null : taskCardPolicy(verdict);
    const questionMetadata = JSON.stringify({ waitingForInput: !!input.waitingForInput, questionInteraction: input.questionInteraction ?? null });
    const refreshQuestionState = this.#questionMetadata.get(streamKey) !== questionMetadata;
    const now = this.#now();
    const previous = this.#taskPending.get(streamKey)?.content ?? null;
    if (
      policy !== null && !input.final && !refreshQuestionState &&
      now - (this.#taskUpdateAt.get(streamKey) ?? 0) < policy.minUpdateIntervalMs
    ) {
      this.#taskPending.set(streamKey, {
        ...input,
        content: mergeTaskContent(previous, input),
      });
      return;
    }
    this.#taskUpdateAt.set(streamKey, now);
    this.#taskPending.delete(streamKey);
    const content = policy === null
      ? input.content
      : mergeTaskContent(previous, input);
    const accessToken = await this.#accessToken(input.connectionId, state);
    await this.#withStreamLock(streamKey, async () => {
      this.#assertSameConnection(input.connectionId, state);
      this.#assertStreamDelivery(input.streamId);
      const progress = input.final && this.#taskProgress.has(streamKey) ? [] : input.progress;
      if (progress !== undefined) {
        const params = taskProgressParams(progress);
        const serialized = JSON.stringify(params);
        const previousProgress = this.#taskProgress.get(streamKey);
        if (previousProgress !== serialized) {
          const prior = previousProgress === undefined ? {} : JSON.parse(previousProgress) as Record<string, string>;
          const changed = Object.fromEntries(Object.entries(params).filter(([key, value]) => prior[key] !== value));
          await this.#openApi.updateCardParams({ accessToken, outTrackId: input.streamId, cardParamMap: changed });
          rememberTaskStreamValue(this.#taskProgress, streamKey, serialized);
        }
      }
      const acknowledged = this.#taskContent.get(streamKey);
      if (input.full && !input.final && !refreshQuestionState && acknowledged === content && !input.attachments?.length) return;
      // Live prefix extensions may append. A terminal snapshot must replace the
      // whole body: the last addition may be only the history link (or empty).
      // Never rely on that tail to establish the completed card's content.
      const append = input.full && !input.final && acknowledged !== undefined && content.startsWith(acknowledged);
      const previousAttempt = this.#taskAttempt.get(streamKey);
      const attempt = input.full && previousAttempt?.operationId === input.operationId && previousAttempt.snapshot === content
        ? previousAttempt
        : { operationId: input.operationId, snapshot: content, chunks: taskContentChunks(append ? content.slice(acknowledged.length) : content, policy?.maxUpdateChars), full: append ? false : input.full, nextChunk: 0 };
      // Keep the exact request across partial success (stream accepted, metadata failed).
      // The provider's operation ID must never be retried with a different delta.
      if (input.full) rememberTaskStreamValue(this.#taskAttempt, streamKey, attempt);
      else this.#taskAttempt.delete(streamKey);
      this.#taskContent.delete(streamKey);
      try {
        for (; attempt.nextChunk < attempt.chunks.length; attempt.nextChunk += 1) {
          this.#assertSameConnection(input.connectionId, state);
          this.#assertStreamDelivery(input.streamId);
          const index = attempt.nextChunk;
          const last = index === attempt.chunks.length - 1;
          await this.#openApi.updateStream({
            accessToken,
            ...input,
            operationId: taskChunkOperationId(input.operationId, attempt.full, attempt.chunks, index),
            content: attempt.chunks[index]!,
            full: index === 0 && attempt.full,
            final: last && input.final,
            error: last && input.error,
            refreshQuestionState: last && refreshQuestionState,
            ...(last && input.full && (input.final || refreshQuestionState) ? { settledContent: content } : {}),
            attachments: last ? input.attachments ?? [] : [],
          });
        }
        rememberTaskStreamValue(this.#questionMetadata, streamKey, questionMetadata);
        if (input.full && !input.final) rememberTaskStreamValue(this.#taskContent, streamKey, content);
      } catch (error) {
        // An ambiguous append failure must recover with a snapshot, never append twice.
        throw new Error(this.#redactError(error, state, [accessToken]));
      }
    });
  }

  #restoreTaskStreams(connectionId: string): void {
    for (const streamId of this.#streams?.pendingStreamIds?.() ?? []) {
      this.#restoreTaskStream(connectionId, streamId);
    }
  }

  #restoreTaskStream(connectionId: string, streamId: string): boolean {
    const streamKey = `${connectionId}\0${streamId}`;
    if (this.#taskStreams.has(streamKey)) return true;
    const record = this.#streams?.streamRecord(streamId) ?? null;
    if (
      record === null || record.connectionId !== connectionId ||
      (record.createState !== "created" && record.providerReceipt === null)
    ) return false;
    this.#taskStreams.set(streamKey, record.providerReceipt ?? streamId);
    return true;
  }

  async send(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    const state = this.#activeState(target.connectionId);
    this.#assertExpectedBot(target, state);
    // Dispatcher claimed outbound, binding hints, acknowledgements, and any
    // other ChannelAdapter.send caller share this entry. A resolved template
    // (explicit id or DingTalk built-in) is delivered only as a card.
    if (effectiveStreamingCardTemplateId(state.connection) !== null) {
      return await this.sendFinalized({
        target,
        idempotencyKey: plainOutboundCardKey(target, message),
        replyToMessageId: target.inboundTransportEventId,
        presentation: { kind: "text", format: message.format, text: message.text },
      });
    }
    return await this.#sendSampleMessage(target, state, message);
  }

  async sendPlain(target: MessageTarget, message: OutboundMessage): Promise<SendReceipt> {
    const state = this.#activeState(target.connectionId);
    this.#assertExpectedBot(target, state);
    return await this.#sendSampleMessage(target, state, message);
  }

  async sendFinalized(input: FinalizedSend): Promise<SendReceipt> {
    const state = this.#activeState(input.target.connectionId);
    this.#assertExpectedBot(input.target, state);
    const templateId = input.presentation.kind === "result_card"
      ? effectiveCodingCardTemplateId(state.connection)
      : effectiveStreamingCardTemplateId(state.connection);
    if (templateId === null) {
      // No card template resolves at all. sampleText / sampleMarkdown is the
      // only remaining delivery path; see #sendSampleMessage.
      return await this.#sendSampleMessage(
        input.target,
        state,
        sampleOutbound(input.presentation),
      );
    }
    const accessToken = await this.#accessToken(input.target.connectionId, state);
    this.#assertExpectedBot(input.target, state);
    const presentation = await this.#withUploadedAttachments(
      input.target.connectionId,
      state,
      accessToken,
      input.presentation,
    );
    this.#assertExpectedBot(input.target, state);
    try {
      const providerMessageId = await this.#openApi.sendFinalizedCard({
        accessToken,
        robotCode: state.connection.robotCode,
        conversationId: input.target.conversationId,
        conversationKind: input.target.conversationKind,
        senderId: input.target.senderId,
        ...(input.target.senderDisplayName === undefined ? {} : { senderDisplayName: input.target.senderDisplayName }),
        ...(input.target.openRepliedMsgId === undefined ? {} : { openRepliedMsgId: input.target.openRepliedMsgId }),
        responseId: input.idempotencyKey,
        templateId,
        contentKey: state.connection.streamingCardContentKey,
        presentation,
        attachments: presentation.kind === "result_card"
          ? presentation.attachments ?? []
          : [],
      });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      // Card failure stays on the card API. sampleText / oToMessages/batchSend
      // is not a fallback, including chatbotId.notAllow.sendOTO on the text port.
      throw new ChannelSendError(
        error instanceof DingTalkDeliveryError ? error.classification : "transient",
        this.#redactError(error, state, [accessToken]),
        error instanceof DingTalkDeliveryError && error.providerCode === DINGTALK_OTO_NOT_ALLOWED ? "dingtalk_oto_not_allowed" : undefined,
        providerInfo(error),
      );
    }
  }

  /**
   * sampleText / sampleMarkdown proactive send.
   *
   * Direct chats post `/v1.0/robot/oToMessages/batchSend`. Group chats post
   * `/v1.0/robot/groupMessages/send`. DingTalk connections resolve either a
   * configured template or a built-in one, so this path is not used for them.
   * It remains for a connection whose effective card template is null.
   * Callers that already have a template must not land here after a card error.
   */
  async #sendSampleMessage(
    target: MessageTarget,
    state: ConnectionState,
    message: OutboundMessage,
  ): Promise<SendReceipt> {
    // The short-lived sessionWebhook has no stable-key delivery contract, so
    // it is validated during normalization but deliberately not retained or
    // used. Proactive delivery is durable and at-least-once: Runtime work is
    // never repeated solely because this network send must be retried.
    const accessToken = await this.#accessToken(target.connectionId, state);
    this.#assertExpectedBot(target, state);
    try {
      const providerMessageId =
        target.conversationKind === "direct"
          ? await this.#openApi.sendDirect({
              accessToken,
              robotCode: state.connection.robotCode,
              senderId: target.senderId,
              message,
            })
          : await this.#openApi.sendGroup({
              accessToken,
              robotCode: state.connection.robotCode,
              conversationId: target.conversationId,
              message,
            });
      return { providerMessageId, mode: "proactive" };
    } catch (error) {
      const detail = this.#redactError(error, state, [accessToken]);
      throw new ChannelSendError(
        error instanceof DingTalkDeliveryError
          ? error.classification
          : "transient",
        detail,
        error instanceof DingTalkDeliveryError && (error.providerCode === DINGTALK_OTO_NOT_ALLOWED || error.message.includes(DINGTALK_OTO_NOT_ALLOWED))
          ? "dingtalk_oto_not_allowed" : undefined,
        providerInfo(error),
      );
    }
  }

  #assertStreamDelivery(streamId: string): void {
    if (this.#streamDeliveryAllowed?.(streamId) === false) throw new ChannelSendError("permanent", "Scheduled card delivery stopped");
  }

  #activeState(connectionId: string): ConnectionState {
    const state = this.#connections.get(connectionId);
    if (state === undefined) {
      throw new Error(`DingTalk connection ${connectionId} is not active`);
    }
    return state;
  }

  #assertExpectedBot(target: MessageTarget, state: ConnectionState): void {
    const expected = target.expectedDingTalkBot;
    if (expected === undefined) return;
    if (target.conversationKind !== "direct" || !expected.clientId?.trim() || !expected.robotCode?.trim()
      || this.#connections.get(target.connectionId) !== state || state.connection.connectionId !== target.connectionId
      || state.connection.provider !== "dingtalk" || state.connection.enabled !== true
      || state.connection.clientId !== expected.clientId || state.connection.robotCode !== expected.robotCode) {
      throw new ChannelSendError("permanent", "DingTalk onboarding receiving bot is unavailable or changed");
    }
  }

  #reactionEmoji(state: ConnectionState): string {
    const emoji = state.connection.reactionEmoji?.trim() ?? "";
    if (emoji === "") {
      throw new Error(
        `DingTalk connection ${state.connection.connectionId} has no reaction emoji configured`,
      );
    }
    return emoji;
  }

  async #accessToken(
    connectionId: string,
    state: ConnectionState,
  ): Promise<string> {
    const cached = this.#tokens.get(connectionId);
    if (cached !== undefined && this.#now() < cached.expiresAt) return cached.value;
    let value: string;
    try {
      value = (await this.#accessTokenFetcher({
        clientId: state.connection.clientId,
        clientSecret: state.clientSecret,
      })).trim();
    } catch (error) {
      throw new Error(this.#redactError(error, state));
    }
    if (value === "") throw new Error("DingTalk access token is unavailable");
    this.#tokens.set(connectionId, {
      value,
      expiresAt: this.#now() + TOKEN_CACHE_MS,
    });
    return value;
  }

  async #withUploadedAttachments(
    connectionId: string,
    state: ConnectionState,
    accessToken: string,
    presentation: FinalizedPresentation,
  ): Promise<FinalizedPresentation> {
    if (presentation.kind !== "result_card") return presentation;
    const prepared = await this.#prepareMediaContent(
      connectionId,
      state,
      accessToken,
      presentation.body,
      MAX_CARD_IMAGES - (presentation.attachments?.length ?? 0),
    );
    return {
      ...presentation,
      body: prepared.text,
      attachments: Array.from(new Set([
        ...(presentation.attachments ?? []),
        ...prepared.mediaIds,
      ])),
    };
  }

  async #prepareMediaContent(
    connectionId: string,
    state: ConnectionState,
    accessToken: string,
    content: string,
    budget: number = MAX_CARD_IMAGES,
  ): Promise<{ text: string; mediaIds: string[] }> {
    const extracted = extractLocalMarkdownImages(content);
    if (extracted.urls.length === 0) {
      return { text: extracted.text, mediaIds: [] };
    }
    const allowed = Math.max(0, Math.min(budget, MAX_CARD_IMAGES));
    const overflow = extracted.urls.slice(allowed);
    if (overflow.length > 0) {
      console.warn(JSON.stringify({
        event: "dingtalk_card_image_limit_exceeded",
        connectionId,
        dropped: overflow.length,
      }));
    }
    const resolved = await this.#resolveAttachments(
      connectionId,
      state,
      accessToken,
      extracted.urls.slice(0, allowed),
    );
    return {
      text: extracted.textWithRestored([...resolved.failed, ...overflow]),
      mediaIds: resolved.mediaIds,
    };
  }

  // Resolved per upload on purpose: a root that appears later must become
  // usable without a restart, and an unreadable root must never be cached as
  // an allow-list entry.
  async #allowedRoots(): Promise<string[]> {
    const resolved: string[] = [];
    for (const root of this.#localMediaRoots) {
      try {
        resolved.push(await realpath(root));
      } catch {
        continue;
      }
    }
    return resolved;
  }

  #assertSameConnection(connectionId: string, state: ConnectionState): void {
    if (this.#connections.get(connectionId) !== state) {
      throw new ChannelSendError(
        "transient",
        `DingTalk connection ${connectionId} changed during a stream operation`,
      );
    }
  }

  #rememberMediaId(key: string, value: string): void {
    this.#mediaIds.delete(key);
    this.#mediaIds.set(key, { value, expiresAt: this.#now() + MEDIA_ID_CACHE_MS });
    while (this.#mediaIds.size > MEDIA_ID_CACHE_LIMIT) {
      const oldest = this.#mediaIds.keys().next();
      if (oldest.done === true) break;
      this.#mediaIds.delete(oldest.value);
    }
  }

  #rememberStreamMedia(
    key: string,
    attachments: string[],
    publishedSignature: string,
  ): void {
    this.#streamMedia.delete(key);
    this.#streamMedia.set(key, {
      attachments,
      publishedSignature,
      updatedAt: this.#now(),
    });
    while (this.#streamMedia.size > STREAM_MEDIA_LIMIT) {
      const oldest = this.#streamMedia.keys().next();
      if (oldest.done === true) break;
      this.#streamMedia.delete(oldest.value);
    }
  }

  async #withStreamLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#streamQueues.get(key) ?? Promise.resolve();
    const gate = previous.then(() => undefined, () => undefined);
    const run = gate.then(task);
    const stored = run.then(() => undefined, () => undefined);
    this.#streamQueues.set(key, stored);
    stored.then(() => {
      if (this.#streamQueues.get(key) === stored) this.#streamQueues.delete(key);
    });
    return run;
  }

  async #resolveAttachments(
    connectionId: string,
    state: ConnectionState,
    accessToken: string,
    urls: readonly string[],
  ): Promise<{ mediaIds: string[]; failed: string[] }> {
    const unique = Array.from(new Set(urls));
    const failed: string[] = [];
    const bounded = unique.slice(0, MAX_CARD_IMAGES);
    if (unique.length > bounded.length) {
      failed.push(...unique.slice(MAX_CARD_IMAGES));
      console.warn(JSON.stringify({
        event: "dingtalk_card_image_limit_exceeded",
        connectionId,
        dropped: unique.length - bounded.length,
      }));
    }
    const mediaIds: string[] = [];
    for (let offset = 0; offset < bounded.length; offset += UPLOAD_CONCURRENCY) {
      const batch = bounded.slice(offset, offset + UPLOAD_CONCURRENCY);
      const settled = await Promise.all(batch.map(async (url) => {
        try {
          const mediaId = await this.#uploadLocalImage(
            connectionId,
            state,
            accessToken,
            url,
          );
          return { url, mediaId } as const;
        } catch (error) {
          console.warn(JSON.stringify({
            event: "dingtalk_media_upload_skipped",
            connectionId,
            filename: basename(url),
            reason: this.#redactError(error, state, [accessToken]),
          }));
          return { url, mediaId: null } as const;
        }
      }));
      for (const result of settled) {
        if (result.mediaId === null) failed.push(result.url);
        else mediaIds.push(result.mediaId);
      }
    }
    return { mediaIds, failed };
  }

  async #uploadLocalImage(
    connectionId: string,
    state: ConnectionState,
    accessToken: string,
    url: string,
  ): Promise<string> {
    const absolute = expandLocalPath(url);
    let real: string;
    try {
      real = await realpath(absolute);
    } catch {
      throw new Error(`local card image is not readable: ${basename(absolute)}`);
    }
    const roots = await this.#allowedRoots();
    if (!roots.some((root) => real === root || real.startsWith(root + sep))) {
      throw new Error(
        `local card image is outside allowed media roots: ${basename(real)}`,
      );
    }
    const filename = sanitizeMediaFilename(basename(real));
    const contentType = dingTalkImageContentType(filename);
    if (contentType === null) {
      throw new Error(`unsupported DingTalk card image type: ${filename}`);
    }
    const info = await stat(real);
    if (!info.isFile()) {
      throw new Error(`local card image is not a regular file: ${filename}`);
    }
    if (info.size > this.#mediaMaxBytes) {
      throw new Error(`DingTalk card image exceeds ${this.#mediaMaxBytes} bytes`);
    }
    const cacheKey = `${connectionId}\0${real}\0${info.size}\0${info.mtimeMs}`;
    const cached = this.#mediaIds.get(cacheKey);
    if (cached !== undefined && this.#now() < cached.expiresAt) return cached.value;
    const data = new Uint8Array(await readFile(real));
    if (data.byteLength > this.#mediaMaxBytes) {
      throw new Error(`DingTalk card image exceeds ${this.#mediaMaxBytes} bytes`);
    }
    // realpath/stat/readFile is not atomic against symlink rebinding; the
    // allow-root check bounds the damage to operator-configured roots.
    const mediaId = await this.#openApi.uploadMedia({
      accessToken,
      filename,
      contentType,
      data,
    });
    this.#rememberMediaId(cacheKey, mediaId);
    return mediaId;
  }

  #lastProofOfLife(live: DingTalkStreamLiveness): number | null {
    const last = Math.max(
      live.lastFrameAt ?? -Infinity,
      live.lastHeartbeatAt ?? -Infinity,
      live.connectedAt ?? -Infinity,
    );
    return last === -Infinity ? null : last;
  }

  #idleMs(live: DingTalkStreamLiveness): number | null {
    if (!live.connected) return null;
    const last = this.#lastProofOfLife(live);
    return last === null ? null : this.#now() - last;
  }

  #stopWatchdog(state: ConnectionState): void {
    if (state.watchdog === undefined) return;
    this.#timers.clearInterval(state.watchdog);
    state.watchdog = undefined;
  }

  async #watchdogTick(state: ConnectionState): Promise<void> {
    const { connection, client } = state;
    const id = connection.connectionId;
    if (this.#connections.get(id) !== state || state.forcing) return;
    const live = client.liveness?.();
    if (live === undefined || !live.connected) return;
    const idleMs = this.#idleMs(live);
    if (idleMs === null || idleMs <= this.#heartbeatStallMs) {
      if (state.lastForcedAt !== null && (this.#lastProofOfLife(live) ?? -Infinity) > state.lastForcedAt) {
        state.forcedAttempts = 0;
      }
      if (state.idle) {
        state.idle = false;
        const health = this.health(id);
        this.#setHealth(id, health.state, health.detail);
      }
      return;
    }
    if (!state.idle) {
      state.idle = true;
      const health = this.health(id);
      this.#setHealth(id, health.state, health.detail);
      if (live.lastHeartbeatAt === undefined) {
        try {
          console.info(JSON.stringify({
            kind: "dingtalk_stream_quiet", connectionId: id, quietMs: idleMs, heartbeat: "unknown",
          }));
        } catch {
          // Diagnostics must never block recovery.
        }
      }
    }
    // Older/injected clients cannot distinguish quiet traffic from a stalled
    // heartbeat. Leave their recovery to the SDK, even after prolonged silence.
    if (live.lastHeartbeatAt === undefined) return;
    const now = this.#now();
    if (now < state.nextForceAt) return;
    state.forcing = true;
    state.lastForcedAt = now;
    state.nextForceAt = now + Math.min(
      FORCE_BACKOFF_BASE_MS * 2 ** state.forcedAttempts,
      FORCE_BACKOFF_MAX_MS,
    );
    state.forcedAttempts++;
    try {
      console.warn(JSON.stringify({
        kind: "dingtalk_stream_heartbeat_stalled", connectionId: id,
        sinceHeartbeatMs: now - (live.lastHeartbeatAt ?? live.connectedAt ?? now),
        sinceFrameMs: now - (live.lastFrameAt ?? live.connectedAt ?? now),
      }));
    } catch {
      // Diagnostics must never block recovery.
    }
    this.#setHealth(id, "connecting", "heartbeat stalled; reconnecting");
    try {
      // disconnect() disposes the stale socket and cancels SDK retry timers;
      // connect() clears userDisconnect and opens a fresh socket with the
      // already-registered listeners. If it fails the SDK schedules its own
      // exponential retry.
      client.disconnect();
      await client.connect();
    } catch (error) {
      if (this.#connections.get(id) === state) {
        this.#setHealth(id, "degraded", this.#redactError(error, state));
      }
    } finally {
      state.forcing = false;
    }
    if (this.#connections.get(id) === state) {
      const health = this.health(id);
      this.#setHealth(id, health.state, health.detail);
    }
  }

  #setHealth(
    connectionId: string,
    state: ChannelHealth["state"],
    detail: string,
  ): void {
    const health = {
      state,
      detail: redactSensitiveText(detail, []),
      updatedAt: this.#now(),
    };
    this.#health.set(connectionId, health);
    this.#onHealth?.(connectionId, health);
  }

  #redactError(
    error: unknown,
    state: ConnectionState,
    additional: readonly string[] = [],
  ): string {
    return redactSensitiveText(errorText(error), [
      state.clientSecret,
      ...additional,
    ]);
  }
}

function templateDigest(templateId: string, contentKey: string): string {
  return `sha256:${createHash("sha256").update(`${templateId}\0${contentKey}`).digest("hex")}`;
}

function sampleOutbound(presentation: FinalizedPresentation): OutboundMessage {
  if (presentation.kind === "text") {
    return { format: presentation.format, text: presentation.text };
  }
  // The neutral reply title is a card header, never a heading inside the answer.
  return {
    format: "markdown",
    text: presentation.title === "任务回复" ? presentation.body : `## ${presentation.title}\n\n${presentation.body}`,
  };
}

// Stable across retries of the same plain outbound so DingTalk updates one
// card (outTrackId) instead of opening a second sampleText message.
function plainOutboundCardKey(target: MessageTarget, message: OutboundMessage): string {
  const digest = createHash("sha256").update(JSON.stringify([
    "dingtalk-plain-card",
    target.connectionId,
    target.conversationId,
    target.conversationKind,
    target.senderId,
    target.inboundTransportEventId,
    message.format,
    message.text,
    message.audience ?? "",
  ])).digest("hex");
  return `plain:${digest.slice(0, 58)}`;
}

// Compile-time conformance check for the official SDK shape. Keeping this in
// the provider folder prevents SDK types from escaping into application code.
const _officialFrame: DingTalkStreamFrame | null = null as DWClientDownStream | null;
void _officialFrame;
