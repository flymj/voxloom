/**
 * Whether this user message is asking about VoxLoom itself.
 * Ordinary questions about a bound knowledge base stay off this path.
 *
 * Only routing uses this: the dispatcher keeps such a message off the tool-free knowledge answer lane. It must not decide what a prompt
 * says or which documents a run can read; those are the same on every turn (see agent-awareness.ts). The patterns lean towards recall for
 * request-shaped messages while leaving domain questions ("定时器电路", "Jenkins 的插件") alone.
 */
const PRODUCT_NAME = /(?<![\p{L}\p{N}_])voxloom(?![\p{L}\p{N}_])/iu;

/** Services VoxLoom connects to through its own account or plugin flows. */
const CONNECTED_SERVICE = "(?:github|gitlab|gerrit|dingtalk|钉钉|acode|gh|codeup)";

const PRODUCT_OPERATIONS: readonly RegExp[] = [
  // Schedules and reminders.
  /定时任务|定时计划|周期任务|周期执行|定时提醒|计划任务/,
  /(?:设置|创建|配置|添加|取消|删除|暂停|安排|新建|查看|列出).{0,6}(?:定时|提醒|周期)/,
  /定时.{0,6}(?:任务|计划|执行|提醒|发送|推送)/,
  /提醒我|给我(?:发|推送)(?:一[个条下])?提醒/,
  /每(?:天|日|周|星期|月|小时|分钟|隔|个工作日|工作日)[^，。,.!？?]{0,16}(?:提醒|发送|发|推送|汇总|总结|通知|生成|同步|播报|报告|统计|整理)(?:一[下份条])?(?:给我|我)?/,
  /(?:安排|设置|新建).{0,4}(?:任务|提醒)/,
  /\b(?:schedule|scheduled|reschedule|cron|remind(?:er)?s?|recurring)\b/iu,
  /\b(?:every|each)\s+(?:day|morning|evening|night|week|weekday|month|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu,
  /\b(?:daily|weekly|monthly|hourly)\s+(?:digest|report|summary|reminder|check|sync|run|update|brief)\b/iu,
  // Skills.
  /(?:安装|启用|停用|卸载|重载|reload|装|管理|查看|列出)(?:一[个下])?(?:哪些)?技能/iu,
  /技能(?:怎么|如何|的)?(?:安装|启用|停用|卸载|管理|列表|加载)/,
  /内置技能|自我管理|host_skills|agent_self|skill\.load/iu,
  /\breload\b/iu,
  /\b(?:install|enable|disable|uninstall|manage|list|load)\s+(?:a\s+|the\s+|my\s+|some\s+)?(?:plugins?|skills?|schedules?|tasks?)\b/iu,
  // Accounts and plugins.
  /关联已有帐号|关联已有账号/,
  /(?:绑定|关联|连接|接入|授权|登录)(?:一[个下])?(?:我的)?\s*(?:钉钉|帐号|账号|账户)/,
  /(?:钉钉|帐号|账号|账户)(?:怎么|如何)?(?:绑定|关联|连接|接入|授权|登录)/,
  new RegExp(`(?:绑定|关联|连接|接入|授权|登录|配置)\\s*${CONNECTED_SERVICE}`, "iu"),
  new RegExp(`${CONNECTED_SERVICE}\\s*(?:账号|帐号|账户|插件|连接|授权|绑定|接入|登录)`, "iu"),
  new RegExp(`\\b(?:connect(?:ed|ing)?|link(?:ed)?|bind|authori[sz]e|log\\s*in\\s+to)\\b[^.?!]{0,40}\\b(?:${CONNECTED_SERVICE}|accounts?)\\b`, "iu"),
  new RegExp(`\\b(?:${CONNECTED_SERVICE})\\b[^.?!]{0,40}\\b(?:connected|connection|account|plugin|token|credentials?|authori[sz]ation)\\b`, "iu"),
  /\b(?:connected|linked)\s+accounts?\b|\bmy\s+accounts?\b/iu,
  /(?:安装|启用|停用|卸载|连接|配置|管理|查看)(?:一[个下])?(?:哪些)?插件/,
  /插件(?:怎么|如何)?(?:安装|启用|连接|配置|管理|列表)/,
  // DingTalk robots: setting one up, or posting through one.
  /(?:钉钉|群|推送|webhook)\s*(?:的)?\s*(?:推送|对话|自定义|webhook)?\s*机器人/iu,
  /机器人.{0,12}(?:webhook|加签|钉钉)/iu,
  /\bdingtalk\b[^.?!]{0,40}\b(?:robot|bot|webhook)\b|\b(?:robot|bot|webhook)\b[^.?!]{0,40}\bdingtalk\b/iu,
  // Friends: asking somebody, and what others asked.
  /(?:加|添加|新增|查看|处理|接受|同意|通过|拒绝|列出)[^，。,!？?\n]{0,40}好友|好友(?:申请|请求|列表|地址)|(?:有|是)(?:哪些|谁|什么人).{0,6}好友|加(?:一[个下])?(?:他|她|ta|对方)(?:为|成|做)?好友/iu,
  /\b(?:add|accept|decline|list|show|send)\b[^.?!]{0,40}\bfriends?(?:\s+requests?)?\b|\bfriend\s+requests?\b/iu,
  // Capabilities of this Agent.
  /你(?:能|可以|会)(?:做|干|帮我做|帮我干)?(?:什么|哪些|啥)/,
  /你有(?:哪些|什么)(?:能力|功能|技能)/,
  /\bwhat\s+can\s+you\s+do\b|\bwhat\s+(?:are\s+)?you(?:r)?\s+(?:capabilit|abilit|skills|features)/iu,
  // Bot and team design / configuration.
  /(?:设计|搭建|创建|新建|配置|调整|优化|审查|审计|排查|测试|试运行).{0,10}(?:agent|bot|智能体|助手|团队|team)/iu,
  /\b(?:design|architect|build|create|audit|configure|debug|test|dry[- ]?run)\s+(?:a|an|my|this|new|the)?\s*(?:bot|agent|team|mcp|skill)\b/iu,
  /bot-designer/iu,
];

export function isVoxloomProductTurn(message: string): boolean {
  const text = message.normalize("NFKC").trim();
  if (text === "") return false;
  if (PRODUCT_NAME.test(text)) return true;
  return PRODUCT_OPERATIONS.some((pattern) => pattern.test(text));
}
