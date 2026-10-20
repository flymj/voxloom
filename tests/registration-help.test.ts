import { expect, test } from "bun:test";
import {
  buildRegistrationGroupReply,
  buildRegistrationGuide,
  isOnboardingPrivateKey,
  isOnboardingReceiptKey,
  ONBOARDING_PRIVATE_KEY,
  ONBOARDING_RECEIPT_KEY,
  REGISTRATION_PLUGIN_DESCRIPTIONS,
} from "../src/accounts/personal-tools/registration-help.ts";

test("registration help is three short paragraphs: auto account, link an existing one, ask the operator", () => {
  const guide = buildRegistrationGuide();
  const [auto, linkExisting, operator] = guide.split("\n\n");
  expect(auto).toBe("本企业成员：私聊机器人即可自动创建帐号，无需注册。");
  expect(linkExisting).toBe("已有密码帐号：私聊机器人发送「关联已有帐号」，按链接用这个帐号的密码登录一次即可关联。");
  expect(operator).toBe("非本企业成员，或自动建号已关闭：请联系管理员在 Console 创建帐号。");
  // a stale Console origin option changes nothing: the guide has no Console entry any more
  expect(buildRegistrationGuide({ consoleOrigin: "https://console.example:8443/" })).toBe(guide);
  for (const stale of ["vl" + "b_", "绑定码", "生成绑定码", "绑定成功", "注册帐号", "注册并登录", "邀请码", "Console 入口", "核对", "确认绑定"]) expect(guide).not.toContain(stale);
  expect(guide).not.toMatch(/https?:\/\//u);
});

test("the help describes exactly three optional personal connections and does not grant action permissions", () => {
  expect(REGISTRATION_PLUGIN_DESCRIPTIONS.map(plugin => plugin.name)).toEqual(["Aone / Code", "钉钉 DWS", "GitHub"]);
  const guide = buildRegistrationGuide();
  for (const fact of ["a1 / acode", "仓库、工作项和 CI", "消息、文档、日程和待办", "gh", "Issue、PR 和工作流", "按需", "我的账号", "不授予", "关联已有帐号"]) expect(guide).toContain(fact);
});

test("group replies (scenes A and G) name the sender, claim delivery only when confirmed, and never carry a Console entry", () => {
  expect(buildRegistrationGroupReply({ status: "delivered", senderName: "张三" }))
    .toBe("@张三 这件事需要用你自己的身份来做。我已经私聊你了，请在私聊里完成后我会继续处理这条请求（30 分钟内有效）。");
  const sceneG = "@张三 这件事需要用你自己的身份来做。请主动私聊我（点我的头像），我会在私聊里引导你完成；完成后这条请求会在 30 分钟内自动继续。";
  for (const status of ["failed", "no_address"] as const) {
    const reply = buildRegistrationGroupReply({ status, senderName: "张三", consoleOrigin: "https://console.example" });
    expect(reply).toBe(sceneG);
    expect(reply).not.toContain("已经私聊你了");
    expect(reply).not.toMatch(/vl[b]_|userId|session|token|https?:\/\//u);
  }
  expect(buildRegistrationGroupReply({ status: "delivered" })).toStartWith("@发起人 ");
  expect(buildRegistrationGroupReply({ status: "failed", senderName: "  \n " })).toStartWith("@发起人 ");
  expect(buildRegistrationGroupReply({ status: "failed", senderName: "a\nb\u0007c" })).toStartWith("@a b c ");
  expect(buildRegistrationGroupReply({ status: "failed", senderName: "x".repeat(100) }).indexOf(" ", 1)).toBe(41);
});

test("onboarding dedupe keys: new spellings, and the pre-R3 ones are still recognised", () => {
  expect(isOnboardingPrivateKey(ONBOARDING_PRIVATE_KEY)).toBe(true);
  expect(isOnboardingPrivateKey("registration_help:private")).toBe(true);
  expect(isOnboardingReceiptKey(ONBOARDING_RECEIPT_KEY)).toBe(true);
  expect(isOnboardingReceiptKey("registration_help:receipt")).toBe(true);
  expect(isOnboardingPrivateKey("registration_help:receipt")).toBe(false);
  expect(isOnboardingPrivateKey("onboarding:welcome")).toBe(false);
  expect([ONBOARDING_PRIVATE_KEY, ONBOARDING_RECEIPT_KEY]).toEqual(["onboarding:private", "onboarding:receipt"]);
});
