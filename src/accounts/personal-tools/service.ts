import { createHash } from "node:crypto";
import { PersonalControlStore } from "./control-store.ts";
import { fail, guarded } from "./control-validation.ts";
import { personalTaskCreateSchema, type PersonalAuthSessionView, type PersonalHttpService, type PersonalTaskCreateInput, type PersonalTaskView } from "./http-contract.ts";
import type { PersonalAccountView, PersonalProvider, PersonalRequestAgent, PersonalTaskPolicy } from "./model.ts";

export interface PersonalToolsServiceOptions {
  platformRoot: string;
  isUserEnabled: (userId: string) => boolean;
  resolveAgent: (userId: string, agent: PersonalRequestAgent) => PersonalTaskPolicy | null;
}

/** Trusted parent owns cached metadata and durable admission only; no driver or Runtime launch. */
export class PersonalToolsService implements PersonalHttpService {
  readonly #store: PersonalControlStore;
  readonly #resolveAgent: PersonalToolsServiceOptions["resolveAgent"];
  constructor(options: PersonalToolsServiceOptions) {
    if (typeof options.resolveAgent !== "function") fail("INVALID_INPUT");
    this.#resolveAgent = options.resolveAgent;
    this.#store = PersonalControlStore.open(options.platformRoot, { isUserEnabled: options.isUserEnabled });
  }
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
      return this.#view(userId, request.requestId);
    });
  }
  #view(userId: string, taskId: string): PersonalTaskView {
    const { input, runtimeAssignment: _assignment, ...request } = this.#store.authoritativeRequest(userId, taskId);
    return { request, input, status: "unavailable", approvals: this.#store.listApprovals(userId, taskId, 100) };
  }
  async tasks(userId: string, limit: number): Promise<PersonalTaskView[]> {
    return this.#store.listRequests(userId, limit).map(request => this.#view(userId, request.requestId));
  }
  async task(userId: string, taskId: string): Promise<PersonalTaskView> { return this.#view(userId, taskId); }
  async resumeTask(userId: string, taskId: string, _expectedRevision: number): Promise<PersonalTaskView> {
    this.#store.readRequest(userId, taskId); return fail("UNAVAILABLE");
  }
  async decideApproval(userId: string, taskId: string, _approvalId: string, _expectedRevision: number, _decision: "approve" | "reject"): Promise<PersonalTaskView> {
    this.#store.readRequest(userId, taskId); return fail("UNAVAILABLE");
  }
  async cancelTask(userId: string, taskId: string): Promise<void> { this.#store.revokeRequest(userId, taskId); }
}
