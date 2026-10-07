import { join } from "node:path";
import { parseA1AuthorizationOutput, validateA1Callback, type A1AuthorizationChallenge } from "./auth-protocol.ts";
import { fail } from "./control-validation.ts";
import type { PersonalControlStore } from "./control-store.ts";
import type { PersonalAuthSessionView } from "./http-contract.ts";
import type { PersonalAccountView, PersonalCapability, PersonalExternalIdentity, PersonalProviderClaim, PersonalProcessIntent } from "./model.ts";
import type { NativeAccountProvider, NativeAccountRuntime } from "./native-account-runtime.ts";
import type { PersonalProcessOutcome } from "./process-host.ts";

export function parseNativeIdentity(provider: NativeAccountProvider, output: string): PersonalExternalIdentity {
  const value = JSON.parse(output) as Record<string, unknown>;
  const subject = provider === "a1" ? value.emp_id : value.id;
  const display = provider === "a1" ? value.name || value.nickname || value.account : value.login;
  if ((typeof subject !== "string" && !(provider === "github" && typeof subject === "number" && Number.isSafeInteger(subject))) || !String(subject) || typeof display !== "string" || !display || display.length > 256) throw new Error("identity_unparsed");
  return { subjectId: String(subject), displayName: display, organizationId: null };
}
export function parseGithubPrompt(output: string): PersonalAuthSessionView["step"] {
  const code = /(?:one-time code|code)\s*:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(output)?.[1];
  return code ? { kind: "github_device", verificationUrl: "https://github.com/login/device", userCode: code.toUpperCase() } : null;
}
const caps = (provider: NativeAccountProvider): PersonalCapability[] => (provider === "a1" ? ["a1", "acode"] as const : ["github"] as const).map(id => ({ id, ready: true, reason: null }));
interface Context {
  user: string; generation: number; controller: AbortController; deadline: number;
  arm: () => PersonalProcessIntent; pending: boolean; sequence: number; label: string;
}
interface Login extends Context {
  sessionId: string; attemptId: string; claim: PersonalProviderClaim; previous: number;
  phase: "starting" | "awaiting_user" | "verifying"; step: PersonalAuthSessionView["step"];
  challenge: A1AuthorizationChallenge | null; callbackUsed: boolean; done: Promise<void>; success: boolean;
}
/** Shared login lifecycle; native tools own their OAuth exchange and credential format. */
export class NativeAccountLifecycle {
  readonly #runs = new Map<string, Login>();
  readonly #checks = new Map<string, { context: Context; done: Promise<void> }>();
  constructor(readonly store: PersonalControlStore, readonly runtime: NativeAccountRuntime) {}
  get provider() { return this.runtime.provider; }
  runtimeView() { return this.runtime.readiness(); }
  #account(user: string) { return this.store.accounts(user).find(a => a.provider === this.provider)!; }
  #ready() { if (!this.runtime.readiness().ready) fail("UNAVAILABLE"); }
  async authorize(user: string): Promise<PersonalAuthSessionView> {
    this.#ready(); const previous = this.#account(user);
    const old = this.#runs.get(user); if (old) return this.authSession(user, old.sessionId);
    const { session, claim } = this.store.reserveAuthSession(user, this.provider, 900_000);
    const run: Login = { user, generation: session.generation, controller: new AbortController(), deadline: session.deadline,
      arm: () => this.store.armCandidate(claim, session.attemptId, session.generation), pending: false, sequence: 0,
      label: `${this.provider}-${session.sessionId}`, sessionId: session.sessionId, attemptId: session.attemptId,
      claim, previous: previous.generation, phase: "starting", step: null, challenge: null, callbackUsed: false, success: false, done: Promise.resolve() };
    this.#runs.set(user, run); run.done = this.#login(run);
    return this.authSession(user, session.sessionId);
  }
  authSession(user: string, id: string): PersonalAuthSessionView {
    const record = this.store.readAuthSession(user, id); if (record.provider !== this.provider) fail("NOT_FOUND");
    const run = this.#runs.get(user);
    return { sessionId: id, provider: this.provider, expiresAt: record.deadline, errorCode: record.errorCode,
      status: record.status === "active" ? run?.phase ?? "starting" : record.status === "completed" ? "connected" : record.status,
      step: record.status === "active" && run?.sessionId === id ? run.step : null };
  }
  async callback(user: string, id: string, url: string): Promise<PersonalAuthSessionView> {
    const record = this.store.readAuthSession(user, id);
    const run = this.#runs.get(user);
    if (record.status !== "active" || record.deadline <= Date.now() || this.provider !== "a1" || run?.callbackUsed || run?.sessionId !== id || !run.challenge || run.controller.signal.aborted) fail("CONFLICT");
    validateA1Callback(run.challenge, url);
    run.callbackUsed = true; run.phase = "verifying"; run.step = null;
    // The native CLI's listener is fixed in the verified challenge. No model/public arbitrary URL.
    try {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([run.controller.signal, AbortSignal.timeout(5000)]) });
      if (!response.ok) throw new Error("a1_callback_failed");
    } catch {
      if (this.store.readAuthSession(user, id).status !== "completed") {
        try { this.store.stopAuthSession(user, id, "failed", "a1_callback_failed"); } catch { /* already stopped */ }
        run.controller.abort();
      }
    }
    return this.authSession(user, id);
  }
  async cancelAuth(user: string, id: string) {
    const record = this.store.readAuthSession(user, id); if (record.provider !== this.provider) fail("NOT_FOUND");
    const run = this.#runs.get(user);
    if (run?.sessionId === id) { this.store.stopAuthSession(user, id, "cancelled", null); run.controller.abort(); await run.done; }
  }
  async #login(run: Login) {
    const timer = setTimeout(() => { try { this.store.stopAuthSession(run.user, run.sessionId, "expired", `${this.provider}_auth_expired`); } catch { /* durable stop may already exist */ } finally { run.controller.abort(); } }, Math.max(0, run.deadline - Date.now()));
    let buffer = "";
    try {
      this.runtime.dirs.ensureGenerationDir(run.user, this.provider, run.generation);
      const argv = this.provider === "a1" ? ["auth", "login", "--buc", "--format", "json"] : ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https", "--insecure-storage", "--skip-ssh-key"];
      const result = await this.#exec(run, argv, (_stream, chunk) => {
        buffer += chunk; if (buffer.length > 32768) {
          try { this.store.stopAuthSession(run.user, run.sessionId, "failed", `${this.provider}_auth_output_too_large`); } catch { /* stopped */ }
          run.controller.abort(); return;
        }
        if (run.step) return;
        if (this.provider === "github") run.step = parseGithubPrompt(buffer);
        else {
          const start = buffer.indexOf("Opening browser for BUC login..."); const end = buffer.indexOf("Waiting for authorization...");
          if (start >= 0 && end >= start) {
            try { run.challenge = parseA1AuthorizationOutput("0.2.72", buffer.slice(start, end + "Waiting for authorization...".length)); }
            catch { try { this.store.stopAuthSession(run.user, run.sessionId, "failed", "a1_auth_protocol_unsupported"); } catch { /* stopped */ } run.controller.abort(); return; }
            run.step = { kind: "a1_callback", authorizationUrl: run.challenge.authorizationUrl };
          }
        }
        if (run.step) run.phase = "awaiting_user";
      });
      if (!clean(result)) throw new Error(`${this.provider}_login_${result.returncode === null ? result.processStatus : "exit_" + result.returncode}`);
      run.phase = "verifying";
      const identity = await this.#identity(run);
      if (run.controller.signal.aborted) throw new Error(`${this.provider}_auth_cancelled`);
      this.store.activateCandidate(run.claim, run.attemptId, run.generation, identity, caps(this.provider));
      run.success = true;
      if (run.previous > 0) this.runtime.dirs.removeGenerationDir(run.user, this.provider, run.previous);
    } catch (error) {
      try {
        const record = this.store.readAuthSession(run.user, run.sessionId);
        if (record.status === "active") this.store.stopAuthSession(run.user, run.sessionId, "failed", run.pending ? `${this.provider}_cleanup_pending` : safeCode(error, this.provider));
      } catch { /* durable revocation may already own the session */ }
    } finally {
      clearTimeout(timer);
      if (!run.pending) {
        if (!run.success) {
          try { this.store.cancelCandidate(run.claim, run.attemptId, run.generation); } catch { /* revoked */ }
          try { this.runtime.dirs.removeGenerationDir(run.user, this.provider, run.generation); } catch { /* revoke retries */ }
        }
        try { this.store.releaseClaim(run.claim); } catch { /* preserve unresolved authority */ }
      }
      this.#runs.delete(run.user);
    }
  }
  async #identity(context: Context) {
    const result = await this.#exec(context, this.provider === "a1" ? ["auth", "whoami", "--format", "json"] : ["api", "--hostname", "github.com", "user"]);
    if (!clean(result)) throw new Error(`${this.provider}_identity_${result.returncode === null ? result.processStatus : "exit_" + result.returncode}`);
    try { return parseNativeIdentity(this.provider, result.stdout); } catch { throw new Error(`${this.provider}_identity_unparsed`); }
  }
  async check(user: string): Promise<PersonalAccountView> {
    this.#ready(); const account = this.#account(user); if (account.state !== "connected") fail("CONFLICT");
    const claim = this.store.claimProvider(user, this.provider, "health");
    const context: Context = { user, generation: account.generation, controller: new AbortController(), deadline: Date.now() + 60_000,
      arm: () => this.store.armHealth(claim, account.generation), pending: false, sequence: 0, label: `${this.provider}-check-${Date.now()}` };
    const job = (async () => {
      try {
        try {
          const identity = await this.#identity(context);
          this.store.recordHealth(claim, account.generation, identity.subjectId === account.identity?.subjectId
            ? { status: "verified", identity, capabilities: caps(this.provider) } : { status: "identity_mismatch" });
        } catch (error) { if (!context.pending) this.store.recordHealth(claim, account.generation, { status: "unavailable", reason: safeCode(error, this.provider) }); }
      } finally { if (!context.pending) this.store.releaseClaim(claim); }
    })();
    this.#checks.set(user, { context, done: job.then(() => {}, () => {}) });
    try { await job; } finally { this.#checks.delete(user); }
    return this.#account(user);
  }
  async revoke(user: string): Promise<PersonalAccountView> {
    const fence = this.store.beginRevoke(user, this.provider);
    const run = this.#runs.get(user), check = this.#checks.get(user); run?.controller.abort(); check?.context.controller.abort();
    await Promise.all([run?.done, check?.done]);
    if (this.store.hasUnreleasedProviderClaim(user, this.provider)) fail("CONFLICT");
    this.runtime.dirs.removeProviderDirs(user, this.provider);
    this.store.finishRevoke(user, this.provider, fence.generation); return this.#account(user);
  }
  async #exec(context: Context, argv: string[], onOutput?: (stream: "stdout" | "stderr", chunk: string) => void): Promise<PersonalProcessOutcome> {
    const binary = this.runtime.binary(); if (!binary.ok) throw new Error(`${this.provider}_binary_unavailable`);
    const environment = this.runtime.environment(context.user, context.generation);
    const intent = context.arm();
    try {
      let outcome = await this.runtime.host.run({ intent, runId: `${context.label}-${++context.sequence}`, signal: context.controller.signal,
        deadlineAt: context.deadline, prepared: { command: [binary.path, ...argv], environment, cwd: join(this.runtime.dirs.root, context.user, this.provider, `generation-${context.generation}`, "home") }, ...(onOutput ? { onOutput } : {}) });
      if (outcome.cleanup !== "confirmed") outcome = await this.runtime.host.reconcile(intent);
      if (outcome.cleanup !== "confirmed") { context.pending = true; throw new Error(`${this.provider}_cleanup_pending`); }
      return outcome;
    } catch (error) { context.pending = true; throw error; }
  }
  async drain() {
    const runs = [...this.#runs.values()], checks = [...this.#checks.values()];
    for (const run of runs) { try { this.store.stopAuthSession(run.user, run.sessionId, "cancelled", null); } catch { /* completed */ } run.controller.abort(); } for (const check of checks) check.context.controller.abort();
    await Promise.all([...runs.map(r => r.done), ...checks.map(c => c.done)]); await this.runtime.shutdown();
  }
}
function clean(result: PersonalProcessOutcome) { return result.processStatus === "completed" && result.returncode === 0 && !result.truncated; }
function safeCode(error: unknown, provider: NativeAccountProvider) {
  return error instanceof Error && new RegExp(`^${provider}_[a-z0-9_]{1,48}$`).test(error.message) ? error.message : `${provider}_auth_failed`;
}
