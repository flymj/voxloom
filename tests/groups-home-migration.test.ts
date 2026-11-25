// F3: a group written before G2 (no home engine, unsigned events) becomes a normal G2 group the first time an engine with an identity loads it: the engine logs
// settings.changed { homeEngine } itself, signed. The fixture log is written in the G1 shape by a service that had no engine at all.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { createEngineIdentity } from "../src/groups/identity.ts";
import type { AgentRef, GroupEvent } from "../src/groups/model.ts";
import { foldGroup } from "../src/groups/rules.ts";
import { eventSignerOf, GroupService, type GroupDirectory, type GroupTurnPort } from "../src/groups/service.ts";
import { GroupStore } from "../src/groups/store.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";
import { makeTempDir } from "./support/temp.ts";

const ALICE = "alice-account";
const BUILDER: AgentRef = { ownerAccountId: ALICE, agentId: "builder" };
const directory: GroupDirectory = { agent: (_a, ref) => ref.agentId === "builder" ? { ref, name: "Builder", kind: "local", enabled: true } : null, accountLabel: () => "alice", accountEnabled: () => true };
const turns: GroupTurnPort = { async start() { return { runId: "r" }; }, async poll(_a, _r, cursor) { return { state: "done", cursor, deltas: [], status: "completed", text: "ok" }; }, async cancel() {} };
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); });

function g1Group() {
  const file = join(makeTempDir("vox-home-mig-"), "groups.db");
  const old = new GroupService({ store: GroupStore.open(file), directory, turns, pollMs: 5 }); // no engine, no signer: how G1 wrote
  const group = old.create(ALICE, { name: "Old room", agents: [BUILDER], routing: { policy: "mention_only" } });
  old.post(ALICE, group.groupId, { eventId: "event-old-0001", text: "from before" });
  const before = old.store().events(group.groupId);
  old.close(); old.store().close();
  return { file, groupId: group.groupId, before };
}

test("the log of a group written before G2 has no home, no engine ids and no signatures", () => {
  const { before } = g1Group();
  expect(before.every(event => event.sig === undefined)).toBe(true);
  const state = foldGroup(before)!;
  expect(state).toMatchObject({ originEngineId: null, settings: { home: null } });
});

test("the first load on an engine with an identity logs home_set, signed by the engine; the group then behaves as a G2 group homed there", () => {
  const { file, groupId, before } = g1Group();
  const identity = createEngineIdentity();
  const store = GroupStore.open(file, { signer: eventSignerOf(identity) });
  const service = new GroupService({ store, directory, turns, pollMs: 5, engine: { identity, link: { origin: "https://127.0.0.1:41999", certPin: "ab".repeat(32) } } });
  closers.push(() => { service.close(); store.close(); });
  const view = service.get(ALICE, groupId);
  const log = store.events(groupId);
  expect(log.slice(0, before.length)).toEqual(before); // the old events are untouched
  const added = log.slice(before.length) as GroupEvent[];
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({ type: "settings.changed", author: { kind: "system" }, body: { reason: "home_set", homeEngine: { id: identity.id, publicKey: identity.publicKey }, settings: { home: identity.id } } });
  expect(added[0]!.sig).toBeString();
  const state = foldGroup(log)!;
  expect(state).toMatchObject({ originEngineId: identity.id, settings: { home: identity.id } });
  expect(state.engines).toEqual({ [identity.id]: identity.publicKey });
  expect(view).toMatchObject({ isHome: true, settings: { home: identity.id }, home: { isSelf: true, engineId: identity.id } });
  // Every event verifies the way a replica would: the old part on the home's word, the new one by the engine's key.
  log.forEach((event, index) => expect(verifyLoggedEvent(index === 0 ? null : foldGroup(log.slice(0, index)), event)).toEqual({ ok: true }));
  expect(service.engineOfAgent(state, BUILDER)).toBe(identity.id);
  expect(service.hostsAgent(state, BUILDER)).toBe(true);
  // Later events are signed and ordinary, and loading again changes nothing.
  service.post(ALICE, groupId, { eventId: "event-new-0001", text: "after the migration" });
  expect(store.events(groupId).at(-1)!.sig).toBeString();
  service.get(ALICE, groupId); service.list(ALICE);
  expect(store.events(groupId).filter(event => event.type === "settings.changed" && event.body.reason === "home_set")).toHaveLength(1);
});

test("an engine without an identity leaves it alone; a group already homed is not touched; resume migrates every group", () => {
  const { file, groupId, before } = g1Group();
  const plain = new GroupService({ store: GroupStore.open(file), directory, turns, pollMs: 5 });
  plain.get(ALICE, groupId);
  expect(plain.store().events(groupId)).toHaveLength(before.length);
  plain.close(); plain.store().close();
  const identity = createEngineIdentity();
  const store = GroupStore.open(file, { signer: eventSignerOf(identity) });
  const service = new GroupService({ store, directory, turns, pollMs: 5, engine: { identity, link: { origin: "https://127.0.0.1:41999", certPin: "ab".repeat(32) } } });
  closers.push(() => { service.close(); store.close(); });
  service.resume();
  expect(store.events(groupId)).toHaveLength(before.length + 1);
  const fresh = service.create(ALICE, { name: "New room", agents: [BUILDER] });
  expect(store.events(fresh.groupId).some(event => event.type === "settings.changed")).toBe(false);
});
