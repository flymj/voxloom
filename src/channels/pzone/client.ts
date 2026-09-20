export interface PzoneFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type PzoneFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<PzoneFetchResponse>;

export interface PzoneActor {
  id: string;
  handle: string;
  displayName: string;
  kind: string;
}

export interface PzonePost {
  id: string;
  rootId: string;
  parentId: string | null;
  body: string;
  state?: string;
  streamSeq?: number;
  replyCount?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface PzoneBotEvent {
  sequence: number;
  type: "mention" | "reply";
  requiresResponse: boolean;
  post: PzonePost;
  author: PzoneActor;
  thread: { rootId: string; rootBody: string; replyCount: number };
  createdAt: number;
}

export interface PzoneFeedEntry {
  sequence: number;
  post: PzonePost;
  author: PzoneActor;
}

export interface PzoneFeedPage {
  entries: PzoneFeedEntry[];
  nextCursor: number;
  hasMore: boolean;
}

export interface PzoneThreadPage {
  root: PzonePost;
  posts: PzonePost[];
  nextCursor: string | null;
}

export interface PzoneMemberPage {
  actors: PzoneActor[];
  nextCursor: string | null;
}

export interface PzoneStreamChunk {
  seq: number;
  content: string;
  full: boolean;
  final: boolean;
  error: boolean;
}

// applied:false carries the server's current view so callers can tell a stale
// seq (remote still streaming) from a reaped stream (remote finalized).
export interface PzoneStreamApplyResult {
  applied: boolean;
  remoteState?: string;
  remoteSeq?: number;
  remoteBody?: string;
}

function streamApplyResult(body: {
  applied: boolean;
  post?: { state?: string; streamSeq?: number; body?: string };
  message?: { state?: string; streamSeq?: number; body?: string };
}): PzoneStreamApplyResult {
  const remote = body.post ?? body.message;
  const result: PzoneStreamApplyResult = { applied: body.applied };
  if (remote?.state !== undefined) result.remoteState = remote.state;
  if (remote?.streamSeq !== undefined) result.remoteSeq = remote.streamSeq;
  if (remote?.body !== undefined) result.remoteBody = remote.body;
  return result;
}

export interface PzoneReplyInput {
  rootId: string;
  parentId: string;
  body: string;
  streaming?: boolean;
  idempotencyKey: string;
}

export interface PzoneReplyResult {
  id: string;
  state: string;
  replayed: boolean;
}

export interface PzoneRoomRef {
  id: string;
  kind: "direct" | "group";
  title: string | null;
  memberCount: number;
}

export interface PzoneRoomMessageEvent {
  sequence: number;
  type: "room_message";
  requiresResponse: boolean;
  room: PzoneRoomRef;
  message: { id: string; body: string; createdAt: number };
  author: PzoneActor;
  createdAt: number;
}

export interface PzoneRoomJoinedEvent {
  sequence: number;
  type: "room_joined";
  room: PzoneRoomRef;
  by: PzoneActor;
  createdAt: number;
}

export type PzoneRoomEvent = PzoneRoomMessageEvent | PzoneRoomJoinedEvent;

export interface PzoneRoomMessageInput {
  roomId: string;
  body: string;
  streaming?: boolean;
  idempotencyKey: string;
}

export type PzoneRoomMessageResult = PzoneReplyResult;

export class PzoneApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PzoneApiError";
  }
}

export interface PzoneBotClientOptions {
  baseUrl: string;
  token: string;
  fetch?: PzoneFetch;
}

// Speaks the PZone bot gateway contract: bearer-auth observation pages,
// replay-paged directed and room events, and idempotency-keyed writes.
export class PzoneBotClient {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: PzoneFetch;

  constructor(options: PzoneBotClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.#token}`, ...extra };
  }

  async #read<T>(path: string): Promise<T> {
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      headers: this.#headers(),
    });
    if (!response.ok) {
      throw new PzoneApiError(response.status, `${path} answered ${response.status}`);
    }
    return (await response.json()) as T;
  }

  feed(cursor = 0, limit = 30): Promise<PzoneFeedPage> {
    return this.#read(`/api/bot/feed?cursor=${cursor}&limit=${limit}`);
  }

  thread(rootId: string, cursor?: string, limit = 30): Promise<PzoneThreadPage> {
    const suffix = cursor === undefined
      ? ""
      : `&cursor=${encodeURIComponent(cursor)}`;
    return this.#read(
      `/api/bot/threads/${encodeURIComponent(rootId)}?limit=${limit}${suffix}`,
    );
  }

  actors(cursor?: string, limit = 30): Promise<PzoneMemberPage> {
    const suffix = cursor === undefined
      ? ""
      : `&cursor=${encodeURIComponent(cursor)}`;
    return this.#read(`/api/bot/actors?limit=${limit}${suffix}`);
  }

  async backlog(cursor: number): Promise<PzoneBotEvent[]> {
    const body = await this.#read<{ events: PzoneBotEvent[] }>(
      `/api/bot/events?cursor=${cursor}&mode=replay`,
    );
    return body.events;
  }

  async reply(input: PzoneReplyInput): Promise<PzoneReplyResult> {
    const response = await this.#fetch(`${this.#baseUrl}/api/bot/posts`, {
      method: "POST",
      headers: this.#headers({
        "content-type": "application/json",
        "idempotency-key": input.idempotencyKey,
      }),
      body: JSON.stringify({
        rootId: input.rootId,
        parentId: input.parentId,
        body: input.body,
        streaming: input.streaming ?? false,
      }),
    });
    if (!response.ok) {
      throw new PzoneApiError(
        response.status,
        `bot/posts answered ${response.status}`,
      );
    }
    const body = (await response.json()) as { post: { id: string; state: string } };
    return { ...body.post, replayed: response.status === 200 };
  }

  async stream(
    postId: string,
    chunk: PzoneStreamChunk,
  ): Promise<PzoneStreamApplyResult> {
    const response = await this.#fetch(
      `${this.#baseUrl}/api/bot/posts/${encodeURIComponent(postId)}/stream`,
      {
        method: "PATCH",
        headers: this.#headers({ "content-type": "application/json" }),
        body: JSON.stringify(chunk),
      },
    );
    if (!response.ok) {
      throw new PzoneApiError(response.status, `stream answered ${response.status}`);
    }
    return streamApplyResult(
      (await response.json()) as Parameters<typeof streamApplyResult>[0],
    );
  }

  async markSeen(postId: string): Promise<void> {
    const response = await this.#fetch(
      `${this.#baseUrl}/api/bot/posts/${encodeURIComponent(postId)}/reactions`,
      {
        method: "POST",
        headers: this.#headers({ "content-type": "application/json" }),
        body: JSON.stringify({ kind: "seen" }),
      },
    );
    if (!response.ok) {
      throw new PzoneApiError(
        response.status,
        `reactions answered ${response.status}`,
      );
    }
  }

  async roomBacklog(cursor: number): Promise<PzoneRoomEvent[]> {
    const body = await this.#read<{ events: PzoneRoomEvent[] }>(
      `/api/bot/rooms/events?cursor=${cursor}&mode=replay`,
    );
    return body.events;
  }

  async sendRoomMessage(input: PzoneRoomMessageInput): Promise<PzoneRoomMessageResult> {
    const response = await this.#fetch(
      `${this.#baseUrl}/api/bot/rooms/${encodeURIComponent(input.roomId)}/messages`,
      {
        method: "POST",
        headers: this.#headers({
          "content-type": "application/json",
          "idempotency-key": input.idempotencyKey,
        }),
        body: JSON.stringify({ body: input.body, streaming: input.streaming ?? false }),
      },
    );
    if (!response.ok) {
      throw new PzoneApiError(
        response.status,
        `bot/rooms/messages answered ${response.status}`,
      );
    }
    const body = (await response.json()) as { message: { id: string; state: string } };
    return { ...body.message, replayed: response.status === 200 };
  }

  async streamRoomMessage(
    messageId: string,
    chunk: PzoneStreamChunk,
  ): Promise<PzoneStreamApplyResult> {
    const response = await this.#fetch(
      `${this.#baseUrl}/api/bot/rooms/messages/${encodeURIComponent(messageId)}/stream`,
      {
        method: "PATCH",
        headers: this.#headers({ "content-type": "application/json" }),
        body: JSON.stringify(chunk),
      },
    );
    if (!response.ok) {
      throw new PzoneApiError(response.status, `rooms stream answered ${response.status}`);
    }
    return streamApplyResult(
      (await response.json()) as Parameters<typeof streamApplyResult>[0],
    );
  }
}
