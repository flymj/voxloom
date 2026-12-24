// What an Agent asks of its owner's friends: approved by the owner, handed to the owner's app, and answered by it.
import { describe, expect, test } from "bun:test";
import type { ControlContext } from "../src/control/execute.ts";
import { executeControlTool } from "../src/control/execute.ts";
import { FriendDesk } from "../src/friends/desk.ts";
import { FriendError } from "../src/friends/model.ts";
import { handleFriendsRoute } from "../src/agents/api/friends-http.ts";
import { isVoxloomProductTurn } from "../src/runtime/product-turn.ts";

type App = (ask: ReturnType<FriendDesk["take"]>) => Record<string, unknown>;
function engine(app?: App, times: { takenMs?: number; answeredMs?: number } = {}) {
  const asked: { accountId: string; askId: string }[] = [], taken: ReturnType<FriendDesk["take"]>[] = [];
  const desk: FriendDesk = new FriendDesk({ ...times, publish: (accountId, askId) => {
    asked.push({ accountId, askId });
    if (app !== undefined) queueMicrotask(() => { const ask = desk.take(accountId, askId); taken.push(ask); desk.answer(accountId, askId, app(ask)); });
  } });
  const context = (extra: Record<string, unknown> = {}) => ({ principal: { userId: "alice", displayName: "a", preset: "management", channel: "chat" }, friends: desk, service: {}, agents: {}, ...extra }) as unknown as ControlContext;
  return { desk, asked, taken, context, call: async (name: string, args: Record<string, unknown>, extra?: Record<string, unknown>) => (await executeControlTool(name, args, context(extra))) as { isError?: boolean; payload: any } };
}
const incoming = { requestId: "fr_12345678", name: "bob", direction: "in", state: "pending", note: "hi" };

describe("friend tools", () => {
  test("nothing goes out before the owner approves what the host wrote", async () => {
    const { call, asked, taken } = engine(() => ({ ok: true, outcome: "sent", name: "ann" }));
    const held = await call("add_friend", { friend: " ann ", note: "我是小李" });
    expect(held.payload.code).toBe("confirmation_required");
    expect(held.payload.details.proposal).toMatchObject({ args: { friend: "ann", note: "我是小李" }, summary: "加「ann」为好友" });
    expect(asked).toEqual([]);
    const done = await call("add_friend", held.payload.details.proposal.args, { ownerConfirmed: true });
    expect(done.payload).toMatchObject({ friend: "ann", outcome: "sent" });
    expect(taken).toMatchObject([{ action: "add", to: "ann", note: "我是小李" }]);
    expect(asked[0]!.accountId).toBe("alice");
  });
  test("a request is answered by the id and name that the app listed, never by what the model says", async () => {
    const { call, taken } = engine(ask => ask.action === "list" ? { ok: true, list: { friends: ["carol"], requests: [incoming, { ...incoming, requestId: "fr_outgoing1", direction: "out" }, { name: "no id" }], address: "alice@192.168.1.20" } } : { ok: true, outcome: "connected", name: "bob" });
    expect((await call("answer_friend_request", { request: "fr_12345678", answer: "accept" })).payload.code).toBe("request_not_found");
    expect((await call("list_friends", {})).payload).toEqual({ friends: ["carol"], ownAddress: "alice@192.168.1.20", requests: [
      { request: "fr_12345678", name: "bob", direction: "in", state: "pending", note: "hi" }, { request: "fr_outgoing1", name: "bob", direction: "out", state: "pending", note: "hi" },
    ] });
    expect((await call("answer_friend_request", { request: "fr_outgoing1", answer: "accept" })).payload.code).toBe("request_not_found");
    const held = await call("answer_friend_request", { request: "fr_12345678", answer: "accept" });
    expect(held.payload.details.proposal.summary).toBe("接受「bob」的好友申请");
    expect((await call("answer_friend_request", held.payload.details.proposal.args, { ownerConfirmed: true })).payload).toMatchObject({ friend: "bob", outcome: "connected" });
    expect(taken.at(-1)).toMatchObject({ action: "answer", requestId: "fr_12345678", accept: true });
  });
  test.each([[{ friend: "a b" }], [{ friend: "https://x.example/ann" }], [{ friend: "vxc1.abc/def" }], [{ friend: "" }], [{ friend: "ann@" }], [{ friend: "ann", note: "x".repeat(141) }], [{ friend: "ann", server: "x" }]])("refuses %j", async (args) => {
    expect((await engine().call("add_friend", args)).payload.code).toBe("invalid_arguments");
  });
  test("the app's own words come back when it could not do it", async () => {
    const { call } = engine(() => ({ ok: false, code: "user_not_found", message: "没有找到这个用户名。" }));
    expect(await call("add_friend", { friend: "nobody" }, { ownerConfirmed: true })).toMatchObject({ isError: true, payload: { code: "user_not_found", message: "没有找到这个用户名。" } });
  });
  test("says so when no app takes the ask, and when the app does not come back", async () => {
    expect((await engine(undefined, { takenMs: 5 }).call("list_friends", {})).payload.code).toBe("app_not_open");
    const { desk, asked, call } = engine(undefined, { takenMs: 30, answeredMs: 5 }), result = call("list_friends", {});
    desk.take("alice", asked[0]!.askId);
    expect((await result).payload.code).toBe("outcome_unknown");
    expect(() => desk.answer("alice", asked[0]!.askId, { ok: true })).toThrow(FriendError);
  });
  test("guests have no friends here", async () => {
    expect((await engine().call("list_friends", {}, { principal: { userId: "alice", preset: "management", guest: true, channel: "chat" } })).payload.code).toBe("scope_required");
  });
});

test("only the account's own app takes an ask, once, and its answer has to fit", async () => {
  const { desk, asked } = engine();
  const result = desk.ask("alice", { action: "add", to: "ann" }), askId = asked[0]!.askId;
  const post = (accountId: string, action: string, body: Record<string, unknown> = {}) => handleFriendsRoute({
    request: new Request(`http://x/api/agent/v1/friends/asks/${askId}/${action}`, { method: "POST" }), url: new URL(`http://x/api/agent/v1/friends/asks/${askId}/${action}`),
    rest: ["friends", "asks", askId, action], accountId, desk, body: async () => body,
  });
  await expect(post("mallory", "take")).rejects.toMatchObject({ code: "not_found" });
  await expect(post("alice", "answer", { ok: true, outcome: "sent", name: "ann" })).rejects.toMatchObject({ code: "not_found" });
  expect(await (await post("alice", "take")).json()).toEqual({ askId, action: "add", to: "ann" });
  await expect(post("alice", "take")).rejects.toMatchObject({ code: "not_found" });
  for (const wrong of [{}, { ok: true }, { ok: true, outcome: "done", name: "ann" }, { ok: true, list: { friends: [], requests: [] } }, { ok: false, code: "no" }]) await expect(post("alice", "answer", wrong)).rejects.toMatchObject({ code: "invalid_request" });
  await post("alice", "answer", { ok: true, outcome: "sent", name: "ann" });
  expect(await result).toEqual({ ok: true, outcome: "sent", name: "ann" });
});

test("a message about friends reads the builtin Skill; a story about one does not", () => {
  for (const text of ["帮我加一个好友 ann", "我要加好友", "加 ann@192.168.1.20 为好友", "有没有新的好友申请", "我有哪些好友", "把她加为好友", "add ann as a friend", "any friend requests?"]) expect(isVoxloomProductTurn(text), text).toBe(true);
  for (const text of ["我和好友去吃饭", "写一篇关于友谊的文章", "my friend likes tea"]) expect(isVoxloomProductTurn(text), text).toBe(false);
});
