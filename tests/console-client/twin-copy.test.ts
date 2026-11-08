import { expect, test } from "bun:test";
import { twinCopy } from "../../src/admin/console/client/features/personal-account/twin-copy.ts";

test("the workbench uses approved behavior-oriented copy", () => {
  expect(twinCopy.saveAll).toBe("保存全部修改");
  expect(twinCopy.groupEnabled).toBe("接收此群消息");
  expect(twinCopy.hostAccess).toBe("允许此群任务使用本地工作环境");
  expect(twinCopy.monitorOwner).toBe("私信我");
  expect(twinCopy.agentMissing).toBe("当前绑定的 Agent 不可用（可能已删除或不再属于当前账号）。请重新选择；其他修改已保留。");
  expect(twinCopy.leaveTitle).toBe("放弃未保存的修改？");
  const strings: unknown[] = Object.values(twinCopy);
  expect(strings).not.toContain("保存分身");
  expect(strings).not.toContain("保存群设置");
  expect(strings).not.toContain("会话启用");
  expect(strings).not.toContain("工作环境访问");
});
