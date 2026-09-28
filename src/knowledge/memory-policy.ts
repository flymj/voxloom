import type { DynamicKnowledgeKind } from "../workspaces/workspace-store.ts";

/**
 * Group memory write policy (plan 2.10.2 M3): the "激活与用途矩阵", confirmation
 * authority, the `记住：` classifier and host-side validation of Dream output.
 *
 * `decideActivation` and `authorizeConfirm` take the source class, scope and
 * the actor's role; they never take `kind`. `kind` is for display and
 * retrieval. The only place a model's kind claim is read is Dream
 * validation below, where it can drop an entry or hold it for a steward
 * (a convention claim), never grant anything.
 */

export type MemoryRole = "operator" | "steward" | "member";
export type MemoryUse = "profile" | "retrieval";
export type InstallationKind = "group" | "direct";
export type MemoryKind = DynamicKnowledgeKind | "convention" | "preference";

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
  | { outcome: "reject"; reason: "scope_rejected" }
  | { outcome: "pending"; confirmers: "any_human" | "steward"; defaultUse: MemoryUse }
  | { outcome: "active"; tier: "observation" | "confirmed"; use: MemoryUse };

export function sourceClassOfOrigin(origin: string): SourceClass {
  if (origin === "explicit_remember") return "explicit_remember";
  if (origin === "agent_tool") return "agent_tool";
  if (origin === "operator") return "operator";
  if (origin === "dream") return "dream_fact";
  return "passive";
}

/** One cell of the activation matrix per (source class, proposer role). */
export function decideActivation(input: {
  source: SourceClass;
  scope: "group" | "member";
  /** Who proposed it; only explicit_remember and agent_tool depend on it. */
  proposerRole: MemoryRole | null;
  /** Operator writes: the use the operator chose. */
  operatorUse?: MemoryUse;
}): ActivationDecision {
  if (input.scope !== "group") return { outcome: "reject", reason: "scope_rejected" };
  switch (input.source) {
    case "passive":
      return { outcome: "pending", confirmers: "any_human", defaultUse: "retrieval" };
    case "explicit_remember":
    case "agent_tool":
      return input.proposerRole === "operator" || input.proposerRole === "steward"
        ? { outcome: "active", tier: "confirmed", use: "profile" }
        : { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "dream_fact":
      return { outcome: "active", tier: "observation", use: "retrieval" };
    case "dream_convention":
      return { outcome: "pending", confirmers: "steward", defaultUse: "profile" };
    case "dream_single_member":
      return { outcome: "pending", confirmers: "steward", defaultUse: "retrieval" };
    case "operator":
      return { outcome: "active", tier: "confirmed", use: input.operatorUse ?? "retrieval" };
  }
}

/** What a stored row is, for confirmation or promotion. */
export type ConfirmTarget = SourceClass | "legacy_auto";

export function storedSourceClass(row: { origin: string; kind: string; tier: string | null; status: string }): ConfirmTarget {
  if (row.tier === "legacy_auto") return "legacy_auto";
  if (row.origin === "dream") {
    if (row.status === "active" && row.tier === "observation") return "dream_fact";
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
  | { kind: "uncertain" }
  | { kind: "group" };

const ENGLISH_REPLY = /^(?:我|请)?.{0,6}(?:用|要|希望)?(?:英文|英语)(?:回复|回答|交流)/u;
const CHINESE_REPLY = /^(?:我|请)?.{0,6}(?:用|要|希望)?(?:中文|汉语)(?:回复|回答|交流)/u;
/** About the speaker. */
const FIRST_PERSON = /^(?:我|我的|本人|俺|咱)(?!们)/u;
const PREFERENCE = "(?:喜欢|偏好|习惯|讨厌|不喜欢|不爱)";
const PERSONAL_ATTRIBUTE = "(?:生日|年龄|住在|家住|在看病|看病|生病|住院|怀孕|请假|过敏|爱吃|不吃|身体)";
/** A pronoun, an @mention or a colleague reference as the subject. */
const PRONOUN_SUBJECT = new RegExp(`(?:^|[，,。；;\\s])(?:他|她|TA|ta|某人|有人|某位|那位|这位|同事|同学|@[^\\s，,。]{1,32}?)\\s*(?:的)?\\s*(?:${PREFERENCE}|${PERSONAL_ATTRIBUTE})`, "u");
/** A short name as the subject: 2–3 Han characters or a Latin handle. */
const NAME_SUBJECT = (attribute: string) =>
  new RegExp(`(?:^|[，,。；;\\s])([\\p{Script=Han}]{2,3}|[A-Za-z][A-Za-z0-9_.-]{1,31})\\s*(?:的)?\\s*${attribute}`, "u");
/** Subjects that name the group, not a person. */
const GROUP_SUBJECT = /(?:组|队|群|部|司|项目|大家|我们|全员|所有人|本群|团队|客户)/u;
const SENSITIVE = /(?:看病|生病|病情|住院|手术|怀孕|体检|身体状况|工资|薪资|薪水|收入|离婚|婚姻|家庭住址|住址|手机号|电话号码|身份证|宗教|信仰|性取向|隐私|私事)/u;

/**
 * Host rule for `记住：`. Group installations never keep personal facts:
 * reply language maps to the member setting, content about one person is
 * refused, and content the rule cannot place is held for a steward
 * (plan M3: "判断不了时，按 group 候选处理，进入 pending，由管理人确认").
 * A direct installation has one human, so its entries belong to the
 * conversation itself (plan "附加规则").
 */
export function classifyRemember(body: string, installationKind: InstallationKind): RememberClass {
  const text = body.normalize("NFKC").trim();
  if (ENGLISH_REPLY.test(text)) return { kind: "member_setting", key: "reply_language", value: "en" };
  if (CHINESE_REPLY.test(text)) return { kind: "member_setting", key: "reply_language", value: "zh" };
  if (installationKind === "direct") return { kind: "group" };
  if (FIRST_PERSON.test(text)) return { kind: "personal" };
  if (PRONOUN_SUBJECT.test(text)) return { kind: "personal" };
  const personal = NAME_SUBJECT(PERSONAL_ATTRIBUTE).exec(text);
  if (personal !== null && !GROUP_SUBJECT.test(personal[1]!)) return { kind: "personal" };
  const preference = NAME_SUBJECT(PREFERENCE).exec(text);
  // "张三偏好…" and "项目组偏好…" read alike: a steward decides.
  if (preference !== null && !GROUP_SUBJECT.test(preference[1]!)) return { kind: "uncertain" };
  if (SENSITIVE.test(text)) return { kind: "uncertain" };
  return { kind: "group" };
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
}

export type DreamValidation =
  | { accepted: false; reason: "missing_handles" | "unknown_handle" | "expired_source" | "member_scope" | "preference" | "invalid_kind" | "unsupported_source" }
  | { accepted: true; kind: MemoryKind; sourceMessageIds: string[]; source: "dream_fact" | "dream_convention" | "dream_single_member" };

/**
 * Host validation of one Dream entry against the handles the host itself
 * assigned (m1..mN). Display names are never consulted: the checks use
 * actor_id and actor_kind only.
 */
export function validateDreamEntry(
  entry: DreamEntryClaim,
  handles: readonly DreamHandle[],
  context: { now: number; installationKind: InstallationKind },
): DreamValidation {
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
  const kindClaim = entry.kind?.trim() || "solution";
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
  if (kind === "convention") return { accepted: true, kind, sourceMessageIds, source: "dream_convention" };
  const inbound = sources.filter(source => source.direction === "inbound" && source.message_type !== "announcement");
  // Historical rows with unknown actor_kind cannot be shown not to be personal.
  const unknownPerson = inbound.some(source => source.actor_kind === "unknown");
  const humans = new Set(inbound.filter(source => source.actor_kind === "human").map(source => source.actor_id));
  const singleMember = unknownPerson || humans.size === 1;
  return { accepted: true, kind, sourceMessageIds, source: singleMember ? "dream_single_member" : "dream_fact" };
}
