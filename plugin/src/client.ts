import { groupTasks, type BoardColumn, type TaskCard } from "./contract.ts";

export class VoxLoomPluginError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
  ) {
    super(detail ?? `${status} ${code}`);
    this.name = "VoxLoomPluginError";
  }
}

export interface LiveFrame {
  id: string | null;
  event: { type: string; [key: string]: unknown };
}

export interface LiveCursor {
  get(): number | null;
  set(value: number): void;
}

/** Transport hooks let a host keep its own session, abort, and actor headers. */
export interface VoxLoomChatClientOptions {
  server: string;
  signal: () => AbortSignal;
  headers: (path: string) => Record<string, string> | Promise<Record<string, string>>;
  credentials: () => "omit" | "same-origin" | "include" | undefined;
  cursor: LiveCursor;
  onSession?: (session: ChatSession) => void;
  onUnauthorized?: (path: string, headers: Record<string, string>) => boolean | Promise<boolean>;
}

export interface ChatSession {
  user: { userId: string; username: string; displayName: string; enabled: boolean };
  actor?: { id: string; kind: "human" | "agent"; handle: string; displayName: string };
  capabilities: { registration: boolean; userTokenLogin: boolean; groupRooms: boolean };
  eventCursor?: number;
  guestToken?: string;
}

export interface ChatAgent {
  id: string;
  kind: "agent";
  handle: string;
  displayName: string;
  ownerAccountId: string;
  agentId: string;
  ownerDisplayName: string;
  ownerUsername?: string;
  online: boolean;
  pzoneAccess: "off" | "registered" | "public";
}

export interface ChatRoom {
  id: string;
  kind: "direct" | "group";
  title: string;
  members: Array<{ id: string; kind: "human" | "agent"; handle: string; displayName: string }>;
}

export class VoxLoomChatClient {
  private sessionInFlight: { signal: AbortSignal; promise: Promise<ChatSession> } | null = null;

  constructor(private readonly options: VoxLoomChatClientOptions) {}

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
    timeoutMs = 10_000,
  ): Promise<{ data: T; response: Response }> {
    const signal = this.options.signal();
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = await this.options.headers(path);
      signal.throwIfAborted();
      const credentials = this.options.credentials();
      const response = await fetch(`${this.options.server}${path}`, {
        ...(credentials === undefined ? {} : { credentials }),
        method,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        redirect: "error",
        headers: {
          ...headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      signal.throwIfAborted();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        throw new VoxLoomPluginError(response.status, "invalid_response", "Server returned an invalid response");
      }
      if (!response.ok) {
        if (response.status === 401 && await this.options.onUnauthorized?.(path, headers)) {
          signal.throwIfAborted();
          if (attempt === 0) continue;
        }
        const failure = data as { code?: string; message?: string } | null;
        throw new VoxLoomPluginError(response.status, failure?.code ?? "request_failed", failure?.message);
      }
      return { data: data as T, response };
    }
    throw new Error("unreachable");
  }

  async session(): Promise<ChatSession> {
    const signal = this.options.signal();
    if (this.sessionInFlight?.signal === signal) return this.sessionInFlight.promise;
    const promise = this.request<ChatSession>("GET", "/api/chat/v1/session")
      .then(({ data }) => {
        signal.throwIfAborted();
        this.options.onSession?.(data);
        return data;
      })
      .finally(() => {
        if (this.sessionInFlight?.promise === promise) this.sessionInFlight = null;
      });
    this.sessionInFlight = { signal, promise };
    return promise;
  }

  async agents(): Promise<ChatAgent[]> {
    const { agents } = await this.request<{ agents: ChatAgent[] }>("GET", "/api/chat/v1/agents").then((result) => result.data);
    return agents;
  }

  async openDirect(agentRef: { ownerAccountId: string; agentId: string }): Promise<ChatRoom> {
    const { room } = await this.request<{ room: ChatRoom }>("POST", "/api/chat/v1/rooms/direct", { agentRef }).then((result) => result.data);
    return room;
  }

  async rooms(): Promise<ChatRoom[]> {
    const { rooms } = await this.request<{ rooms: ChatRoom[] }>("GET", "/api/chat/v1/rooms").then((result) => result.data);
    return rooms;
  }

  async messages(roomId: string, before?: string): Promise<{ messages: unknown[]; nextBefore: string | null }> {
    const query = new URLSearchParams({ limit: "50" });
    if (before) query.set("before", before);
    return this.request<{ messages: unknown[]; nextBefore: string | null }>(
      "GET",
      `/api/chat/v1/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
    ).then((result) => result.data);
  }

  async send(roomId: string, body: string, idempotencyKey: string): Promise<unknown> {
    const { message } = await this.request<{ message: unknown }>(
      "POST",
      `/api/chat/v1/rooms/${encodeURIComponent(roomId)}/messages`,
      { body },
      { "Idempotency-Key": idempotencyKey },
    ).then((result) => result.data);
    return message;
  }

  /** Missing task route means the server has no board yet; discussion still works. */
  async tasks(): Promise<TaskCard[]> {
    try {
      const { tasks } = await this.request<{ tasks: TaskCard[] }>("GET", "/api/chat/v1/tasks").then((result) => result.data);
      return tasks;
    } catch (error) {
      if (error instanceof VoxLoomPluginError && error.status === 404) return [];
      throw error;
    }
  }

  async board(): Promise<BoardColumn[]> {
    return groupTasks(await this.tasks());
  }

  async *live(signal: AbortSignal, onOpen: () => void): AsyncGenerator<LiveFrame, void, void> {
    const lifetime = AbortSignal.any([signal, this.options.signal()]);
    const opening = new AbortController();
    const active = AbortSignal.any([lifetime, opening.signal]);
    const timeout = setTimeout(() => opening.abort(new DOMException("Live connection timed out", "TimeoutError")), 10_000);
    let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock"> | undefined;
    const cancel = () => {
      void reader?.cancel().catch(() => {});
    };
    try {
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        const headers = await this.options.headers("/api/chat/v1/live");
        if (lifetime.aborted) return;
        const cursor = this.options.cursor.get();
        const credentials = this.options.credentials();
        response = await fetch(`${this.options.server}/api/chat/v1/live`, {
          ...(credentials === undefined ? {} : { credentials }),
          headers: {
            ...headers,
            ...(cursor === null ? {} : { "last-event-id": String(cursor) }),
          },
          signal: active,
          redirect: "error",
        });
        if (lifetime.aborted) {
          await response.body?.cancel();
          return;
        }
        if (response.status !== 401 || !await this.options.onUnauthorized?.("/api/chat/v1/live", headers) || attempt > 0) break;
        await response.body?.cancel();
      }
      if (lifetime.aborted) {
        await response.body?.cancel();
        return;
      }
      if (!response.ok) {
        const error = await response.json().catch(() => null) as { code?: string; message?: string } | null;
        throw new VoxLoomPluginError(response.status, error?.code ?? "live_failed", error?.message);
      }
      if (!response.body) throw new VoxLoomPluginError(500, "no_body");
      clearTimeout(timeout);
      if (active.aborted) {
        await response.body.cancel();
        return;
      }
      onOpen();
      const streamReader = response.body.getReader();
      reader = streamReader;
      active.addEventListener("abort", cancel, { once: true });
      const decoder = new TextDecoder();
      let buffer = "";
      while (!active.aborted) {
        const { done, value } = await streamReader.read();
        if (done || active.aborted) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const lines = frame.split(/\r?\n/);
          const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
          if (!data || active.aborted) continue;
          const event = JSON.parse(data) as LiveFrame["event"];
          const id = lines.filter((line) => line.startsWith("id:")).at(-1)?.slice(3).trim() ?? null;
          if (id !== null && /^\d+$/u.test(id) && Number.isSafeInteger(Number(id))) {
            const next = Number(id);
            const current = this.options.cursor.get();
            if (current !== null && next <= current) continue;
            this.options.cursor.set(next);
          }
          yield { id, event };
        }
      }
    } catch (error) {
      if (!lifetime.aborted) throw error;
    } finally {
      clearTimeout(timeout);
      active.removeEventListener("abort", cancel);
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }
}
