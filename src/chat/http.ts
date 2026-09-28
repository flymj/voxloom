import { z } from "zod";
import {
  AccountHttp,
  AccountHttpError,
  accountJson,
  readAccountJson,
} from "../accounts/http.ts";
import { ChatError, humanActor, isGuestUserId, type ChatDirectory, type PublishedAgent } from "./model.ts";
import { pushIntentEnvelopeSchema, pushIntentMismatch, type PushIntentEnvelope } from "./push-intent.ts";
import { parseRobotPushCommand } from "../notify/robot-push-command-text.ts";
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
const sendSchema = z.object({
  body: z.string().min(1).max(64_000),
  // Validated below against the credential, room and Agent (design 2026-09-28).
  push_intent: z.unknown().optional(),
}).strict();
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
  readonly #guestIssues: number[] = [];
  #closed = false;
  constructor(readonly options: ChatHttpOptions) {}
  #hasCredential(request: Request): boolean {
    return request.headers.has("authorization") ||
      (request.headers.get("cookie") ?? "").split(";")
        .some(part => part.trim().startsWith("voxloom_session="));
  }
  #chatUser(request: Request): AccountUser | null {
    const authorization = request.headers.get("authorization");
    const guest = authorization === null ? null : /^Bearer (vlg_[A-Za-z0-9_-]{43})$/iu.exec(authorization);
    if (guest !== null) {
      if ((request.headers.get("cookie") ?? "").split(";")
        .some(part => part.trim().startsWith("voxloom_session="))) return null;
      return this.options.store.guestUser(guest[1]!);
    }
    return this.options.auth.chatUser(request);
  }
  #issueGuest(request: Request): { token: string; user: AccountUser } {
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    if ((origin !== null && origin !== this.options.origin) ||
      (site !== null && site !== "same-origin" && site !== "none"))
      throw new ChatError(403, "origin_rejected");
    const now = Date.now();
    while (this.#guestIssues.length > 0 && this.#guestIssues[0]! <= now - 60_000) this.#guestIssues.shift();
    if (this.#guestIssues.length >= 120) throw new ChatError(429, "guest_rate_limited");
    const guest = this.options.store.issueGuest();
    this.#guestIssues.push(now);
    return guest;
  }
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
      const { store, directory } = this.options;
      const path = url.pathname.slice(prefix.length);
      let user = this.#chatUser(request);
      if (path === "/agents" && request.method === "GET") {
        // An absent credential can browse public Agents. An explicit but invalid
        // credential must not silently fall back to anonymous visibility.
        if (user === null && this.#hasCredential(request)) throw new ChatError(401, "unauthorized");
        return accountJson(200, {
          agents: directory.list(user?.userId ?? null)
            .map(({ revision, ...agent }) => agent),
        });
      }
      let guestToken: string | undefined;
      if (path === "/session" && request.method === "GET" && user === null && !this.#hasCredential(request)) {
        const guest = this.#issueGuest(request);
        user = guest.user;
        guestToken = guest.token;
      }
      if (user === null) throw new ChatError(401, "unauthorized");
      const guest = isGuestUserId(user.userId);
      if (guest && guestToken === undefined) guestToken = /^Bearer (vlg_[A-Za-z0-9_-]{43})$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
      const requireUser = () => {
        if (this.#chatUser(request)?.userId !== user.userId)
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
          ...(guestToken === undefined ? {} : { guestToken }),
          capabilities: {
            registration: !guest,
            userTokenLogin: !guest,
            agentDirectory: true,
            directRooms: true,
            streaming: true,
            replyCorrelation: true,
            tokenStreaming: false,
            toolExecution: false,
            groupRooms: !guest,
          },
        });
      if (path === "/rooms" && request.method === "GET")
        return accountJson(200, { rooms: store.rooms(user.userId) });
      if (path === "/rooms/direct" && request.method === "POST") {
        const { agentRef } = directSchema.parse(await readAccountJson(request));
        requireUser();
        const agent = directory.get(user.userId, agentRef);
        if (agent === null || (guest && agent.pzoneAccess !== "public")) throw new ChatError(403, "agent_unavailable");
        return accountJson(200, { room: store.openDirect(user, agent) });
      }
      if (path === "/rooms/group" && request.method === "POST") {
        if (guest) throw new ChatError(403, "account_required");
        const input = groupSchema.parse(await readAccountJson(request));
        requireUser();
        const members = this.#resolveMembers(user.userId, input.members);
        return accountJson(201, { room: store.createGroup(user, { title: input.title, ...members }) });
      }
      const edit = path.match(/^\/rooms\/([^/]+)\/(members(?:\/remove)?|rename|stop)$/u);
      if (edit !== null && request.method === "POST") {
        if (guest) throw new ChatError(403, "account_required");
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
        return guest ? accountJson(403, { code: "account_required", message: "account_required" })
          : accountJson(200, { tasks: this.options.listTasks?.(user.userId) ?? [] });
      if (path === "/live" && request.method === "GET")
        return this.#live(request, user.userId, !guest && this.options.auth.pushInitiator(request, user.userId));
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
      const match = path.match(/^\/rooms\/([^/]+)(?:\/(messages|notices))?$/u);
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
        if (match[2] === "notices" && request.method === "GET") {
          // Host notices (robot push confirmation prompts) are for a
          // robot_push:initiate client only (D3/D4): web sessions never read them.
          if (guest || !this.options.auth.pushInitiator(request, user.userId)) throw new ChatError(403, "push_intent_scope_required");
          return accountJson(200, { notices: store.notices(user.userId, roomId) });
        }
        if (match[2] === "messages" && request.method === "POST") {
          const { body, push_intent: rawIntent } = sendSchema.parse(await readAccountJson(request));
          requireUser();
          const key = request.headers.get("idempotency-key") ?? "";
          let pushIntent: PushIntentEnvelope | undefined;
          if (rawIntent !== undefined) {
            // D3/D4: only a bearer vlu_ token with robot_push:initiate; never a
            // web session, a guest or an unscoped token.
            if (guest || !this.options.auth.pushInitiator(request, user.userId)) throw new ChatError(403, "push_intent_scope_required");
            const parsed = pushIntentEnvelopeSchema.safeParse(rawIntent);
            if (!parsed.success) throw new ChatError(400, "push_intent_invalid");
            pushIntent = parsed.data;
            const room = store.room(user.userId, roomId);
            const agentRef = room.kind === "direct" ? store.roomAgent(user.userId, roomId) : null;
            const problem = pushIntentMismatch(pushIntent, {
              authorId: humanActor(user).id, body, roomKind: room.kind, initiatorUserId: user.userId,
              agentOwnerAccountId: agentRef?.ownerAccountId ?? "",
            });
            if (problem !== null) throw new ChatError(problem === "push_intent_owner_required" || problem === "push_intent_room_not_direct" ? 403 : 400, problem);
          }
          // D4: answering a Chat-origin push (确认推送/取消推送 CODE in a direct
          // room) is part of the push path, so it needs the same scoped client
          // that received the code. Web sessions, guests and unscoped tokens
          // cannot answer; the requester-only rule still applies afterwards.
          if (parseRobotPushCommand(body) !== null && (guest || !this.options.auth.pushInitiator(request, user.userId)) &&
            store.room(user.userId, roomId).kind === "direct") throw new ChatError(403, "push_confirm_scope_required");
          const replay = store.replayMessage(user.userId, roomId, body, key, pushIntent);
          if (replay !== null) return accountJson(200, { message: replay.message });
          const room = store.room(user.userId, roomId);
          const references = room.kind === "direct"
            ? [store.roomAgent(user.userId, roomId)]
            : mentionedAgents(body, room.members);
          const targets = references.map(ref => {
            if (ref.ownerAccountId === undefined || ref.agentId === undefined)
              throw new ChatError(403, "agent_unavailable");
            const target = directory.get(user.userId, { ownerAccountId: ref.ownerAccountId, agentId: ref.agentId });
            if (target === null || (room.kind === "group" && target.pzoneAccess === "off") ||
              (guest && target.pzoneAccess !== "public"))
              throw new ChatError(403, "agent_unavailable");
            return target;
          });
          const result = store.admitMessage(user, roomId, body, key, targets, pushIntent);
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
        if (agent === undefined || agent.pzoneAccess === "off")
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
  #live(request: Request, userId: string, pushClient: boolean): Response {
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
            this.#chatUser(request)?.userId !== userId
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
            let pushNow: boolean | undefined;
            for (const item of events) {
              if (item.event.type !== "room_removed" && !store.isMember(userId, item.event.roomId)) continue;
              if (item.event.type === "host_notice") {
                // Confirmation prompts reach only a robot_push:initiate client
                // (D4). The scope is re-read per batch, and a skipped notice
                // still advances the cursor so it can never stall the stream.
                pushNow ??= pushClient && auth.pushInitiator(request, userId);
                if (!pushNow) {
                  cursor = item.sequence;
                  continue;
                }
              }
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
