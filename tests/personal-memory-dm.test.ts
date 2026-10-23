import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { withFeatures, type Feature } from "../src/config/features.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { ChannelSenderContext } from "../src/dispatch/private-task-intake.ts";
import { MemoryLifecycleService } from "../src/knowledge/memory-lifecycle.ts";
import { migrateDirectInstallationMemory, PersonalMemoryManager, registerSourceForgetHook } from "../src/knowledge/personal-memory.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * S5b-2b: a DM whose sender is a bound account uses the owner x agent personal store for memory. The DM is reached through a
 * read-only Agent (a bound sender of an ordinary Agent runs private tasks instead).
 */

const dirs: string[] = [];
const managers: PersonalMemoryManager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ACCOUNTS: Record<string, string> = { "staff-a": "acct-a", "staff-b": "acct-b" };
const ON: Feature[] = ["group-memory", "personal-memory"];
const OFF: Feature[] = ["group-memory"];

function world() {
  const f = makeDispatchFixture();
  const root = mkdtempSync(join(tmpdir(), "pm-dm-"));
  dirs.push(root);
  const bound = f.bind("d1", "Agent", "协助。", { conversationKind: "direct" });
  // 「仅问答」 is the conversation's task mode (S2), not an Agent flag.
  const first = f.registry.setInstallationTaskMode(bound.installationId, "answer_only", bound.revision);
  const installations = [first];
  for (const id of ["d2", "d3"]) {
    f.registry.discover({ provider: "dingtalk", connectionId: "c1", conversationId: id, conversationKind: "direct", displayName: id, seenAt: 1 });
    const direct = f.registry.bindGroup("c1", id, first.agentId, null, {});
    installations.push(f.registry.setInstallationTaskMode(direct.installationId, "answer_only", direct.revision));
  }
  const manager = new PersonalMemoryManager(join(root, "personal"));
  managers.push(manager);
  const steps: Array<{ kind: string; detail?: unknown }> = [];
  const inspectSender = (input: { sender: { subjectId: string } }): ChannelSenderContext => {
    const accountId = ACCOUNTS[input.sender.subjectId];
    return accountId === undefined
      ? { bound: false, personalExecution: false, selfRoute: "sender_open" }
      : { bound: true, accountId, personalExecution: true, selfRoute: "sender_registered" };
  };
  const dispatcher = new Dispatcher({
    ...f.dependencies,
    personalMemory: manager,
    trace: { appendTo: (_owner: unknown, batch: Array<{ kind: string; detail?: unknown }>) => { steps.push(...batch); } } as never,
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender: inspectSender as never, async submit() { return { created: true }; } } },
  });
  const connection = f.registry.getConnection("c1")!;
  let n = 0;
  const say = async (conversationId: string, staff: string, text: string) => {
    const event = normalizeDingTalkCallback("c1", JSON.stringify({
      conversationType: "1", conversationId, msgId: `pm-${++n}`, senderStaffId: staff, senderId: `open-${staff}`,
      senderCorpId: "corp-1", senderNick: staff, msgtype: "text", text: { content: text },
    }), 1, connection).event;
    f.registry.acceptEvent(event);
    await dispatcher.tick(Date.now());
    return f.channel.sent.at(-1)?.message.text ?? "";
  };
  const installationStore = (index: number) => f.workspaceManager.open(installations[index]!);
  const profileOf = (call: number) => (f.runtime.calls[call]?.instructionBlocks ?? []).find(block => block.name === "memory_profile")?.text ?? "";
  return { f, say, manager, steps, installationStore, installations, profileOf, agentId: first.agentId, root };
}

test("feature off: the DM keeps using the installation store", async () => {
  await withFeatures(OFF, async () => {
    const w = world();
    await w.say("d1", "staff-a", "记住：我喜欢简短回复");
    expect(w.installationStore(0).memory().list()).toHaveLength(1);
    expect(w.manager.directStores()).toEqual([]);
  });
});

test("bound owner: 记住 lands in the personal store, is injected, shared by a second DM and invisible to others", async () => {
  await withFeatures(ON, async () => {
    const w = world();
    const reply = await w.say("d1", "staff-a", "记住：我喜欢简短回复");
    expect(reply).toContain("个人记忆");
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    const entries = personal.memory().list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "active", tier: "confirmed", use: "profile" });
    expect(w.installationStore(0).memory().list()).toHaveLength(0);

    await w.say("d1", "staff-a", "你好");
    expect(w.profileOf(0)).toContain("我喜欢简短回复");

    // Another robot (installation) of the same owner and agent sees the same entry.
    await w.say("d2", "staff-a", "你好");
    expect(w.profileOf(1)).toContain("我喜欢简短回复");
    expect(w.installationStore(1).memory().list()).toHaveLength(0);

    // A different owner sees nothing; an unbound sender stays on the installation store.
    await w.say("d3", "staff-b", "你好");
    expect(w.profileOf(2)).not.toContain("我喜欢简短回复");
    expect(w.manager.open({ accountId: "acct-b", agentId: w.agentId }).memory().list()).toHaveLength(0);
    await w.say("d3", "staff-x", "记住：我喜欢简短回复");
    expect(w.installationStore(2).memory().list()).toHaveLength(1);
  });
});

test("first open migrates the installation's group-scope entries once and traces the count", async () => {
  await withFeatures(ON, async () => {
    const w = world();
    const store = w.installationStore(0);
    const operator = { actorId: null, role: "operator" as const, via: "cli" as const };
    for (const name of ["alpha", "beta"]) {
      const result = store.memory().create({ origin: "operator", sourceRuntimeRunId: name, title: name, content: `条目 ${name}`, learning: null,
        activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: Date.now() });
      if (result.outcome !== "created") throw new Error(result.outcome);
    }
    await w.say("d1", "staff-a", "你好");
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    expect(personal.memory().list()).toHaveLength(2);
    expect(w.steps.find(step => step.kind === "memory.personal.migrated")?.detail).toMatchObject({ copied: 2 });
    const before = w.steps.filter(step => step.kind === "memory.personal.migrated").length;
    await w.say("d1", "staff-a", "再见");
    expect(w.steps.filter(step => step.kind === "memory.personal.migrated")).toHaveLength(before);
    expect(personal.memory().list()).toHaveLength(2);
    expect(w.manager.directStores()).toEqual([{ accountId: "acct-a", agentId: w.agentId, installationIds: [w.installations[0]!.installationId] }]);
  });
});

test("learning goes to the personal store with the owner as claimant; the installation store gains nothing", async () => {
  await withFeatures(ON, async () => {
    const w = world();
    w.f.runtime.runResultText = "已经定位：缓存过期导致。";
    await w.say("d1", "staff-a", "问题已经解决了，根因是缓存过期");
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    const learned = personal.memory().list();
    expect(learned).toHaveLength(1);
    expect(learned[0]).toMatchObject({ tier: "observation", claimedBy: "staff-a" });
    expect(w.installationStore(0).memory().list()).toHaveLength(0);
  });
});

test("a forget in the personal store clears the entry and rotates the DM session", async () => {
  await withFeatures(ON, async () => {
    const w = world();
    await w.say("d1", "staff-a", "记住：我喜欢简短回复");
    await w.say("d1", "staff-a", "你好");
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    const entry = personal.memory().list()[0]!;
    const epochBefore = personal.memory().forgetEpoch();
    personal.memory().forget(entry.candidateId, { actorId: null, role: "operator", via: "cli" });
    expect(personal.memory().forgetEpoch()).toBeGreaterThan(epochBefore);
    await w.say("d1", "staff-a", "还在吗");
    const last = w.f.runtime.calls.length - 1;
    expect(w.profileOf(last)).not.toContain("我喜欢简短回复");
    expect(w.f.runtime.calls[last]!.forgetEpoch?.expected).toBe(personal.memory().forgetEpoch());
  });
});

// M3: the installation keeps its own copy of a bound owner's DM; a personal forget removes the forgotten request, its receipt and
// its answer from every context block built from that copy.
function fullText(call: unknown): string {
  const c = call as { instructions?: string; instructionBlocks?: Array<{ name: string; text: string }> } | undefined;
  return JSON.stringify([c?.instructions ?? "", c?.instructionBlocks ?? []]);
}

describe("M3: personal forget reaches the installation chat copy", () => {
  const forgetFirst = (w: ReturnType<typeof world>) => {
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    const entry = personal.memory().list()[0]!;
    personal.memory().forget(entry.candidateId, { actorId: null, role: "operator", via: "cli" });
    return personal;
  };

  test("remember, personal forget, next turn: no block carries the request or the receipt; the session rotates; restart stays clean", async () => {
    await withFeatures(ON, async () => {
      const w = world();
      const receipt = await w.say("d1", "staff-a", "记住：我喜欢简短回复");
      expect(receipt).toContain("个人记忆");
      await w.say("d1", "staff-a", "你好");
      const before = w.f.runtime.calls.at(-1)!;
      // Pre-forget the copy is visible (the control keeps the receipt).
      expect(fullText(before)).toContain("我喜欢简短回复");
      forgetFirst(w);
      await w.say("d1", "staff-a", "还在吗");
      const after = w.f.runtime.calls.at(-1)!;
      for (const text of [fullText(after), ...(after.instructionBlocks ?? []).map(b => b.text)]) {
        expect(text).not.toContain("我喜欢简短回复");
        expect(text).not.toContain("已记下");
      }
      // The session depends on the personal forget epoch: the Runtime rotates it when that epoch moves.
      expect(after.forgetEpoch?.current()).toBe(after.forgetEpoch?.expected);
      expect(after.forgetEpoch?.expected).toBeGreaterThan(before.forgetEpoch?.expected ?? -1);
      // The unrelated turn stays visible.
      expect(fullText(after)).toContain("你好");

      // Restart: a fresh Dispatcher over the same registry and workspaces.
      const f = w.f;
      const restarted = new Dispatcher({
        ...f.dependencies,
        personalMemory: w.manager,
        privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender: (() => ({ bound: true, accountId: "acct-a", personalExecution: true, selfRoute: "sender_registered" })) as never, async submit() { return { created: true }; } } },
      });
      const connection = f.registry.getConnection("c1")!;
      const event = normalizeDingTalkCallback("c1", JSON.stringify({
        conversationType: "1", conversationId: "d1", msgId: "pm-restart", senderStaffId: "staff-a", senderId: "open-staff-a",
        senderCorpId: "corp-1", senderNick: "staff-a", msgtype: "text", text: { content: "重启后呢" },
      }), 1, connection).event;
      f.registry.acceptEvent(event);
      await restarted.tick(Date.now());
      const last = f.runtime.calls.at(-1)!;
      expect(fullText(last)).toContain("还在吗");
      expect(fullText(last)).not.toContain("我喜欢简短回复");
      expect(fullText(last)).not.toContain("已记下");
    });
  });

  test("control: without a forget the receipt stays in the recent conversation", async () => {
    await withFeatures(ON, async () => {
      const w = world();
      await w.say("d1", "staff-a", "记住：我喜欢简短回复");
      await w.say("d1", "staff-a", "还在吗");
      const call = w.f.runtime.calls.at(-1)!;
      expect(fullText(call)).toContain("已记下");
    });
  });
});

describe("M3 follow-up: a receipt that disclosed personal memory stays out after the forget", () => {
  const forgetAll = (w: ReturnType<typeof world>) => {
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    for (const entry of personal.memory().list()) personal.memory().forget(entry.candidateId, { actorId: null, role: "operator", via: "cli" });
    return personal;
  };

  test("记住 -> 查看个人记忆 -> personal forget: neither the list receipt nor anything else discloses the entry (also after a restart)", async () => {
    await withFeatures(ON, async () => {
      const w = world();
      await w.say("d1", "staff-a", "记住：我喜欢简短回复");
      const listing = await w.say("d1", "staff-a", "查看个人记忆");
      expect(listing).toContain("我喜欢简短回复");
      // The disclosure link is durable and holds ids only.
      const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
      forgetAll(w);
      await w.say("d1", "staff-a", "还在吗");
      for (const call of [w.f.runtime.calls.at(-1)!]) {
        const text = JSON.stringify(call.instructionBlocks) + JSON.stringify(call);
        expect(text).not.toContain("我喜欢简短回复");
        expect(text).not.toContain("你目前有 1 条个人记忆");
      }
      expect(personal.memory().sourceExclusions().inboxIds.size).toBeGreaterThanOrEqual(2);

      const f = w.f;
      const restarted = new Dispatcher({
        ...f.dependencies,
        personalMemory: w.manager,
        privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender: (() => ({ bound: true, accountId: "acct-a", personalExecution: true, selfRoute: "sender_registered" })) as never, async submit() { return { created: true }; } } },
      });
      f.registry.acceptEvent(normalizeDingTalkCallback("c1", JSON.stringify({
        conversationType: "1", conversationId: "d1", msgId: "pm-restart-2", senderStaffId: "staff-a", senderId: "open-staff-a",
        senderCorpId: "corp-1", senderNick: "staff-a", msgtype: "text", text: { content: "重启后呢" },
      }), 1, f.registry.getConnection("c1")!).event);
      await restarted.tick(Date.now());
      expect(JSON.stringify(f.runtime.calls.at(-1))).not.toContain("我喜欢简短回复");
      expect(JSON.stringify(f.runtime.calls.at(-1))).not.toContain("你目前有 1 条个人记忆");
    });
  });

  test("receipts written before workspace 27 (no disclosure rows) are excluded too: the erased personal-side receipt rows leave their ids behind", async () => {
    await withFeatures(ON, async () => {
      const w = world();
      await w.say("d1", "staff-a", "记住：我喜欢简短回复");
      await w.say("d1", "staff-a", "查看个人记忆");
      const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
      // A v26 store never recorded disclosures: remove them (and any exclusions) to reproduce its data.
      const db = new Database(personal.paths.database);
      try {
        db.query("DELETE FROM memory_disclosures").run();
        db.query("DELETE FROM forget_disclosure_exclusions").run();
      } finally { db.close(); }
      forgetAll(w);
      await w.say("d1", "staff-a", "还在吗");
      const text = JSON.stringify(w.f.runtime.calls.at(-1)!.instructionBlocks) + JSON.stringify(w.f.runtime.calls.at(-1));
      expect(text).not.toContain("我喜欢简短回复");
      expect(text).not.toContain("你目前有 1 条个人记忆");
    });
  });

  test("closing the manager unregisters the source-forget hooks it registered", () => {
    const w = world();
    const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
    const targetId = personal.identity().installationId;
    registerSourceForgetHook("src-installation", personal);
    expect(MemoryLifecycleService.sourceForgetPropagators.get("src-installation")?.has(targetId)).toBe(true);
    w.manager.close();
    expect(MemoryLifecycleService.sourceForgetPropagators.get("src-installation")?.has(targetId) ?? false).toBe(false);
  });

  test("control: without a forget the list receipt stays in the recent conversation", async () => {
    await withFeatures(ON, async () => {
      const w = world();
      await w.say("d1", "staff-a", "记住：我喜欢简短回复");
      await w.say("d1", "staff-a", "查看个人记忆");
      await w.say("d1", "staff-a", "还在吗");
      expect(JSON.stringify(w.f.runtime.calls.at(-1))).toContain("你目前有 1 条个人记忆");
    });
  });
});

describe("M4 follow-up: opening a bound DM repairs an unfinished migration even though the marker exists", () => {
  const operator = { actorId: null, role: "operator" as const, via: "cli" as const };
  const make = (store: ReturnType<ReturnType<typeof world>["installationStore"]>, run: string, content: string) => {
    const result = store.memory().create({ origin: "operator", sourceRuntimeRunId: run, title: run, content, learning: null,
      activate: { tier: "confirmed", actor: operator, use: "profile" }, createdAt: Date.now() });
    if (result.outcome !== "created") throw new Error(result.outcome);
    return result.entry.candidateId;
  };

  test("sealed-but-not-imported rows are imported by the next turn; a source forget in the window is replayed, not revived", async () => {
    await withFeatures(ON, async () => {
      const w = world();
      const installationId = w.installations[0]!.installationId;
      const source = w.installationStore(0);
      make(source, "first", "第一条记忆内容");
      await w.say("d1", "staff-a", "你好");
      const personal = w.manager.open({ accountId: "acct-a", agentId: w.agentId });
      expect(personal.memory().list()).toHaveLength(1);

      // The marker exists. A later migration crashes between the source seal and the target import.
      const stranded = make(source, "second", "第二条记忆内容");
      const forgotten = make(source, "third", "第三条记忆内容");
      expect(() => migrateDirectInstallationMemory(source, personal, { installationId, hooks: { afterSeal: () => { throw new Error("crash"); } } })).toThrow("crash");
      source.memory().forget(forgotten, operator);
      expect(personal.memory().get(stranded)).toBeNull();

      await w.say("d1", "staff-a", "再来一句");
      expect(personal.memory().get(stranded)).toMatchObject({ status: "active", content: "第二条记忆内容" });
      expect(personal.memory().get(forgotten)?.content ?? "").toBe("");
      expect(personal.memory().listVisible(Date.now(), ["active"]).map(entry => entry.candidateId).sort()).toHaveLength(2);
      expect(w.steps.some(step => step.kind === "memory.personal.migrated" && (step.detail as { repaired?: boolean }).repaired === true)).toBe(true);
      expect(w.profileOf(w.f.runtime.calls.length - 1)).toContain("第二条记忆内容");
      expect(w.profileOf(w.f.runtime.calls.length - 1)).not.toContain("第三条记忆内容");
    });
  });
});
