import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TwinCardStore } from "../src/accounts/personal-tools/digital-twin/card-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root() {
  const value = realpathSync(mkdtempSync(join(tmpdir(), "twin-card-store-")));
  roots.push(value);
  return value;
}
const task = (value: string) => ({
  taskId: value,
  owner: "owner",
  twinId: "twin",
  identity: { ownerAccountId: "owner", organizationId: "org", subjectId: "self", generation: 1 },
  conversationId: "room",
  triggerMessageId: "question",
});

test("card state survives reopen and only active cards update progress", () => {
  const dir = root();
  const first = TwinCardStore.open(dir);
  try {
    first.begin(task("t1"), 10);
    first.created("t1", "biz-1", "initial", 0, 11);
    expect(first.active("owner").map(item => ({ taskId: item.taskId, bizId: item.bizId }))).toEqual([{ taskId: "t1", bizId: "biz-1" }]);
    first.progress("t1", "trace-2", 4, 12);
    expect(first.forTask("t1")).toMatchObject({ state: "active", contentDigest: "trace-2", lastEventSeq: 4 });
  } finally { first.close(); }
  expect(statSync(join(dir, "control/twin-cards.sqlite")).mode & 0o777).toBe(0o600);

  const second = TwinCardStore.open(dir);
  try {
    expect(second.forTask("t1")).toMatchObject({ bizId: "biz-1", state: "active", lastEventSeq: 4 });
    second.finish("t1", "final", null, 13);
    expect(second.forTask("t1")).toMatchObject({ state: "final", reason: null });
    expect(() => second.progress("t1", "late", 5, 14)).toThrow();
  } finally { second.close(); }
});

test("ambiguous creation cannot be replaced by a second card", () => {
  const dir = root();
  const store = TwinCardStore.open(dir);
  try {
    store.begin(task("t1"), 1);
    store.created("t1", "biz-1", "initial", 0, 2);
    expect(() => store.created("t1", "biz-2", "initial", 0, 3)).toThrow();
    store.begin(task("t2"), 4);
    store.unknown("t2", "create_unconfirmed", 5);
    expect(() => store.created("t2", "biz-2", "initial", 0, 6)).toThrow();
    expect(store.forTask("t2")).toMatchObject({ state: "unknown", bizId: null, reason: "create_unconfirmed" });
  } finally { store.close(); }
});

test("fallback and failure are terminal", () => {
  const dir = root();
  const store = TwinCardStore.open(dir);
  try {
    store.begin(task("t1"), 1);
    store.fallback("t1", "card_unavailable", 2);
    store.begin(task("t2"), 3);
    store.created("t2", "biz-2", "initial", 0, 4);
    store.finish("t2", "failed", "executor_disconnected", 5);
    store.begin(task("t3"), 6);
    store.created("t3", "biz-3", "initial", 0, 7);
    store.fallback("t3", "card_update_unconfirmed", 8);
    expect(store.forTask("t1")).toMatchObject({ state: "fallback", reason: "card_unavailable" });
    expect(store.forTask("t2")).toMatchObject({ state: "failed", reason: "executor_disconnected" });
    expect(store.forTask("t3")).toMatchObject({ state: "fallback", bizId: "biz-3", reason: "card_update_unconfirmed" });
    expect(store.active("owner")).toEqual([]);
  } finally { store.close(); }
});

test("a non-private database file is rejected", () => {
  const dir = root();
  const store = TwinCardStore.open(dir);
  store.close();
  chmodSync(join(dir, "control/twin-cards.sqlite"), 0o644);
  expect(() => TwinCardStore.open(dir)).toThrow();
});
