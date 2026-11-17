/**
 * The delivery port of the Agent core (design 2026-11-15, decisions 1, 6, 7; invariants 3 and 4). Every form-factor adapter
 * presents progress, delivers a typed outcome and collects an answer against this one contract and these delivery states.
 * It is a consolidation: each adapter keeps its own durable mechanism underneath (channel-ledger outbox, registry outbound, the
 * task-card stream record, the schedule occurrence, the twin draft, the Agent API view) and only PROJECTS it here.
 *
 * Delivery states record what the channel can prove, nothing more (decision 7):
 *   queued      the host holds it and has not (provably) handed it over: waiting, in flight, deferred, held for a decision
 *   accepted    the channel's send call returned a success (receipt or no error). Never "delivered to the person" or "read"
 *   uncertain   a send may have happened and its result is lost (a crash or lease expiry mid-send, a send the provider never answered)
 *   failed      the host stopped trying and nothing reached the channel as far as it knows
 *   suppressed  the host decided on purpose to send nothing (silent outcome, repeat, merged into another message, cancelled hold)
 * `uncertain` is never reported as `accepted` and never collapsed into `failed`; `resentAfterUnknown` says that an earlier attempt
 * may have been seen as well, so the latest `accepted` can be a duplicate (a labelled duplicate beats a hole).
 *
 * The outcome rule table (decision 6) lives once, in {@link planDelivery}:
 *   silent                     delivers nothing and is recorded as `suppressed`
 *   failed | uncertain | needs_decision   immediate, bypass pacing
 *   notify, requested by a person or not proactive   immediate
 *   notify, proactive work     paced (the attention policy may defer, suppress or merge it)
 *
 * Adapter mapping tables are in each `*-delivery-adapter.ts` module comment and asserted against the real stores in
 * tests/delivery-adapters.test.ts. The answer funnel ({@link createAnswerCollector}) only routes to the existing reply, choice and
 * decision entry points and normalises their results; every token, revision and permission check stays where it was.
 */
import type { DeliveryAudience } from "./channel-ledger.ts";
import { isAttentionExempt } from "./attention-policy.ts";
import { PersonalControlError } from "./control-validation.ts";
import { decideOutcomeKind, type OutcomeFacts, type RunOutcomeKind } from "./run-outcome-kind.ts";

export type DeliveryState = "queued" | "accepted" | "uncertain" | "failed" | "suppressed";
export const DELIVERY_STATES: readonly DeliveryState[] = ["queued", "accepted", "uncertain", "failed", "suppressed"];

export type DeliveryIntentKind = "progress" | "outcome" | "decision_request" | "notice";
export type DeliveryUrgency = "immediate" | "pace";

export type AdapterId = "channel" | "group_reply" | "task_card" | "schedule" | "twin" | "agent_api";

/** Where one adapter delivers to: its own address key (intake id, inbox id, stream id, `scheduleId:scheduledFor`, draft task id, task id). */
export interface DeliveryRoute {
  adapter: AdapterId;
  ref: string;
  /** Adapter-specific address facts a record cannot derive by itself (the group reply needs its connection and conversation). */
  address?: Readonly<Record<string, string>>;
}

export type DeliveryBody = { text: string; cardJson?: string } | { cardRef: string };

export interface DeliveryIntent {
  kind: DeliveryIntentKind;
  /** Required for `outcome`; a `decision_request` is `needs_decision` by definition. */
  outcomeKind?: RunOutcomeKind;
  audience: DeliveryAudience;
  /** The same key delivered twice yields one send. */
  idempotencyKey: string;
  body: DeliveryBody;
  /** What the caller asks for; {@link planDelivery} decides what applies. */
  urgency: DeliveryUrgency;
  route: DeliveryRoute;
  /** Host fact: schedule occurrence, continuous-task cycle or twin observation nobody is waiting on. */
  proactive?: boolean;
  /** A person explicitly asked for this result. */
  requested?: boolean;
}

export interface DeliveryReceipt {
  state: DeliveryState;
  /** The channel's own receipt id, when it gave one. */
  providerReceipt?: string;
  /** Send attempts the mechanism has made; 0 where it does not count them. */
  attempts: number;
  /** An earlier send's result was lost and the item was offered again, so the channel may hold two copies. */
  resentAfterUnknown: boolean;
  at: number;
  /** A stable code: why suppressed (`silent`, `repeat`, `merged`, `cancelled`), or why failed or uncertain. */
  reason?: string;
}

/** Opaque to callers; the adapter and the key are enough to ask again after a restart. */
export interface DeliveryHandle { adapter: AdapterId; ref: string; key: string }

export type DeliveryPlan =
  | { action: "suppress"; reason: "silent" }
  | { action: "send"; urgency: "immediate"; pacing: "bypass"; reason: "failed" | "uncertain" | "needs_decision" | "requested" | "not_proactive" | "kind" }
  | { action: "send"; urgency: "pace"; pacing: "apply"; reason: "proactive_notify" };

/** The rule table of decisions 6 and 7, once. The caller's `urgency` can only ask for less than the table allows, never skip pacing. */
export function planDelivery(intent: Pick<DeliveryIntent, "kind" | "outcomeKind" | "proactive" | "requested">): DeliveryPlan {
  const kind: RunOutcomeKind | null = intent.kind === "decision_request" ? "needs_decision" : intent.kind === "outcome" ? intent.outcomeKind ?? "notify" : null;
  if (kind === "silent") return { action: "suppress", reason: "silent" };
  if (kind === "failed" || kind === "uncertain" || kind === "needs_decision") return { action: "send", urgency: "immediate", pacing: "bypass", reason: kind };
  if (kind === null) return { action: "send", urgency: "immediate", pacing: "bypass", reason: "kind" };
  // kind === "notify": only a proactive, unrequested one earns pacing.
  if (isAttentionExempt({ kind, proactive: intent.proactive === true, requested: intent.requested === true })) {
    return { action: "send", urgency: "immediate", pacing: "bypass", reason: intent.requested === true ? "requested" : "not_proactive" };
  }
  return { action: "send", urgency: "pace", pacing: "apply", reason: "proactive_notify" };
}

/**
 * The rule table applied to a finished run's facts, for the send edges that hold the facts rather than a typed intent (the schedule
 * pump, the loop cycle, the twin). The kind comes from {@link decideOutcomeKind}; what to do with it comes from {@link planDelivery}.
 * Null while the run is still going (nothing is decidable yet). An edge decides silence, bypass and pacing only through this.
 */
export function planResult(facts: OutcomeFacts & { proactive?: boolean; requested?: boolean }): DeliveryPlan | null {
  const kind = decideOutcomeKind(facts);
  return kind === null ? null : planDelivery({ kind: "outcome", outcomeKind: kind, ...(facts.proactive === undefined ? {} : { proactive: facts.proactive }), ...(facts.requested === undefined ? {} : { requested: facts.requested }) });
}

/** What a pacing hook may answer for a paced intent (the attention policy's decisions, reduced to what the port needs). */
export type PaceVerdict = { action: "deliver" } | { action: "defer_until"; until: number } | { action: "suppress"; reason: "repeat" | "merged" };

export interface PresentedProgress {
  route: DeliveryRoute;
  /** Transient: a later presentation replaces an earlier one; nothing here is an outcome. */
  text: string;
  version?: number;
}

export interface DeliveryAdapter {
  readonly id: AdapterId;
  /** Idempotent on `intent.idempotencyKey`. `notBefore` is a pacing deferral. Never throws for an unsupported intent: return null. */
  deliver(intent: DeliveryIntent, options?: { notBefore?: number }): DeliveryHandle | null;
  /** Records a decision to send nothing where the mechanism has a place for it; false when it has none (the port keeps the receipt). */
  recordSuppressed?(intent: DeliveryIntent, reason: string): DeliveryHandle | null;
  receipt(handle: DeliveryHandle): DeliveryReceipt | null;
  present?(progress: PresentedProgress): void;
  /** The state of the outcome delivery of one task, for {@link deliveryStatus}. Null when this adapter knows nothing of it. */
  outcomeOf?(taskId: string): DeliveryReceipt | null;
}

/** Answers are routed, never validated here. */
export type AnswerIntake =
  | { kind: "reply"; userId: string; taskId: string; text: string; /** Absent: the service reads the current revision (channel answers). */ expectedRevision?: number; source: AnswerSource }
  | { kind: "choice"; userId: string; taskId: string; token: string; choiceIndex: number; source: AnswerSource }
  | { kind: "decision"; userId: string; taskId: string; approvalId: string; expectedRevision: number; decision: "approve" | "reject"; ownerDoor?: boolean; source: AnswerSource };
export type AnswerSource = "card_click" | "channel_message" | "a2a" | "agent_api" | "workbench" | "connector" | "other";

/**
 * `accepted` carries the service's own view; `retry_later` means the task cannot take the answer yet (the executor link is not
 * connected, the task is not rehydrated) and the same answer may be offered again; `conflict` means the answer was refused for
 * good (stale token or revision, task not waiting, invalid input, not found). `error` is the original exception, so a path that
 * must surface it unchanged (the Agent API's error mapping) can rethrow it.
 */
export type CollectResult<V = unknown> =
  | { outcome: "accepted"; view: V }
  | { outcome: "retry_later"; reason: string; error: unknown }
  | { outcome: "conflict"; reason: string; error: unknown };

/** Error codes of the personal service that mean "refused for good". Everything else, including an unknown failure, is retry_later (ambiguous failures stay pending). */
const CONFLICT_CODES: ReadonlySet<string> = new Set(["CONFLICT", "NOT_FOUND", "INVALID_INPUT"]);

/** The one classification of a failed answer. The consumer's own table (CONFLICT, NOT_FOUND, INVALID_INPUT reject; the rest wait) is this table. */
export function classifyAnswerError(error: unknown): { outcome: "retry_later" | "conflict"; reason: string } {
  const code = error instanceof PersonalControlError ? error.code : undefined;
  if (code !== undefined && CONFLICT_CODES.has(code)) return { outcome: "conflict", reason: code };
  return { outcome: "retry_later", reason: code ?? "unavailable" };
}

/** A path wires only the answer kinds it takes; the others are refused as `conflict` (`unsupported_answer_kind`), never guessed. */
export interface AnswerPorts<V = unknown> {
  reply?(userId: string, taskId: string, expectedRevision: number | undefined, text: string): Promise<V>;
  choice?(userId: string, taskId: string, token: string, choiceIndex: number): Promise<V>;
  decide?(input: Extract<AnswerIntake, { kind: "decision" }>): Promise<V>;
}

export interface AnswerCollector<V = unknown> {
  collect(answer: AnswerIntake): Promise<CollectResult<V>>;
}

/** The single funnel for answers. It adds no check of its own: the entry points it calls keep every token, revision and permission rule. */
export function createAnswerCollector<V = unknown>(ports: AnswerPorts<V>): AnswerCollector<V> {
  return {
    async collect(answer) {
      const unsupported = (answer.kind === "reply" ? ports.reply : answer.kind === "choice" ? ports.choice : ports.decide) === undefined;
      if (unsupported) return { outcome: "conflict", reason: "unsupported_answer_kind", error: new Error("unsupported_answer_kind") };
      try {
        const view = answer.kind === "reply" ? await ports.reply!(answer.userId, answer.taskId, answer.expectedRevision, answer.text)
          : answer.kind === "choice" ? await ports.choice!(answer.userId, answer.taskId, answer.token, answer.choiceIndex)
          : await ports.decide!(answer);
        return { outcome: "accepted", view };
      } catch (error) {
        return { ...classifyAnswerError(error), error };
      }
    },
  };
}

/** Rethrows the original error of a refused answer, so a caller with its own error mapping behaves exactly as before. */
export function acceptedOrThrow<V>(result: CollectResult<V>): V {
  if (result.outcome === "accepted") return result.view;
  throw result.error;
}

export interface DeliveryPort extends AnswerCollector {
  present(progress: PresentedProgress): void;
  deliver(intent: DeliveryIntent): DeliveryHandle | null;
  receipt(handle: DeliveryHandle): DeliveryReceipt | null;
}

export interface DeliveryPortPorts {
  adapters: readonly DeliveryAdapter[];
  collector?: AnswerCollector;
  /** Asked only for a paced intent (proactive `notify`). Absent: delivered at once (the fence fails open, as the schedule pacing does). */
  pace?(intent: DeliveryIntent): PaceVerdict;
  /** A durable step trace for a suppression the adapter has no native place for. */
  trace?(step: { kind: "channel.delivery_suppressed"; route: DeliveryRoute; reason: string; idempotencyKey: string }): void;
  now?: () => number;
}

const keyOf = (handle: DeliveryHandle): string => `${handle.adapter}\u0000${handle.ref}\u0000${handle.key}`;

export function createDeliveryPort(ports: DeliveryPortPorts): DeliveryPort {
  const byId = new Map(ports.adapters.map(adapter => [adapter.id, adapter] as const));
  const now = ports.now ?? Date.now;
  /** Suppressions no adapter could record natively; bounded, process-local, and mirrored by the trace step. */
  const local = new Map<string, DeliveryReceipt>();
  const suppress = (adapter: DeliveryAdapter, intent: DeliveryIntent, reason: string): DeliveryHandle => {
    const native = adapter.recordSuppressed?.(intent, reason) ?? null;
    if (native !== null) return native;
    const handle: DeliveryHandle = { adapter: adapter.id, ref: intent.route.ref, key: intent.idempotencyKey };
    if (!local.has(keyOf(handle))) {
      if (local.size >= 1_000) local.delete(local.keys().next().value as string);
      local.set(keyOf(handle), { state: "suppressed", attempts: 0, resentAfterUnknown: false, at: now(), reason });
      try { ports.trace?.({ kind: "channel.delivery_suppressed", route: intent.route, reason, idempotencyKey: intent.idempotencyKey }); } catch { /* a trace never changes delivery */ }
    }
    return handle;
  };
  return {
    present(progress) { byId.get(progress.route.adapter)?.present?.(progress); },
    deliver(intent) {
      const adapter = byId.get(intent.route.adapter);
      if (adapter === undefined) return null;
      const plan = planDelivery(intent);
      if (plan.action === "suppress") return suppress(adapter, intent, plan.reason);
      if (plan.pacing === "apply" && ports.pace !== undefined) {
        let verdict: PaceVerdict;
        try { verdict = ports.pace(intent); } catch { verdict = { action: "deliver" }; }
        if (verdict.action === "suppress") return suppress(adapter, intent, verdict.reason);
        if (verdict.action === "defer_until") return adapter.deliver(intent, { notBefore: verdict.until });
      }
      return adapter.deliver(intent);
    },
    receipt(handle) {
      return local.get(keyOf(handle)) ?? byId.get(handle.adapter)?.receipt(handle) ?? null;
    },
    collect(answer) {
      if (ports.collector === undefined) return Promise.resolve({ outcome: "retry_later", reason: "no_collector", error: new Error("no_collector") });
      return ports.collector.collect(answer);
    },
  };
}

const SEVERITY: Record<DeliveryState, number> = { uncertain: 4, failed: 3, queued: 2, accepted: 1, suppressed: 0 };

/**
 * One place that answers "did the result reach the channel". Read-only. `suppressed` from any adapter wins: the schedule and twin
 * records know the host chose not to send, while a task-card record cannot tell a silent end from a sent card. Otherwise the least
 * proven state wins (uncertain, then failed, then queued, then accepted), so one lost send is never hidden behind another's success.
 */
export function deliveryStatus(taskId: string, adapters: readonly DeliveryAdapter[]): { state: DeliveryState; resentAfterUnknown: boolean } | null {
  const found: DeliveryReceipt[] = [];
  for (const adapter of adapters) {
    let receipt: DeliveryReceipt | null = null;
    try { receipt = adapter.outcomeOf?.(taskId) ?? null; } catch { receipt = null; }
    if (receipt !== null) found.push(receipt);
  }
  if (found.length === 0) return null;
  const resentAfterUnknown = found.some(receipt => receipt.resentAfterUnknown);
  if (found.some(receipt => receipt.state === "suppressed")) return { state: "suppressed", resentAfterUnknown };
  const worst = found.reduce((a, b) => SEVERITY[b.state] > SEVERITY[a.state] ? b : a);
  return { state: worst.state, resentAfterUnknown };
}
