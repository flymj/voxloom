import { describe, expect, test } from "bun:test";
import { checkpointStateOf, loopCheckpointBlock, loopCycleInput, parseCheckpointState } from "./checkpoint-state.ts";
import { blockedLoopNotice, loopBlockDedupeKey } from "./block-notice.ts";

const base = { goal: "盯发布", resources: ["r1"], checkpoint: "看到第3页", summary: "无变化", resumedBlockReason: null as string | null };
describe("checkpoint structure rendering", () => {
  test("an old-shape checkpoint renders exactly as before", () => {
    expect(loopCheckpointBlock("abc", null)).toBe("检查点：abc");
    expect(loopCycleInput({ ...base, checkpointState: null }, [])).toBe("持续任务目标：盯发布\n资源：[\"r1\"]\n检查点：看到第3页\n上轮摘要：无变化\n用户补充：[]");
  });
  test("labelled sections follow the free text, empty ones are omitted, newlines collapse", () => {
    const state = checkpointStateOf({ done: ["a"], remaining: [], artifacts: ["http://x/1"], unconfirmed: ["发了邮件\n不确定"] });
    const block = loopCheckpointBlock("cp", state);
    expect(block).toBe("检查点：cp\n已确认完成：\n- a\n已产出：\n- http://x/1\n未确认的操作（继续前先核对）：\n- 发了邮件 不确定");
    expect(block).not.toContain("接下来：");
  });
  test("empty lists mean no state, malformed stored values mean no state", () => {
    expect(checkpointStateOf({ done: [], remaining: [] })).toBeNull();
    expect(parseCheckpointState("{bad")).toBeNull();
    expect(parseCheckpointState(JSON.stringify({ done: [1, "ok"] }))).toEqual({ done: ["ok"], remaining: [], artifacts: [], unconfirmed: [] });
  });
  test("after a blocked resume the unconfirmed section precedes the resume instruction", () => {
    const text = loopCycleInput({ ...base, checkpointState: checkpointStateOf({ unconfirmed: ["转账请求"] }), resumedBlockReason: "Run outcome requires reconciliation" }, ["补充"]);
    expect(text.indexOf("未确认的操作")).toBeGreaterThan(0);
    expect(text.indexOf("未确认的操作")).toBeLessThan(text.indexOf("【系统提示】"));
    expect(text.indexOf("检查点：")).toBeLessThan(text.indexOf("未确认的操作"));
    expect(text.indexOf("未确认的操作")).toBeLessThan(text.indexOf("上轮摘要："));
  });
});

describe("blocked loop notice text", () => {
  test("never carries raw last_error and names the way to continue per channel", () => {
    const raw = "Channel admission failed: <script>secret</script>";
    for (const provider of ["workbench", "dingtalk"]) {
      const text = blockedLoopNotice(provider, raw);
      expect(text).not.toContain("secret");
      expect(text).toContain("没有任何操作被自动重复");
      expect(text).toContain("未能通过渠道准入");
    }
    expect(blockedLoopNotice("workbench", null)).toContain("核对后继续");
    expect(blockedLoopNotice("workbench", null)).toContain("“停止”");
    expect(blockedLoopNotice("dingtalk", null)).toContain("继续持续任务");
    expect(loopBlockDedupeKey("L", 7)).toBe("loop_blocked:L:7");
  });
});
