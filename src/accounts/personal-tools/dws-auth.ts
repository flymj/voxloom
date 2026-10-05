import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PersonalControlStore } from "./control-store.ts";
import { fail } from "./control-validation.ts";
import { buildDwsLaunch } from "./provider-runner.ts";
import {
  createDwsDevicePromptParser, parseDwsGetSelf, parseDwsLoginResult, parseDwsProfileList,
} from "./dws-protocol.ts";
import type { PersonalAuthSessionView } from "./http-contract.ts";
import type {
  PersonalAccountView, PersonalExternalIdentity, PersonalHealthResult, PersonalProcessIntent, PersonalProviderClaim,
  PersonalProviderRuntimeView,
} from "./model.ts";
import type { PersonalProcessOutcome } from "./process-host.ts";
import { DwsInflightRegistry } from "./dws-inflight.ts";
import type { DwsProviderRuntime } from "./provider-runtime.ts";

/**
 * Parent-side DWS account lifecycle: device-code connect (guarded by the durable auth-session fence), health check and
 * revoke. Every process goes through the store's claim/intent/ProcessHost path and is released only after the host
 * positively confirmed closure. Nothing here stores or returns provider text: failures are fixed `dws_*` codes, and the
 * device challenge lives only in this object's memory.
 *
 * LIVE-CONFIRMED 2026-10-05 (tests/fixtures/dws-1.0.62/): the stderr prompt shape, the login/profile/get-self JSON, and
 * `auth status` exiting 0 for a valid login. LIVE-CAPTURE (still unobserved): `auth status` and get-self behaviour for an
 * expired or revoked login, so exit 0 meaning "still authorized" is only confirmed for the valid case.
 */

const KEY = (userId: string) => `${userId}:dws`;
const MAX_LIFETIME_MS = 900_000;
const CHECK_LIFETIME_MS = 60_000;
const TOKEN_CAPS = [{ id: "dws" as const, ready: true, reason: null }];

/** Fixed error codes surfaced as `errorCode` in the auth session view. */
export type DwsAuthErrorCode =
  | "dws_binary_unavailable" | "dws_credential_dir_exists" | "dws_launch_failed" | "dws_cleanup_pending"
  | "dws_prompt_invalid" | "dws_prompt_oversize" | "dws_device_code_renewed" | "dws_prompt_missing"
  | "dws_login_failed" | "dws_profile_failed" | "dws_profile_unparsed" | "dws_profile_ambiguous"
  | "dws_identity_failed" | "dws_identity_mismatch" | "dws_identity_unparsed"
  | "dws_activation_failed" | "dws_auth_expired" | "dws_auth_failed";

class AuthFail extends Error {
  constructor(readonly code: DwsAuthErrorCode) { super(code); }
}
type DeviceStep = Extract<NonNullable<PersonalAuthSessionView["step"]>, { kind: "dws_device" }>;
type Phase = "starting" | "awaiting_user" | "verifying";

/** What an execution needs; shared by the connect session and the health check. */
interface ExecContext {
  userId: string;
  generation: number;
  deadline: number;
  controller: AbortController;
  arm: () => PersonalProcessIntent;
  /** An intent may be open without positive closure proof: nothing may be released or removed. */
  unclosed: boolean;
  stopped: () => AuthFail | null;
  label: string;
  sequence: number;
}
interface Run extends ExecContext {
  sessionId: string;
  claim: PersonalProviderClaim;
  attemptId: string;
  previousGeneration: number;
  phase: Phase;
  step: DeviceStep | null;
  expiresAt: number;
  stop: { reason: "cancelled" | "failed" | "expired"; code: DwsAuthErrorCode | null } | null;
  dirMade: boolean;
  success: boolean;
  done: Promise<void>;
}
interface Check { controller: AbortController; done: Promise<void> }

export interface DwsAccountLifecycleOptions {
  store: PersonalControlStore;
  runtime: DwsProviderRuntime;
  /** Absolute session lifetime; clamped to 900 000 ms. */
  lifetimeMs?: number;
  /** Shared with the action driver of the same runtime so revoke can stop and await in-flight operations. */
  inflight?: DwsInflightRegistry;
}

export class DwsAccountLifecycle {
  readonly #store: PersonalControlStore;
  readonly #runtime: DwsProviderRuntime;
  readonly #lifetime: number;
  readonly #inflight: DwsInflightRegistry;
  readonly #runs = new Map<string, Run>();
  readonly #checks = new Map<string, Check>();

  constructor(options: DwsAccountLifecycleOptions) {
    this.#store = options.store;
    this.#runtime = options.runtime;
    this.#inflight = options.inflight ?? new DwsInflightRegistry();
    const lifetime = options.lifetimeMs ?? MAX_LIFETIME_MS;
    this.#lifetime = Number.isSafeInteger(lifetime) && lifetime >= 1 ? Math.min(lifetime, MAX_LIFETIME_MS) : MAX_LIFETIME_MS;
  }

  /** Account-view runtime block: run mode plus the fixed readiness reason. Never throws. */
  runtimeView(): PersonalProviderRuntimeView {
    const state = this.#runtime.readiness();
    return { runMode: state.runMode, ready: state.ready, reason: state.reason };
  }
  #assertReady(): void { if (!this.#runtime.readiness().ready) fail("UNAVAILABLE"); }
  #account(userId: string): PersonalAccountView {
    return this.#store.accounts(userId).find((account) => account.provider === "dws")!;
  }

  // ---------------------------------------------------------------------------------------------
  // authorize / session view / cancel
  // ---------------------------------------------------------------------------------------------

  async authorize(userId: string): Promise<PersonalAuthSessionView> {
    this.#store.accounts(userId); // owner must be enabled
    this.#assertReady();
    if (this.#account(userId).state === "revoking") fail("CONFLICT");
    for (;;) {
      const existing = this.#runs.get(KEY(userId));
      if (!existing) break;
      if (existing.stop === null && !existing.success) return this.authSession(userId, existing.sessionId);
      await existing.done; // a stopped session is still cleaning up; the provider is free only afterwards
    }
    // Everything from here to registering the run is synchronous: a concurrent authorize sees the run.
    const previous = this.#account(userId);
    const { session, claim } = this.#store.reserveAuthSession(userId, "dws", this.#lifetime);
    const run: Run = {
      userId, generation: session.generation, deadline: session.deadline, controller: new AbortController(),
      arm: () => this.#store.armCandidate(claim, session.attemptId, session.generation),
      unclosed: false, stopped: () => (run.stop ? new AuthFail(run.stop.code ?? "dws_auth_failed") : null),
      label: `dws-auth-${session.sessionId}`, sequence: 0,
      sessionId: session.sessionId, claim, attemptId: session.attemptId,
      previousGeneration: previous.state === "connected" ? previous.generation : 0,
      phase: "starting", step: null, expiresAt: session.deadline, stop: null, dirMade: false, success: false,
      done: Promise.resolve(),
    };
    this.#runs.set(KEY(userId), run);
    run.done = this.#execute(run);
    return this.authSession(userId, session.sessionId);
  }

  authSession(userId: string, sessionId: string): PersonalAuthSessionView {
    const record = this.#store.readAuthSession(userId, sessionId);
    const run = this.#runs.get(KEY(userId));
    const live = run?.sessionId === sessionId ? run : undefined;
    const base = { sessionId: record.sessionId, provider: "dws" as const, errorCode: record.errorCode };
    switch (record.status) {
      case "active": {
        const phase = live?.phase ?? "starting";
        return { ...base, status: phase, expiresAt: phase === "starting" ? record.deadline : live!.expiresAt,
          step: phase === "awaiting_user" && live?.step ? live.step : null };
      }
      case "completed": return { ...base, status: "connected", expiresAt: record.deadline, step: null };
      default: return { ...base, status: record.status, expiresAt: record.deadline, step: null };
    }
  }

  async cancelAuth(userId: string, sessionId: string): Promise<void> {
    const record = this.#store.readAuthSession(userId, sessionId); // NOT_FOUND for other owners
    const run = this.#runs.get(KEY(userId));
    if (record.status === "active" && run?.sessionId === sessionId) this.#requestStop(run, "cancelled", null);
    if (run?.sessionId === sessionId) await run.done;
  }

  // ---------------------------------------------------------------------------------------------
  // check / revoke
  // ---------------------------------------------------------------------------------------------

  async check(userId: string): Promise<PersonalAccountView> {
    this.#assertReady();
    const before = this.#account(userId);
    if (before.state === "revoking") fail("CONFLICT");
    if (before.state !== "connected" || before.identity === null) fail("CONFLICT");
    const claim = this.#store.claimProvider(userId, "dws", "health");
    const generation = before.generation;
    const principal = before.identity;
    const check: Check = { controller: new AbortController(), done: Promise.resolve() };
    const ctx: ExecContext = {
      userId, generation, deadline: Date.now() + CHECK_LIFETIME_MS, controller: check.controller,
      arm: () => this.#store.armHealth(claim, generation), unclosed: false,
      stopped: () => (check.controller.signal.aborted ? new AuthFail("dws_auth_failed") : null),
      label: `dws-check-${generation}-${Date.now()}`, sequence: 0,
    };
    const job = (async () => {
      try {
        const selector = `${principal.organizationId ?? ""}:${principal.subjectId}`;
        let result: PersonalHealthResult = { status: "unavailable" };
        try {
          const status = await this.#exec(ctx, ["--profile", selector, "auth", "status", "--format", "json"]);
          if (cleanExit(status)) {
            const self = await this.#exec(ctx, ["--profile", selector, "contact", "user", "get-self", "--format", "json"]);
            if (cleanExit(self)) {
              const parsed = parseDwsGetSelf(self.stdout, { corpId: principal.organizationId ?? "", userId: principal.subjectId });
              if (parsed.ok) result = { status: "verified", identity: toIdentity(parsed.identity), capabilities: TOKEN_CAPS };
              else if (parsed.code === "dws_identity_mismatch") result = { status: "identity_mismatch" };
            }
          }
        } catch (error) {
          if (!(error instanceof AuthFail) || ctx.unclosed) throw error;
        }
        this.#store.recordHealth(claim, generation, result);
      } finally {
        // An unconfirmed process keeps the claim: it is never released on a guess.
        if (!ctx.unclosed) try { this.#store.releaseClaim(claim); } catch { /* revoke owns the rest */ }
      }
    })();
    check.done = job.then(() => {}, () => {});
    this.#checks.set(KEY(userId), check);
    try { await job; } finally { if (this.#checks.get(KEY(userId)) === check) this.#checks.delete(KEY(userId)); }
    return this.#account(userId);
  }

  async revoke(userId: string): Promise<PersonalAccountView> {
    const fence = this.#store.beginRevoke(userId, "dws");
    const run = this.#runs.get(KEY(userId));
    const check = this.#checks.get(KEY(userId));
    if (run) this.#requestStop(run, "cancelled", null);
    check?.controller.abort();
    await Promise.all([run?.done, check?.done, this.#inflight.abortAndWait(userId)]);
    // Credentials are removed ONLY when no claim or intent is left unreleased, i.e. every process is confirmed closed.
    // Otherwise a running DWS could still refresh its token into the directory: stay `revoking` and let the caller retry.
    // Removal re-runs on every attempt (a late write may have recreated a non-private tree).
    if (run?.unclosed || this.#store.hasUnreleasedProviderClaim(userId, "dws")) fail("CONFLICT");
    this.#runtime.dirs.removeProviderDirs(userId, "dws");
    this.#store.finishRevoke(userId, "dws", fence.generation);
    return this.#account(userId);
  }

  /** Aborts everything in flight and waits for positive closure. Call before closing the store. */
  async drain(): Promise<void> {
    const runs = [...this.#runs.values()];
    const checks = [...this.#checks.values()];
    for (const run of runs) this.#requestStop(run, "cancelled", null);
    for (const check of checks) check.controller.abort();
    await Promise.all([...runs.map((run) => run.done), ...checks.map((check) => check.done)]);
    await this.#runtime.shutdown();
  }

  // ---------------------------------------------------------------------------------------------
  // connect session
  // ---------------------------------------------------------------------------------------------

  #requestStop(run: Run, reason: "cancelled" | "failed" | "expired", code: DwsAuthErrorCode | null): void {
    if (run.stop !== null || run.success) return;
    run.stop = { reason, code };
    try { this.#store.stopAuthSession(run.userId, run.sessionId, reason, code); } catch { /* the in-memory stop still aborts */ }
    run.controller.abort();
  }

  async #execute(run: Run): Promise<void> {
    const timer = setTimeout(() => this.#requestStop(run, "expired", "dws_auth_expired"), Math.max(0, run.deadline - Date.now()));
    try {
      await this.#connect(run);
    } catch (error) {
      if (Date.now() >= run.deadline) this.#requestStop(run, "expired", "dws_auth_expired");
      else this.#requestStop(run, "failed", error instanceof AuthFail ? error.code : "dws_auth_failed");
    } finally {
      clearTimeout(timer);
      try { this.#cleanup(run); } finally { this.#runs.delete(KEY(run.userId)); }
    }
  }

  async #connect(run: Run): Promise<void> {
    const { userId, generation } = run;
    const dirs = this.#runtime.dirs;
    // Fresh-only: a generation directory that already exists is never reused, adopted or removed.
    try { lstatSync(join(dirs.root, userId, "dws", `generation-${generation}`)); throw new AuthFail("dws_credential_dir_exists"); }
    catch (error) { if (error instanceof AuthFail) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new AuthFail("dws_launch_failed"); }
    try { dirs.ensureGenerationDir(userId, "dws", generation); } catch { throw new AuthFail("dws_launch_failed"); }
    run.dirMade = true;

    const parser = createDwsDevicePromptParser();
    const login = await this.#exec(run, ["auth", "login", "--device", "--no-browser", "--format", "json"], (stream, chunk) => {
      if (stream !== "stderr") return;
      parser.push(chunk);
      const failure = parser.failure();
      if (failure !== null) { this.#requestStop(run, "failed", failure); return; }
      const challenge = parser.challenge();
      if (challenge !== null && run.step === null) {
        run.step = { kind: "dws_device", verificationUrl: challenge.verificationUrl,
          verificationCompleteUrl: challenge.verificationCompleteUrl, userCode: challenge.userCode };
        run.expiresAt = Math.min(run.deadline, Date.now() + challenge.expiresInSeconds * 1000);
        run.phase = "awaiting_user";
      }
    });
    const failure = parser.failure();
    if (failure !== null) throw new AuthFail(failure);
    if (!cleanExit(login)) throw new AuthFail("dws_login_failed");
    const loginResult = parseDwsLoginResult(login.stdout);
    if (!loginResult.ok) throw new AuthFail("dws_login_failed");
    if (parser.challenge() === null) throw new AuthFail("dws_prompt_missing");
    run.phase = "verifying";

    const profiles = await this.#exec(run, ["profile", "list", "--format", "json"]);
    if (!cleanExit(profiles)) throw new AuthFail("dws_profile_failed");
    const listed = parseDwsProfileList(profiles.stdout);
    if (!listed.ok) throw new AuthFail(listed.code);
    const { corpId, userId: providerUser, selector } = listed.selected;
    // The login JSON is not identity proof, but when it names a principal it must be the selected one.
    if ((loginResult.corpId !== undefined && loginResult.corpId !== corpId) || (loginResult.userId !== undefined && loginResult.userId !== providerUser)) {
      throw new AuthFail("dws_identity_mismatch");
    }

    const self = await this.#exec(run, ["--profile", selector, "contact", "user", "get-self", "--format", "json"]);
    if (!cleanExit(self)) throw new AuthFail("dws_identity_failed");
    const parsed = parseDwsGetSelf(self.stdout, { corpId, userId: providerUser });
    if (!parsed.ok) throw new AuthFail(parsed.code);

    const stopped = run.stopped();
    if (stopped) throw stopped;
    try {
      this.#store.activateCandidate(run.claim, run.attemptId, generation, toIdentity(parsed.identity), TOKEN_CAPS);
    } catch { throw new AuthFail("dws_activation_failed"); }
    run.success = true;
    // Activation is the only thing that makes the new generation current. Our claim is still held and every intent is
    // closed, so no process can be using the previous generation: retire it, then free the provider.
    if (run.previousGeneration >= 1) try { dirs.removeGenerationDir(userId, "dws", run.previousGeneration); } catch { /* removed on revoke */ }
    try { this.#store.releaseClaim(run.claim); } catch { /* the claim stays held; a restart never adopts it */ }
  }

  /** Failure, cancel and expiry cleanup. Releases nothing unless every process is positively closed. */
  #cleanup(run: Run): void {
    if (run.success || run.unclosed) return;
    if (run.stop === null) this.#requestStop(run, "failed", "dws_auth_failed");
    try { this.#store.cancelCandidate(run.claim, run.attemptId, run.generation); } catch { /* revoke already cleared the attempt */ }
    if (run.dirMade) try { this.#runtime.dirs.removeGenerationDir(run.userId, "dws", run.generation); } catch { /* best effort */ }
    try { this.#store.releaseClaim(run.claim); } catch { /* stays held; never forced */ }
  }

  // ---------------------------------------------------------------------------------------------
  // one process
  // ---------------------------------------------------------------------------------------------

  async #exec(ctx: ExecContext, argv: string[], onOutput?: (stream: "stdout" | "stderr", chunk: string) => void): Promise<PersonalProcessOutcome> {
    const early = ctx.stopped();
    if (early) throw early;
    const binary = this.#runtime.verifyBinary();
    if (!binary.ok) throw new AuthFail("dws_binary_unavailable");
    const now = Date.now();
    if (ctx.deadline - now < 10) throw new AuthFail("dws_auth_expired");
    const mode = this.#runtime.readiness().runMode;
    let launch;
    try {
      launch = buildDwsLaunch({
        mode, binary, dir: join(this.#runtime.dirs.root, ctx.userId, "dws", `generation-${ctx.generation}`), argv,
        deadline: Math.min(ctx.deadline, now + MAX_LIFETIME_MS - 1000),
        ...(mode === "sandboxed" ? { temporaryRoot: this.#runtime.dirs.ensureInvocationRoot() } : {}),
      });
    } catch { throw new AuthFail("dws_launch_failed"); }
    let intent: PersonalProcessIntent;
    try { intent = ctx.arm(); } catch {
      const stopped = ctx.stopped();
      throw stopped ?? new AuthFail("dws_launch_failed");
    }
    ctx.sequence += 1;
    let outcome: PersonalProcessOutcome;
    try {
      outcome = await this.#runtime.host.run({
        intent, runId: `${ctx.label}-${ctx.sequence}`, prepared: launch.prepared, deadlineAt: launch.deadlineAt,
        signal: ctx.controller.signal, ...(onOutput ? { onOutput } : {}),
      });
      if (outcome.cleanup !== "confirmed") outcome = await this.#runtime.host.reconcile(intent);
    } catch {
      // The intent is armed or started with no closure proof: hold everything.
      ctx.unclosed = true;
      throw new AuthFail("dws_cleanup_pending");
    }
    if (outcome.cleanup !== "confirmed") { ctx.unclosed = true; throw new AuthFail("dws_cleanup_pending"); }
    if (launch.invocationDir) try { rmSync(launch.invocationDir, { recursive: true, force: true }); } catch { /* best effort */ }
    const stopped = ctx.stopped();
    if (stopped) throw stopped;
    return outcome;
  }
}

function cleanExit(outcome: PersonalProcessOutcome): boolean {
  return outcome.processStatus === "completed" && outcome.returncode === 0;
}
function toIdentity(identity: { subjectId: string; displayName: string; organizationId: string }): PersonalExternalIdentity {
  return { subjectId: identity.subjectId, displayName: identity.displayName, organizationId: identity.organizationId };
}
