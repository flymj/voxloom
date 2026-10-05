import { createHash, randomUUID } from "node:crypto";
import {
  preparePersonalActionPolicy,
  type GeneralPersonalToolsRequest, type GeneralPersonalToolsRunRef, type PersonalExecutionPort,
} from "@aerie/agent-core/general-personal-tools";
import type { VoxLoomPaths } from "../../config/paths.ts";
import type { GenericRunInput, RuntimeRunOptions, RuntimeRunResult } from "../../runtime/runtime-host.ts";
import { unavailablePersonalActionDriver, type PersonalActionDriver } from "./action-driver.ts";
import { buildPersonalAgentRun, type PersonalAgentLoader } from "./agent-run.ts";
import { PersonalControlStore } from "./control-store.ts";
import { catalogAction, fail, guarded } from "./control-validation.ts";
import { createPersonalParentPort, type PersonalRunRegistry, type PersonalWaiters } from "./parent-port.ts";
import { generalPolicyInput, registerVoxPersonalInspection } from "./runtime-catalog.ts";
import { personalTaskCreateSchema, type PersonalAuthSessionView, type PersonalHttpService, type PersonalTaskCreateInput, type PersonalTaskView } from "./http-contract.ts";
import type {
  PersonalAccountView, PersonalProvider, PersonalRequestAgent, PersonalRuntimeClaim, PersonalTaskPolicy, PersonalTaskRequest,
} from "./model.ts";

/** The slice of RuntimeHost the service needs; the real host is started lazily by the console. */
export interface PersonalRuntimePort {
  run(input: GenericRunInput, options?: RuntimeRunOptions): Promise<RuntimeRunResult>;
  runStatus(runtimeRunId: string): Promise<string>;
  cancelCodingTask(input: { runtimeRunId: string; operationId: string }): Promise<void>;
}
export interface PersonalExecutionWiring {
  paths: VoxLoomPaths;
  runtime: () => Promise<PersonalRuntimePort>;
  /** Production default: safe `personal_provider_unavailable` failure. */
  driver?: PersonalActionDriver;
  /** Test seam for the owner's Agent definition source. */
  loadAgent?: PersonalAgentLoader;
}
/** Host-only options for the lazily started RuntimeHost. */
export interface PersonalHostOptions {
  personalExecution: PersonalExecutionPort;
  generalPersonalTools: (run: GeneralPersonalToolsRunRef, signal: AbortSignal) => Promise<GeneralPersonalToolsRequest | null>;
}
type Final = "completed" | "failed" | "cancelled";
interface Tracked {
  userId: string; requestId: string; clientRequestId: string;
  claim: PersonalRuntimeClaim; connection: object; maxWallSeconds: number;
  runtimeRunId: string | null; ref: string | null; hook: GeneralPersonalToolsRequest | null;
  final: Final | null;
  /** The first run input; a reply re-submits it with the answer as the message. */
  input: GenericRunInput | null;
  /** Deadline served to the hook for the current execution; refreshed from the reply time on every resume. */
  deadlineAt: number;
  /** The Runtime run is parked on a question (`waiting_user`) and awaits the owner's reply. Nothing is retired. */
  waitingForInput: boolean;
  /** The Runtime's suspension text while parked; cleared on reply and finish. */
  question: string | null;
  replies: number;
}

export interface PersonalToolsServiceOptions {
  platformRoot: string;
  isUserEnabled: (userId: string) => boolean;
  resolveAgent: (userId: string, agent: PersonalRequestAgent) => PersonalTaskPolicy | null;
  /** Absent: tasks are admitted only and report `unavailable`. */
  execution?: PersonalExecutionWiring;
}


/**
 * The owner-visible question: the Runtime's suspension text, control characters removed and bounded.
 * Opaque identifiers (hex or base64url runs of 32+ characters: refs, digests, tokens) are masked so a
 * model-written question can never carry one to the browser. The service holds no secret registry to redact against.
 */
function safeQuestion(text: string): string | null {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[已隐藏]").trim();
  const bounded = Array.from(cleaned).slice(0, 6_000).join("");
  return bounded === "" ? null : bounded;
}

const ownerRevoked = "personal_request_revoked";

/**
 * Trusted parent. Owns durable admission, one general Runtime run per request, and the owner's
 * decisions. Everything the model can reach goes through the parent port; this class never exposes
 * a ref, digest, binding or credential in a view or an error.
 */
export class PersonalToolsService implements PersonalHttpService {
  readonly #store: PersonalControlStore;
  readonly #resolveAgent: PersonalToolsServiceOptions["resolveAgent"];
  readonly #execution: PersonalExecutionWiring | null;
  readonly #tracked = new Map<string, Tracked>();
  readonly #byClient = new Map<string, Tracked>();
  /** Bounded record of final statuses of runs that ended in this process (oldest dropped first). */
  readonly #finals = new Map<string, Final>();
  readonly #runs: PersonalRunRegistry | null = null;
  readonly #waiters: PersonalWaiters | null = null;
  readonly #hostOptions: PersonalHostOptions | null = null;
  readonly #inspection;
  constructor(options: PersonalToolsServiceOptions) {
    if (typeof options.resolveAgent !== "function") fail("INVALID_INPUT");
    this.#resolveAgent = options.resolveAgent;
    this.#store = PersonalControlStore.open(options.platformRoot, { isUserEnabled: options.isUserEnabled });
    this.#execution = options.execution ?? null;
    this.#inspection = this.#execution === null ? null : registerVoxPersonalInspection({ readiness: (trusted, actionId) => {
      const tracked = this.#byClient.get(trusted.clientRequestId);
      if (!tracked) return { state: "unknown", capabilityReady: false, reason: "personal_request_unknown" };
      const action = catalogAction(actionId);
      const account = this.#store.accounts(tracked.userId).find((a) => a.provider === action.provider);
      if (!account) return { state: "unknown", capabilityReady: false, reason: null };
      const capability = account.capabilities.find((c) => c.id === action.requiredCapability);
      return { state: account.state, capabilityReady: account.state === "connected" && capability?.ready === true,
        reason: capability?.reason ?? null };
    } });
    if (this.#execution !== null) {
      const parent = createPersonalParentPort({ store: this.#store, driver: this.#execution.driver ?? unavailablePersonalActionDriver });
      this.#runs = parent.runs; this.#waiters = parent.waiters;
      this.#hostOptions = { personalExecution: parent.port, generalPersonalTools: (run) => this.#hook(run) };
    }
  }
  /** Passed to RuntimeHost.start. Null when personal execution is not configured. */
  hostOptions(): PersonalHostOptions | null { return this.#hostOptions; }
  close(): void { this.#store.close(); }
  async accounts(userId: string): Promise<PersonalAccountView[]> { return this.#store.accounts(userId); }
  #unavailable(userId: string): never { this.#store.accounts(userId); return fail("UNAVAILABLE"); }
  async authorize(userId: string, _provider: PersonalProvider): Promise<PersonalAuthSessionView> { return this.#unavailable(userId); }
  async check(userId: string, _provider: PersonalProvider): Promise<PersonalAccountView> { return this.#unavailable(userId); }
  async revoke(userId: string, _provider: PersonalProvider): Promise<PersonalAccountView> { return this.#unavailable(userId); }
  async authSession(userId: string, _sessionId: string): Promise<PersonalAuthSessionView> { return this.#unavailable(userId); }
  async callback(userId: string, _sessionId: string, _callbackUrl: string): Promise<PersonalAuthSessionView> { return this.#unavailable(userId); }
  async cancelAuth(userId: string, _sessionId: string): Promise<void> { return this.#unavailable(userId); }

  async createTask(userId: string, input: PersonalTaskCreateInput): Promise<PersonalTaskView> {
    return guarded(() => {
      // Validate browser selection separately: never forward arbitrary browser fields as policy.
      this.#store.accounts(userId);
      const parsed = personalTaskCreateSchema.safeParse(input);
      if (!parsed.success) fail("INVALID_INPUT");
      const data = parsed.data;
      const policy = this.#resolveAgent(userId, data.agent);
      if (policy === null) fail("UNAVAILABLE");
      const request = this.#store.admitRequest(userId, {
        agent: data.agent, input: data.input, idempotencyKey: data.idempotencyKey, policy,
        source: { provider: "web", connectionScope: "web:" + userId, conversationId: userId,
          messageId: createHash("sha256").update(data.idempotencyKey).digest("hex") },
      });
      // Reserve, track and submit synchronously: a concurrent replay of the same admission sees the tracker.
      if (this.#execution !== null && !this.#tracked.has(request.requestId)) this.#start(userId, request, data.input);
      return this.#view(userId, request.requestId);
    });
  }

  #start(userId: string, request: PersonalTaskRequest, message: string): void {
    const execution = this.#execution!;
    let claim: PersonalRuntimeClaim;
    // One run per request, ever: any slot (reserved, interrupted by a restart, or closed after the run) means nothing is submitted.
    try {
      if (this.#store.runtimeSlotPhase(userId, request.requestId) !== null) return;
      claim = this.#store.reserveRuntimeStart(userId, request.requestId, request.revision);
    } catch { return; }
    const correlationId = randomUUID().replaceAll("-", "");
    const tracked: Tracked = {
      userId, requestId: request.requestId, clientRequestId: `voxloom:${correlationId}`, claim, connection: {},
      maxWallSeconds: 300, runtimeRunId: null, ref: null, hook: null, final: null,
      input: null, deadlineAt: 0, waitingForInput: false, question: null, replies: 0,
    };
    this.#tracked.set(tracked.requestId, tracked);
    this.#byClient.set(tracked.clientRequestId, tracked);
    let input: GenericRunInput;
    try {
      const built = buildPersonalAgentRun({ paths: execution.paths, requestId: request.requestId, correlationId,
        agent: request.agent, message, ...(execution.loadAgent ? { load: execution.loadAgent } : {}) });
      input = built.input; tracked.maxWallSeconds = built.maxWallSeconds; tracked.input = input;
    } catch {
      tracked.final = "failed";
      try { this.#store.cancelReservedRuntime(claim); } catch { /* slot stays held; the request is already failed */ }
      return;
    }
    void this.#execute(tracked, input);
  }

  /**
   * Awaits one Runtime execution (the first run, or a reply that resumes the same run). It either parks the
   * task on a question or ends it; there is no third outcome.
   */
  async #execute(tracked: Tracked, input: GenericRunInput): Promise<void> {
    let final: Final = "failed";
    let parked = false;
    try {
      const runtime = await this.#execution!.runtime();
      if (this.#revoked(tracked)) { final = "cancelled"; return; }
      const result = await runtime.run(input, { onStarted: async ({ runtimeRunId }) => {
        tracked.runtimeRunId ??= runtimeRunId; // A resumed run must keep its id; a different one is refused by the hook.
        if (this.#revoked(tracked)) await this.#cancelRun(runtime, tracked);
      } });
      tracked.runtimeRunId ??= result.runtimeRunId;
      // A suspension is reported before the Run row's status projection, so the wait kind comes from the result.
      let status: string;
      try { status = result.waitingForInput === true ? result.waitingStatus ?? "waiting" : await runtime.runStatus(result.runtimeRunId); } catch { status = result.status; }
      if (status === "waiting_user" && !this.#revoked(tracked)) {
        // The only wait with a reply path here: the owner answers through replyTask. The task stays live.
        tracked.waitingForInput = true; tracked.question = safeQuestion(result.resultText); parked = true; return;
      }
      if (result.waitingForInput === true || status.startsWith("waiting_")) {
        // waiting_approval / waiting_plan_approval / waiting_workspace(_binding) are Runtime-side waits that this
        // flow has no way to answer (personal confirmations go through the parent port, and tasks have no workspace
        // to bind). Leaving the run parked would hang the task forever, so end it explicitly as failed.
        await this.#cancelRun(runtime, tracked);
        final = "failed";
        return;
      }
      final = status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed";
    } catch { final = "failed"; }
    finally { if (!parked) this.#finish(tracked, final); }
  }

  /** Terminal: nothing is decidable, resumable or answerable from here. */
  #finish(tracked: Tracked, final: Final): void {
    if (final !== "completed" && this.#revoked(tracked)) final = "cancelled";
    tracked.final = final;
    tracked.waitingForInput = false; tracked.question = null;
    if (tracked.ref !== null) { this.#runs!.end(tracked.ref); tracked.ref = null; }
    this.#retire(tracked, final);
  }

  /** Run ended: drop open approvals, fence and close the runtime slot, prune the in-memory maps, keep the final status. */
  #retire(tracked: Tracked, final: Final): void {
    const { userId, requestId } = tracked;
    try { this.#store.clearOpenApprovals(userId, requestId); } catch { /* request gone or store closed */ }
    try {
      const phase = this.#store.runtimeSlotPhase(userId, requestId);
      if (phase === "reserved") this.#store.cancelReservedRuntime(tracked.claim);
      else if (phase === "starting" || phase === "bound" || phase === "cleanup_pending") {
        const request = this.#store.readRequest(userId, requestId);
        const slot = this.#store.authoritativeRequest(userId, requestId).runtimeAssignment;
        if (phase !== "cleanup_pending") this.#store.beginRuntimeRecovery(userId, requestId, slot?.processGeneration ?? 1 /* one reservation per request */, request.revision);
        this.#store.acknowledgeRuntimeClosed(tracked.claim);
      }
    } catch { /* The slot stays fenced or held; the request is already terminal. */ }
    this.#byClient.delete(tracked.clientRequestId);
    this.#tracked.delete(requestId);
    this.#finals.set(requestId, final);
    if (this.#finals.size > 1000) this.#finals.delete(this.#finals.keys().next().value!);
  }

  #revoked(tracked: Tracked): boolean {
    try { return this.#store.readRequest(tracked.userId, tracked.requestId).revokedAt !== null; } catch { return true; }
  }
  async #cancelRun(runtime: PersonalRuntimePort, tracked: Tracked): Promise<void> {
    if (tracked.runtimeRunId === null) return;
    try { await runtime.cancelCodingTask({ runtimeRunId: tracked.runtimeRunId, operationId: `personal-cancel:${tracked.requestId}` }); }
    catch { /* The request is already revoked: every held authorization is denied and the run ends on its own. */ }
  }

  /** Called by the Runtime for every execution of a run. Unknown runs stay ordinary. */
  async #hook(run: GeneralPersonalToolsRunRef): Promise<GeneralPersonalToolsRequest | null> {
    const tracked = this.#byClient.get(run.clientRequestId);
    if (!tracked) return null;
    if (tracked.hook !== null) {
      // Re-execution of the same run: same binding, no re-bind. A different run id is never served the cached binding.
      if (run.runId !== tracked.runtimeRunId) throw new Error("personal_tools_unavailable");
      // The deadline is per execution: a resumed run gets a fresh one from the reply time (replyTask).
      return { ...tracked.hook, deadlineAt: tracked.deadlineAt };
    }
    if (tracked.final !== null || this.#revoked(tracked)) throw new Error("personal_tools_unavailable");
    const store = this.#store;
    const request = store.readRequest(tracked.userId, tracked.requestId);
    tracked.deadlineAt = Date.now() + tracked.maxWallSeconds * 1000;
    store.startReservedRuntime(tracked.claim, () => `vox-inprocess-${randomUUID().replaceAll("-", "")}`);
    store.bindReservedRuntime(tracked.claim, tracked.connection, { runtimeRunId: run.runId, executionRunId: run.taskId });
    const { assignment } = store.assertRuntimeConnection(tracked.claim, tracked.connection);
    const { admissionRef } = this.#runs!.register({ userId: tracked.userId, requestId: tracked.requestId, assignment });
    tracked.ref = admissionRef; tracked.runtimeRunId = run.runId;
    const inspection = this.#inspection!;
    tracked.hook = { binding: { admissionRef }, inspection,
      policy: preparePersonalActionPolicy({ policy: generalPolicyInput(request.policy), inspection }),
      deadlineAt: tracked.deadlineAt };
    return tracked.hook;
  }

  #status(userId: string, request: PersonalTaskRequest, approvals: PersonalTaskView["approvals"]): PersonalTaskView["status"] {
    if (this.#execution === null) return "unavailable";
    const tracked = this.#tracked.get(request.requestId);
    const revoked = request.revokedAt !== null;
    if (!tracked) {
      const ended = this.#finals.get(request.requestId);
      if (ended !== undefined) return revoked && ended !== "completed" ? "cancelled" : ended;
      if (revoked) return "cancelled";
      // Not tracked here, not ended here: a slot that was reserved/started/bound belonged to a run this process no longer has.
      return this.#interrupted(userId, request.requestId) ? "failed" : "unknown";
    }
    if (tracked.final !== null) return tracked.final;
    if (revoked) return "cancelled";
    if (tracked.waitingForInput) return "waiting_for_input";
    const waiting = this.#waiters!.pending(request.requestId);
    if (waiting !== null) return waiting;
    return approvals.some((a) => a.state === "pending") ? "waiting_for_approval" : "running";
  }

  /** A run of a previous process (or one that lost its tracker): fence its slot once and drop its open approvals. */
  #interrupted(userId: string, requestId: string): boolean {
    try {
      const phase = this.#store.runtimeSlotPhase(userId, requestId);
      if (phase === null || phase === "closed") return false;
      if (phase !== "cleanup_pending") {
        const request = this.#store.readRequest(userId, requestId);
        const assignment = this.#store.authoritativeRequest(userId, requestId).runtimeAssignment;
        this.#store.beginRuntimeRecovery(userId, requestId, assignment?.processGeneration ?? 1, request.revision);
      }
      this.#store.clearOpenApprovals(userId, requestId);
      return true;
    } catch { return false; }
  }

  #view(userId: string, taskId: string): PersonalTaskView {
    const { input, runtimeAssignment: _assignment, ...request } = this.#store.authoritativeRequest(userId, taskId);
    // Status first: it may retire an interrupted run and drop its open approvals.
    const status = this.#status(userId, request, this.#store.listApprovals(userId, taskId, 100));
    const question = status === "waiting_for_input" ? this.#tracked.get(taskId)?.question ?? null : null;
    return { request, input, status, approvals: this.#store.listApprovals(userId, taskId, 100), question };
  }
  async tasks(userId: string, limit: number): Promise<PersonalTaskView[]> {
    return this.#store.listRequests(userId, limit).map(request => this.#view(userId, request.requestId));
  }
  async task(userId: string, taskId: string): Promise<PersonalTaskView> { return this.#view(userId, taskId); }

  async resumeTask(userId: string, taskId: string, expectedRevision: number): Promise<PersonalTaskView> {
    return guarded(() => {
      const request = this.#store.readRequest(userId, taskId);
      if (this.#execution === null) return fail("UNAVAILABLE");
      const tracked = this.#tracked.get(taskId);
      if (request.revokedAt !== null || !tracked || tracked.final !== null || request.revision !== expectedRevision) fail("CONFLICT");
      const policy = this.#resolveAgent(userId, request.agent); // Agent revision must still be the admitted one.
      if (policy === null) fail("UNAVAILABLE");
      if (policy.revision !== request.policy.revision) fail("CONFLICT");
      let current = request;
      let changed = false;
      for (const pin of request.accountPins) {
        const account = this.#store.accounts(userId).find((a) => a.provider === pin.provider);
        if (!account || account.state !== "connected") continue;
        if (pin.generation === null) {
          current = this.#store.bindRequestAccount(userId, taskId, current.revision, pin.provider, account.generation); changed = true;
        } else if (pin.generation !== account.generation) {
          current = this.#store.revalidateRequestAccount(userId, taskId, current.revision, pin.provider, account.generation); changed = true;
        }
      }
      if (!changed) fail("CONFLICT");
      this.#waiters!.wake(taskId);
      return this.#view(userId, taskId);
    });
  }

  /** Owner answer to the question the run is parked on. Resumes the SAME Runtime run in the same session scope. */
  async replyTask(userId: string, taskId: string, expectedRevision: number, message: string): Promise<PersonalTaskView> {
    return guarded(() => {
      const request = this.#store.readRequest(userId, taskId);
      if (this.#execution === null) return fail("UNAVAILABLE");
      const tracked = this.#tracked.get(taskId);
      if (request.revokedAt !== null || !tracked || tracked.final !== null || !tracked.waitingForInput
        || tracked.input === null || request.revision !== expectedRevision) fail("CONFLICT");
      const answer = message.trim();
      // The Runtime accepts at most 4000 characters for a question answer; refuse here so a long reply cannot fail the live task.
      if (answer === "" || Array.from(answer).length > 4_000) fail("INVALID_INPUT");
      tracked.replies += 1;
      tracked.waitingForInput = false; tracked.question = null; // Synchronously: a second reply sees a running task and conflicts.
      tracked.deadlineAt = Date.now() + tracked.maxWallSeconds * 1000;
      const base = tracked.input;
      void this.#execute(tracked, { ...base, correlationId: `${base.correlationId}:reply:${tracked.replies}`, message: answer, allowQuestionReply: true });
      return this.#view(userId, taskId);
    });
  }

  async decideApproval(userId: string, taskId: string, approvalId: string, expectedRevision: number, decision: "approve" | "reject"): Promise<PersonalTaskView> {
    return guarded(() => {
      this.#store.readRequest(userId, taskId);
      if (this.#execution === null) return fail("UNAVAILABLE");
      const live = this.#tracked.get(taskId);
      if (!live || live.final !== null) fail("CONFLICT"); // No live run will ever consume this approval.
      if (decision === "approve") this.#store.approve(userId, taskId, approvalId, expectedRevision);
      else this.#store.rejectApproval(userId, taskId, approvalId, expectedRevision);
      this.#waiters!.wake(taskId);
      return this.#view(userId, taskId);
    });
  }

  async cancelTask(userId: string, taskId: string): Promise<void> {
    this.#store.revokeRequest(userId, taskId);
    this.#waiters?.rejectAll(taskId, ownerRevoked);
    const tracked = this.#tracked.get(taskId);
    if (tracked && tracked.final === null && tracked.runtimeRunId !== null && this.#execution !== null) {
      await this.#cancelRun(await this.#execution.runtime(), tracked);
      // A parked run has no awaiting #execute to end the task: finish it here.
      if (tracked.waitingForInput && tracked.final === null) this.#finish(tracked, "cancelled");
    }
  }
}
