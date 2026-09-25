import { z } from "zod";
import {
  AccountHttp,
  AccountHttpError,
  accountJson,
  readAccountJson,
} from "../accounts/http.ts";
import { ChatError, humanActor, type ChatDirectory, type PublishedAgent } from "./model.ts";
import type { AccountStore, AccountUser } from "../accounts/store.ts";
import { mentionedAgents } from "./mentions.ts";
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
const titleSchema = z.string().trim().min(1).max(120);
const memberSchema = z.string().trim().min(1).max(300);
const groupSchema = z.object({ title: titleSchema, members: z.array(memberSchema).max(64) }).strict();
const sendSchema = z.object({ body: z.string().min(1).max(64_000) }).strict();
export interface ChatHttpOptions {
  auth: AccountHttp;
  accounts: AccountStore;
  store: ChatStore;
  directory: ChatDirectory;
  origin: string;
  wake?: () => void;
  listTasks?: (userId: string) => ChatTaskCard[];
}
export interface ChatTaskCard {
  id: string;
  roomId: string;
  title: string;
  status: "queued" | "running" | "waiting" | "cancelling" | "completed" | "failed" | "cancelled";
  assignee: string | null;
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
      const path = url.pathname.slice(prefix.length);
      const user = auth.chatUser(request);
      if (path === "/agents" && request.method === "GET") {
        // An absent credential can browse public Agents. An explicit but invalid
        // credential must not silently fall back to anonymous visibility.
        const hasCredential = request.headers.has("authorization") ||
          (request.headers.get("cookie") ?? "").split(";")
            .some((part) => part.trim().startsWith("voxloom_session="));
        if (user === null && hasCredential) throw new ChatError(401, "unauthorized");
        return accountJson(200, {
          agents: directory.list(user?.userId ?? null)
            .map(({ revision, ...agent }) => agent),
        });
      }
      if (user === null) throw new ChatError(401, "unauthorized");
      const requireUser = () => {
        if (auth.chatUser(request)?.userId !== user.userId)
          throw new ChatError(401, "unauthorized");
      };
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
            replyCorrelation: true,
            tokenStreaming: false,
            toolExecution: false,
            groupRooms: true,
          },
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
      if (path === "/rooms/group" && request.method === "POST") {
        const input = groupSchema.parse(await readAccountJson(request));
        requireUser();
        const members = this.#resolveMembers(user.userId, input.members);
        return accountJson(201, { room: store.createGroup(user, { title: input.title, ...members }) });
      }
      const edit = path.match(/^\/rooms\/([^/]+)\/(members(?:\/remove)?|rename|stop)$/u);
      if (edit !== null && request.method === "POST") {
        const roomId = decodeURIComponent(edit[1]!);
        store.requireMember(user.userId, roomId);
        const body = await readAccountJson(request);
        requireUser();
        if (edit[2] === "stop") {
          z.object({}).strict().parse(body);
          const cancelled = store.stop(user.userId, roomId);
          this.options.wake?.();
          return accountJson(200, { cancelled });
        }
        if (edit[2] === "rename") {
          const { title } = z.object({ title: titleSchema }).strict().parse(body);
          return accountJson(200, { room: store.renameRoom(user.userId, roomId, title) });
        }
        const { member } = z.object({ member: memberSchema }).strict().parse(body);
        if (edit[2] === "members") {
          store.addMembers(user.userId, roomId, this.#resolveMembers(user.userId, [member]));
        } else {
          const target = store.room(user.userId, roomId).members.find(actor => actor.id === member || actor.handle === member);
          if (target === undefined) throw new ChatError(404, "member_not_found");
          store.removeMember(user.userId, roomId, target.id);
          this.options.wake?.();
        }
        return accountJson(200, { members: store.room(user.userId, roomId).members });
      }
      if (path === "/tasks" && request.method === "GET")
        return accountJson(200, { tasks: this.options.listTasks?.(user.userId) ?? [] });
      if (path === "/live" && request.method === "GET")
        return this.#live(request, user.userId);
      const cancelMessage = path.match(/^\/rooms\/([^/]+)\/messages\/([^/]+)\/cancel$/u);
      if (cancelMessage !== null && request.method === "POST") {
        const roomId = decodeURIComponent(cancelMessage[1]!);
        const messageId = decodeURIComponent(cancelMessage[2]!);
        store.requireMember(user.userId, roomId);
        z.object({}).strict().parse(await readAccountJson(request));
        requireUser();
        const cancelled = store.cancelMessageRuns(user.userId, roomId, messageId);
        this.options.wake?.();
        return accountJson(200, { cancelled });
      }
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
          const { body } = sendSchema.parse(await readAccountJson(request));
          requireUser();
          const key = request.headers.get("idempotency-key") ?? "";
          const replay = store.replayMessage(user.userId, roomId, body, key);
          if (replay !== null) return accountJson(200, { message: replay.message });
          const room = store.room(user.userId, roomId);
          const references = room.kind === "direct"
            ? [store.roomAgent(user.userId, roomId)]
            : mentionedAgents(body, room.members);
          const targets = references.map(ref => {
            if (ref.ownerAccountId === undefined || ref.agentId === undefined)
              throw new ChatError(403, "agent_unavailable");
            const target = directory.get(user.userId, { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId });
            if (target === null || (room.kind === "group" && target.pzoneAccess !== "public"))
              throw new ChatError(403, "agent_unavailable");
            return target;
          });
          const result = store.admitMessage(user, roomId, body, key, targets);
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
  #resolveMembers(userId: string, identifiers: string[]): { humans: AccountUser[]; agents: PublishedAgent[] } {
    const humans: AccountUser[] = [], agents: PublishedAgent[] = [];
    const { accounts, directory } = this.options;
    // Exact account lookup only: the API does not expose the account directory.
    const users = accounts.listUsers();
    const published = directory.list(userId);
    for (const identifier of new Set(identifiers)) {
      if (identifier.startsWith("agent:")) {
        const agent = published.find(value => value.id === identifier);
        if (agent === undefined || agent.pzoneAccess !== "public")
          throw new ChatError(403, "agent_unavailable");
        agents.push(agent);
      } else {
        const human = users.find(value => value.enabled && (`human:${value.userId}` === identifier || value.username === identifier.toLowerCase()));
        if (human === undefined) throw new ChatError(404, "member_not_found");
        humans.push(human);
      }
    }
    return { humans, agents };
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
              if (item.event.type !== "room_removed" && !store.isMember(userId, item.event.roomId)) continue;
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
