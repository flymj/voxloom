import { createHash, randomUUID } from "node:crypto";
import type { PersonalAction, PersonalExecutionPort } from "@aerie/agent-core/general-personal-tools";
import type { PersonalExecutionEvent } from "./action-driver.ts";
import { listPersonalActions } from "./actions.ts";
import type { PersonalControlStore } from "./control-store.ts";
import { catalogAction } from "./control-validation.ts";
import { PERSONAL_ACTION_CATALOG_REVISION, type PersonalActionId, type PersonalRequestAgent, type PersonalRequestSource, type PersonalRuntimeAssignment, type PersonalRuntimeClaim } from "./model.ts";
import type { PersonalRunRegistry } from "./parent-port.ts";

/**
 * R6-3: the root-mediated half of a delegated plugin action. A member's run (principal = the member) asked for an action the member has no
 * connection for; the group shares that plugin, and the layer revalidated the share. This executes the action under the SHARE SOURCE's
 * connection and hands the driver's events back to the member's run:
 *
 *  - the source side is a real control-store request owned by the source account (a "scope", one per member run), bound to a pseudo runtime
 *    run so the ordinary parent port (`authorize` pre/post, operation registration, release fence, driver) runs unchanged under the source's
 *    authority, with `requester` = the channel member recorded on the request;
 *  - a write is approved on the source side by the member's own private confirmation (given before the call gets here), never by the sharer
 *    per call (the sharer confirmed the level when sharing);
 *  - the scope is hidden from the source's task list (`requester.delegated_for`) and retired with the member's run.
 */
export interface DelegatedCallInput {
  sender: {
    requestId: string;
    agent: PersonalRequestAgent;
    source: PersonalRequestSource;
    correlationId: string;
    /** Requester detail recorded on the scope (ids only). */
    requester: Record<string, unknown>;
  };
  layer: { installationId: string; hostAccountId: string; sourceAccountId: string; plugins: ReadonlySet<string> };
  ctx: Parameters<PersonalExecutionPort["execute"]>[1];
  action: PersonalAction;
  /** The member confirmed this write privately; the source-side approval is granted for exactly this call. */
  confirmedWrite: boolean;
  /** Revalidate the caller and live group share across asynchronous source authorization. */
  revalidate?: () => string | null;
}

interface Scope {
  sourceUserId: string;
  requestId: string;
  claim: PersonalRuntimeClaim;
  connection: object;
  admissionRef: string;
  assignment: PersonalRuntimeAssignment;
}

function failed(code: string): PersonalExecutionEvent { return { kind: "failed", payload: { error_code: code } } as PersonalExecutionEvent; }

/** Stable proof the member's run sees instead of a store operation digest (the real operation lives in the source's store). */
export function delegatedProof(callId: string, phase: string): string {
  return createHash("sha256").update(JSON.stringify(["delegated", callId, phase])).digest("hex");
}

export class DelegatedActionBroker {
  readonly #scopes = new Map<string, Promise<Scope>>();
  readonly #store: PersonalControlStore;
  readonly #port: PersonalExecutionPort;
  readonly #runs: PersonalRunRegistry;
  readonly #clock: () => number;

  constructor(options: { store: PersonalControlStore; port: PersonalExecutionPort; runs: PersonalRunRegistry; clock?: () => number }) {
    this.#store = options.store;
    this.#port = options.port;
    this.#runs = options.runs;
    this.#clock = options.clock ?? Date.now;
  }

  /** Executes one already-authorized delegated call under the source's authority; yields the driver's events. */
  async *execute(input: DelegatedCallInput): AsyncGenerator<PersonalExecutionEvent> {
    const { action, ctx, layer } = input;
    let scope: Scope;
    try { scope = await this.#scope(input); } catch { yield failed("personal_delegated_unavailable"); return; }
    const refusal = input.revalidate?.();
    if (refusal) { yield failed(refusal); return; }
    let provider: string;
    try { provider = catalogAction(action.actionId).provider; } catch { yield failed("personal_action_invalid"); return; }
    if (!layer.plugins.has(provider)) { yield failed("personal_delegated_unavailable"); return; }
    // Never let the source-side pre hold on a missing connection: the source must be connected, with its pin on the current generation.
    try {
      const slot = this.#store.pluginCredentialProvider(scope.sourceUserId, scope.requestId, provider);
      const account = this.#store.accounts(scope.sourceUserId).find((item) => item.provider === slot);
      if (account === undefined || account.state !== "connected") { yield failed("personal_delegated_source_not_connected"); return; }
      let request = this.#store.readRequest(scope.sourceUserId, scope.requestId);
      let pin = request.accountPins.find((item) => item.provider === slot);
      if (pin !== undefined && pin.generation === null) {
        request = this.#store.bindRequestAccount(scope.sourceUserId, scope.requestId, request.revision, slot, account.generation);
        pin = request.accountPins.find((item) => item.provider === slot);
      }
      if (pin === undefined || pin.generation !== account.generation) { yield failed("personal_delegated_source_not_connected"); return; }
    } catch { yield failed("personal_delegated_source_not_connected"); return; }

    const binding = { admissionRef: scope.admissionRef } as never;
    const sourceCtx = { ...ctx, runtimeRunId: scope.assignment.runtimeRunId, executionRunId: scope.assignment.executionRunId } as typeof ctx;
    try {
      if (catalogAction(action.actionId).approvalClass === "caller_exact") {
        if (!input.confirmedWrite) { yield failed("personal_approval_rejected"); return; }
        const tuple = { callId: ctx.callId, actionId: action.actionId as PersonalActionId, arguments: action.arguments as Record<string, unknown> };
        const operation = this.#store.registerOperation(scope.sourceUserId, scope.requestId, scope.assignment, tuple, this.#clock());
        const approval = this.#store.createApproval(scope.sourceUserId, scope.requestId, operation.operationId, scope.assignment, this.#clock());
        this.#store.approve(scope.sourceUserId, scope.requestId, approval.approvalId, approval.revision, this.#clock());
      }
    } catch { yield failed("personal_delegated_unavailable"); return; }
    const pre = await this.#port.authorize(binding, sourceCtx, action, "pre");
    const afterPre = input.revalidate?.();
    if (afterPre) { yield failed(afterPre); return; }
    if (pre.status !== "allow") { yield failed(pre.status === "deny" ? String((pre as { code?: unknown }).code) : "personal_delegated_unavailable"); return; }
    for (const phase of ["post", "post"] as const) {
      const check = await this.#port.authorize(binding, sourceCtx, action, phase);
      const refusal = input.revalidate?.();
      if (refusal) { yield failed(refusal); return; }
      if (check.status !== "allow") { yield failed(check.status === "deny" ? String((check as { code?: unknown }).code) : "personal_delegated_unavailable"); return; }
    }
    for await (const event of this.#port.execute(binding, sourceCtx, action)) yield event;
  }

  /** Retires every source-side scope of a member's run. Idempotent; never throws. */
  end(senderRequestId: string): void {
    const pending = this.#scopes.get(senderRequestId);
    if (pending === undefined) return;
    this.#scopes.delete(senderRequestId);
    void pending.then((scope) => {
      try { this.#runs.end(scope.admissionRef); } catch { /* already ended */ }
      try { this.#store.clearOpenApprovals(scope.sourceUserId, scope.requestId); } catch { /* best effort */ }
      try { this.#store.fenceRuntimeConsumers(scope.claim); } catch { /* best effort */ }
      try { this.#store.acknowledgeRuntimeClosed(scope.claim); } catch { /* retried by recovery */ }
      try { this.#store.snapshots().release(scope.requestId); } catch { /* best effort */ }
    }, () => undefined);
  }

  /** Internal source-owned scope for general plugin commands; no credentials cross this boundary. */
  async commandScope(input: Pick<DelegatedCallInput, "sender" | "layer">) {
    const scope = await this.#scope(input);
    return { userId: scope.sourceUserId, requestId: scope.requestId, runScope: { runtimeClaim: scope.claim, connection: scope.connection } };
  }

  #scope(input: Pick<DelegatedCallInput, "sender" | "layer">): Promise<Scope> {
    const key = input.sender.requestId;
    let scope = this.#scopes.get(key);
    if (scope === undefined) {
      scope = Promise.resolve().then(() => this.#create(input));
      this.#scopes.set(key, scope);
      scope.catch(() => { if (this.#scopes.get(key) === scope) this.#scopes.delete(key); });
    }
    return scope;
  }

  #create(input: Pick<DelegatedCallInput, "sender" | "layer">): Scope {
    const { sender, layer } = input;
    if (sender.source.provider === "digital_twin" && sender.source.digitalTwin === undefined) throw new Error("digital_twin_source_invalid");
    const sourceUserId = layer.sourceAccountId;
    const actionIds = listPersonalActions().filter((item) => layer.plugins.has(item.provider)).map((item) => item.actionId);
    // An MCP entry is a publisher-owned scope, not a synthetic DingTalk installation. The delegated request carries no
    // mcpEntry: it runs as the owner's own plugin context, with the original caller retained only as the requester.
    const mcpEntry = sender.source.provider === "mcp";
    const request = this.#store.admitRequest(sourceUserId, {
      source: { provider: mcpEntry ? "mcp" : sender.source.provider === "digital_twin" ? "digital_twin" : "dingtalk",
        connectionScope: sender.source.connectionScope, conversationId: sender.source.conversationId, messageId: `delegated:${sender.requestId}` },
      agent: sender.agent,
      input: mcpEntry ? "共享入口插件调用" : `共享插件调用（群 ${layer.installationId}）`,
      policy: { revision: 1, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds },
      idempotencyKey: `delegated:${sender.requestId}:${randomUUID()}`,
    } as never, undefined, {
      pluginIds: [...layer.plugins], correlationId: sender.correlationId,
      requester: { ...sender.requester, delegated_for: sender.requestId },
      ...(sender.source.provider === "digital_twin" ? { digitalTwin: sender.source.digitalTwin! } : mcpEntry ? {} : { installation: { installationId: layer.installationId, hostAccountId: layer.hostAccountId } }),
    });
    const claim = this.#store.reserveRuntimeStart(sourceUserId, request.requestId, request.revision);
    const connection = {};
    this.#store.startReservedRuntime(claim, () => `vox-delegated-${randomUUID().replaceAll("-", "")}`);
    this.#store.bindReservedRuntime(claim, connection, { runtimeRunId: randomUUID(), executionRunId: randomUUID() });
    const { assignment } = this.#store.assertRuntimeConnection(claim, connection);
    const { admissionRef } = this.#runs.register({ userId: sourceUserId, requestId: request.requestId, assignment });
    return { sourceUserId, requestId: request.requestId, claim, connection, admissionRef, assignment };
  }
}
