/** The caller may pass only the deployment's trusted public Console origin, never a message/model-supplied URL. */
export interface RegistrationGuideOptions { consoleOrigin?: string }
/** The group reply never carries a Console entry: it only points the sender at the private chat. */
export interface RegistrationGroupReplyOptions extends RegistrationGuideOptions { status: "delivered" | "failed" | "no_address"; senderName?: string }

/** R3: dedupe keys of the onboarding deliveries. The `registration_help:*` spellings are what rows written before R3 carry. */
export const ONBOARDING_PRIVATE_KEY = "onboarding:private";
export const ONBOARDING_RECEIPT_KEY = "onboarding:receipt";
export const isOnboardingPrivateKey = (key: string | null | undefined): boolean => key === ONBOARDING_PRIVATE_KEY || key === "registration_help:private";
export const isOnboardingReceiptKey = (key: string | null | undefined): boolean => key === ONBOARDING_RECEIPT_KEY || key === "registration_help:receipt";

export const REGISTRATION_PLUGIN_DESCRIPTIONS = Object.freeze([
  Object.freeze({ name: "Aone / Code", description: "通过 a1 / acode 处理仓库、工作项和 CI。" }),
  Object.freeze({ name: "钉钉 DWS", description: "处理钉钉消息、文档、日程和待办。" }),
  Object.freeze({ name: "GitHub", description: "通过 gh 处理仓库、Issue、PR 和工作流。" }),
]);

/** Fixed product guidance: no recipient, account name, credential, link or raw failure is an input. */
export function buildRegistrationGuide(_options: RegistrationGuideOptions = {}): string {
  return [
    "本企业成员：私聊机器人即可自动创建帐号，无需注册。",
    "已有密码帐号：私聊机器人发送「关联已有帐号」，按链接用这个帐号的密码登录一次即可关联。",
    "非本企业成员，或自动建号已关闭：请联系管理员在 Console 创建帐号。",
    "个人工作账号插件共三项：",
    ...REGISTRATION_PLUGIN_DESCRIPTIONS.map(plugin => `- ${plugin.name}：${plugin.description}`),
    "只在需要相应服务时，按需到「我的账号」连接你自己的工作账号；无需一次连接全部插件。插件说明和账号连接都不授予额外的操作权限。",
  ].join("\n\n");
}

/** The sender's display name as it is safe to echo into a group: no control characters, bounded, never empty. */
function mentionName(value: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  const name = (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 40).trim();
  return name === "" ? "发起人" : name;
}

/** Scenes A and G (spec 5.4). Pass `delivered` only after delivery to the verified initiating sender succeeds; never infer it from an attempt. */
export function buildRegistrationGroupReply(options: RegistrationGroupReplyOptions): string {
  const name = mentionName(options.senderName);
  if (options.status === "delivered") return `@${name} 这件事需要用你自己的身份来做。我已经私聊你了，请在私聊里完成后我会继续处理这条请求（30 分钟内有效）。`;
  return `@${name} 这件事需要用你自己的身份来做。请主动私聊我（点我的头像），我会在私聊里引导你完成；完成后这条请求会在 30 分钟内自动继续。`;
}
