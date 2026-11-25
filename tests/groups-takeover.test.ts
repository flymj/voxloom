// Group chat G5 leftovers and G6 (rooms that outlive one machine), in process: engines of different people linked by the real group-link protocol.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { GroupEvent } from "../src/groups/model.ts";
import { aliceAndBob, caught, closeFabric, newFabric, ref, until } from "./support/people-fabric.ts";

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
