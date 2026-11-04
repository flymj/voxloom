import { afterEach, expect, test } from "bun:test";

import { withFeatures, type Feature } from "../src/config/features.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { disposeDispatchFixtures, makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

afterEach(disposeDispatchFixtures);

const RULE = "记住：发布前必须双人评审";
const BASIC: Feature[] = ["personal-memory", "outcome-memory", "group-memory-basic"];

function world() {
  const f = makeDispatchFixture();
  const installation = f.bind("g1", "Agent", "协助群成员。", { conversationKind: "group" });
  f.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  const store = f.workspaceManager.open(installation);
  let n = 0;
  const say = async (text: string, from: string) => {
    f.acceptText("g1", `gmb-${++n}`, false, text, from);
    await new Dispatcher(f.dependencies).tick(Date.now());
    return f.channel.sent.at(-1)?.message.text ?? "";
  };
  const ask = async (text: string, from = "dave") => {
    f.acceptMention("g1", `gmb-${++n}`, text, from);
    await new Dispatcher(f.dependencies).tick(Date.now());
    return f.runtime.calls.at(-1)!.instructions;
  };
  return { f, store, say, ask };
}

test("basic: steward 记住 lands in the profile; no retrieval and no observer", async () => {
  await withFeatures(BASIC, async () => {
    const w = world();
    expect((await w.say(RULE, "carol")).startsWith("已记下")).toBe(true);
    const instructions = await w.ask("你好，发布流程是什么？");
    expect(instructions.find(item => item.startsWith("MEMORY_PROFILE"))).toContain("双人评审");
    expect(instructions.some(item => item.startsWith("MEMORY_RETRIEVAL"))).toBe(false);
    expect(w.f.runtime.knowledgeCalls).toHaveLength(0);
    // 查看群记忆 and 撤销 stay available.
    expect(await w.say("查看群记忆", "carol")).toContain("双人评审");
  });
}, 60_000);

test("basic off and full off: no profile injection and 记住 is not handled", async () => {
  await withFeatures(["personal-memory", "outcome-memory"], async () => {
    const w = world();
    expect((await w.say(RULE, "carol")).startsWith("已记下")).toBe(false);
    expect(w.store.memory().listVisible(Date.now(), ["active"])).toHaveLength(0);
    const instructions = await w.ask("你好");
    expect(instructions.some(item => item.startsWith("MEMORY_PROFILE"))).toBe(false);
  });
}, 60_000);

test("full group-memory implies basic and keeps the previous behaviour", async () => {
  await withFeatures(["personal-memory", "outcome-memory", "group-memory"], async () => {
    const w = world();
    expect((await w.say(RULE, "carol")).startsWith("已记下")).toBe(true);
    const instructions = await w.ask("你好，发布流程是什么？");
    expect(instructions.find(item => item.startsWith("MEMORY_PROFILE"))).toContain("双人评审");
  });
}, 60_000);

test("console routes: the 群档案 routes need basic, the rest of the group memory surface needs full", async () => {
  const { disabledRouteFeature } = await import("../src/admin/console-server.ts");
  const profile = "/api/admin/v1/installations/i1/memory/profile";
  const journal = "/api/admin/v1/installations/i1/dream-journal";
  withFeatures(BASIC, () => {
    expect(disabledRouteFeature(profile)).toBeNull();
    expect(disabledRouteFeature(`${profile}/c1/retire`)).toBeNull();
    expect(disabledRouteFeature(journal)).toBe("group-memory");
    expect(disabledRouteFeature("/api/admin/v1/installations/i1/knowledge/candidates/c1")).toBe("group-memory");
  });
  withFeatures(["personal-memory"], () => expect(disabledRouteFeature(profile)).toBe("group-memory-basic"));
  withFeatures(["group-memory"], () => expect(disabledRouteFeature(profile)).toBeNull());
});
