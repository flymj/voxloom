import type {
  DynamicKnowledgeKind,
  WorkspaceStore,
} from "../workspaces/workspace-store.ts";
import {
  MemoryLifecycleError,
  type CreateMemoryResult,
  type FactType,
  type MemoryActor,
  type MemoryEntry,
  secretRules,
  statementDigest,
} from "./memory-lifecycle.ts";
import type { AtomicFactFields } from "./atomic-fact.ts";
import { renewIfKnown } from "./fact-extractor.ts";
import {
  classifyAutoSediment,
  decideActivation,
  type ProposalProvenance,
  type InstallationKind,
  type MemoryGovernance,
  type MemoryKind,
  type MemoryRole,
  type MemoryUse,
} from "./memory-policy.ts";

const AUTO_TURN_THRESHOLD = 5;
/** Plan "正文长度上限": the answer part of Q&A candidates. */
export const QA_ANSWER_LIMIT = 4_000;

export interface DynamicProposalInput {
  sourceRuntimeRunId: string;
  question: string;
  answer: string;
  kind?: DynamicKnowledgeKind;
  sourceMessageIds?: readonly string[];
  createdAt: number;
  /**
   * L7: the immutable source epoch of the answer (lineage, message or task
   * epoch). Null means undeterminable and the write is refused.
   */
  sourceForgetEpoch: number | null;
  /** The human question; it must not be excluded by a forget. */
  questionMessageId?: string;
  proposerActorId?: string | null;
  createdByAgentId?: string | null;
  /** P1-1: the fallback transcript chunk of a personal run is stored as an `episode`. */
  factType?: FactType;
}

export interface ExtractedDynamicProposalInput {
  sourceRuntimeRunId: string;
  kind: DynamicKnowledgeKind;
  title: string;
  content: string;
  sourceMessageIds: readonly string[];
  createdAt: number;
  sourceForgetEpoch: number | null;
  origin?: "observer" | "observer_fallback";
  contentForm?: "summary" | "transcript";
}

export interface DynamicControlResult {
  handled: boolean;
  message: string;
  candidate: MemoryEntry | null;
  /** C5: entries the reply quotes, stored as memory_refs of the host message. */
  memoryRefs: string[];
}

function bounded(value: string, label: string, maximum: number): string {
  const normalized = value.normalize("NFKC").trim();
  if (normalized === "" || normalized.length > maximum) {
    throw new Error(`${label} is invalid`);
  }
  return normalized;
}

function lastMatching<T>(
  values: readonly T[],
  predicate: (value: T) => boolean,
): { value: T; index: number } | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]!;
    if (predicate(value)) return { value, index };
  }
  return null;
}

function created(result: CreateMemoryResult): MemoryEntry | null {
  return result.outcome === "created" || result.outcome === "existing" ? result.entry : null;
}

const OPERATOR: MemoryActor = { actorId: null, role: "operator", via: "console" };

const USE_NOTE: Record<MemoryUse, string> = {
  profile: "（已放入群档案）",
  retrieval: "（只在检索时使用，不进群档案）",
};

const CONFIRM_ERRORS: Partial<Record<MemoryLifecycleError["code"], string>> = {
  expired: "该条目已过期，不能再确认。",
  transcript_requires_edit: "这条内容还是对话摘录，需要先由操作者整理后才能确认。",
  needs_steward: "这条内容需要由管理人或操作者确认。",
  needs_operator: "这条内容需要由管理人或操作者确认。",
  profile_requires_steward: "只有管理人或操作者能把内容放进群档案。",
  retrieval_only: "这条内容只来自一位成员，只能用于检索，不能放进群档案。",
  forbidden: "你没有权限处理这条记忆。",
  tombstoned: "这段内容之前已被撤下或拒绝，不能直接确认。",
  revision_conflict: "该条目已处理或不存在",
  secret_detected: "内容像是密钥或令牌，未保存。",
};

/**
 * Group-facing and automatic memory writes. Every method routes through the
 * workspace's MemoryLifecycleService (plan M2-b); none writes SQL itself.
 */
export class DynamicKnowledgeService {
  constructor(private readonly store: WorkspaceStore) {}

  observeCompletedTurn(input: DynamicProposalInput): MemoryEntry | null {
    const completedTurns = this.store.completedAssistantCount();
    if (
      input.kind === undefined &&
      (completedTurns === 0 || completedTurns % AUTO_TURN_THRESHOLD !== 0)
    ) {
      return null;
    }
    return this.proposeAutomatic(input);
  }

  /** `沉淀一下`: human-initiated (explicit_distill) but gated by the answer's epoch. */
  proposeResult(input: DynamicProposalInput, options: { restore?: boolean } = {}): CreateMemoryResult {
    return this.store.memory().create({ ...this.#proposal(input, "explicit_distill"), ...(options.restore ? { restore: true } : {}) });
  }

  propose(input: DynamicProposalInput): MemoryEntry {
    const result = this.proposeResult(input);
    const entry = created(result);
    if (entry === null) throw new Error(`dynamic proposal ${result.outcome}`);
    return entry;
  }

  proposeAutomatic(input: DynamicProposalInput, origin: "qa_accumulator" | "feedback" = "qa_accumulator"): MemoryEntry | null {
    return created(this.store.memory().create(this.#proposal(input, origin)));
  }

  proposeAutomaticResult(input: DynamicProposalInput, origin: "qa_accumulator" | "feedback"): CreateMemoryResult {
    return this.store.memory().create(this.#proposal(input, origin));
  }

  #proposal(input: DynamicProposalInput, origin: string) {
    const question = bounded(input.question, "dynamic question", 64_000);
    const answer = bounded(input.answer, "dynamic answer", 64_000).slice(0, QA_ANSWER_LIMIT);
    const kind = input.kind ?? "solution";
    const labels: Record<DynamicKnowledgeKind, string> = {
      solution: "问题",
      decision: "决定",
      suggestion: "建议",
      issue: "问题线索",
    };
    const sourceMessageIds = input.sourceMessageIds ?? [];
    const content = `${labels[kind]}：${question}\n\n处理结果：${answer}`;
    return {
      origin,
      sourceRuntimeRunId: bounded(input.sourceRuntimeRunId, "source Runtime run", 512),
      kind,
      sourceMessageIds,
      // `沉淀一下` is already a member-driven confirmation flow: it stays pending.
      ...this.#automaticActivation(origin === "explicit_distill" ? "none" : sourceMessageIds, kind, `${question.slice(0, 120)}\n${content}`),
      title: question.slice(0, 120),
      content,
      proposerActorId: input.proposerActorId ?? null,
      createdByAgentId: input.createdByAgentId ?? null,
      ...(input.factType === undefined ? {} : { factType: input.factType }),
      learning: {
        sourceForgetEpoch: input.sourceForgetEpoch,
        requiredSourceMessageIds: input.questionMessageId === undefined ? [] : [input.questionMessageId],
      },
      createdAt: input.createdAt,
    };
  }

  /** Test and seeding helper: a pending observer-style proposal. */
  proposeExtracted(input: ExtractedDynamicProposalInput): MemoryEntry {
    // Seeding helper: always a pending proposal, whatever the provenance.
    const { activate: _activate, autoSediment: _gate, ...pending } = this.#extracted(input);
    const result = this.store.memory().create(pending);
    const entry = created(result);
    if (entry === null) throw new Error(`dynamic proposal ${result.outcome}`);
    return entry;
  }

  observeExtracted(input: ExtractedDynamicProposalInput): MemoryEntry | null {
    return created(this.observeExtractedResult(input));
  }

  observeExtractedResult(input: ExtractedDynamicProposalInput): CreateMemoryResult {
    return this.store.memory().create(this.#extracted(input));
  }

  /**
   * Passive proposals with human inbound provenance and an ordinary kind become
   * expiring observations; everything else keeps the pending cell. Provenance
   * is read from the stored messages, never from the model's claim.
   */
  #governance(): MemoryGovernance {
    return this.store.memoryScopeKind();
  }

  #automaticActivation(sources: readonly string[] | "none", kind: string, body: string): { activate?: { tier: "observation"; use: MemoryUse }; autoSediment?: string } {
    const governance = this.#governance();
    const installationKind: InstallationKind = governance === "personal" ? "direct" : "group";
    const provenance: ProposalProvenance = sources !== "none" && this.store.memory().hasHumanInboundSource(sources) ? "human_sources" : "none";
    const decision = decideActivation({ source: "passive", scope: "group", proposerRole: null, provenance, kind, body, installationKind, governance });
    const gate = provenance === "human_sources" ? { autoSediment: classifyAutoSediment(body, { installationKind, governance }).reason } : {};
    return decision.outcome === "active" && decision.tier === "observation" ? { activate: { tier: "observation", use: decision.use }, ...gate } : gate;
  }

  /** Fallback when the caller has no validation verdict: assistant replies and announcements are never human. */
  #hasNonHumanSource(ids: readonly string[]): boolean {
    const wanted = new Set(ids);
    return this.store.listConversationMessages().some(row => wanted.has(row.messageId) && (row.direction !== "inbound" || row.messageType === "announcement"));
  }

  #extracted(input: ExtractedDynamicProposalInput) {
    return {
      // A raw transcript fallback needs an operator edit first: never automatic.
      ...this.#automaticActivation((input.contentForm ?? (input.origin === "observer_fallback" ? "transcript" : "summary")) === "transcript" ? "none" : input.sourceMessageIds, input.kind, `${input.title}\n${input.content}`),
      origin: input.origin ?? "observer",
      sourceRuntimeRunId: bounded(input.sourceRuntimeRunId, "source Runtime run", 512),
      kind: input.kind,
      sourceMessageIds: input.sourceMessageIds,
      title: bounded(input.title, "dynamic title", 120),
      content: bounded(input.content, "dynamic content", 64_000),
      contentForm: input.contentForm ?? (input.origin === "observer_fallback" ? "transcript" as const : "summary" as const),
      learning: { sourceForgetEpoch: input.sourceForgetEpoch },
      createdAt: input.createdAt,
    };
  }

  /**
   * Dream output after host validation (M3): a fact of an ordinary kind becomes an expiring observation (S3b-1: provenance in claimed_by/verified); a fact with sources from more
   * than one member becomes an expiring observation; a convention claim or
   * a fact from a single member waits for a steward. Sources are the
   * entry's own host handles, so the expiry is the earliest of those.
   */
  ingestDistilled(input: {
    sourceRuntimeRunId: string;
    title: string;
    content: string;
    createdAt: number;
    sourceForgetEpoch: number | null;
    sourceMessageIds: readonly string[];
    kind: MemoryKind;
    source: "dream_fact" | "dream_convention" | "dream_single_member";
    installationKind: InstallationKind;
    /** Validation's verdict: some cited source is not a human inbound message. Derived here when absent. */
    mixedSources?: boolean;
    /**
     * B1 (personal stores only; ignored for group governance): validated atomic-fact fields. The entry is then written like an
     * extracted fact: fact_type/subject/valid_until/confidence stored, an entry whose statement digest already exists renews
     * that row instead of adding a duplicate.
     */
    fact?: AtomicFactFields;
  }): MemoryEntry | null {
    const body = `${input.title}\n${input.content}`;
    const mixedSources = input.mixedSources ?? this.#hasNonHumanSource(input.sourceMessageIds);
    const governance = this.#governance();
    const installationKind: InstallationKind = governance === "personal" ? "direct" : input.installationKind;
    const fact = governance === "personal" ? input.fact : undefined;
    // A personal preference is a fact about the owner, not a group rule: it passes the same content gate as an extracted one.
    const decision = decideActivation({ source: input.source, scope: "group", proposerRole: null, kind: fact !== undefined && input.kind === "preference" ? "solution" : input.kind, body, installationKind, governance, mixedSources });
    const content = input.source === "dream_convention" ? undefined : classifyAutoSediment(body, { installationKind, governance }).reason;
    // Reason recorded for the audit: content gate first, then source attribution.
    const gate = content === undefined ? {} : { autoSediment: content === "ok" && mixedSources ? "mixed_sources" : content };
    if (decision.outcome === "reject") return null;
    const memory = this.store.memory();
    let atomic = {};
    if (fact !== undefined) {
      const statement = input.content.normalize("NFKC").replace(/\s+/gu, " ").trim();
      // Same last line as the extractor path (the lifecycle scans again).
      if (secretRules(input.title, statement).length > 0) return null;
      const existing = renewIfKnown(memory, statement, input.createdAt);
      if (existing !== null) return existing;
      const digest = statementDigest(statement);
      atomic = { factType: fact.factType, subject: fact.subject ?? null, validUntil: fact.validUntil ?? null, confidence: fact.confidence, statementDigest: digest };
    }
    const result = memory.create({
      origin: "dream",
      sourceRuntimeRunId: bounded(input.sourceRuntimeRunId, "source Runtime run", 512),
      kind: input.kind,
      installationKind,
      title: bounded(input.title, "dynamic title", 120),
      content: bounded(fact === undefined ? input.content : input.content.replace(/\s+/gu, " "), "dynamic content", 64_000),
      sourceMessageIds: input.sourceMessageIds,
      learning: { sourceForgetEpoch: input.sourceForgetEpoch },
      ...atomic,
      ...gate,
      ...(decision.outcome === "active" ? { activate: { tier: decision.tier, use: decision.use } } : {}),
      createdAt: input.createdAt,
    });
    return created(result);
  }

  edit(
    candidateId: string,
    expectedRevision: number,
    title: string,
    content: string,
    updatedAt: number,
    actor: MemoryActor = OPERATOR,
  ): MemoryEntry {
    return this.store.memory().editPending(
      candidateId,
      expectedRevision,
      bounded(title, "dynamic title", 120),
      bounded(content, "dynamic content", 64_000),
      actor,
      updatedAt,
    );
  }

  confirm(
    candidateId: string,
    expectedRevision: number,
    activatedAt: number,
    actor: MemoryActor = OPERATOR,
    requestedUse?: MemoryUse,
  ): MemoryEntry {
    return this.store.memory().confirm(candidateId, expectedRevision, actor, activatedAt, requestedUse);
  }

  reject(
    candidateId: string,
    expectedRevision: number,
    updatedAt: number,
    actor: MemoryActor = OPERATOR,
  ): MemoryEntry {
    return this.store.memory().reject(candidateId, expectedRevision, actor, updatedAt);
  }

  /**
   * `role` is the sender's memory role (M3): a registered steward, the one
   * human of a direct chat, or an ordinary member. Operators act from the
   * CLI or console, never from a group message.
   */
  handleControl(text: string, now: number, actorId: string | null = null, role: Exclude<MemoryRole, "operator"> = "member",
    stewards?: ReadonlySet<string>): DynamicControlResult {
    const command = text.normalize("NFKC").trim().replace(/[。！!]+$/u, "");
    const member: MemoryActor = { actorId, role, via: "group", ...(stewards === undefined ? {} : { stewards }) };
    const memory = this.store.memory();
    if (/^(请)?沉淀(一下|刚才)?$/u.test(command)) {
      const messages = this.store.listConversationMessages();
      const assistantMatch = lastMatching(
        messages,
        (message) => message.direction === "assistant" && message.messageType === "text",
      );
      const inboundMatch = lastMatching(
        messages.slice(0, assistantMatch?.index ?? 0),
        (message) => message.direction === "inbound",
      );
      const assistant = assistantMatch?.value;
      const inbound = inboundMatch?.value;
      if (inbound === undefined || assistant?.runtimeRunId == null) {
        return {
          handled: true,
          message: "我还没有找到一段完整的问答可以整理。等问题处理完后再告诉我“沉淀一下”就好。",
          candidate: null,
          memoryRefs: [],
        };
      }
      const result = this.proposeResult({
        sourceRuntimeRunId: assistant.runtimeRunId,
        question: inbound.text,
        answer: assistant.text,
        sourceMessageIds: [inbound.messageId, assistant.messageId],
        questionMessageId: inbound.messageId,
        sourceForgetEpoch: memory.messageSourceEpoch(assistant.messageId) ?? null,
        proposerActorId: actorId,
        createdAt: now,
      });
      if (result.outcome === "needs_restore") {
        return {
          handled: true,
          candidate: null,
          memoryRefs: [result.tombstonedCandidateId],
          message: `这段内容之前被拒绝或撤下过。如果确实要恢复，请回复「恢复记忆 ${result.shortCode ?? ""}」。`,
        };
      }
      if (result.outcome === "suppressed") {
        return {
          handled: true,
          candidate: null,
          memoryRefs: [],
          message: result.reason === "secret_detected" ? "内容像是密钥或令牌，未保存。" : "这段对话之后发生过记忆遗忘，或内容已不可用，我没有整理它。",
        };
      }
      const candidate = result.entry;
      return {
        handled: true,
        message: `我把刚才的处理整理成了“${candidate.title}”。如果内容合适，请回复「确认沉淀 ${candidate.shortCode}」；暂时不需要的话，回复「先不要沉淀 ${candidate.shortCode}」即可。`,
        candidate,
        memoryRefs: [candidate.candidateId],
      };
    }
    const control = /^(确认沉淀|可以沉淀|就这样沉淀|先不要沉淀|不要沉淀|取消沉淀)(?:\s+(.+))?$/u.exec(command);
    if (control !== null) {
      const reject = /^(先不要沉淀|不要沉淀|取消沉淀)$/u.test(control[1]!);
      // Optional trailing use choice (M3): 群档案 / 仅检索.
      const tail = control[2]?.trim().split(/\s+/u) ?? [];
      const useWord = tail.length > 0 && /^(?:群档案|档案|仅检索|检索)$/u.test(tail.at(-1)!) ? tail.pop()! : undefined;
      const requestedUse: MemoryUse | undefined = useWord === undefined ? undefined : useWord.includes("档案") ? "profile" : "retrieval";
      const code = tail.length === 0 ? undefined : tail.join(" ").toUpperCase();
      if (!reject && code !== undefined) {
        const target = memory.getByShortCode(code);
        if (target !== null && target.scope === "group" && target.status === "active" &&
            (target.tier === "observation" || target.tier === "legacy_auto")) {
          return this.#promote(target, member, requestedUse, now);
        }
      }
      // Expired pending rows are invisible (M2-d) until cleanup forgets them.
      const pending = memory.listVisible(now, ["pending"]);
      if (code === undefined && pending.length > 1) {
        return {
          handled: true,
          candidate: null,
          memoryRefs: pending.map(item => item.candidateId),
          message: `有多条待确认知识，请指定短码：\n${pending.map(item => `${item.shortCode}：${item.title}`).join("\n")}\n请回复「${reject ? "先不要沉淀" : "确认沉淀"} 短码」。`,
        };
      }
      const candidate = code === undefined ? pending[0] : pending.find(item => item.shortCode === code);
      if (candidate === undefined) {
        const expired = code === undefined ? null : memory.getByShortCode(code);
        if (expired !== null && expired.status === "pending" && expired.expiresAt !== null && expired.expiresAt <= now) {
          return { handled: true, candidate: null, memoryRefs: [], message: "该条目已过期，不能再确认。" };
        }
        return { handled: true, candidate: null, memoryRefs: [], message: code === undefined
          ? (reject ? "目前没有待处理的知识条目。" : "目前没有待确认的知识条目。")
          : "该条目已处理或不存在" };
      }
      try {
        const resolved = reject
          ? this.reject(candidate.candidateId, candidate.revision, now, member)
          : this.confirm(candidate.candidateId, candidate.revision, now, member, requestedUse);
        return {
          handled: true,
          candidate: resolved,
          memoryRefs: [resolved.candidateId],
          message: reject ? "好的，这条先不沉淀，原来的对话不会受影响。"
            : `好的，已经把“${resolved.title}”加入这个会话的知识中，后续问题会立即用到。${USE_NOTE[resolved.use]}`,
        };
      } catch (error) {
        if (!(error instanceof MemoryLifecycleError)) throw error;
        return { handled: true, candidate: null, memoryRefs: [candidate.candidateId], message: CONFIRM_ERRORS[error.code] ?? "该条目暂时不能处理。" };
      }
    }
    return { handled: false, message: "", candidate: null, memoryRefs: [] };
  }

  #promote(target: MemoryEntry, actor: MemoryActor, requestedUse: MemoryUse | undefined, now: number): DynamicControlResult {
    try {
      const promoted = this.store.memory().promote(target.candidateId, actor, requestedUse, now);
      return { handled: true, candidate: promoted, memoryRefs: [promoted.candidateId],
        message: `已确认“${promoted.title}”，它不再是未经确认的观察。${USE_NOTE[promoted.use]}` };
    } catch (error) {
      if (!(error instanceof MemoryLifecycleError)) throw error;
      return { handled: true, candidate: null, memoryRefs: [target.candidateId], message: CONFIRM_ERRORS[error.code] ?? "该条目暂时不能处理。" };
    }
  }
}
