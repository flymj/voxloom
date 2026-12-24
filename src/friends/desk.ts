/**
 * What an Agent asks of its owner's friends (`capabilities.friendAsks`). Where a person's friends are is known to their app alone: on the
 * account server they signed in to, or on their own computer, and the servers they are found on by username are open to the app and not to
 * this engine. So the engine does not add anybody itself. It hands the ask to the app over the account's event stream, the app does what its
 * own window for friends does, and its answer goes back to the Agent. Nothing is stored: an ask lives as long as the call that waits for it.
 */
import { randomBytes } from "node:crypto";
import { cleanText } from "../contacts/card.ts";
import { FriendError } from "./model.ts";

export type FriendAction =
  | { action: "list" }
  | { action: "add"; to: string; note?: string }
  | { action: "answer"; requestId: string; accept: boolean };
export type FriendAsk = FriendAction & { askId: string };

export interface FriendListRequest { requestId: string; name: string; direction: "in" | "out"; state: "pending" | "connecting"; note?: string }
export interface FriendList { friends: string[]; requests: FriendListRequest[]; /** What people elsewhere type to ask this person. */ address?: string; /** A part that could not be read now, in the app's words. */ problem?: string }
export type FriendAnswer =
  | { ok: true; list: FriendList }
  | { ok: true; outcome: "sent" | "connected" | "connecting" | "declined"; name: string }
  /** `message`: in the app's own words, for the owner. */
  | { ok: false; code: string; message: string };

export const FRIEND_DESK_LIMITS = { friendsMax: 500, requestsMax: 200, nameMaxChars: 80, addressMaxChars: 320, noteMaxChars: 140, messageMaxChars: 400, asksMax: 10,
  /** Until an app takes the ask; none is open, or it is too old to know this. */
  takenMs: 8_000,
  /** Until the app has answered: the other person's computer may be slow to answer. */
  answeredMs: 60_000 } as const;
const OUTCOMES = ["sent", "connected", "connecting", "declined"] as const;
const CODE = /^[a-z][a-z0-9_]{1,63}$/u;
const REQUEST_ID = /^[A-Za-z0-9_-]{4,128}$/u;

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

function listOf(value: unknown): FriendList | null {
  const raw = record(value);
  if (!Array.isArray(raw.friends) || !Array.isArray(raw.requests)) return null;
  const address = cleanText(raw.address, FRIEND_DESK_LIMITS.addressMaxChars), problem = cleanText(raw.problem, FRIEND_DESK_LIMITS.messageMaxChars);
  return {
    friends: raw.friends.slice(0, FRIEND_DESK_LIMITS.friendsMax).flatMap(name => cleanText(name, FRIEND_DESK_LIMITS.nameMaxChars) ?? []),
    requests: raw.requests.slice(0, FRIEND_DESK_LIMITS.requestsMax).flatMap((item): FriendListRequest[] => {
      const row = record(item), name = cleanText(row.name, FRIEND_DESK_LIMITS.nameMaxChars), note = cleanText(row.note, FRIEND_DESK_LIMITS.noteMaxChars);
      return typeof row.requestId !== "string" || !REQUEST_ID.test(row.requestId) || name === null ? []
        : [{ requestId: row.requestId, name, direction: row.direction === "in" ? "in" : "out", state: row.state === "connecting" ? "connecting" : "pending", ...(note === null ? {} : { note }) }];
    }),
    ...(address === null ? {} : { address }), ...(problem === null ? {} : { problem }),
  };
}
function answerOf(value: Record<string, unknown>): FriendAnswer | null {
  if (value.ok === false) {
    const message = cleanText(value.message, FRIEND_DESK_LIMITS.messageMaxChars);
    return typeof value.code !== "string" || !CODE.test(value.code) || message === null ? null : { ok: false, code: value.code, message };
  }
  if (value.ok !== true) return null;
  if (value.list !== undefined) { const list = listOf(value.list); return list === null ? null : { ok: true, list }; }
  const outcome = OUTCOMES.find(item => item === value.outcome), name = cleanText(value.name, FRIEND_DESK_LIMITS.nameMaxChars);
  return outcome === undefined || name === null ? null : { ok: true, outcome, name };
}

interface Waiting { accountId: string; ask: FriendAsk; taken: boolean; settle(answer: FriendAnswer): void }

export class FriendDesk {
  readonly #o: { publish(accountId: string, askId: string): void; takenMs?: number; answeredMs?: number };
  readonly #waiting = new Map<string, Waiting>();
  /** The requests each account was last told about, so that an answer can be shown to its owner by name. */
  readonly #seen = new Map<string, FriendListRequest[]>();

  constructor(options: { /** Tells the account's apps that an ask waits (`friend.asked`). */ publish(accountId: string, askId: string): void; takenMs?: number; answeredMs?: number }) { this.#o = options; }

  request(accountId: string, requestId: string): FriendListRequest | null { return this.#seen.get(accountId)?.find(item => item.requestId === requestId) ?? null; }

  async ask(accountId: string, action: FriendAction): Promise<FriendAnswer> {
    if ([...this.#waiting.values()].filter(item => item.accountId === accountId).length >= FRIEND_DESK_LIMITS.asksMax) return { ok: false, code: "busy", message: "还有几个好友操作没有完成，请稍后再试。" };
    const askId = `fa_${randomBytes(12).toString("base64url")}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await new Promise<FriendAnswer>(resolve => {
        const waiting: Waiting = { accountId, ask: { ...action, askId }, taken: false, settle: resolve };
        this.#waiting.set(askId, waiting);
        timer = setTimeout(() => {
          if (!waiting.taken) { resolve({ ok: false, code: "app_not_open", message: "没有打开着的 Flybots 能处理好友，或者它的版本太旧。请打开并更新 Flybots 后再试。" }); return; }
          timer = setTimeout(() => resolve({ ok: false, code: "outcome_unknown", message: "Flybots 没有及时回答，不确定有没有成功。先查看好友和申请，再决定要不要重试。" }), this.#o.answeredMs ?? FRIEND_DESK_LIMITS.answeredMs);
        }, this.#o.takenMs ?? FRIEND_DESK_LIMITS.takenMs);
        this.#o.publish(accountId, askId);
      });
      if (answer.ok && "list" in answer) this.#seen.set(accountId, answer.list.requests);
      return answer;
    } finally { clearTimeout(timer); this.#waiting.delete(askId); }
  }

  #waitingFor(accountId: string, askId: string): Waiting {
    const waiting = this.#waiting.get(askId);
    if (waiting === undefined || waiting.accountId !== accountId) throw new FriendError("not_found", "request_not_found", "This ask is not there any more.");
    return waiting;
  }
  /** The first app of the account that asks for it gets it, so that two open computers do not both add the same person. */
  take(accountId: string, askId: string): FriendAsk {
    const waiting = this.#waitingFor(accountId, askId);
    if (waiting.taken) throw new FriendError("not_found", "request_not_found", "Another app has taken this ask.");
    waiting.taken = true;
    return waiting.ask;
  }
  answer(accountId: string, askId: string, input: Record<string, unknown>): void {
    const waiting = this.#waitingFor(accountId, askId), answer = answerOf(input);
    if (!waiting.taken) throw new FriendError("not_found", "request_not_found", "Take the ask first.");
    if (answer === null || (answer.ok && ("list" in answer) !== (waiting.ask.action === "list"))) throw new FriendError("invalid_request", "answer_invalid", "The answer does not fit the ask.");
    waiting.settle(answer);
  }
}
