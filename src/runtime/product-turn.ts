/**
 * Whether this user message is asking about VoxLoom itself.
 * Ordinary questions about a bound knowledge base stay off this path.
 */
const PRODUCT_NAME = /(?<![\p{L}\p{N}_])voxloom(?![\p{L}\p{N}_])/iu;

const PRODUCT_OPERATIONS: readonly RegExp[] = [
  /定时任务|定时计划|周期任务|周期执行/,
  /(?:设置|创建|配置|添加|取消|删除|暂停|安排).{0,6}定时/,
  /定时.{0,6}(?:任务|计划|执行|提醒)/,
  /(?:安装|启用|停用|卸载|重载|reload|装)(?:一[个下])?技能/iu,
  /技能(?:怎么|如何|的)?(?:安装|启用|停用|卸载|管理|列表)/,
  /内置技能|自我管理|host_skills|agent_self/iu,
  /关联已有帐号|关联已有账号/,
  /(?:绑定|关联|连接)(?:一[个下])?(?:钉钉|帐号|账号)/,
  /(?:钉钉|帐号|账号)(?:怎么|如何)?(?:绑定|关联|连接)/,
  /(?:安装|启用|停用|卸载|连接|配置)(?:一[个下])?插件/,
  /插件(?:怎么|如何)?(?:安装|启用|连接|配置)/,
  /你(?:能|可以|会)做(?:什么|哪些)/,
  /你有(?:哪些|什么)(?:能力|功能|技能)/,
  /\b(?:install|enable|manage)\s+(?:a\s+|the\s+)?(?:plugins?|skills?|schedules?)\b/iu,
  /\bbind\s+(?:my\s+)?(?:dingtalk|account)\b/iu,
];

export function isVoxloomProductTurn(message: string): boolean {
  const text = message.normalize("NFKC").trim();
  if (text === "") return false;
  if (PRODUCT_NAME.test(text)) return true;
  return PRODUCT_OPERATIONS.some((pattern) => pattern.test(text));
}
