import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { dirname } from "node:path";

import { runCli } from "../src/cli.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { MemoryLifecycleError, type MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Plan 2.10.2 M5 "操作提议": confirming a proposal executes it, a moved
 * revision makes it stale, the executor needs authorizeLifecycle for every
 * target, and the table never stores text (C8). Production Dispatcher,
 * WorkspaceStore, Registry and CLI; only the model and channel are fakes.
 */

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function world() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  let n = 0;
  const say = async (text: string, sender: string) => {
    fixture.acceptText("g1", `m5a-${++n}`, false, text, sender);
    await new Dispatcher(fixture.dependencies).tick(Date.now());
    return fixture.channel.sent.at(-1)?.message.text ?? "";
  };
  const stewards = new Set(["carol"]);
  const steward: MemoryActor = { actorId: "carol", role: "steward", via: "group", stewards };
  const member = (id: string): MemoryActor => ({ actorId: id, role: "member", via: "group", stewards });
  return { fixture, installation, store, say, steward, member };
}

function active(store: WorkspaceStore, title: string, content: string, actor: MemoryActor = operator, use: "profile" | "retrieval" = "retrieval") {
  const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
    activate: { tier: "confirmed", actor, use }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry;
}

function pending(store: WorkspaceStore, title: string, content: string, proposer = "alice") {
  const created = store.memory().create({ origin: "observer", sourceRuntimeRunId: `obs:${title}`, kind: "decision", title, content,
    proposerActorId: proposer, learning: { sourceForgetEpoch: 0 }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry;
}

test("M5 proposal: confirming it changes the target's real state; the proposer gains nothing", () => {
  const { store, steward, member } = world();
  const entry = active(store, "端口", "部署端口是 9443", operator);
  const actions = store.memoryActions();
  const { action } = actions.propose({ action: "retire", candidateIds: [entry.candidateId], proposerActorId: "bob", source: "member" });
  expect(action).toMatchObject({ status: "pending", action: "retire", targets: [{ candidate_id: entry.candidateId, revision: entry.revision }] });
  // The proposer (an ordinary member) cannot execute an operator-confirmed entry's retire.
  const refused = actions.confirm(action.actionId, member("bob"));
  expect(refused).toMatchObject({ outcome: "forbidden", candidateId: entry.candidateId });
  expect(store.memory().get(entry.candidateId)!.status).toBe("active");
  expect(actions.get(action.actionId)!.status).toBe("pending");
  const applied = actions.confirm(action.actionId, steward);
  expect(applied.outcome).toBe("applied");
  expect(store.memory().get(entry.candidateId)!.status).toBe("retired");
  expect(actions.get(action.actionId)).toMatchObject({ status: "applied", decidedByActorId: "carol", result: { applied: [entry.candidateId] } });
  // A decided proposal cannot run twice.
  expect(actions.confirm(action.actionId, steward).outcome).toBe("invalid_state");
});

test("M5 proposal: a target whose revision moved makes the proposal stale and nothing changes", () => {
  const { store, steward } = world();
  const entry = active(store, "端口", "部署端口是 9443", operator);
  const actions = store.memoryActions();
  const { action } = actions.propose({ action: "retire", candidateIds: [entry.candidateId], proposerActorId: "bob", source: "member" });
  store.memory().editActive(entry.candidateId, entry.revision, "端口", "部署端口是 10443", operator);
  const result = actions.confirm(action.actionId, steward);
  expect(result).toMatchObject({ outcome: "stale", candidateId: entry.candidateId });
  expect(store.memory().get(entry.candidateId)).toMatchObject({ status: "active", content: "部署端口是 10443" });
  expect(actions.get(action.actionId)).toMatchObject({ status: "stale", result: { reason: "revision_changed" } });
});

test("M5 proposal: all targets or none — one target outside the executor's authority leaves every target untouched", () => {
  const { store, member } = world();
  // bob's own member-confirmed retrieval entry (open to him) and an operator entry (closed to him).
  const own = pending(store, "自己的", "bob 提的条目 ownfalcon", "bob");
  const confirmedOwn = store.memory().confirm(own.candidateId, own.revision, member("dave"));
  const official = active(store, "官方", "操作者条目 officialfalcon", operator);
  const actions = store.memoryActions();
  const { action } = actions.propose({ action: "retire", candidateIds: [confirmedOwn.candidateId, official.candidateId], proposerActorId: "bob", source: "member" });
  expect(store.memory().authorizationFor("retire", confirmedOwn.candidateId, member("bob")).allowed).toBe(true);
  expect(actions.confirm(action.actionId, member("bob"))).toMatchObject({ outcome: "forbidden", candidateId: official.candidateId });
  expect(store.memory().get(confirmedOwn.candidateId)!.status).toBe("active");
  expect(store.memory().get(official.candidateId)!.status).toBe("active");
  expect(actions.get(action.actionId)!.status).toBe("pending");
  expect(actions.confirm(action.actionId, operator).outcome).toBe("applied");
  expect([confirmedOwn, official].map(entry => store.memory().get(entry.candidateId)!.status)).toEqual(["retired", "retired"]);
});

test("M5 proposal kinds: supersede activates the pending replacement; restore brings a retired entry back", () => {
  const { store, steward, member } = world();
  const old = active(store, "发布流程", "发布流程用版本 A", operator, "profile");
  const replacement = pending(store, "发布流程", "发布流程改用版本 B");
  const actions = store.memoryActions();
  const { action } = actions.propose({ action: "supersede", candidateIds: [old.candidateId, replacement.candidateId], proposerActorId: "bob", source: "member" });
  // A pending replacement is steward/operator only (never authorizeConfirm).
  expect(actions.confirm(action.actionId, member("bob")).outcome).toBe("forbidden");
  expect(actions.confirm(action.actionId, steward).outcome).toBe("applied");
  expect(store.memory().get(old.candidateId)!.status).toBe("superseded");
  expect(store.memory().get(replacement.candidateId)).toMatchObject({ status: "active", tier: "confirmed", use: "profile",
    supersedesCandidateId: old.candidateId, confirmedByActorId: "carol" });
  // Shape rules: supersede needs [active, pending]; restore needs a withdrawn target.
  expect(() => actions.propose({ action: "supersede", candidateIds: [replacement.candidateId], proposerActorId: "bob", source: "member" }))
    .toThrow(MemoryLifecycleError);
  store.memory().retire(replacement.candidateId, operator);
  const restore = actions.propose({ action: "restore", candidateIds: [replacement.candidateId], proposerActorId: "bob", source: "member" }).action;
  expect(actions.confirm(restore.actionId, steward).outcome).toBe("applied");
  expect(store.memory().get(replacement.candidateId)!.status).toBe("active");
});

test("M5 reject: the proposer may withdraw, an unrelated member may not; a rejection changes no entry", () => {
  const { store, member, steward } = world();
  const entry = active(store, "端口", "部署端口是 9443", operator);
  const actions = store.memoryActions();
  const first = actions.propose({ action: "retire", candidateIds: [entry.candidateId], proposerActorId: "bob", source: "member" }).action;
  expect(actions.reject(first.actionId, member("eve")).outcome).toBe("forbidden");
  expect(actions.reject(first.actionId, member("bob")).outcome).toBe("rejected");
  const second = actions.propose({ action: "retire", candidateIds: [entry.candidateId], proposerActorId: "bob", source: "member" }).action;
  expect(actions.reject(second.actionId, steward).outcome).toBe("rejected");
  expect(store.memory().get(entry.candidateId)!.status).toBe("active");
});

test("M5 group surface: a refused 撤销记忆 becomes a proposal; 确认提议 by a steward executes it; 查看记忆提议 lists codes only", async () => {
  const { store, say } = world();
  const entry = active(store, "端口", "部署端口 secretfalcon 是 9443", operator);
  const reply = await say(`撤销记忆 ${entry.shortCode}`, "bob");
  expect(reply).toContain("你没有权限直接撤下");
  const action = store.memoryActions().list("pending")[0]!;
  expect(reply).toContain(action.shortCode);
  expect(reply).not.toContain("secretfalcon");
  expect(action).toMatchObject({ source: "member", proposerActorId: "bob" });
  const listed = await say("查看记忆提议", "bob");
  expect(listed).toContain(`${action.shortCode}：撤下 ${entry.shortCode}`);
  expect(listed).not.toContain("secretfalcon");
  expect(await say(`确认提议 ${action.shortCode}`, "bob")).toContain("你没有权限执行提议");
  expect(store.memory().get(entry.candidateId)!.status).toBe("active");
  expect(await say(`确认提议 ${action.shortCode}`, "carol")).toContain(`已执行提议 ${action.shortCode}`);
  expect(store.memory().get(entry.candidateId)!.status).toBe("retired");
  // 取代记忆 by a steward executes directly; by a member it is a proposal.
  const next = active(store, "流程", "流程 A", operator);
  const replacement = pending(store, "流程", "流程 B");
  expect(await say(`取代记忆 ${next.shortCode} ${replacement.shortCode}`, "bob")).toContain("已记下提议");
  expect(await say(`取代记忆 ${next.shortCode} ${replacement.shortCode}`, "carol")).toContain(`已用 ${replacement.shortCode} 取代 ${next.shortCode}`);
  expect(store.memory().get(next.candidateId)!.status).toBe("superseded");
  // The member's pending proposal on the same targets went stale (revisions moved).
  const memberSupersede = store.memoryActions().list("pending").find(row => row.action === "supersede")!;
  expect(await say(`确认提议 ${memberSupersede.shortCode}`, "carol")).toContain("已失效");
}, 60_000);

test("M5 C8: memory_actions stores candidate IDs, revisions and outcome codes, never entry text", () => {
  const { store, steward } = world();
  const entry = active(store, "机密标题 c8title", "机密正文 c8body", operator);
  const actions = store.memoryActions();
  const { action } = actions.propose({ action: "retire", candidateIds: [entry.candidateId], proposerActorId: "bob", source: "member" });
  actions.confirm(action.actionId, steward);
  const db = new Database(store.paths.database, { readonly: true });
  const rows = JSON.stringify(db.query("SELECT * FROM memory_actions").all());
  db.close();
  expect(rows).toContain(entry.candidateId);
  expect(rows).not.toContain("c8title");
  expect(rows).not.toContain("c8body");
});

test("M5 CLI: knowledge action propose/list/confirm with operator authority", async () => {
  const { fixture, installation, store } = world();
  const entry = active(store, "端口", "部署端口是 9443", operator);
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const cli = async (...args: string[]) => {
    const result = await runCli(["--data-dir", dataDir, "knowledge", "action", ...args, "--installation", installation.installationId, "--json"]);
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  const proposed = await cli("propose", "--action", "retire", "--candidates", entry.candidateId, "--proposer", "bob");
  expect(proposed).toMatchObject({ status: "pending", proposerActorId: "bob" });
  expect((await cli("list", "--status", "pending")).map((row: { actionId: string }) => row.actionId)).toEqual([proposed.actionId]);
  expect(await cli("confirm", "--id", proposed.actionId)).toMatchObject({ outcome: "applied" });
  fixture.workspaceManager.close();
  expect(fixture.workspaceManager.open(installation).memory().get(entry.candidateId)!.status).toBe("retired");
}, 60_000);
