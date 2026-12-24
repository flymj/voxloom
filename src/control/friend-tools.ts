/**
 * Friends, from a conversation: ask somebody, see friends and requests, accept or decline. The owner's app does the work (`src/friends/desk.ts`);
 * here are the arguments, what the owner approves, and the outcomes.
 */
import type { FriendDesk } from "../friends/desk.ts";
import { FRIEND_DESK_LIMITS } from "../friends/desk.ts";
import { ok, toolError, type ToolOutcome } from "./catalog.ts";
import type { ControlContext, ControlProposal } from "./execute.ts";

export const ADD_FRIEND = "add_friend";
export const LIST_FRIENDS = "list_friends";
export const ANSWER_FRIEND_REQUEST = "answer_friend_request";

/** A username, or one with the address of the server it is on. Flybots reads it exactly; this keeps sentences, links and contact cards out. */
const FRIEND = /^[^\s@/\\:]{1,64}(?:@(?:https?:\/\/)?[A-Za-z0-9.:[\]-]{1,253})?$/u;

export interface FriendContext { desk: FriendDesk; accountId: string }
export const FRIENDS_UNAVAILABLE: ToolOutcome = toolError("unavailable", "This engine does not handle friends for this account.");
export function friendContext(context: ControlContext): FriendContext | null {
  return context.friends === undefined ? null : { desk: context.friends, accountId: context.principal.userId };
}
type Checked<T> = { ok: true; value: T } | { ok: false; error: ToolOutcome };
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });
const text = (value: unknown): string => typeof value === "string" ? value.normalize("NFC").trim() : "";

function known(args: Record<string, unknown>, allowed: readonly string[], tool: string): { ok: false; error: ToolOutcome } | null {
  const key = Object.keys(args).find(item => !allowed.includes(item));
  return key === undefined ? null : bad(`${key.replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 40)} is not an argument of ${tool}.`);
}
function checkAdd(args: Record<string, unknown>): Checked<{ friend: string; note?: string }> {
  const unknown = known(args, ["friend", "note"], ADD_FRIEND);
  if (unknown !== null) return unknown;
  const friend = text(args.friend), note = text(args.note);
  if (!FRIEND.test(friend)) return bad("friend must be the person's username, or username@server-address when they are on another server. Ask the owner for it; do not guess.");
  if (Array.from(note).length > FRIEND_DESK_LIMITS.noteMaxChars || /[\u0000-\u001f\u007f-\u009f]/u.test(note)) return bad(`note must be at most ${FRIEND_DESK_LIMITS.noteMaxChars} characters on one line.`);
  return { ok: true, value: { friend, ...(note === "" ? {} : { note }) } };
}
function checkAnswer(args: Record<string, unknown>, context: FriendContext): Checked<{ request: string; answer: "accept" | "decline"; name: string; note?: string }> {
  const unknown = known(args, ["request", "answer"], ANSWER_FRIEND_REQUEST);
  if (unknown !== null) return unknown;
  if (args.answer !== "accept" && args.answer !== "decline") return bad("answer must be accept or decline.");
  const row = context.desk.request(context.accountId, text(args.request));
  if (row === null || row.direction !== "in") return { ok: false, error: toolError("request_not_found", `There is no such request from somebody else. Read them with ${LIST_FRIENDS} and use the request's id.`) };
  return { ok: true, value: { request: row.requestId, answer: args.answer, name: row.name, ...(row.note === undefined ? {} : { note: row.note }) } };
}

export function addFriendProposal(args: Record<string, unknown>): ToolOutcome | ControlProposal {
  const checked = checkAdd(args);
  if (!checked.ok) return checked.error;
  const { friend, note } = checked.value;
  return {
    tool: ADD_FRIEND, args: { friend, ...(note === undefined ? {} : { note }) }, summary: `加「${friend}」为好友`,
    items: [
      { key: "friend", label: "发给谁", before: "—", after: friend },
      ...(note === undefined ? [] : [{ key: "note", label: "附言", before: "—", after: note }]),
    ],
  };
}
export function answerFriendRequestProposal(args: Record<string, unknown>, context: FriendContext): ToolOutcome | ControlProposal {
  const checked = checkAnswer(args, context);
  if (!checked.ok) return checked.error;
  const { request, answer, name, note } = checked.value;
  return {
    tool: ANSWER_FRIEND_REQUEST, args: { request, answer }, summary: `${answer === "accept" ? "接受" : "拒绝"}「${name}」的好友申请`,
    items: [{ key: "request", label: `「${name}」的申请`, before: note === undefined ? "等你处理" : `等你处理，附言：${note}`, after: answer === "accept" ? "接受，成为好友" : "拒绝" }],
  };
}

export async function listFriends(context: FriendContext): Promise<ToolOutcome> {
  const answer = await context.desk.ask(context.accountId, { action: "list" });
  if (!answer.ok) return toolError(answer.code, answer.message);
  if (!("list" in answer)) return toolError("internal_error", "The app answered something else.");
  const { friends, requests, address, problem } = answer.list;
  return ok({ friends, requests: requests.map(({ requestId, ...row }) => ({ request: requestId, ...row })), ...(address === undefined ? {} : { ownAddress: address }), ...(problem === undefined ? {} : { problem }) });
}
const NEXT = {
  sent: "The request was sent. They become friends when the other person accepts; nothing tells this conversation when that happens.",
  connected: "They are friends now and can write to each other in Flybots.",
  connecting: "Both agreed. The other person's computer is off or unreachable now; Flybots connects the two by itself when it is back.",
  declined: "The request was declined.",
} as const;
async function act(context: FriendContext, action: Parameters<FriendDesk["ask"]>[1]): Promise<ToolOutcome> {
  const answer = await context.desk.ask(context.accountId, action);
  if (!answer.ok) return toolError(answer.code, answer.message);
  return "list" in answer ? toolError("internal_error", "The app answered something else.") : ok({ friend: answer.name, outcome: answer.outcome, next: NEXT[answer.outcome] });
}
export async function executeAddFriend(args: Record<string, unknown>, context: FriendContext): Promise<ToolOutcome> {
  const checked = checkAdd(args);
  return checked.ok ? await act(context, { action: "add", to: checked.value.friend, ...(checked.value.note === undefined ? {} : { note: checked.value.note }) }) : checked.error;
}
export async function executeAnswerFriendRequest(args: Record<string, unknown>, context: FriendContext): Promise<ToolOutcome> {
  const checked = checkAnswer(args, context);
  return checked.ok ? await act(context, { action: "answer", requestId: checked.value.request, accept: checked.value.answer === "accept" }) : checked.error;
}
