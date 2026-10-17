import { expect, test } from "bun:test";
import {
  buildRegistrationGroupReply,
  buildRegistrationGuide,
  REGISTRATION_PLUGIN_DESCRIPTIONS,
} from "../src/accounts/personal-tools/registration-help.ts";

test("registration help gives the real self-service flow and completes binding on the robot side", () => {
  const guide = buildRegistrationGuide();
  for (const fact of ["已有账号", "直接登录", "无需邀请码", "注册帐号", "用户名", "至少 10 个字符", "可选姓名", "注册并登录",
    "我的账号 → 钉钉身份 → 绑定 → 生成绑定码", "10 分钟", "完整指令", "绑定 vlb_…", "同一个机器人", "刚打开", "绑定成功", "无需回到 Console", "15 分钟", "自动继续"]) {
    expect(guide).toContain(fact);
  }
  for (const stale of ["重新读取绑定状态", "确认绑定", "核对"]) expect(guide).not.toContain(stale);
  expect(guide).toContain("请向运营者索取你能访问的 Console 地址");
  expect(guide).not.toMatch(/https?:\/\//u);
});

test("the help describes exactly three optional personal connections and does not grant action permissions", () => {
  expect(REGISTRATION_PLUGIN_DESCRIPTIONS.map(plugin => plugin.name)).toEqual(["Aone / Code", "钉钉 DWS", "GitHub"]);
  const guide = buildRegistrationGuide();
  for (const fact of ["a1 / acode", "仓库、工作项和 CI", "消息、文档、日程和待办", "gh", "Issue、PR 和工作流", "按需", "我的账号", "不授予", "当前会话", "知识库问答", "普通问答", "实际执行", "绑定"]) expect(guide).toContain(fact);
});

test("only a supplied safe Console origin appears; paths, credentials, control characters and loopback addresses never become guidance", () => {
  expect(buildRegistrationGuide({ consoleOrigin: "https://console.example:8443/" })).toContain("https://console.example:8443");
  for (const consoleOrigin of [
    "https://secret-user:secret-pass@console.example", "https://console.example/?token=secret-token", "https://console.example/#secret-code",
    "https://console.example/private/secret-path", "https://console.example\nsecret-line", "javascript:secret-payload", "https://console.example\\secret",
    "http://localhost:47821", "http://agent.localhost:47821", "http://127.0.0.1:47821", "http://127.1:47821", "http://[::1]:47821", "http://0.0.0.0:47821",
  ]) {
    const guide = buildRegistrationGuide({ consoleOrigin });
    expect(guide).toContain("请向运营者索取你能访问的 Console 地址");
    expect(guide).not.toContain("secret"); expect(guide).not.toMatch(/https?:\/\//u);
  }
});

test("group replies claim delivery only on confirmed delivery and expose no recipient or binding identifiers", () => {
  const delivered = buildRegistrationGroupReply({ status: "delivered" });
  expect(delivered).toContain("已私聊发送");
  for (const status of ["failed", "no_address"] as const) {
    const reply = buildRegistrationGroupReply({ status });
    expect(reply).not.toContain("已私聊发送"); expect(reply).toContain("主动私聊当前机器人");
    expect(reply).not.toMatch(/vlb_|userId|session|token|https?:\/\//u);
  }
  expect(buildRegistrationGroupReply({ status: "failed", consoleOrigin: "https://console.example" })).toContain("https://console.example");
  expect(buildRegistrationGroupReply({ status: "no_address", consoleOrigin: "http://127.0.0.1:47821" })).not.toContain("127.0.0.1");
});
