/**
 * Parent-side coordinator of agent_call: resolves targets inside the caller's permitted set, enforces the call-graph
 * limits (depth, fan-out, chain size, no cycles), de-duplicates by the model's tool call id, starts the child as an
 * ordinary personal task of the same initiator and turns the child's question / final state into the calling tool's
 * result. Durable state lives in the collaboration store; only the wake-up of blocked waits is in memory.
 * Every thrown error is an AgentCallError with a fixed code: no ids or causes ever reach the model.
 */
import {
  AGENT_CALL_LIMITS, AgentCallError, agentCallArgsSchemas, agentCallListResultSchema, agentCallStatusSchema, isTerminalCallState,
  type AgentCallErrorCode, type AgentCallExecutionPort, type AgentCallOperation, type AgentCallState, type AgentCallStatus,
} from "./agent-call-protocol.ts";
import { PersonalCollaborationError, type AgentCallRecord, type PersonalCollaborationStore } from "./collaboration-store.ts";

export interface CallableAgent { ownerAccountId: string; agentId: string; revision: number; name: string; summary: string }
type AgentKey = { ownerAccountId: string; agentId: string };
const keyOf = (agent: AgentKey): string => `${agent.ownerAccountId}/${agent.agentId}`;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** Margin kept between the end of a blocking wait and the parent's own deadline. */
const DEADLINE_MARGIN_MS = 5_000;
/** How long cancel waits for the child to confirm before the cancellation is recorded as authoritative. */
const CANCEL_CONFIRM_MS = 2_000;
const EARLY_EVENTS_MAX = 64;
const CHILD_REPLY_MAX_CHARS = 4_000;

export interface AgentCallCoordinatorOptions {
  store: PersonalCollaborationStore;
  callableAgents: (userId: string) => CallableAgent[];
  startChild(input: { userId: string; parent: { requestId: string; agent: AgentKey; deadlineAt: number }; callId: string; target: AgentKey; message: string }): Promise<{ childRequestId: string }>;
  replyChild(userId: string, childRequestId: string, message: string): Promise<void>;
  cancelChild(userId: string, childRequestId: string): Promise<void>;
  now?: () => number;
}
export interface AgentCallParent {
  userId: string; requestId: string; agent: AgentKey;
  deadlineAt: () => number; runRound: () => number; isLive: () => boolean;
}
type EarlyEvent = { kind: "question"; question: string } | { kind: "final"; final: "completed" | "failed" | "cancelled"; resultText: string | null; reason: string | null };

const fail = (code: AgentCallErrorCode): never => { throw new AgentCallError(code); };
const settled = (state: AgentCallState): boolean => isTerminalCallState(state) || state === "input_required" || state === "auth_required";

export class AgentCallCoordinator {
  readonly #o: AgentCallCoordinatorOptions;
  readonly #now: () => number;
  readonly #wakers = new Map<string, Set<() => void>>();
  /** Child events that arrived before their call row was bound to the child (a child that ends within its own admission). */
  readonly #early = new Map<string, EarlyEvent>();
  #starting = 0;

  constructor(options: AgentCallCoordinatorOptions) { this.#o = options; this.#now = options.now ?? Date.now; }

  port(parent: AgentCallParent): AgentCallExecutionPort {
    return {
      invoke: async (operation, args, context) => {
        try { return await this.#invoke(parent, operation, args, context) as Record<string, unknown>; }
        catch (error) {
          if (error instanceof AgentCallError) throw error;
          throw new AgentCallError("agent_call_failed");
        }
      },
    };
  }

  async #invoke(parent: AgentCallParent, operation: AgentCallOperation, rawArgs: Record<string, unknown>,
    context: { toolCallId: string; signal: AbortSignal; deadlineAt: number | null }): Promise<unknown> {
    if (context.signal.aborted) fail("agent_call_cancelled");
    const schema = agentCallArgsSchemas[operation];
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) return fail("agent_call_invalid_input");
    const args = parsed.data as Record<string, any>;
    switch (operation) {
      case "list": {
        const self = keyOf(parent.agent);
        const targets = this.#o.callableAgents(parent.userId).filter(agent => keyOf(agent) !== self)
          .map(agent => ({ agent_id: agent.agentId, owner_account_id: agent.ownerAccountId, name: agent.name.slice(0, 400), summary: agent.summary.slice(0, 400) }));
        const result = agentCallListResultSchema.safeParse({ targets });
        return result.success ? result.data : fail("agent_call_failed");
      }
      case "call": case "submit": {
        if (!parent.isLive()) fail("agent_call_unavailable");
        const record = await this.#create(parent, args.target, args.message, context.toolCallId);
        if (operation === "submit" || isTerminalCallState(record.state)) return this.#status(record);
        return await this.#wait(parent, record, args.wait_seconds, context.signal);
      }
      case "wait": return await this.#wait(parent, this.#own(parent, args.call_id), args.wait_seconds, context.signal);
      case "get": return this.#status(this.#own(parent, args.call_id));
      case "send_input": {
        if (!parent.isLive()) fail("agent_call_unavailable");
        const record = this.#own(parent, args.call_id);
        if (record.state !== "input_required" || record.childRequestId === null) fail("agent_call_not_waiting");
        // A task accepts at most this many characters per answer; refuse before the call changes state.
        if (Array.from(args.message as string).length > CHILD_REPLY_MAX_CHARS) fail("agent_call_invalid_input");
        const now = this.#now();
        this.#guard(() => {
          this.#o.store.appendMessage({ callId: record.callId, userId: parent.userId, direction: "to_child", purpose: "reply", text: args.message, now });
          this.#o.store.transition(record.callId, "running", { now });
        });
        try { await this.#o.replyChild(parent.userId, record.childRequestId!, args.message); }
        catch {
          // The child cannot take the answer (it ended or was revoked meanwhile): the call is over rather than silently stuck.
          this.#finishCall(record.callId, "failed", null, "child_reply_failed");
          return this.#status(this.#own(parent, args.call_id));
        }
        return await this.#wait(parent, this.#own(parent, args.call_id), args.wait_seconds, context.signal);
      }
      case "cancel": return await this.#cancel(parent, this.#own(parent, args.call_id));
    }
  }

  // ------------------------------------------------------------------ call / dedup / limits

  async #create(parent: AgentCallParent, targetArg: { agent_id: string; owner_account_id?: string }, message: string, toolCallId: string): Promise<AgentCallRecord> {
    const target = this.#resolveTarget(parent.userId, targetArg);
    const store = this.#o.store;
    const existing = this.#guard(() => store.listByParent(parent.userId, parent.requestId)).find(record => record.parentToolCallId === toolCallId);
    const parentKey = keyOf(parent.agent), targetKey = keyOf(target);
    let created: { record: AgentCallRecord; created: boolean };
    if (existing !== undefined) {
      // A replay must never start a second child, whatever the budget says now.
      created = this.#guard(() => store.createCall(this.#callInput(parent, target, existing.chainId, existing.depth, existing.path, existing.deadlineAt, toolCallId)));
    } else {
      const own = this.#guard(() => store.findByChild(parent.requestId));
      const chainId = own?.chainId ?? parent.requestId;
      const depth = (own?.depth ?? 0) + 1;
      const path = own !== null ? [...own.path, targetKey] : [parentKey, targetKey];
      if (depth > AGENT_CALL_LIMITS.maxDepth) fail("agent_call_depth_exceeded");
      if (this.#guard(() => store.childCount(parent.requestId)) >= AGENT_CALL_LIMITS.maxChildrenPerTask) fail("agent_call_budget_exceeded");
      if (this.#guard(() => store.chainSize(chainId)) >= AGENT_CALL_LIMITS.maxChainTasks) fail("agent_call_budget_exceeded");
      if ((own?.path ?? [parentKey]).includes(targetKey)) fail("agent_call_cycle");
      created = this.#guard(() => store.createCall(this.#callInput(parent, target, chainId, depth, path, own?.deadlineAt ?? parent.deadlineAt(), toolCallId)));
    }
    const record = created.record;
    if (!created.created) return record;
    const deadlineAt = record.deadlineAt;
    this.#starting += 1;
    try {
      this.#guard(() => store.appendMessage({ callId: record.callId, userId: parent.userId, direction: "to_child", purpose: "request", text: message, now: this.#now() }));
      const child = await this.#o.startChild({ userId: parent.userId, parent: { requestId: parent.requestId, agent: parent.agent, deadlineAt }, callId: record.callId, target, message });
      this.#guard(() => { store.bindChild(record.callId, child.childRequestId, this.#now()); store.transition(record.callId, "running", { now: this.#now() }); });
      this.#replayEarly(record.callId, child.childRequestId);
    } catch {
      this.#finishCall(record.callId, "failed", null, "child_start_failed");
    } finally { this.#starting -= 1; }
    return this.#guard(() => store.get(parent.userId, record.callId)) ?? fail("agent_call_failed");
  }

  #callInput(parent: AgentCallParent, target: AgentKey, chainId: string, depth: number, path: string[], deadlineAt: number, toolCallId: string) {
    return { userId: parent.userId, parentRequestId: parent.requestId, parentToolCallId: toolCallId, callerOwnerAccountId: parent.agent.ownerAccountId,
      callerAgentId: parent.agent.agentId, target, chainId, depth, path, deadlineAt, now: this.#now() };
  }

  #resolveTarget(userId: string, target: { agent_id: string; owner_account_id?: string }): AgentKey {
    const matches = this.#o.callableAgents(userId).filter(agent => agent.agentId === target.agent_id
      && (target.owner_account_id === undefined || agent.ownerAccountId === target.owner_account_id));
    if (matches.length === 0) return fail("agent_call_not_permitted");
    if (matches.length > 1) {
      const mine = matches.filter(agent => agent.ownerAccountId === userId);
      if (mine.length !== 1) return fail("agent_call_invalid_input");
      return { ownerAccountId: mine[0]!.ownerAccountId, agentId: mine[0]!.agentId };
    }
    return { ownerAccountId: matches[0]!.ownerAccountId, agentId: matches[0]!.agentId };
  }

  // ------------------------------------------------------------------ wait / cancel

  async #wait(parent: AgentCallParent, first: AgentCallRecord, waitSeconds: number | undefined, signal: AbortSignal): Promise<AgentCallStatus> {
    let record = first;
    if (settled(record.state)) return this.#status(record);
    const requested = Math.min(waitSeconds ?? AGENT_CALL_LIMITS.defaultWaitSeconds, AGENT_CALL_LIMITS.maxWaitSeconds) * 1000;
    // The parent's own clock wins: a wait never outlives the task that is blocked on it.
    const bound = Math.min(requested, Math.max(0, parent.deadlineAt() - this.#now() - DEADLINE_MARGIN_MS));
    if (bound <= 0) return this.#status(record, true);
    const started = this.#now();
    const waiter = this.#guard(() => this.#o.store.createWaiter({ callId: record.callId, parentRequestId: parent.requestId, parentRunRound: parent.runRound(),
      toolCallId: record.parentToolCallId, deadlineAt: started + bound, now: started }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let wakeUp: (() => void) | undefined;
    try {
      await new Promise<void>(resolve => {
        const wake = wakeUp = () => resolve();
        const set = this.#wakers.get(record.callId) ?? this.#wakers.set(record.callId, new Set()).get(record.callId)!;
        set.add(wake);
        timer = setTimeout(wake, bound);
        onAbort = wake; signal.addEventListener("abort", wake, { once: true });
        // A change that landed between the read above and registering the waker.
        const current = this.#o.store.get(parent.userId, record.callId);
        if (current === null || settled(current.state)) wake();
      });
      if (signal.aborted) fail("agent_call_cancelled");
      record = this.#own(parent, record.callId);
      if (settled(record.state)) { this.#o.store.consumeWaiter(waiter.waiterId, this.#now()); return this.#status(record); }
      this.#o.store.expireWaiters(this.#now());
      return this.#status(record, true);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      if (wakeUp !== undefined) this.#wakers.get(record.callId)?.delete(wakeUp);
    }
  }

  async #cancel(parent: AgentCallParent, record: AgentCallRecord): Promise<AgentCallStatus> {
    if (isTerminalCallState(record.state)) return this.#status(record);
    this.#appendCancel(record);
    if (record.childRequestId === null) { this.#finishCall(record.callId, "cancelled", null, "caller_cancelled"); return this.#status(this.#own(parent, record.callId)); }
    try { await this.#o.cancelChild(parent.userId, record.childRequestId); } catch { /* the revocation below stays authoritative */ }
    let current = this.#own(parent, record.callId);
    if (!isTerminalCallState(current.state)) {
      // Give the child a moment to confirm; the caller asked for cancellation, so it is final either way.
      await new Promise<void>(resolve => {
        const set = this.#wakers.get(record.callId) ?? this.#wakers.set(record.callId, new Set()).get(record.callId)!;
        const done = () => { clearTimeout(timer); set.delete(done); resolve(); };
        const timer = setTimeout(done, CANCEL_CONFIRM_MS);
        set.add(done);
      });
      current = this.#own(parent, record.callId);
      if (!isTerminalCallState(current.state)) { this.#finishCall(record.callId, "cancelled", null, "caller_cancelled"); current = this.#own(parent, record.callId); }
    }
    return this.#status(current);
  }

  // ------------------------------------------------------------------ child events (called by the service)

  onChildQuestion(childRequestId: string, question: string): void {
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null) { this.#stash(childRequestId, { kind: "question", question }); return; }
    this.#applyQuestion(record, question);
  }

  onChildFinal(childRequestId: string, final: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null) { this.#stash(childRequestId, { kind: "final", final, resultText, reason }); return; }
    this.#applyFinal(record, final, resultText, reason);
  }

  /** The parent ended: its blocked waits unwind, its waiter rows are void, and children still running get a cancel request. */
  async onParentFinished(userId: string, parentRequestId: string): Promise<void> {
    try { this.#o.store.invalidateWaiters(parentRequestId, this.#now()); } catch { /* best effort */ }
    await this.cancelChildrenOf(userId, parentRequestId);
  }

  async cancelChildrenOf(userId: string, parentRequestId: string): Promise<void> {
    let records: AgentCallRecord[];
    try { records = this.#o.store.activeChildren(parentRequestId).filter(record => record.userId === userId); } catch { return; }
    await Promise.all(records.map(async record => {
      this.#appendCancel(record);
      if (record.childRequestId !== null) { try { await this.#o.cancelChild(userId, record.childRequestId); } catch { /* best effort */ } }
      this.#wake(record.callId);
    }));
  }

  // ------------------------------------------------------------------ helpers

  #applyQuestion(record: AgentCallRecord, question: string): void {
    try {
      const text = question.trim() === "" ? "对方需要补充信息。" : question;
      this.#o.store.transition(record.callId, "input_required", { question: text, now: this.#now() });
      try { this.#o.store.appendMessage({ callId: record.callId, userId: record.userId, direction: "from_child", purpose: "question", text, now: this.#now() }); } catch { /* the transcript is best effort */ }
    } catch { /* already terminal */ }
    this.#wake(record.callId);
  }

  #applyFinal(record: AgentCallRecord, final: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    this.#finishCall(record.callId, final, resultText, reason === null ? (final === "completed" ? null : `child_${final}`) : REASON.test(reason) ? reason : `child_${final}`);
    if (resultText !== null && resultText !== "") {
      try { this.#o.store.appendMessage({ callId: record.callId, userId: record.userId, direction: "from_child", purpose: "result", text: resultText, now: this.#now() }); } catch { /* best effort */ }
    }
  }

  /** Terminal transition that tolerates a call that is already terminal (a late child event, a double cancel). */
  #finishCall(callId: string, state: "completed" | "failed" | "cancelled", resultText: string | null, reason: string | null): void {
    try {
      this.#o.store.transition(callId, state, { now: this.#now(), ...(reason === null ? {} : { reason }), ...(resultText === null || resultText === "" ? {} : { resultText }) });
    } catch (error) { if (!(error instanceof PersonalCollaborationError)) throw error; }
    this.#wake(callId);
  }

  #appendCancel(record: AgentCallRecord): void {
    try { this.#o.store.appendMessage({ callId: record.callId, userId: record.userId, direction: "to_child", purpose: "cancel", text: "cancel", now: this.#now() }); } catch { /* best effort */ }
  }

  #stash(childRequestId: string, event: EarlyEvent): void {
    // Only a child being started can report before it is bound; every other task's events are simply not ours.
    if (this.#starting === 0) return;
    if (this.#early.size >= EARLY_EVENTS_MAX) this.#early.delete(this.#early.keys().next().value!);
    this.#early.set(childRequestId, event);
  }
  #replayEarly(callId: string, childRequestId: string): void {
    const event = this.#early.get(childRequestId);
    if (event === undefined) return;
    this.#early.delete(childRequestId);
    const record = this.#o.store.findByChild(childRequestId);
    if (record === null || record.callId !== callId) return;
    if (event.kind === "question") this.#applyQuestion(record, event.question); else this.#applyFinal(record, event.final, event.resultText, event.reason);
  }

  #wake(callId: string): void {
    const set = this.#wakers.get(callId);
    if (set === undefined) return;
    for (const wake of [...set]) wake();
  }

  #own(parent: AgentCallParent, callId: string): AgentCallRecord {
    const record = this.#guard(() => this.#o.store.get(parent.userId, callId));
    if (record === null || record.parentRequestId !== parent.requestId) return fail("agent_call_unknown_call");
    return record;
  }

  #status(record: AgentCallRecord, stillWaiting = false): AgentCallStatus {
    const parsed = agentCallStatusSchema.safeParse({
      call_id: record.callId, target: { agent_id: record.targetAgentId, owner_account_id: record.targetOwnerAccountId }, state: record.state,
      ...(record.resultText !== null ? { result_text: record.resultText } : {}),
      ...(record.state === "input_required" && record.question !== null ? { question: record.question } : {}),
      ...(record.reason !== null ? { reason: record.reason } : {}),
      ...(stillWaiting ? { still_waiting: true } : {}), depth: record.depth,
    });
    return parsed.success ? parsed.data : fail("agent_call_failed");
  }

  /** Store failures are internal: callers only ever see agent_call_failed. */
  #guard<T>(run: () => T): T {
    try { return run(); } catch (error) {
      if (error instanceof AgentCallError) throw error;
      throw new AgentCallError("agent_call_failed");
    }
  }
}
