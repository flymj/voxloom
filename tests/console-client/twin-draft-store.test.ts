import { expect, test } from "bun:test";
import { createTwinDraftStore } from "../../src/admin/console/client/features/personal-account/twin-draft-store.ts";

test("Agent navigation restores exact twin and group drafts with itemized leave text", () => {
  const store = createTwinDraftStore();
  store.open({
    owner: "owner",
    twinId: "twin",
    name: "助手",
    agentId: "agent",
    additionalInstructions: "关注发布",
    groups: [{
      id: "g1", name: "研发群", revision: 1, enabled: true, replyMode: "approval",
      hostExecutionAuthorized: false, selfTriggerEnabled: false, aliasOverride: null,
      defaultReceiver: true, role: "mention", instructions: "", monitorEnabled: false, monitorAction: "prompt",
    }],
  });
  store.editAdditionalInstructions("先给结论");
  store.editGroup("g1", { replyMode: "automatic" });
  store.selectGroup("g1");
  const restoredRoute = store.suspendForAgentNavigation();
  expect(restoredRoute).toBe("#agents/agent/edit");
  store.clear("owner", "twin");
  store.restoreSuspended();
  expect(store.snapshot().config.additionalInstructions).toBe("先给结论");
  expect(store.snapshot().selectedGroupId).toBe("g1");
  expect(store.dirtyItems()).toEqual(["分身追加指令", "研发群：发送方式"]);
  expect(store.leaveDescription()).toBe("以下内容尚未保存，离开后将丢失：\n分身追加指令\n研发群：发送方式");
});
