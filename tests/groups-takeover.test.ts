// Group chat G5 leftovers and G6 (rooms that outlive one machine), in process: engines of different people linked by the real group-link protocol.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GroupEvent } from "../src/groups/model.ts";
import { aliceAndBob, caught, closeFabric, newFabric, peopleEngine, ref, until } from "./support/people-fabric.ts";

setDefaultTimeout(30_000);
const fabric = newFabric();
afterEach(() => closeFabric(fabric));
const SCRIBE = ref("acct-bob", "scribe");

test("C2: a removed engine still reports `removed` after its own restart, and so does one that left", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  a.service.removePerson(a.accountId, groupId, b.accountId);
  await until(() => b.service.get(b.accountId, groupId).home.state === "refused");
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ state: "refused", reason: "removed" });
  b.restart();
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ state: "refused", reason: "removed", reachable: false });
  await Bun.sleep(150);
  expect(b.service.get(b.accountId, groupId).home).toMatchObject({ state: "refused", reason: "removed" });
});

test("C2: an engine that was offline when it was removed (or left) learns `removed` / `left` from the home when it comes back, not `token_refused`", async () => {
  const removed = await aliceAndBob(fabric);
  removed.b.down.value = true;
  await Bun.sleep(100);
  removed.a.service.removePerson(removed.a.accountId, removed.groupId, removed.b.accountId);
  removed.b.restart();
  removed.b.down.value = false;
  await until(() => removed.b.service.get(removed.b.accountId, removed.groupId).home.state === "refused", 8_000, "refused");
  expect(removed.b.service.get(removed.b.accountId, removed.groupId).home.reason).toBe("removed");
  closeFabric(fabric);

  const left = await aliceAndBob(fabric);
  expect(left.b.service.leave(left.b.accountId, left.groupId)).toMatchObject({ state: "pending" });
  await until(() => left.b.service.get(left.b.accountId, left.groupId).home.state === "refused");
  left.b.restart();
  expect(left.b.service.get(left.b.accountId, left.groupId).home).toMatchObject({ state: "refused", reason: "left" });
});

test("C3: a held ask_me draft that its owner never decides ends the turn failed / owner_timeout and cannot be decided afterwards", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric, { bobOwnerTimeoutMs: 400 });
  b.service.putControls(b.accountId, groupId, SCRIBE, { ...b.service.getControls(b.accountId, groupId, SCRIBE).controls, reply: "ask_me" });
  const mark = a.store.head(groupId);
  a.service.post(a.accountId, groupId, { eventId: "evt-timeout-0001", text: "@Scribe please" });
  await until(() => b.service.drafts(b.accountId, groupId, SCRIBE).length === 1);
  const [draft] = b.service.drafts(b.accountId, groupId, SCRIBE);
  const ended = (): Array<Extract<GroupEvent, { type: "turn.ended" }>> => a.store.events(groupId, mark).filter((event): event is Extract<GroupEvent, { type: "turn.ended" }> => event.type === "turn.ended");
  await until(() => ended().length === 1, 8_000, "the turn ended");
  expect(ended()[0]!.body).toMatchObject({ outcome: "failed", reason: "owner_timeout", agent: SCRIBE });
  expect(a.store.events(groupId, mark).some(event => event.type === "message.posted" && event.author.kind === "agent")).toBe(false);
  expect(b.service.drafts(b.accountId, groupId, SCRIBE)).toEqual([]);
  expect(await caught(() => b.service.decideDraft(b.accountId, groupId, SCRIBE, draft!.grantSeq, "approve"))).toEqual({ code: "revision_conflict", reason: "draft_decided" });
  expect(b.service.get(b.accountId, groupId).waiting).toEqual([]);
});

// ---- link authentication by engine identity (G6) -----------------------------------------------------------------------------------

import { signLinkAuth } from "../src/groups/identity.ts";
import { GROUP_LINK_PATH } from "../src/groups/link-server.ts";

const call = async (to: { handler: (r: Request) => Promise<Response | null>; identity: { id: string } }, groupId: string, who: { identity: Parameters<typeof signLinkAuth>[0] }, method: string, path: string, over: { audience?: string; at?: number; header?: string } = {}): Promise<{ status: number; body: { details?: { reason?: string } } & Record<string, unknown> }> => {
  const url = `https://x.example${GROUP_LINK_PATH}/groups/${groupId}${path}`;
  const parsed = new URL(url);
  const header = over.header ?? signLinkAuth(who.identity, { audience: over.audience ?? to.identity.id, groupId, method, path: parsed.pathname + parsed.search, at: over.at ?? Date.now() });
  const response = (await to.handler(new Request(url, { method, headers: { authorization: header, ...(method === "POST" ? { "content-type": "application/json" } : {}) }, ...(method === "POST" ? { body: "{}" } : {}) })))!;
  return { status: response.status, body: await response.json().catch(() => ({})) as never };
};

test("identity authentication: a member engine's signed request is accepted by the home; a bad signature, another audience, a stale timestamp, a repeated request and a stranger are refused", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect((await call(a, groupId, b, "POST", "/heartbeat")).status).toBe(200);
  // another audience (a request meant for B replayed at A)
  expect((await call(a, groupId, b, "POST", "/heartbeat", { audience: b.identity.id })).body.details?.reason).toBe("bad_signature");
  // stale
  expect((await call(a, groupId, b, "POST", "/heartbeat", { at: Date.now() - 10 * 60_000 })).body.details?.reason).toBe("stale_request");
  // a repeated request (the same header twice)
  const header = signLinkAuth(b.identity, { audience: a.identity.id, groupId, method: "POST", path: `${GROUP_LINK_PATH}/groups/${groupId}/heartbeat`, at: Date.now() });
  expect((await call(a, groupId, b, "POST", "/heartbeat", { header })).status).toBe(200);
  expect((await call(a, groupId, b, "POST", "/heartbeat", { header })).body.details?.reason).toBe("repeated_request");
  // a different path than the one signed
  expect((await call(a, groupId, b, "POST", "/live", { header: signLinkAuth(b.identity, { audience: a.identity.id, groupId, method: "POST", path: `${GROUP_LINK_PATH}/groups/${groupId}/heartbeat`, at: Date.now() }) })).body.details?.reason).toBe("bad_signature");
  // an engine the log does not know
  const stranger = peopleEngine(fabric, "S", "acct-sam", {});
  const refused = await call(a, groupId, stranger, "POST", "/heartbeat");
  expect(refused.status).toBe(401);
  expect(refused.body.details?.reason).toBe("unknown_engine");
  // garbage
  expect((await call(a, groupId, b, "POST", "/heartbeat", { header: "VoxEngine v1.nonsense" })).status).toBe(401);
});

test("identity authentication keeps removal effective: a removed or departed engine's valid signature is refused with removed / left, by the home, with no token involved", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  expect((await call(a, groupId, b, "POST", "/heartbeat")).status).toBe(200);
  a.service.removePerson(a.accountId, groupId, b.accountId);
  const refused = await call(a, groupId, b, "POST", "/heartbeat");
  expect(refused).toMatchObject({ status: 403, body: { details: { reason: "removed" } } });
  closeFabric(fabric);
  const second = await aliceAndBob(fabric);
  second.b.service.leave(second.b.accountId, second.groupId);
  await until(() => second.a.store.events(second.groupId).some(event => event.type === "member.left"));
  expect(await call(second.a, second.groupId, second.b, "POST", "/heartbeat")).toMatchObject({ status: 403, body: { details: { reason: "left" } } });
});

test("a link works with no token at all: the replica holds none, the home minted none that is used, and the stream still flows", async () => {
  const { a, b, groupId } = await aliceAndBob(fabric);
  b.secrets.delete(groupId);
  b.service.store(); // (the copy reads the link row, not a secret)
  b.restart();
  a.service.post(a.accountId, groupId, { eventId: "evt-notoken-0001", text: "still flowing" });
  await until(() => b.store.events(groupId).some(event => event.eventId === "evt-notoken-0001"), 8_000, "post reaches B");
});
