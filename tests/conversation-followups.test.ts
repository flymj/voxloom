import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationFollowupStore,
  conversationLaneKey,
  type ConversationLaneIntake,
  type ConversationLaneAuthority,
  type ReceiveConversationFollowup,
} from "../src/accounts/personal-tools/conversation-followups.ts";

const directories: string[] = [];
const stores: ConversationFollowupStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function path(): string {
  const directory = mkdtempSync(join(tmpdir(), "conversation-followups-"));
  directories.push(directory);
  return join(directory, "control", "conversation-followups.sqlite");
}
function open(file = path()): ConversationFollowupStore {
  const store = ConversationFollowupStore.open(file);
  stores.push(store);
  return store;
}
function receive(overrides: Partial<ReceiveConversationFollowup> = {}): ReceiveConversationFollowup {
  return { laneKey: "lane-a", sourceId: "message-1", intakeId: "intake-1", targetRequestId: "parent-1", payload: { text: "original message" }, ...overrides };
}
const intake: ConversationLaneIntake = {
  provider: "dingtalk", hostAccountId: "host", connectionScope: "connection-scope", connectionId: "connection", installationId: "installation",
  conversationId: "conversation", conversationKind: "group", agentOwnerId: "owner", agentId: "assistant",
  sender: { clientId: "client", corpId: "corp", subjectKind: "staff", subjectId: "member", displayName: "Ada" }, capabilitySource: null,
};
const authority: ConversationLaneAuthority = { principal: { kind: "account", accountId: "member-account" }, requester: { kind: "channel_member", sender: intake.sender, accountId: "member-account" } };

test("retained cycle classification cannot reopen execution or settle another target", () => {
  const store = open(); store.releaseTarget("parent-1");
  const row = store.receive(receive());
  expect(store.forIntake(row.intakeId).map(item=>item.id)).toEqual([row.id]);
  expect(()=>store.routeRetained(row.id,"other",{kind:"todo",todoText:"B"})).toThrow();
  expect(store.routeRetained(row.id,"parent-1",{kind:"mixed",steerText:"A",todoText:"B"})).toMatchObject({deliveryState:"received",targetRequestId:null,disposition:"mixed"});
  expect(store.nextTodo(row.laneKey)?.id).toBe(row.id);
  expect(()=>store.markSent(row.id,"parent-1")).toThrow();
  expect(store.routeRetained(row.id,"parent-1",{kind:"mixed",steerText:"A",todoText:"B"}).id).toBe(row.id);
});
test("rejected queued work releases FIFO visibly without inventing completed execution", () => {
 const store = open();
 const first = store.receive(receive({targetRequestId:null}));
 const second = store.receive(receive({sourceId:"second",intakeId:"second",targetRequestId:null}));
 store.rejectTodo(first.id,"authority_revoked");
 expect(store.rejection(first.id)).toMatchObject({reason:"authority_revoked"});
 expect(store.nextTodo(first.laneKey)?.id).toBe(second.id);
 expect(store.forIntake(first.intakeId)[0]).toMatchObject({completedAt:null,admittedRequestId:null});
 const sent = store.receive(receive({sourceId:"sent",intakeId:"sent"})); store.markSent(sent.id,"parent-1");
 expect(()=>store.rejectTodo(sent.id,"authority_revoked")).toThrow();
 store.rejectTodo(second.id,"authority_revoked");
 expect(store.pending(first.laneKey).map(row=>row.id)).toEqual([sent.id]);
});
test("positive pre-ingress retry retains target and allows the same immutable source to be sent", () => {
 const store=open(),row=store.receive(receive());
 store.markSent(row.id,"parent-1");
 expect(store.retryUnconsumed(row.id,"parent-1")).toMatchObject({deliveryState:"received",targetRequestId:"parent-1"});
 expect(store.markSent(row.id,"parent-1").deliveryState).toBe("sent");
});
test("retained decision and admission intent survive cross-database handoff retries", () => {
 const store=open();store.releaseTarget("parent-1");const row=store.receive(receive());
 const intent={loopId:"loop",generation:1,revision:2,route:{kind:"mixed" as const,steerText:"A",todoText:"B"}};
 expect(store.prepareRetainedRoute(row.id,"parent-1",intent)).toEqual(intent);
 expect(store.prepareRetainedRoute(row.id,"parent-1",{...intent,route:{kind:"steer",steerText:"A"}})).toEqual(intent);
 expect(()=>store.routeRetained(row.id,"parent-1",{kind:"steer",steerText:"A"})).toThrow();
 store.routeRetained(row.id,"parent-1",intent.route);store.claimTodo(row.id,"child");
 store.releaseUnsubmittedClaim(row.id,"child");expect(store.nextTodo(row.laneKey)?.id).toBe(row.id);
 store.claimTodo(row.id,"child");store.markTodoAdmissionSent(row.id,"child");
 expect(()=>store.releaseUnsubmittedClaim(row.id,"child")).toThrow();
});

describe("conversation lane isolation", () => {
  test("binds enterprise, connection, sender, conversation, Agent and effective authority without display names", () => {
    const lane = conversationLaneKey(intake, authority);
    const changes: Partial<ConversationLaneIntake>[] = [
      { provider: "workbench" }, { hostAccountId: "other" }, { connectionScope: "other" }, { connectionId: "other" },
      { installationId: "other" }, { conversationId: "other" }, { conversationKind: "direct" }, { agentOwnerId: "other" }, { agentId: "other" },
      ...(["clientId", "corpId", "subjectKind", "subjectId"] as const).map(key => ({ sender: { ...intake.sender, [key]: key === "subjectKind" ? "open" as const : "other" } })),
    ];
    for (const change of changes) expect(conversationLaneKey({ ...intake, ...change }, authority)).not.toBe(lane);
    expect(conversationLaneKey(intake, { ...authority, principal: { kind: "account", accountId: "other" } })).not.toBe(lane);
    expect(conversationLaneKey(intake, { ...authority, principal: { kind: "host", hostAccountId: "member-account" } })).not.toBe(lane);
    expect(conversationLaneKey(intake, { ...authority, requester: { kind: "account", accountId: "member-account" } })).not.toBe(lane);
    expect(conversationLaneKey({ ...intake, sender: { ...intake.sender, displayName: "Renamed" } }, authority)).toBe(lane);
  });

  test("accepts a trusted sender without a corporate tenant while keeping it isolated", () => {
    const noTenant = { ...intake, sender: { ...intake.sender, corpId: "" } };
    const lane = conversationLaneKey(noTenant, { ...authority, requester: { kind: "channel_member", sender: noTenant.sender, accountId: "member-account" } });
    expect(lane.startsWith("conversation-lane:v1:")).toBe(true);
    expect(lane).not.toBe(conversationLaneKey(intake, authority));
  });

  test("separates shared-source revisions and canonicalizes plugin sets", () => {
    const shared = { ...intake, capabilitySource: { accountId: "owner", pluginIds: ["b", "a"], bindingEpoch: 1 } };
    const delegated: ConversationLaneAuthority = { ...authority, delegation: { kind: "account_share", installationId: "installation", shareRevision: 1, pluginIds: ["b", "a"], requester: { subjectKind: "staff", subjectId: "member", displayName: "Ada" } } };
    const lane = conversationLaneKey(shared, delegated);
    expect(conversationLaneKey({ ...shared, capabilitySource: { ...shared.capabilitySource, pluginIds: ["a", "b"] } }, { ...delegated, delegation: { ...delegated.delegation!, pluginIds: ["a", "b"] } })).toBe(lane);
    expect(conversationLaneKey({ ...shared, capabilitySource: { ...shared.capabilitySource, bindingEpoch: 2 } }, delegated)).not.toBe(lane);
    expect(conversationLaneKey(shared, { ...delegated, delegation: { ...delegated.delegation!, shareRevision: 2 } })).not.toBe(lane);
    expect(conversationLaneKey(shared, authority)).not.toBe(lane);
    expect(conversationLaneKey(intake, authority)).not.toBe(lane);
  });
});

describe("durable follow-up receipts", () => {
  test("deduplicates within a lane and refuses changed original provenance or payload", () => {
    const store = open();
    const first = store.receive(receive());
    expect(store.receive(receive())).toEqual(first);
    for (const changed of [{ intakeId: "changed" }, { targetRequestId: "changed" }, { payload: { text: "changed" } }]) {
      expect(() => store.receive(receive(changed))).toThrow("conflict");
    }
    const other = store.receive(receive({ laneKey: "lane-b" }));
    expect(other.id).not.toBe(first.id);
    expect(other.sequence).toBeGreaterThan(first.sequence);
    expect(store.findBySource("lane-a", "message-1")?.id).toBe(first.id);
    expect(store.get(first.id, "lane-b")).toBeNull();
    expect(store.pending("lane-a").map(row => row.id)).toEqual([first.id]);
  });

  test("preserves original text, image bytes and file references across routing and restart", () => {
    const file = path();
    let store = open(file);
    const input = receive({ payload: { text: "  untrimmed\noriginal  ", images: [{ mime: "image/png", filename: "image.png", dataBase64: "AQID" }], files: [{ filename: "source.txt", mime: "text/plain", sizeBytes: 3, sha256: "a".repeat(64), path: "/private/snapshots/source.txt" }] } });
    const row = store.receive(input);
    (input.payload.images![0]! as { filename: string }).filename = "mutated.png";
    store.markSent(row.id, "parent-1");
    store.route(row.id, "parent-1", { kind: "mixed", steerText: "refine current work", todoText: "then new work" });
    store.close();
    store = open(file);
    const saved = store.get(row.id, "lane-a")!;
    expect(saved.payload).toEqual({ text: "  untrimmed\noriginal  ", images: [{ mime: "image/png", filename: "image.png", dataBase64: "AQID" }], files: [{ filename: "source.txt", mime: "text/plain", sizeBytes: 3, sha256: "a".repeat(64), path: "/private/snapshots/source.txt" }] });
    expect(Object.isFrozen(saved)).toBe(true);
    expect(Object.isFrozen(saved.payload.images![0])).toBe(true);
    expect(saved.deliveryState).toBe("sent");
    expect(saved.disposition).toBe("mixed");
    expect(store.pending("lane-a")).toEqual([]);
    expect(store.nextTodo("lane-a")?.id).toBe(row.id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
  });

  test("routes idempotently only from the bound delivered request, leaving independent work queued", () => {
    const store = open();
    const steer = store.receive(receive());
    expect(() => store.route(steer.id, "parent-1", { kind: "steer", steerText: "change" })).toThrow("conflict");
    expect(() => store.markSent(steer.id, "foreign-request")).toThrow("conflict");
    store.markSent(steer.id, "parent-1");
    const routed = store.route(steer.id, "parent-1", { kind: "steer", steerText: "change" });
    expect(store.route(steer.id, "parent-1", { kind: "steer", steerText: "change" })).toEqual(routed);
    expect(store.markSent(steer.id, "parent-1")).toEqual(routed);
    expect(() => store.route(steer.id, "parent-1", { kind: "todo", todoText: "changed replay" })).toThrow("conflict");
    expect(store.nextTodo("lane-a")).toBeNull();
    expect(store.pending("lane-a")).toEqual([]);
  });

  test("claims FIFO exactly once across store connections and recovers reserved admissions", () => {
    const file = path();
    const store = open(file);
    const secondConnection = open(file);
    const first = store.receive(receive());
    const second = store.receive(receive({ sourceId: "message-2", intakeId: "intake-2" }));
    for (const row of [first, second]) {
      store.markSent(row.id, "parent-1");
      store.route(row.id, "parent-1", { kind: "todo", todoText: row.sourceId });
    }
    expect(() => store.claimTodo(second.id, "child-2")).toThrow("conflict");
    const claimed = store.claimTodo(first.id, "child-1");
    expect(secondConnection.claimTodo(first.id, "child-1")).toEqual(claimed);
    expect(() => secondConnection.claimTodo(first.id, "different-child")).toThrow("conflict");
    expect(store.nextTodo("lane-a")).toBeNull();
    expect(() => store.claimTodo(second.id, "child-2")).toThrow("conflict");
    store.close();
    expect(secondConnection.claimedTodos("lane-a").map(row => row.admittedRequestId)).toEqual(["child-1"]);
    expect(secondConnection.completeTodo(first.id, "child-1").completedAt).not.toBeNull();
    expect(secondConnection.completeTodo(first.id, "child-1").admittedRequestId).toBe("child-1");
    expect(secondConnection.nextTodo("lane-a")?.id).toBe(second.id);
    secondConnection.claimTodo(second.id, "child-2");
    expect(() => secondConnection.completeTodo(second.id, "child-1")).toThrow("conflict");
    expect(secondConnection.findBySource("lane-a", "message-1")?.admittedRequestId).toBe("child-1");
  });

  test("accepts exact routing callback retries after todo admission and completion", () => {
    const store = open();
    const row = store.receive(receive());
    store.markSent(row.id, "parent-1");
    store.route(row.id, "parent-1", { kind: "mixed", steerText: "refine", todoText: "new work" });
    store.releaseTarget("parent-1");
    store.claimTodo(row.id, "child-1");
    expect(store.route(row.id, "parent-1", { kind: "mixed", steerText: "refine", todoText: "new work" }).admittedRequestId).toBe("child-1");
    store.completeTodo(row.id, "child-1");
    expect(store.route(row.id, "parent-1", { kind: "mixed", steerText: "refine", todoText: "new work" }).completedAt).not.toBeNull();
    expect(() => store.route(row.id, "parent-1", { kind: "todo", todoText: "changed replay" })).toThrow("conflict");
  });

  test("release detaches only unsent inputs and retains sent bindings for late durable receipts", () => {
    const store = open();
    const received = store.receive(receive());
    const sent = store.receive(receive({ sourceId: "message-2", intakeId: "intake-2" }));
    const clarified = store.receive(receive({ sourceId: "message-3", intakeId: "intake-3" }));
    const mixed = store.receive(receive({ sourceId: "message-4", intakeId: "intake-4" }));
    const steer = store.receive(receive({ sourceId: "message-5", intakeId: "intake-5" }));
    for (const row of [sent, clarified, mixed, steer]) store.markSent(row.id, "parent-1");
    store.route(clarified.id, "parent-1", { kind: "clarify" });
    store.route(mixed.id, "parent-1", { kind: "mixed", steerText: "refine", todoText: "independent" });
    store.route(steer.id, "parent-1", { kind: "steer", steerText: "refine" });
    expect(store.pending("lane-a").map(row => row.id)).toEqual([received.id, sent.id, clarified.id]);
    store.releaseTarget("parent-1");
    store.releaseTarget("parent-1");
    expect(store.forTarget("parent-1").map(row => row.id)).toEqual([sent.id, clarified.id, mixed.id, steer.id]);
    expect(store.nextTodo("lane-a")?.id).toBe(received.id);
    expect(store.get(sent.id, "lane-a")?.deliveryState).toBe("sent");
    expect(store.get(clarified.id, "lane-a")?.targetRequestId).toBe("parent-1");
    expect(store.get(mixed.id, "lane-a")?.disposition).toBe("mixed");
    expect(store.get(steer.id, "lane-a")?.disposition).toBe("steer");
    expect(store.receive(receive()).id).toBe(received.id);
    expect(store.markSent(sent.id, "parent-1").targetRequestId).toBe("parent-1");
    expect(() => store.markSent(sent.id, "new-parent")).toThrow("conflict");
    expect(store.route(sent.id, "parent-1", { kind: "steer", steerText: "late" }).disposition).toBe("steer");
    store.claimTodo(received.id, "child-1");
    store.completeTodo(received.id, "child-1");
    expect(store.nextTodo("lane-a")).toBeNull();
    store.route(clarified.id, "parent-1", { kind: "steer", steerText: "resolved late" });
    expect(store.nextTodo("lane-a")?.id).toBe(mixed.id);
    const late = store.receive(receive({ sourceId: "late", intakeId: "late" }));
    expect(late.targetRequestId).toBeNull();
    expect(store.lanes()).toEqual(["lane-a"]);
  });

  test("an uncertain sent receipt survives restart and blocks later work until its late disposition", () => {
    const file = path();
    let store = open(file);
    const uncertain = store.receive(receive());
    store.markSent(uncertain.id, "parent-1");
    const later = store.receive(receive({ sourceId: "later", intakeId: "later" }));
    store.markSent(later.id, "parent-1");
    store.route(later.id, "parent-1", { kind: "todo", todoText: "later work" });
    store.releaseTarget("parent-1");
    expect(store.nextTodo("lane-a")).toBeNull();
    expect(() => store.claimTodo(uncertain.id, "child-1")).toThrow("conflict");
    expect(() => store.claimTodo(later.id, "child-2")).toThrow("conflict");
    store.close();
    store = open(file);
    expect(store.get(uncertain.id, "lane-a")?.targetRequestId).toBe("parent-1");
    expect(store.get(uncertain.id, "lane-a")?.deliveryState).toBe("sent");
    expect(store.nextTodo("lane-a")).toBeNull();
    const routed = store.route(uncertain.id, "parent-1", { kind: "mixed", steerText: "already applied", todoText: "independent first work" });
    expect(store.route(uncertain.id, "parent-1", { kind: "mixed", steerText: "already applied", todoText: "independent first work" })).toEqual(routed);
    expect(store.nextTodo("lane-a")?.todoText).toBe("independent first work");
    store.claimTodo(uncertain.id, "child-1");
    store.completeTodo(uncertain.id, "child-1");
    expect(store.nextTodo("lane-a")?.id).toBe(later.id);
  });

  test("only an explicit no-consumption result detaches sent input, idempotently across restart", () => {
    const file = path();
    let store = open(file);
    const row = store.receive(receive());
    store.markSent(row.id, "parent-1");
    store.releaseTarget("parent-1");
    expect(() => store.requeueUnconsumed(row.id, "foreign-request")).toThrow("conflict");
    const requeued = store.requeueUnconsumed(row.id, "parent-1");
    expect(requeued.targetRequestId).toBeNull();
    expect(requeued.deliveryState).toBe("received");
    expect(requeued.payload.text).toBe("original message");
    expect(store.nextTodo("lane-a")?.id).toBe(row.id);
    expect(() => store.route(row.id, "parent-1", { kind: "steer", steerText: "stale" })).toThrow("conflict");
    store.close();
    store = open(file);
    expect(store.requeueUnconsumed(row.id, "parent-1")).toEqual(requeued);
    store.markSent(row.id, "new-parent");
    // Retrying an old refusal cannot detach the new target.
    expect(store.requeueUnconsumed(row.id, "parent-1").targetRequestId).toBe("new-parent");
    store.route(row.id, "new-parent", { kind: "steer", steerText: "consumed now" });
    expect(() => store.requeueUnconsumed(row.id, "new-parent")).toThrow("conflict");
    expect(store.nextTodo("lane-a")).toBeNull();
  });

  test("clarify stays pending and can be resolved by the same request", () => {
    const store = open();
    const row = store.receive(receive());
    store.markSent(row.id, "parent-1");
    store.route(row.id, "parent-1", { kind: "clarify" });
    expect(store.pending("lane-a").map(item => item.id)).toEqual([row.id]);
    store.route(row.id, "parent-1", { kind: "todo", todoText: "resolved independent task" });
    expect(store.nextTodo("lane-a")?.todoText).toBe("resolved independent task");
  });

  test("preserves exact empty text for image-only and file-only inputs but rejects an empty message", () => {
    const store = open();
    const image = { mime: "image/png", filename: "image.png", dataBase64: "AQID" };
    const file = { filename: "source.txt", mime: "text/plain", sizeBytes: 3, sha256: "a".repeat(64), path: "/private/snapshots/source.txt" };
    const imageOnly = store.receive(receive({ payload: { text: "", images: [image] } }));
    const fileOnly = store.receive(receive({ sourceId: "file-only", intakeId: "file-only", payload: { text: "", files: [file] } }));
    expect(imageOnly.payload).toEqual({ text: "", images: [image] });
    expect(fileOnly.payload).toEqual({ text: "", files: [file] });
    expect(store.findBySource("lane-a", "message-1")?.payload.text).toBe("");
    expect(() => store.receive(receive({ sourceId: "empty", payload: { text: "", images: [], files: [] } }))).toThrow("invalid_input");
  });

  test("rejects invalid or oversized inputs and routing without truncating stored content", () => {
    const store = open();
    const bad: unknown[] = [receive({ laneKey: "" }), receive({ sourceId: "x".repeat(4097) }), receive({ payload: { text: "x".repeat(65_537) } }), receive({ payload: { text: "" } }), receive({ payload: { text: "ok", unexpected: true } } as never), receive({ payload: { text: "ok", images: [{ mime: "image/png", filename: "bad", dataBase64: "invalid!" }] } })];
    for (const input of bad) expect(() => store.receive(input as ReceiveConversationFollowup)).toThrow("invalid_input");
    expect(store.pending("lane-a")).toEqual([]);
    const row = store.receive(receive());
    store.markSent(row.id, "parent-1");
    for (const route of [{ kind: "mixed", steerText: "only steer" }, { kind: "todo", todoText: "" }, { kind: "steer", steerText: "x".repeat(65_537) }, { kind: "todo", todoText: "ok", laneKey: "model-lane" }, { kind: "clarify", todoText: "hidden work" }]) {
      expect(() => store.route(row.id, "parent-1", route as never)).toThrow("invalid_input");
    }
    expect(store.get(row.id, "lane-a")?.payload.text).toBe("original message");
    expect(store.get(row.id, "lane-a")?.disposition).toBeNull();
    expect(() => conversationLaneKey({ ...intake, conversationId: "" }, authority)).toThrow("invalid_input");
  });

  test("does not follow a symlinked database containing private source payloads", () => {
    const file = path();
    open(file);
    const unsafe = join(file, "..", "unsafe.sqlite");
    symlinkSync(file, unsafe);
    expect(() => ConversationFollowupStore.open(unsafe)).toThrow("unsafe_storage");
  });
});
