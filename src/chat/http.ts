import { z } from "zod";
import {
  AccountHttp,
  AccountHttpError,
  accountJson,
  readAccountJson,
} from "../accounts/http.ts";
import { ChatError, humanActor, type ChatDirectory } from "./model.ts";
import type { ChatStore } from "./store.ts";

const directSchema = z
  .object({
    agentRef: z
      .object({
        ownerAccountId: z.string().min(1).max(128),
        agentId: z.string().min(1).max(128),
      })
      .strict(),
  })
  .strict();
const sendSchema = z.object({ body: z.string().min(1).max(64_000) }).strict();
export interface ChatHttpOptions {
  auth: AccountHttp;
  store: ChatStore;
  directory: ChatDirectory;
  origin: string;
  wake?: () => void;
  canExecute?: () => boolean;
}
export class ChatHttp {
  readonly #subscriptions = new Set<() => void>();
  #closed = false;
  constructor(readonly options: ChatHttpOptions) {}
  close(): void {
    this.#closed = true;
    for (const stop of [...this.#subscriptions]) stop();
  }
  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url),
      prefix = "/api/chat/v1";
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))
      return null;
    try {
      if (this.#closed) throw new ChatError(503, "chat_unavailable");
      const { auth, store, directory } = this.options;
      const user = auth.chatUser(request);
      if (user === null) throw new ChatError(401, "unauthorized");
      const requireUser = () => {
        if (auth.chatUser(request)?.userId !== user.userId)
          throw new ChatError(401, "unauthorized");
      };
      const path = url.pathname.slice(prefix.length);
      if (!["GET", "POST"].includes(request.method))
        throw new ChatError(405, "method_not_allowed");
      if (request.method === "POST") {
        const origin = request.headers.get("origin");
        if (origin !== null && origin !== this.options.origin)
          throw new ChatError(403, "origin_rejected");
      }
      if (path === "/session" && request.method === "GET")
        return accountJson(200, {
          user,
          actor: humanActor(user),
          eventCursor: store.eventCursor(),
          capabilities: {
            registration: true,
            userTokenLogin: true,
            agentDirectory: true,
            directRooms: true,
            streaming: true,
            tokenStreaming: false,
            toolExecution: false,
            groupRooms: false,
          },
        });
      if (path === "/agents" && request.method === "GET")
        return accountJson(200, {
          agents: directory
            .list(user.userId)
            .map(({ revision, ...agent }) => agent),
        });
      if (path === "/rooms" && request.method === "GET")
        return accountJson(200, { rooms: store.rooms(user.userId) });
      if (path === "/rooms/direct" && request.method === "POST") {
        const { agentRef } = directSchema.parse(await readAccountJson(request));
        requireUser();
        const agent = directory.get(user.userId, agentRef);
        if (agent === null) throw new ChatError(403, "agent_unavailable");
        return accountJson(200, { room: store.openDirect(user, agent) });
      }
      if (path === "/live" && request.method === "GET")
        return this.#live(request, user.userId);
      const match = path.match(/^\/rooms\/([^/]+)(?:\/(messages))?$/u);
      if (match !== null) {
        const roomId = decodeURIComponent(match[1]!);
        store.requireMember(user.userId, roomId);
        if (match[2] === undefined && request.method === "GET") {
          const room = store.room(user.userId, roomId);
          return accountJson(200, { room, members: room.members });
        }
        if (match[2] === "messages" && request.method === "GET") {
          const before = url.searchParams.get("before") ?? undefined,
            limit = Number(url.searchParams.get("limit") ?? "50");
          return accountJson(
            200,
            store.messages(user.userId, roomId, before, limit),
          );
        }
        if (match[2] === "messages" && request.method === "POST") {
          if (this.options.canExecute?.() === false)
            throw new ChatError(503, "chat_isolation_required");
          const { body } = sendSchema.parse(await readAccountJson(request));
          requireUser();
          const agent = directory.get(
            user.userId,
            store.roomAgent(user.userId, roomId),
          );
          if (agent === null) throw new ChatError(403, "agent_unavailable");
          const result = store.admit(
            user,
            roomId,
            body,
            request.headers.get("idempotency-key") ?? "",
            agent,
          );
          this.options.wake?.();
          return accountJson(result.replayed ? 200 : 201, {
            message: result.message,
          });
        }
      }
      throw new ChatError(404, "not_found");
    } catch (error) {
      if (error instanceof ChatError || error instanceof AccountHttpError)
        return accountJson(error.status, {
          code: error.code,
          message: error.code,
        });
      if (
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        error instanceof URIError
      )
        return accountJson(400, {
          code: "invalid_request",
          message: "Invalid chat request.",
        });
      return accountJson(503, {
        code: "chat_unavailable",
        message: "Chat service is unavailable. Try again shortly.",
      });
    }
  }
  #live(request: Request, userId: string): Response {
    const { store, auth } = this.options;
    const raw =
      request.headers.get("last-event-id") ?? String(store.eventCursor());
    if (!/^\d{1,16}$/u.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new ChatError(400, "invalid_cursor");
    let cursor = Number(raw),
      timer: ReturnType<typeof setInterval> | undefined,
      closed = false;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const finish = () => {
      if (closed) return;
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      request.signal.removeEventListener("abort", finish);
      this.#subscriptions.delete(finish);
      try {
        controller.close();
      } catch {}
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (value) => {
        controller = value;
        this.#subscriptions.add(finish);
        request.signal.addEventListener("abort", finish, { once: true });
        const tick = () => {
          if (closed) return;
          if (
            request.signal.aborted ||
            this.#closed ||
            auth.chatUser(request)?.userId !== userId
          ) {
            finish();
            return;
          }
          // Slow consumers reconnect and recover from durable history instead of growing an unbounded queue.
          if ((controller.desiredSize ?? 0) < -256) {
            finish();
            return;
          }
          try {
            const events = store.events(userId, cursor);
            for (const item of events) {
              if (!store.isMember(userId, item.event.roomId)) continue;
              controller.enqueue(
                encoder.encode(
                  `id: ${item.sequence}\ndata: ${JSON.stringify(item.event)}\n\n`,
                ),
              );
              cursor = item.sequence;
            }
          } catch {
            finish();
          }
        };
        controller.enqueue(encoder.encode(": connected\n\n"));
        tick();
        if (!closed) {
          timer = setInterval(tick, 250);
          timer.unref?.();
        }
      },
      cancel: finish,
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
}
