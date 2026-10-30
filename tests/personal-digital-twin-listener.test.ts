import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";

test("joins group and at-me events in either order exactly once, excluding other groups and self", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-ingest-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    const store = control.digitalTwins();
    const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "self", generation: 1 };
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true }, 1);
    const event = { conversationId: "room", messageId: "1", senderId: "other", text: "hello" };
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "message", ...event }, "self")).toMatchObject(event);
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    const second = { ...event, messageId: "2" };
    expect(store.ingest(identity, { type: "message", ...second }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...second }, "self")).toMatchObject(second);
    expect(store.pendingTriggers(identity).map(value => value.messageId)).toEqual(["1", "2"]);
    const first = store.claimTrigger(identity, 100, 1000)!;
    expect(first.record.messageId).toBe("1");
    const otherControl = PersonalControlStore.open(path, { isUserEnabled: () => true });
    try { expect(otherControl.digitalTwins().claimTrigger(identity, 100, 1000)!.record.messageId).toBe("2"); }
    finally { otherControl.close(); }
    expect(store.claimTrigger(identity, 101, 1000)).toBeNull();
    const reclaimed = store.claimTrigger(identity, 1100, 1000)!;
    expect(reclaimed.record.messageId).toBe("1");
    expect(() => store.settleTrigger(identity, first.token, 1100)).toThrow();
    store.releaseTrigger(identity, reclaimed.token, 1100);
    const claimedAgain = store.claimTrigger(identity, 1101, 1000)!;
    store.settleTrigger(identity, claimedAgain.token, 1101);
    expect(store.pendingTriggers(identity).map(value => value.messageId)).toEqual(["2"]);
    expect(store.ingest(identity, { type: "message", ...event, conversationId: "other" }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...event, messageId: "self", senderId: "self" }, "self")).toBeNull();
    for (let n = 0; n < 501; n++) store.ingest(identity, { type: "message", ...event, messageId: `retained-${n}` }, "self");
    expect(store.context(identity, "room")).toHaveLength(500);
    expect(store.context(identity, "room")[0]?.messageId).toBe("retained-1");
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity: { ...identity, generation: 2 } }, 2);
    expect(store.ingest(identity, { type: "mention", ...event, messageId: "new" }, "self")).toBeNull();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("late mention joins evicted ordinary evidence and survives reopen without duplicate trigger", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-late-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "user", generation: 1 };
  const event = { conversationId: "room", messageId: "early", senderId: "other", text: "original" };
  try {
    let store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true }, 1);
    expect(store.ingest(identity, { type: "message", ...event }, "self")).toBeNull();
    for (let n = 0; n < 500; n++) store.ingest(identity, { type: "message", ...event, messageId: `new-${n}` }, "self");
    expect(store.context(identity, "room").some(item => item.messageId === "early")).toBe(false);
    expect(store.ingest(identity, { type: "mention", ...event, senderId: "impostor" }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toMatchObject(event);
    control.close();
    control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    store = control.digitalTwins();
    expect(store.pendingTriggers(identity)).toMatchObject([event]);
    expect(store.ingest(identity, { type: "mention", ...event }, "self")).toBeNull();
    expect(store.ingest(identity, { type: "message", ...event }, "self")).toBeNull();
    expect(store.pendingTriggers(identity)).toHaveLength(1);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});
