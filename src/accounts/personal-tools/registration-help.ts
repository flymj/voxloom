/** The caller may pass only the deployment's trusted public Console origin, never a message/model-supplied URL. */
export interface RegistrationGuideOptions { consoleOrigin?: string }
export interface RegistrationGroupReplyOptions extends RegistrationGuideOptions { status: "delivered" | "failed" | "no_address" }

export const REGISTRATION_PLUGIN_DESCRIPTIONS = Object.freeze([
  Object.freeze({ name: "Aone / Code", description: "通过 a1 / acode 处理仓库、工作项和 CI。" }),
  Object.freeze({ name: "钉钉 DWS", description: "处理钉钉消息、文档、日程和待办。" }),
  Object.freeze({ name: "GitHub", description: "通过 gh 处理仓库、Issue、PR 和工作流。" }),
]);

function publicConsoleOrigin(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length > 2048 || value.trim() !== value || /[\\\s\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.port === "0") return null;
    const host = url.hostname.toLowerCase().replace(/\.$/u, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "localhost.localdomain" || /^127\./u.test(host) ||
        host === "0.0.0.0" || host === "[::]" || host === "[::1]" || host.startsWith("[::ffff:7f")) return null;
    return url.origin;
  } catch { return null; }
}

function consoleEntry(options: RegistrationGuideOptions): string {
  const origin = publicConsoleOrigin(options.consoleOrigin);
  return origin === null ? "请向运营者索取你能访问的 Console 地址。" : `Console 入口：${origin}。请使用你能访问的入口完成以下步骤。`;
}

/** Fixed product guidance: no recipient, account name, binding code, credential, or raw failure is an input. */
export function buildRegistrationGuide(options: RegistrationGuideOptions = {}): string {
  return [
    "VoxLoom 注册与钉钉身份绑定",
    consoleEntry(options),
    "1. 已有账号可直接登录；没有账号时，点击 Console 的「注册帐号」，填写用户名、至少 10 个字符的密码和可选姓名，再点击「注册并登录」。无需邀请码。",
    "2. 登录后进入「我的账号 → 钉钉身份 → 绑定 → 生成绑定码」。绑定码在 10 分钟内有效。",
    "3. 复制页面显示的完整指令「绑定 vlb_…」，发送到刚打开的同一个机器人私聊。使用页面生成的真实指令；不要发送到群里或其他机器人。",
    "4. 回到 Console，点击「重新读取绑定状态」，核对观察到的钉钉身份确实是本人，再点击「确认绑定」。发送指令本身还没有完成绑定。",
    "5. 如果已有等待身份验证的原请求，在 15 分钟有效期内完成绑定后可恢复原请求；过期后请重新发起。绑定只确认身份，实际执行仍需相应权限与必要确认。",
    "个人工作账号插件共三项：",
    ...REGISTRATION_PLUGIN_DESCRIPTIONS.map(plugin => `- ${plugin.name}：${plugin.description}`),
    "只在需要相应服务时，按需到「我的账号」连接你自己的工作账号；无需一次连接全部插件。插件说明、注册、身份绑定和账号连接都不授予额外的操作权限。",
    "普通问答和当前会话已有的知识库问答可以继续，不需要反复提醒注册或绑定；只有实际执行需要身份或权限的操作时才先完成绑定。",
  ].join("\n\n");
}

/** Pass `delivered` only after delivery to the verified initiating sender succeeds; never infer it from an attempt. */
export function buildRegistrationGroupReply(options: RegistrationGroupReplyOptions): string {
  if (options.status === "delivered") return "注册和绑定步骤已私聊发送给本次请求的发起人。请在刚打开的当前机器人私聊中查看，核对本人身份并完成确认后再继续。";
  const failure = options.status === "failed"
    ? "注册和绑定步骤未能私聊送达。"
    : "当前无法确认本次发起人的可用私聊地址，因此没有发送私信。";
  return `${failure}请主动私聊当前机器人，发送「如何注册并绑定账号」以获取步骤。${consoleEntry(options)}`;
}
