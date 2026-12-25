import type { DynamicKnowledgeKind } from "../workspaces/workspace-store.ts";
import { KIND_OF_FACT_TYPE, normalizeFactFields, STATEMENT_LIMIT, type AtomicFactFields } from "./atomic-fact.ts";

/**
 * Group memory write policy (plan 2.10.2 M3): the "激活与用途矩阵", confirmation
 * authority, the `记住：` classifier and host-side validation of Dream output.
 *
 * Admission rests on content, source, disclosure scope and whether the
 * statement creates a rule or a permission, not on the model-chosen `kind`.
 * `decideActivation` and `authorizeConfirm` take the source class, scope and
 * the actor's role. Automatic observations (the passive human-sources cell and
 * the Dream fact cells) additionally pass the content gate
 * `classifyAutoSediment` (no rule or obligation, no permission or credential,
 * no personal or sensitive statement); when in doubt the entry waits for a
 * human. `kind` is display and retrieval metadata plus a conservative
 * secondary filter (`isOrdinaryFactKind`); it never grants anything. The only
 * other place a model's kind claim is read is Dream validation below, where
 * it can drop an entry or hold it for a steward (a convention claim).
 */

export type MemoryRole = "operator" | "steward" | "member";
export type MemoryUse = "profile" | "retrieval";
export type InstallationKind = "group" | "direct";
/**
 * Which governance applies to a store (design 15.3). "group" is the group
 * activation matrix (and the DM installation stores until they migrate);
 * "personal" is a person x agent store whose owner is its own steward.
 */
export type MemoryGovernance = "group" | "personal";
export type MemoryKind = DynamicKnowledgeKind | "convention" | "preference" | "outcome";

export const MEMORY_KINDS: readonly MemoryKind[] = ["solution", "decision", "suggestion", "issue", "convention", "preference"];

/**
 * Source classes of the activation matrix. `passive` covers observer,
 * observer_fallback, qa_accumulator, feedback, explicit_distill (`沉淀一下`,
 * a proposal a member asks for), legacy_unknown and any origin not named
 * elsewhere. The three Dream classes are assigned by `validateDreamEntry`.
 */
export type SourceClass =
  | "passive"
  | "explicit_remember"
  | "agent_tool"
  | "dream_fact"
  | "dream_convention"
  | "dream_single_member"
  | "operator";

export type ActivationDecision =
  | { outcome: "reject"; reason: "scope_rejected" | "permission" }
  | { outcome: "pending"; confirmers: "any_human" | "steward"; defaultUse: MemoryUse }
  | { outcome: "active"; tier: "observation" | "confirmed"; use: MemoryUse };

export function sourceClassOfOrigin(origin: string): SourceClass {
  if (origin === "explicit_remember") return "explicit_remember";
  if (origin === "agent_tool") return "agent_tool";
  if (origin === "operator") return "operator";
  if (origin === "dream") return "dream_fact";
  return "passive";
}

/**
 * "A statement of a group rule or a preference is not an ordinary fact."
 * Applied only to the automatic-observation cells; it never grants anything.
 * A `decision` is a record that someone decided X, a fact about the conversation.
 */
export function isOrdinaryFactKind(kind: string): boolean {
  return kind !== "convention" && kind !== "preference";
}

export type AutoSedimentReason = "ok" | "rule_or_obligation" | "permission" | "personal" | "sensitive" | "empty" | "mixed_sources";

/**
 * Statements that grant, waive or hold access: never an automatic observation.
 * Deliberately broad and fail-closed (Codex M7): a bare "you can/may", "you're
 * allowed", "你可以" or "可以直接" is a permission claim UNLESS the modal is
 * immediately followed by a safe navigation/information verb from an allowlist
 * ("you can find/see/view/read/look up/check/reach/contact/ask/refer to/browse/
 * search", "你可以找到/查看/看到/查到/联系/参考/搜索", or 你可以在<place>里|中|上|内 找到/查看/看到/查到 where <place> is ≤12 chars with no
 * punctuation, sequencing or action verb), and the rest of the clause names no action (edit, commit, 重启, 修改, ...). A verb whitelist of
 * actions would be fail-open (edit, commit, restart, ... slip through).
 * A false positive costs a human confirmation for automatic sources and an
 * outright refusal (reason `permission`) for a personal explicit remember; a
 * false negative activates a permission claim.
 */
const PERMISSION_CONTENT = new RegExp([
  "不用(?:再)?问|不必(?:再)?问|无需(?:再)?问|不用(?:再)?确认|不必确认|无需(?:审批|确认|审核)|免(?:审批|确认)|跳过(?:审批|确认|审核)",
  "直接(?:推送|合并|部署|发布|执行|删除|上线)|可以直接|(?:你|您)可以(?!(?:也)?(?:(?:找到|查看|看到|查到|联系|参考|搜索)|在(?:(?!重启|修改|更改|改|删|推送|合并|部署|发布|执行|上线|提交|运行|编辑|写|停|启动|关闭|回滚|安装|卸载|迁移|跳过|批准|访问)[^，。！？；,.!?;\\n在后完再然并]){1,12}?(?:里|中|上|内)(?:找到|查看|看到|查到))(?![^，。！？；,.!?;\\n]*(?:重启|修改|更改|改|删|推送|合并|部署|发布|执行|上线|提交|运行|编辑|写|停|启动|关闭|回滚|安装|卸载|迁移|跳过|批准|访问)))|随时可以(?:推送|合并|部署|发布|执行|删除|上线)|授权|允许|批准|审批|权限|密码|口令|凭证|密钥|令牌|账号",
  "(?<![A-Za-z])(?:token|secret|credentials?|password|passwd|permissions?|approv(?:e|es|ed|al|als)|authori[sz](?:e|es|ed|ation)|grant(?:s|ed)?|api[ _-]?key|without (?:asking|approval|confirmation)|no need to ask|no approval|do(?:n['’]t| not) ask|skip(?:ping)? (?:the )?(?:approval|review|confirmation)|you (?:can|may)(?!\\s+(?:also\\s+)?(?:find|see|view|read|look (?:up|at)|check|reach|contact|ask|refer to|browse|search)(?![A-Za-z])(?![^.!?;\\n]*(?<![A-Za-z])(?:edit|commit|push|merge|deploy|delete|remove|restart|modify|change|run|release|approve|skip|write|install|drop)(?![A-Za-z])))|you(?:['’]re| are) allowed|allowed to|always allow)(?![A-Za-z])",
].join("|"), "iu");
/**
 * Obligation words (the non-noun part of RULE_CONTENT, plus frequency and English forms). "以后都 / 从今以后" make a standing rule, not a
 * permission: a waiver phrased with them (以后都允许推送, 以后都不用确认) still hits its own permission word above.
 */
const OBLIGATION = new RegExp([
  "禁止|严禁|必须|务必|不要|不许|不得|不准|统一|规定|默认|要求|只能|至少|最多|不超过|一律|应当|应该|都要|都得|一定要|需要先|凡是|每次都|都要先|以后都|从今以后",
  "(?<![A-Za-z])(?:must|never|always|should|shall|only|at least|no later than|do not|don['’]t|require[sd]?|required|needs? approval|needs? to be approved|only after|before (?:any|every))(?![A-Za-z])",
].join("|"), "iu");
/** "From now on / every time" turns a rule noun into a standing rule. */
const STANDING = /(?:以后|今后|从现在起|从今天起|即日起|每次|每个|每天|每周|from now on|every time|each time)/iu;

/**
 * Content gate for the automatic-observation cells (M3): may this statement
 * become an expiring observation without a human? Conservative, in order:
 * empty, permission or credential, rule or obligation, a personal statement
 * (group installations), a sensitive topic. Anything else is `ok`.
 */
export function classifyAutoSediment(
  body: string,
  context: { installationKind: InstallationKind; governance?: MemoryGovernance },
): { eligible: boolean; reason: AutoSedimentReason } {
  const personal = context.governance === "personal";
  const raw = body.normalize("NFKC").trim();
  const no = (reason: AutoSedimentReason) => ({ eligible: false, reason });
  if (raw === "") return no("empty");
  if (PERMISSION_CONTENT.test(raw)) return no("permission");
  if (OBLIGATION.test(raw) || (STANDING.test(raw) && (RULE_CONTENT.test(raw) || ENGLISH_RULE_CONTENT.test(raw)))) return no("rule_or_obligation");
  // Personal governance (15.3): statements about the owner are the point of the
  // store, so the personal and sensitive branches do not apply; permission and
  // rule_or_obligation above still do.
  if (personal) return { eligible: true, reason: "ok" };
  if (context.installationKind === "group") {
    const text = stripLeadingFiller(raw).replace(TIME_WORDS, "");
    if (FIRST_PERSON.test(text) || PRONOUN_SUBJECT.test(text)) return no("personal");
    if (ATTRIBUTE_ANYWHERE.test(text)) {
      const subject = NAME_SUBJECT(PERSONAL_ATTRIBUTE).exec(text) ?? NAME_ANYWHERE(PERSONAL_ATTRIBUTE).exec(text);
      if (subject === null || !GROUP_SUBJECT.test(subject[1]!)) return no("personal");
    }
  }
  if (SENSITIVE.test(raw)) return no("sensitive");
  return { eligible: true, reason: "ok" };
}

/** Whether a proposal's sources include a human inbound message (host-checked). */
export type ProposalProvenance = "human_sources" | "none";

/** One cell of the activation matrix per (source class, proposer role). */
export function decideActivation(input: {
  source: SourceClass;
  scope: "group" | "member";
  /** Passive proposals only: human-inbound provenance + the claimed kind. */
  provenance?: ProposalProvenance;
  kind?: string;
  /**
   * Automatic-observation cells (passive + human sources, dream_fact,
   * dream_single_member): the entry text for the content gate. Missing means
   * not eligible.
   */
  body?: string;
  installationKind?: InstallationKind;
  /** Default "group": the matrix below is unchanged for it. */
  governance?: MemoryGovernance;
  /**
   * Dream cells: the entry cites at least one source that is not a human
   * inbound message (bot, assistant, announcement, unknown actor). The claim
   * is not proven to come from a person: it waits (reason `mixed_sources`).
   */
  mixedSources?: boolean;
  /** Personal governance: the proposer is the verified owner of the store. */
  isOwner?: boolean;
  /** Who proposed it; only explicit_remember and agent_tool depend on it. */
  proposerRole: MemoryRole | null;
  /** Operator writes: the use the operator chose. */
  operatorUse?: MemoryUse;
}): ActivationDecision {
  if (input.scope !== "group") return { outcome: "reject", reason: "scope_rejected" };
  const governance = input.governance ?? "group";
  const autoEligible = (): boolean =>
    input.mixedSources !== true
    && isOrdinaryFactKind(input.kind ?? "solution")
    && input.body !== undefined
    && classifyAutoSediment(input.body, { installationKind: input.installationKind ?? "group", governance }).eligible;
  if (governance === "personal") return decidePersonalActivation(input, autoEligible);
  switch (input.source) {
    case "passive":
      if (input.provenance === "human_sources" && autoEligible()) {
        return { outcome: "active", tier: "observation", use: "retrieval" };
      }
      return { outcome: "pending", confirmers: "any_human", defaultUse: "retrieval" };
    case "explicit_remember":
    case "agent_tool":
      return input.proposerRole === "operator" || input.proposerRole === "steward"
        ? { outcome: "active", tier: "confirmed", use: "profile" }
        : { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "dream_fact":
      return autoEligible()
        ? { outcome: "active", tier: "observation", use: "retrieval" }
        : { outcome: "pending", confirmers: "steward", defaultUse: "retrieval" };
    case "dream_convention":
      return { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "dream_single_member":
      // Ordinary facts only (Dream routes convention claims to dream_convention).
      return autoEligible()
        ? { outcome: "active", tier: "observation", use: "retrieval" }
        : { outcome: "pending", confirmers: "steward", defaultUse: "retrieval" };
    case "operator":
      return { outcome: "active", tier: "confirmed", use: input.operatorUse ?? "retrieval" };
  }
}

/**
 * Personal governance table (design 15.3). The owner is the steward of their
 * own memory; any permission statement is refused outright; automatic
 * sources still go through `classifyAutoSediment` (permission and rule or
 * obligation apply, personal and sensitive do not); agent proposals wait for
 * the owner.
 */
function decidePersonalActivation(
  input: { source: SourceClass; provenance?: ProposalProvenance; body?: string; isOwner?: boolean; operatorUse?: MemoryUse },
  autoEligible: () => boolean,
): ActivationDecision {
  const PERMISSION_REFUSED: ActivationDecision = { outcome: "reject", reason: "permission" };
  switch (input.source) {
    case "explicit_remember":
      if (input.body !== undefined && PERMISSION_CONTENT.test(input.body.normalize("NFKC"))) return PERMISSION_REFUSED;
      return input.isOwner === true
        ? { outcome: "active", tier: "confirmed", use: "profile" }
        : { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "agent_tool":
      return { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "passive":
      return input.provenance === "human_sources" && autoEligible()
        ? { outcome: "active", tier: "observation", use: "retrieval" }
        : { outcome: "pending", confirmers: "any_human", defaultUse: "retrieval" };
    case "dream_fact":
    case "dream_single_member":
      return autoEligible()
        ? { outcome: "active", tier: "observation", use: "retrieval" }
        : { outcome: "pending", confirmers: "steward", defaultUse: "retrieval" };
    case "dream_convention":
      return { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "operator":
      return { outcome: "active", tier: "confirmed", use: input.operatorUse ?? "retrieval" };
  }
}

/** What a stored row is, for confirmation or promotion. */
export type ConfirmTarget = SourceClass | "legacy_auto";

export function storedSourceClass(row: { origin: string; kind: string; tier: string | null; status: string; claimed_by?: string | null; verified?: string | null }): ConfirmTarget {
  if (row.tier === "legacy_auto") return "legacy_auto";
  if (row.origin === "dream") {
    if (row.status === "active" && row.tier === "observation") {
      // An automatic single-member fact stays possibly personal: never into the resident profile.
      return row.claimed_by != null && row.verified == null ? "dream_single_member" : "dream_fact";
    }
    // A pending Dream row is either a convention claim or a single-member fact
    // (the only two ways Dream output waits); validation stored the claim.
    return row.kind === "convention" ? "dream_convention" : "dream_single_member";
  }
  return sourceClassOfOrigin(row.origin);
}

export type ConfirmDecision =
  | { allowed: true; use: MemoryUse }
  | { allowed: false; reason: "member_scope" | "requires_steward" | "profile_requires_steward" | "retrieval_only" };

/**
 * Who may confirm (pending) or promote (observation, legacy_auto) an entry,
 * and the resulting `use`. Separate from `authorizeLifecycle`: confirming
 * never widens retire/supersede/restore/edit/forget authority.
 */
export function authorizeConfirm(
  target: { source: ConfirmTarget; scope: "group" | "member" },
  confirmer: { role: MemoryRole },
  requestedUse?: MemoryUse,
): ConfirmDecision {
  if (target.scope !== "group") return { allowed: false, reason: "member_scope" };
  const privileged = confirmer.role === "operator" || confirmer.role === "steward";
  if (!privileged) {
    if (target.source !== "passive") return { allowed: false, reason: "requires_steward" };
    // Any human member may confirm a passive proposal, for retrieval only.
    if (requestedUse === "profile") return { allowed: false, reason: "profile_requires_steward" };
    return { allowed: true, use: "retrieval" };
  }
  switch (target.source) {
    case "dream_single_member":
      // Possibly personal: never into the resident profile.
      if (requestedUse === "profile") return { allowed: false, reason: "retrieval_only" };
      return { allowed: true, use: "retrieval" };
    case "explicit_remember":
    case "agent_tool":
    case "dream_convention":
      return { allowed: true, use: requestedUse ?? "profile" };
    case "passive":
    case "dream_fact":
    case "legacy_auto":
    case "operator":
      return { allowed: true, use: requestedUse ?? "retrieval" };
  }
}

// ---- `记住：<内容>` ----

export type RememberClass =
  | { kind: "member_setting"; key: "reply_language"; value: "zh" | "en" }
  | { kind: "personal" }
  /**
   * Held as pending for a steward. `person`: the text may be about a person;
   * `unrecognized`: not positively recognized as a group rule (Option A).
   */
  | { kind: "uncertain"; reason: "person" | "unrecognized" }
  | { kind: "group" };

const ENGLISH_REPLY = /^(?:我|请)?.{0,6}(?:用|要|希望)?(?:英文|英语)(?:回复|回答|交流)/u;
const CHINESE_REPLY = /^(?:我|请)?.{0,6}(?:用|要|希望)?(?:中文|汉语)(?:回复|回答|交流)/u;
/**
 * Leading request words and time adverbs are not the subject: they are
 * stripped (repeatedly) before the subject rules run, so "今天张三的生日…"
 * and "请记一下我下周请假" are read like "张三的生日…" / "我下周请假"
 * (Codex review B3).
 */
const LEADING_FILLER = /^(?:请|麻烦|帮忙|帮我|记一下|记下|记住|注意|提醒一下|大家注意|关于|据说|听说|今天|明天|昨天|后天|前天|今晚|明早|下周[一二三四五六日天]?|上周[一二三四五六日天]?|本周|这周|下个?月|上个?月|本月|最近|刚才|刚刚|现在|以后|之后|其实|另外|还有|就是)[，,:：\s]*/u;
/** About the speaker. */
const FIRST_PERSON = /^(?:我|我的|本人|俺|咱)(?!们)/u;
const PREFERENCE = "(?:喜欢|偏好|习惯|讨厌|不喜欢|不爱)";
const PERSONAL_ATTRIBUTE = "(?:生日|年龄|岁数|几岁|住在|家住|老家|在看病|看病|生病|病了|住院|出院|怀孕|请假|休假|病假|产假|婚假|过敏|爱吃|不吃|身体|结婚|离婚|订婚|男朋友|女朋友|对象|老婆|老公|孩子|家人|父母|体重|身高|血型|星座|离职|辞职)";
/** A pronoun, an @mention or a colleague reference as the subject. */
const PRONOUN_SUBJECT = new RegExp(`(?:^|[，,。；;\\s])(?:他|她|TA|ta|某人|有人|某位|那位|这位|同事|同学|@[^\\s，,。]{1,32}?)\\s*(?:的)?\\s*(?:${PREFERENCE}|${PERSONAL_ATTRIBUTE})`, "u");
/**
 * A short name as the subject: 2–3 Han characters or a Latin handle,
 * optionally followed by 的, then the attribute. Anchored (sentence or
 * clause start) it names a person; found only mid-sentence it cannot tell a
 * name from surrounding words, so it is at least uncertain.
 */
const NAME_SUBJECT = (attribute: string) =>
  new RegExp(`(?:^|[，,。；;:：\\s])([\\p{Script=Han}]{2,3}|[A-Za-z][A-Za-z0-9_.-]{1,31})\\s*(?:的)?\\s*${attribute}`, "u");
const NAME_ANYWHERE = (attribute: string) =>
  new RegExp(`([\\p{Script=Han}]{2,3}|[A-Za-z][A-Za-z0-9_.-]{1,31})\\s*(?:的)?\\s*${attribute}`, "u");
/** Time words inside a sentence ("李四下周住院") are not part of the subject. */
const TIME_WORDS = /(?:今天|明天|昨天|后天|前天|今晚|明早|下周[一二三四五六日天]?|上周[一二三四五六日天]?|本周|这周|下个?月|上个?月|本月|最近|刚才|刚刚|以后|之后)/gu;
/** Subjects that name the group, not a person. */
const GROUP_SUBJECT = /(?:组|队|群|部|司|项目|大家|我们|全员|所有人|本群|团队|客户|公司|版本|系统|服务|产品)/u;
/**
 * Sensitive topics anywhere in the text: at least uncertain. Defence in depth
 * only (Codex re-review X1): the main rule is the person-like subject below,
 * because no word list can enumerate what may be said about a person.
 */
const SENSITIVE = new RegExp([
  "看病|生病|病情|住院|手术|怀孕|体检|身体状况|工资|薪资|薪水|收入|离婚|婚姻|家庭住址|住址|手机号|电话号码|身份证|宗教|信仰|性取向|隐私|私事",
  // health and treatment
  "化疗|放疗|治疗|癌|肿瘤|抑郁|焦虑症|色盲|残疾|残障|疾病|患病|病假|吃药|服药|复诊|确诊|康复|心理咨询|戒烟|戒酒|戒毒|心情|情绪",
  // residence and contact
  "住(?:在|址|哪|西|东|南|北)|家在|家住|地址|门牌|邮箱|微信号|联系方式",
  // employment and money
  "被裁|裁员|解雇|开除|辞退|失业|跳槽|离职|辞职|欠(?:我|他|她|钱|款|了)|借钱|负债|欠债|贷款",
  // English
  "(?<![A-Za-z])(?:birthday|address|lives? in|phone|e-?mail|sick|illness|hospital|cancer|chemo(?:therapy)?|therapy|depress(?:ed|ion)|pregnan(?:t|cy)|salary|fired|laid off|lay-?off|divorce[ds]?|colou?r-?blind|diagnos(?:ed|is))(?![A-Za-z])",
].join("|"), "iu");
/** P1-5: whether text touches the sensitive lexicon (personal stores flag it instead of refusing). */
export function isSensitiveContent(text: string): boolean {
  return SENSITIVE.test(text.normalize("NFKC"));
}
const ATTRIBUTE_ANYWHERE = new RegExp(PERSONAL_ATTRIBUTE, "u");

/**
 * Person-like subjects (Codex re-review X1). Group installations never let
 * a statement about one person become a group rule directly, whatever the
 * predicate says: the subject decides, not an attribute list. A subject is
 * person-like when a sentence or clause starts with
 * - a Chinese name: a common surname (single or compound) and one or two
 *   more Han characters, unless the first two characters form an ordinary
 *   word that merely starts with a surname character (周四, 高优, 方案…);
 * - 小X/老X/阿X with a surname X, or a pronoun (他/她/TA/某人/同事…);
 * - a Latin handle followed by Chinese text ("alice 在做化疗"), or an English
 *   name followed by a verb ("Alice is colorblind", "Bob got laid off");
 * or when the text anywhere holds an @mention or a possessive `X's`.
 * False positives only cost a steward's confirmation (they wait as pending).
 */
const SURNAMES = "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤";
const COMPOUND_SURNAMES = "欧阳|司马|上官|诸葛|东方|皇甫|慕容|令狐|尉迟|长孙|宇文|公孙|夏侯|端木|独孤|司徒|西门|南宫";
/** Ordinary words that start with a surname character (first two characters). */
const SURNAME_WORDS = new Set((
  "陈述 陈列 黄色 黄金 周一 周二 周三 周四 周五 周六 周日 周天 周末 周报 周会 周期 周边 周围 周年 周知 周转 周全 周到 周内 周例 周二 " +
  "徐徐 马上 马虎 胡乱 何时 何地 何必 何况 高优 高峰 高速 高级 高层 高于 高度 高效 高可 高危 高并 高频 高亮 高端 高清 高温 高考 高中 " +
  "林业 罗列 郑重 谢谢 宋体 许可 许多 韩文 韩语 曾经 于是 于此 余额 余下 余量 杜绝 叶子 程序 程度 程式 任务 任何 任意 任选 钟点 陆续 " +
  "范围 范例 范本 金额 金融 夏天 夏季 付款 付费 付出 方案 方式 方法 方向 方面 方便 方针 白名单 白天 白板 段落 黎明 顾客 毛利 万一 万能 " +
  "钱包 严格 严禁 严重 严肃 向上 向下 向前 向后 江湖 熊猫 贺卡 莫名 石头 龙头 雷达 田野 丁点 汤圆 孔子 史上 武器 戴上 苏醒 " +
  "高可用 白名单 张贴 黄灯"
).split(/\s+/u).filter(Boolean));
const HAN_NAME = new RegExp(`(?:^|[，,。；;:：!！?？\\s])((?:${COMPOUND_SURNAMES})[\\p{Script=Han}]{1,2}|[${SURNAMES}][\\p{Script=Han}]{1,2}|[小老阿][${SURNAMES}])`, "gu");
const PRONOUN_START = /(?:^|[，,。；;:：!！?？\s])(?:他|她|TA(?![A-Za-z])|ta(?![A-Za-z])|某人|有人|某位|那位|这位|同事|同学|那个人|这个人)(?!们)/u;
const ENGLISH_PERSON_START = /^(?:I|I'm|my|me|he|she|his|her|him)\b/iu;
const MENTION = /@[^\s，,。：:]{1,32}/u;
const POSSESSIVE = /\b([A-Za-z][\w.-]{0,31})['’]s\b/u;
const LATIN_HANDLE_THEN_HAN = /(?:^|[，,。；;:：\s])([A-Za-z][A-Za-z0-9_.-]{1,31})\s*(?:的\s*)?\p{Script=Han}/u;
const ENGLISH_NAME_VERB = /^([A-Za-z][A-Za-z0-9_.-]{1,31})\s+(?:is|was|has|had|got|gets|lives|lived|moved|will|would|just|recently|quit|left|likes|loves|hates|prefers|wants|needs|works|worked|does|did|doesn't|isn't|wasn't|can't|cannot|won't|and)\b/iu;
/** Latin words that name the group, a tool or a time, not a person. */
const LATIN_NON_PERSON = new Set((
  "we our us everyone everybody nobody team teams group project projects company customer customers client clients all each every the this that " +
  "today tomorrow yesterday tonight monday tuesday wednesday thursday friday saturday sunday weekend week month release releases deploy deploys " +
  "deployment build builds ci cd pr prs mr mrs qa api apis sdk app web ios android server servers prod production staging dev test tests main master " +
  "git github gitlab jira wiki docs doc readme code review reviews sprint standup standups oncall bug bugs k8s docker it product version service " +
  "hotfix demo branch pipeline jenkins tag commit merge log logs config node bun npm python java go rust sql db database redis mysql postgres " +
  "nginx cdn dns vpn wifi slack wechat zoom meeting meetings okr kpi ppt excel pdf html css js ts backend frontend ui ux beta alpha rc"
).split(/\s+/u));

function latinPerson(word: string): boolean {
  const lower = word.toLowerCase();
  if (LATIN_NON_PERSON.has(lower) || LATIN_NON_PERSON.has(lower.replace(/s$/u, ""))) return false;
  // Acronyms and versioned tool names (CI, API, v2, k8s) are not handles of people.
  if (/^[A-Z0-9]{2,}$/u.test(word) || /^v\d/iu.test(word)) return false;
  return true;
}

function personLikeSubject(text: string): boolean {
  for (const match of text.matchAll(HAN_NAME)) {
    const token = match[1]!;
    if (GROUP_SUBJECT.test(token)) continue;
    if (SURNAME_WORDS.has(token.slice(0, 2)) || SURNAME_WORDS.has(token.slice(0, 3))) continue;
    return true;
  }
  if (PRONOUN_START.test(text) || ENGLISH_PERSON_START.test(text) || MENTION.test(text)) return true;
  const possessive = POSSESSIVE.exec(text);
  if (possessive !== null && latinPerson(possessive[1]!)) return true;
  const handle = LATIN_HANDLE_THEN_HAN.exec(text);
  if (handle !== null && latinPerson(handle[1]!)) return true;
  const english = ENGLISH_NAME_VERB.exec(text);
  return english !== null && latinPerson(english[1]!);
}

/**
 * Owner decision, Option A (Codex re-review of `1b63051`, X1): a steward's
 * `记住：` becomes active/profile only when the text is positively recognized
 * as being about the group. A person no longer has to be recognized to be
 * held back; the group has to be recognized to go through. Recognized means
 * the subject (after request words, time words, frequency words and a leading
 * prohibition or obligation) is a group subject or a rule noun, and neither
 * `personLikeSubject` nor `SENSITIVE` hit (both are checked before). Anything
 * else is `uncertain` (pending, `确认沉淀 <短码>`).
 */
const RULE_PREFIX = /^(?:严禁|禁止|不准|不许|不得|请勿|切勿|必须|务必|一律|统一|默认|原则上|凡是|所有的?|任何|全部|每个|每次|每天|每晚|每早|每周[一二三四五六日天末]?|每个?月|每季度|工作日|节假日|周[一二三四五六日天末]|星期[一二三四五六日天]|今后|以后|从现在起|从今天起|即日起|今年|本季度)[，,\s]*/u;
const GROUP_START = /^(?:大家|我们|咱们|全员|全体|各位|所有人|每个人|本群|群里|群内|群|全组|本组|小组|组内|组会|团队|项目组?|部门|公司|客户|版本|系统|服务|产品)/u;
const RULE_NOUNS = [
  "发布(?!会)", "上线", "下线", "部署", "回滚", "封版", "冻结", "评审", "审批", "审核", "验收", "交付", "排期", "迭代", "里程碑", "复盘",
  "流程", "窗口", "值班", "值日", "轮值", "规范", "规则", "约定", "制度", "标准", "模板",
  "代码", "分支", "合并", "提交", "测试", "构建", "编译", "打包", "需求", "任务", "工单", "方案", "文档", "接口", "配置", "环境", "线上", "生产",
  "数据库", "服务器", "监控", "告警", "报警", "黄灯", "红灯", "故障", "事故", "缺陷", "问题", "高优", "优先级", "紧急",
  "周报", "日报", "月报", "周会", "例会", "站会", "晨会", "会议", "公告", "通知", "张贴", "报销", "考勤", "打卡", "门禁", "会议室",
];
const RULE_NOUN_START = new RegExp(`^(?:${RULE_NOUNS.join("|")})`, "u");
/**
 * A group subject alone is not enough ("我们组晓明要搬家" starts with 我们):
 * the sentence must also name a rule noun or an obligation.
 */
const RULE_CONTENT = new RegExp(`(?:${RULE_NOUNS.join("|")}|禁止|严禁|必须|务必|不要|不许|不得|不准|统一|规定|默认|要求|只能|至少|最多|不超过|一律)`, "u");
const ENGLISH_RULE_CONTENT = /(?<![A-Za-z])(?:deploy\w*|releases?|merg\w*|reviews?|tests?|ci|prs?|builds?|standups?|meetings?|on-?call|branch\w*|tickets?|docs|wiki|must|never|always|only|at least|no later than)(?![A-Za-z])/iu;
const ENGLISH_PREFIX = /^(?:always|never|please|do not|don't|must|from now on|every (?:day|week|morning|monday|tuesday|wednesday|thursday|friday)|on (?:mondays|tuesdays|wednesdays|thursdays|fridays)|before|after)\b[\s,]*/iu;
const ENGLISH_GROUP_START = /^(?:we|our|everyone|everybody|all (?:changes|members)|the team|team|teams|the group|project)\b/iu;
const ENGLISH_RULE_START = /^(?:all (?:prs?|releases|tests)|releases?|release window|deploy(?:s|ments?)?|builds?|ci|cd|prs?|mrs?|merges?|code(?: review)?|reviews?|tests?|branch(?:es)?|main|master|hotfix(?:es)?|incidents?|on-?call|standups?|sprints?|tickets?|docs|wiki|staging|prod(?:uction)?|pipelines?|meetings?)\b/iu;

function recognizedGroupRule(text: string): boolean {
  // Every further clause must carry rule content too: "我们组周四发布，晓明要搬家"
  // is not a group rule with an aside, it is two statements.
  const [first, ...rest] = text.split(/[，,。；;！!？?\n]+/u).map(clause => clause.trim()).filter(Boolean);
  if (first === undefined) return false;
  if (!rest.every(clause => RULE_CONTENT.test(clause) || ENGLISH_RULE_CONTENT.test(clause))) return false;
  let current = first;
  for (let guard = 0; guard < 4; guard++) {
    const next = current.replace(RULE_PREFIX, "").replace(ENGLISH_PREFIX, "");
    if (next === current) break;
    current = next;
  }
  if (RULE_NOUN_START.test(current) || ENGLISH_RULE_START.test(current)) return true;
  if (GROUP_START.test(current)) return RULE_CONTENT.test(current);
  return ENGLISH_GROUP_START.test(current) && ENGLISH_RULE_CONTENT.test(current);
}

function stripLeadingFiller(text: string): string {
  let current = text;
  for (let guard = 0; guard < 8; guard++) {
    const next = current.replace(LEADING_FILLER, "");
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * Host rule for `记住：`. Group installations never keep personal facts:
 * reply language maps to the member setting, content about one person is
 * refused, and content the rule cannot place is held for a steward
 * (plan M3: "判断不了时，按 group 候选处理，进入 pending，由管理人确认").
 * A personal attribute whose subject is not clearly the group is never
 * `group` (never active/profile directly): it is personal when a person is
 * named, otherwise uncertain. Any other statement whose subject is a person
 * (a name, a pronoun, an @mention, a handle) is at least uncertain, whatever
 * the predicate. And only text positively recognized as a group rule is
 * `group` at all (owner Option A); everything else is uncertain, so a person
 * the rules above do not recognize still waits for a steward. A direct
 * installation has one human, so its
 * entries belong to the conversation itself (plan "附加规则").
 */
export function classifyRemember(body: string, installationKind: InstallationKind, governance: MemoryGovernance = "group"): RememberClass {
  const raw = body.normalize("NFKC").trim();
  if (ENGLISH_REPLY.test(raw)) return { kind: "member_setting", key: "reply_language", value: "en" };
  if (CHINESE_REPLY.test(raw)) return { kind: "member_setting", key: "reply_language", value: "zh" };
  // Personal governance: the owner may store facts about themselves, so the
  // personal and person branches do not apply (reply language above still does).
  if (installationKind === "direct" || governance === "personal") return { kind: "group" };
  const text = stripLeadingFiller(raw).replace(TIME_WORDS, "");
  if (FIRST_PERSON.test(text)) return { kind: "personal" };
  if (PRONOUN_SUBJECT.test(text)) return { kind: "personal" };
  const personal = NAME_SUBJECT(PERSONAL_ATTRIBUTE).exec(text);
  if (personal !== null && !GROUP_SUBJECT.test(personal[1]!)) return { kind: "personal" };
  const preference = NAME_SUBJECT(PREFERENCE).exec(text);
  // "张三偏好…" and "项目组偏好…" read alike: a steward decides.
  if (preference !== null && !GROUP_SUBJECT.test(preference[1]!)) return { kind: "uncertain", reason: "person" };
  if (SENSITIVE.test(text)) return { kind: "uncertain", reason: "person" };
  // A personal attribute whose subject is not clearly the group: never directly group.
  if (ATTRIBUTE_ANYWHERE.test(text)) {
    const subject = personal ?? NAME_ANYWHERE(PERSONAL_ATTRIBUTE).exec(text);
    if (subject === null || !GROUP_SUBJECT.test(subject[1]!)) return { kind: "uncertain", reason: "person" };
  }
  // A statement about one person, whatever the predicate (Codex re-review X1).
  if (personLikeSubject(text)) return { kind: "uncertain", reason: "person" };
  // Option A: only a positively recognized group rule goes through directly.
  return recognizedGroupRule(text) ? { kind: "group" } : { kind: "uncertain", reason: "unrecognized" };
}

// ---- source shape (applies to every entry, not only Dream) ----

export interface SourceShape {
  direction: string;
  message_type: string;
}

/** Announcements and assistant replies never support a decision, convention or preference. */
export function unsupportedByBotOnlySources(kind: string, sources: readonly SourceShape[]): boolean {
  if (kind !== "decision" && kind !== "convention" && kind !== "preference") return false;
  return sources.length > 0 && sources.every(source => source.direction === "assistant" || source.message_type === "announcement");
}

// ---- Dream transcript handles and host validation ----

export interface DreamHandle {
  handle: string;
  message_id: string;
  actor_id: string;
  actor_kind: "human" | "bot" | "unknown";
  direction: "inbound" | "assistant";
  message_type: string;
  expires_at: number;
}

export interface DreamEntryClaim {
  title: string;
  content: string;
  kind?: string | undefined;
  scope?: string | undefined;
  source_handles?: readonly string[] | undefined;
  /** Personal Dream only (B1): atomic-fact claims, normalised by validation. Ignored for group stores. */
  fact_type?: string | undefined;
  subject?: string | undefined;
  valid_until?: number | string | null | undefined;
  confidence?: number | undefined;
}

export type DreamValidation =
  | { accepted: false; reason: "missing_handles" | "unknown_handle" | "expired_source" | "member_scope" | "preference" | "invalid_kind" | "unsupported_source" | "statement_too_long" }
  | { accepted: true; kind: MemoryKind; sourceMessageIds: string[]; source: "dream_fact" | "dream_convention" | "dream_single_member";
      /** Human actor of the single source (or the first human actor); null when none. */
      claimedBy: string | null; verified: "multi_source" | null;
      /** Some cited source is not a human inbound message (bot, assistant, announcement, unknown). */
      mixedSources: boolean;
      /** Personal stores only: the normalised atomic-fact fields to store with the entry. Absent for group output. */
      fact?: AtomicFactFields };

/**
 * Host validation of one Dream entry against the handles the host itself
 * assigned (m1..mN). Display names are never consulted: the checks use
 * actor_id and actor_kind only.
 */
export function validateDreamEntry(
  entry: DreamEntryClaim,
  handles: readonly DreamHandle[],
  context: { now: number; installationKind: InstallationKind; /** B1: the store is a personal memory store (atomic facts, kind derived from fact_type when absent). */ personal?: boolean },
): DreamValidation {
  const personal = context.personal === true;
  if (personal && entry.content.normalize("NFKC").replace(/\s+/gu, " ").trim().length > STATEMENT_LIMIT) return { accepted: false, reason: "statement_too_long" };
  const claimed = entry.source_handles ?? [];
  if (claimed.length === 0) return { accepted: false, reason: "missing_handles" };
  const byHandle = new Map(handles.map(handle => [handle.handle, handle]));
  const sources: DreamHandle[] = [];
  for (const raw of claimed) {
    const handle = byHandle.get(String(raw).trim());
    if (handle === undefined) return { accepted: false, reason: "unknown_handle" };
    if (handle.expires_at <= context.now) return { accepted: false, reason: "expired_source" };
    if (!sources.includes(handle)) sources.push(handle);
  }
  const fact = personal ? normalizeFactFields(entry) : undefined;
  const kindClaim = entry.kind?.trim() || (fact === undefined ? "solution" : KIND_OF_FACT_TYPE[fact.factType]);
  if (!(MEMORY_KINDS as readonly string[]).includes(kindClaim)) return { accepted: false, reason: "invalid_kind" };
  const kind = kindClaim as MemoryKind;
  if (context.installationKind === "group") {
    if (entry.scope !== undefined && entry.scope.trim() !== "" && entry.scope.trim() !== "group") {
      return { accepted: false, reason: "member_scope" };
    }
    if (kind === "preference") return { accepted: false, reason: "preference" };
  }
  if (unsupportedByBotOnlySources(kind, sources)) return { accepted: false, reason: "unsupported_source" };
  const sourceMessageIds = sources.map(source => source.message_id);
  const inbound = sources.filter(source => source.direction === "inbound" && source.message_type !== "announcement");
  // Historical rows with unknown actor_kind cannot be shown not to be personal.
  const unknownPerson = inbound.some(source => source.actor_kind === "unknown");
  const humans = new Set(inbound.filter(source => source.actor_kind === "human").map(source => source.actor_id));
  const claimedBy = [...humans][0] ?? null;
  const mixedSources = sources.some(source => !(source.direction === "inbound" && source.message_type !== "announcement" && source.actor_kind === "human"));
  const verified = humans.size >= 2 ? "multi_source" as const : null;
  const extra = fact === undefined ? {} : { fact };
  if (kind === "convention") return { accepted: true, kind, sourceMessageIds, source: "dream_convention", claimedBy, verified, mixedSources, ...extra };
  const singleMember = unknownPerson || humans.size === 1;
  return { accepted: true, kind, sourceMessageIds, source: singleMember ? "dream_single_member" : "dream_fact", claimedBy, verified, mixedSources, ...extra };
}
