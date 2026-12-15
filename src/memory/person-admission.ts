import { secretRules } from "../knowledge/memory-lifecycle.ts";
import { isSensitiveContent } from "../knowledge/memory-policy.ts";

/**
 * P2-3 admission to the person store (the one cross-Agent layer of an account). Deliberately narrow: only a non-sensitive, secret-free
 * `preference` about the owner, or an identity `fact` about the owner that states an identity attribute. Procedures, episodes, decisions and anything else stay person x agent.
 *
 * Identity attributes (the only thing a `fact` may state across Agents): how to address the owner, language, time zone / city, role,
 * team or department.
 */

const IDENTITY_ATTRIBUTE = new RegExp([
  // address / name
  "称呼|名字|叫我|姓名|昵称|称为|喊我",
  // language
  "语言|中文|英文|英语|母语|普通话",
  // time zone / city
  "时区|所在城市|所在地|工作地|常驻",
  // role
  "角色|职位|职务|岗位|职称",
  // team
  "团队|部门|小组|所在组",
  "(?<![A-Za-z])(?:call me|my name|name is|addressed as|preferred name|nickname|language|english|chinese|reply in|respond in|answer in|time ?zone|utc ?[+-]\\d|based in|located in|my city|role|job title|position|team|department)(?![A-Za-z])",
].join("|"), "iu");

/** The statement is about the owner (the extractor writes "用户…"; an owner's own text says 我 / 请 / 以后…). */
const OWNER_SUBJECT = /^(?:用户|我(?!们)|请|以后|之后|今后|默认|回复|回答|叫我|称呼我|(?:the )?user(?![A-Za-z])|i(?:['’]m| am| prefer| speak| work| use|\s)|my\s|please|call me|reply|respond|answer)/iu;

/** Assistant self-naming, persona or service-card statements belong to one specific Agent, never the cross-Agent person store. */
const ASSISTANT_IDENTITY = new RegExp([
  "(?:助手|机器人|agent|bot|你|它|自己)\\s*(?:以后)?(?:自称|叫(?!我)|叫作|叫做|改名|改称|改叫|命名为|称自己|称呼自己|的名字|的名称|的名片|的服务简介|的简介|的人设|的角色设定)",
  "(?:自称(?:为|叫)?|把(?:你|助手|agent|bot|这个助手|当前助手)(?:改名|改叫|叫做|叫作|命名为)|给(?:你|助手|agent|bot)起名|助手名片|服务简介)",
  "(?<![A-Za-z])(?:call yourself|your name is|rename yourself|assistant(?:['’]s)? name|agent(?:['’]s)? name|service profile)(?![A-Za-z])",
].join("|"), "iu");

/**
 * Task-, patrol-, schedule-, group-, or repository-specific operational rules belong to one Agent (or to the schedule/watch
 * prompt itself), never the cross-Agent person layer that is injected into every Agent on every turn.
 */
const TASK_OR_ROUTINE_SCOPE = new RegExp([
  "(?<![A-Za-z0-9_])NO_REPLY(?![A-Za-z0-9_])",
  "巡检|值守|周期(?:监控|检查|巡检|汇报)|定期(?:监控|检查|巡检|汇报|推送)|定时(?:任务|推送|汇报|检查|巡检)",
  "告警(?:阈值|条件|推送|通知|静默|升级)|静默(?:输出|回复|处理)?|不(?:要)?打扰(?:主人|用户)|无异常(?:时)?不(?:汇报|回复|推送|发送)|未达到告警条件|达到(?:告警|汇报)条件(?:才|时)",
  "(?<![A-Za-z0-9_])openConversationId(?![A-Za-z0-9_])|钉钉群|机器人推送|构建健康度|水位(?:告警|监控|阈值)|群消息|群监控|监控通道|监控报告|无新(?:增)?消息|本轮无数据|只推值得说|(?:SLA|掉卡)\\s*群",
  "(?<![A-Za-z])(?:patrol|health ?check|cron|watch(?:er)?|alert threshold|silent unless|do not disturb)(?![A-Za-z])",
].join("|"), "iu");

const PREFERENCE_WORDS = /偏好|喜欢|希望|倾向|习惯|更愿意|想要|请(?:用|叫|称呼|以)|以后(?:用|请|都)|(?<![A-Za-z])(?:prefers?|likes?|please|wants?|would like)(?![A-Za-z])/iu;

export type PersonFactType = "preference" | "fact";

export interface PersonCandidate {
  factType: string | null | undefined;
  statement: string;
}

export function matchesIdentityAttribute(statement: string): boolean {
  return IDENTITY_ATTRIBUTE.test(statement.normalize("NFKC"));
}

/** Whether a typed statement may enter the person store. */
export function qualifiesForPerson(candidate: PersonCandidate): boolean {
  if (candidate.factType !== "preference" && candidate.factType !== "fact") return false;
  const text = candidate.statement.normalize("NFKC").trim();
  if (text === "" || text.length > 400) return false;
  if (!OWNER_SUBJECT.test(text)) return false;
  if (ASSISTANT_IDENTITY.test(text)) return false;
  if (TASK_OR_ROUTINE_SCOPE.test(text)) return false;
  if (isSensitiveContent(text) || secretRules(text, text).length > 0) return false;
  // Steer: any non-sensitive owner preference crosses Agents ("用户习惯用 pnpm"); a `fact` must state an identity attribute.
  if (candidate.factType === "preference") return true;
  return matchesIdentityAttribute(text);
}

/** Types an owner's free `记住` text for admission: a wish is a preference, an identity statement a fact, anything else is not eligible. */
export function classifyPersonText(text: string): PersonFactType | null {
  const body = text.normalize("NFKC").trim();
  const type: PersonFactType = PREFERENCE_WORDS.test(body) ? "preference" : "fact";
  return qualifiesForPerson({ factType: type, statement: body }) ? type : null;
}
