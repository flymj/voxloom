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
// replay-paged directed events, and idempotency-keyed writes.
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
  ): Promise<{ applied: boolean }> {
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
    return (await response.json()) as { applied: boolean };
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
}
