import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PersonalAction } from "@aerie/agent-core/general-personal-tools";
import type { PersonalActionDriver, PersonalExecutionEvent } from "./action-driver.ts";
import { preparePersonalAction } from "./actions.ts";
import type { PersonalControlStore } from "./control-store.ts";
import { PersonalProcessHostError, type PersonalProcessOutcome } from "./process-host.ts";
import type { DwsInflightRegistry } from "./dws-inflight.ts";
import type { DwsProviderRuntime } from "./provider-runtime.ts";
import { buildDwsLaunch } from "./provider-runner.ts";
import type { PersonalProcessIntent, PersonalProviderClaim } from "./model.ts";

/**
 * Fixed machine codes this driver can yield. Never a path, argv, stderr, provider text or store detail.
 */
export const DWS_DRIVER_CODES = Object.freeze([
  "personal_provider_unavailable", "personal_action_invalid", "personal_operation_released", "personal_release_refused",
  "dws_not_ready", "dws_account_changed", "dws_credentials_missing", "dws_approval_required", "dws_busy",
  "dws_exec_failed", "dws_output_unparsed", "dws_auth_expired", "dws_timeout", "dws_cleanup_pending",
] as const);
export type DwsDriverCode = typeof DWS_DRIVER_CODES[number];

const DWS_ACTIONS = new Set(["dws.doc.search", "dws.doc.fetch", "dws.todo.self.create", "dws.chat.messages"]);
const READ_LIFETIME_MS = 45_000;
const WRITE_LIFETIME_MS = 60_000;
const OUTPUT_LIMIT_BYTES = 1_048_576;
/** Serialized business result ceiling and structural bounds. */
export const DWS_RESULT_MAX_BYTES = 64 * 1024;
export const DWS_RESULT_MAX_DEPTH = 8;
const SELECTOR_PART = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
/** Keys that look like credentials are dropped at any depth. */
export const CREDENTIAL_KEY = /token|secret|cookie|authorization|password|passwd|credential|api[_-]?key/i;
/**
 * LIVE-CAPTURE: heuristics for "the login is no longer valid"; the real wording is not captured yet.
 * READS may use the broad pattern, but only against STDERR (never stdout or a JSON body, where business text such as a
 * task id "t-401" or "unauthorized" in a title would match) plus a structured auth code.
 */
const AUTH_EXPIRED = /not\s+logged\s+in|login\s+(has\s+)?(expired|required|invalid)|(token|session|credential|authorization)s?\s+(has\s+|have\s+)?(expired|invalid)|expired\s+(token|login|session|credential)|unauthenticated|unauthorized|re-?login|auth(entication)?\s+required|dws\s+auth\s+login|\b401\b/i;
/**
 * WRITES: a pre-flight rejection is claimed only for a non-zero exit whose stderr has a LINE that BEGINS with a specific
 * auth error phrase. LIVE-CAPTURE: align with the captured wording.
 */
const AUTH_EXPIRED_LINE = /^\s*(?:error:\s*)?(?:not\s+logged\s+in|authentication\s+required|login\s+(?:has\s+)?(?:expired|required)|(?:token|session)\s+(?:has\s+)?expired)\b/im;
/** Structured codes (JSON `error_code` / `code`) that mean an invalid login. Compared whole, never as free text. */
const AUTH_CODES = new Set(["AUTH_EXPIRED", "AUTH_REQUIRED", "TOKEN_EXPIRED", "NOT_LOGGED_IN", "UNAUTHENTICATED", "UNAUTHORIZED", "401"]);
function authCode(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return [record.error_code, record.code].some((c) => (typeof c === "string" || typeof c === "number") && AUTH_CODES.has(String(c).toUpperCase()));
}
/** Read-side auth-expiry check shared with the DingTalk export runner: stderr only, plus a structured auth code in the JSON body. */
export function dwsAuthExpired(stderr: string, body: unknown): boolean { return AUTH_EXPIRED.test(stderr) || authCode(body); }
export const HOST_PRE_START = new Set(["INVALID_INPUT", "NOT_READY", "CANCELLED", "START_DENIED"]);

export interface DwsActionDriverOptions {
  store: PersonalControlStore;
  runtime: DwsProviderRuntime;
  clock?: () => number;
  /** Test seam for the per-process lifetime (default 45 s read, 60 s write). */
  lifetimeMs?: { read?: number; write?: number };
  /** Shared with the account lifecycle: revoke aborts and awaits operations registered here. */
  inflight?: DwsInflightRegistry;
}

function failed(code: DwsDriverCode): PersonalExecutionEvent { return { kind: "failed", payload: { error_code: code } } as PersonalExecutionEvent; }
function unknown(code: DwsDriverCode): PersonalExecutionEvent { return { kind: "unknown_outcome", payload: { error_code: code } } as PersonalExecutionEvent; }
function cancelled(): PersonalExecutionEvent { return { kind: "cancelled", payload: {} } as PersonalExecutionEvent; }

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Depth/size/credential-bounded copy of parsed JSON. Strings and collections are capped per attempt. */
function sanitize(value: unknown, depth: number, cap: { string: number; items: number }, state: { cut: boolean }): Json {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    if (value.length <= cap.string) return value;
    state.cut = true; return value.slice(0, cap.string);
  }
  if (depth >= DWS_RESULT_MAX_DEPTH) { state.cut = true; return null; }
  if (Array.isArray(value)) {
    if (value.length > cap.items) state.cut = true;
    return value.slice(0, cap.items).map((item) => sanitize(item, depth + 1, cap, state));
  }
  if (typeof value === "object") {
    const out: { [key: string]: Json } = {};
    let count = 0;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === "__proto__" || CREDENTIAL_KEY.test(key)) continue;
      if (count >= cap.items) { state.cut = true; break; }
      out[key] = sanitize(item, depth + 1, cap, state); count += 1;
    }
    return out;
  }
  return null;
}
/** Exported for tests. Null when even the tightest bound cannot fit. */
export function boundDwsResult(value: unknown): { result: Json; truncated: boolean } | null {
  if (value === null || typeof value !== "object") return null;
  for (const cap of [{ string: 16_384, items: 100 }, { string: 4_096, items: 50 }, { string: 1_024, items: 20 }, { string: 256, items: 10 }]) {
    const state = { cut: false };
    const result = sanitize(value, 0, cap, state);
    if (Buffer.byteLength(JSON.stringify(result)) <= DWS_RESULT_MAX_BYTES) return { result, truncated: state.cut };
  }
  return null;
}

function privateDir(path: string): boolean {
  try { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}

/**
 * DWS action driver. It owns the release: the parent port skips `releaseOperation` for DWS actions
 * (`releasesOperation`) because `store.armOperation` releases the operation (and consumes the write approval)
 * in the SAME transaction that records the armed process intent, and a second release always conflicts.
 * Order: validate everything that cannot burn the fence (readiness, binary, account, generation dir, launch plan,
 * approval) -> claim -> arm (release + intent) -> host.run -> confirmed closure -> release the claim.
 */
export function createDwsActionDriver(options: DwsActionDriverOptions): PersonalActionDriver {
  const { store, runtime } = options;
  const clock = options.clock ?? Date.now;
  const lifetime = { read: options.lifetimeMs?.read ?? READ_LIFETIME_MS, write: options.lifetimeMs?.write ?? WRITE_LIFETIME_MS };

  async function* execute(input: Parameters<PersonalActionDriver["execute"]>[0]): AsyncGenerator<PersonalExecutionEvent> {
    if (!DWS_ACTIONS.has(input.action.actionId)) { yield failed("personal_provider_unavailable"); return; }
    let slot: string;
    try { slot = store.pluginCredentialProvider(input.userId, input.requestId, "dws"); }
    catch { yield failed("dws_account_changed"); return; }
    const handle = options.inflight?.begin(input.userId, slot);
    try {
      yield* body(input, slot, handle ? AbortSignal.any([input.signal, handle.signal]) : input.signal);
    } finally { handle?.end(); }
  }

  async function* body(input: Parameters<PersonalActionDriver["execute"]>[0], slot: string, signal: AbortSignal): AsyncGenerator<PersonalExecutionEvent> {
    const { userId, requestId, action } = input;
    if (signal.aborted) { yield cancelled(); return; }
    // Readiness and the binary hash are re-checked on every call; nothing is spawned when either fails.
    let mode: "unsandboxed" | "sandboxed";
    try {
      const readiness = runtime.readiness();
      if (!readiness.ready) { yield failed("dws_not_ready"); return; }
      mode = readiness.runMode;
    } catch { yield failed("dws_not_ready"); return; }
    const binary = runtime.verifyBinary();
    if (!binary.ok) { yield failed("dws_not_ready"); return; }

    // Everything below comes from the store's operation record, not from what the caller passed.
    let operation, assignment, account, approvalId: string | null = null;
    let prepared;
    try {
      operation = store.authoritativeOperation(userId, requestId, input.operation.operationId);
      if (operation.actionId !== action.actionId || operation.provider !== slot || operation.requestId !== requestId
        || operation.bindingGeneration === null) { yield failed("personal_action_invalid"); return; }
      // Native desktop credentials are scoped to the fixed twin transport; generic actions
      // must never look for a managed credential directory under a native-only slot.
      if(store.nativeDwsProfile(userId,slot,operation.bindingGeneration)) {yield failed("personal_provider_unavailable");return;}
      prepared = preparePersonalAction(operation.actionId, operation.normalizedArguments);
      assignment = store.authoritativeRequest(userId, requestId).runtimeAssignment;
      if (!assignment) { yield failed("personal_release_refused"); return; }
      account = store.accounts(userId).find((a) => a.provider === slot);
    } catch { yield failed("personal_action_invalid"); return; }
    const generation = operation.bindingGeneration;
    if (!account || account.state !== "connected" || account.generation !== generation || !account.identity?.organizationId
      || !SELECTOR_PART.test(account.identity.organizationId) || !SELECTOR_PART.test(account.identity.subjectId)) {
      yield failed("dws_account_changed"); return;
    }
    const selector = `${account.identity.organizationId}:${account.identity.subjectId}`;
    if (operation.releasedAt !== null) { yield failed("personal_operation_released"); return; }
    const write = prepared.effect === "write";
    if (write) {
      // Only a caller_exact operation with an approved, unexpired approval of the store may carry --yes.
      try {
        const approval = operation.approvalClass === "caller_exact" ? store.approvalForOperation(userId, requestId, operation.operationId) : null;
        if (!approval || approval.state !== "approved" || clock() >= approval.expiresAt) { yield failed("dws_approval_required"); return; }
        approvalId = approval.approvalId;
      } catch { yield failed("dws_approval_required"); return; }
    } else if (operation.approvalClass !== "admission") { yield failed("dws_approval_required"); return; }

    const dir = join(runtime.dirs.root, userId, slot, `generation-${generation}`);
    if (!privateDir(dir)) { yield failed("dws_credentials_missing"); return; }
    const argv = ["--profile", selector, ...prepared.argv, ...(write ? ["--yes"] : [])];
    let launch;
    try {
      const now = clock();
      launch = buildDwsLaunch({
        mode, binary, dir, argv, deadline: now + (write ? lifetime.write : lifetime.read),
        ...(mode === "sandboxed" ? { temporaryRoot: runtime.dirs.ensureInvocationRoot() } : {}),
      });
    } catch { yield failed("dws_credentials_missing"); return; }

    let claim: PersonalProviderClaim;
    try { claim = store.claimProvider(userId, slot, "operation"); } catch { yield failed("dws_busy"); return; }
    let intent: PersonalProcessIntent;
    try {
      intent = store.armOperation(claim, requestId, operation.operationId, assignment, operation.revision, approvalId);
    } catch {
      // The transaction rolled back: nothing was released or armed, so the claim can go.
      try { store.releaseClaim(claim); } catch { /* stays held; never forced */ }
      yield failed("personal_release_refused"); return;
    }

    let outcome: PersonalProcessOutcome | null = null;
    let notStarted = false;
    try {
      outcome = await runtime.host.run({
        intent, runId: `dws-op-${operation.operationId}`, prepared: launch.prepared, deadlineAt: launch.deadlineAt,
        signal, outputLimitBytes: OUTPUT_LIMIT_BYTES,
      });
      if (outcome.cleanup !== "confirmed") outcome = await runtime.host.reconcile(intent);
    } catch (error) {
      // Host errors thrown before the start gate prove no process exists for this private intent.
      if (outcome === null && error instanceof PersonalProcessHostError && HOST_PRE_START.has(error.code)) notStarted = true;
      else outcome = null;
    }
    if (notStarted) {
      try { store.acknowledgeClaimClosed(intent); store.releaseClaim(claim); } catch { /* stays held */ }
      yield signal.aborted ? cancelled() : failed("dws_exec_failed");
      return;
    }
    if (!outcome || outcome.cleanup !== "confirmed") {
      // Closure is unproven: keep the claim and the armed intent; recovery owns them. The effect may have happened.
      yield unknown("dws_cleanup_pending"); return;
    }
    try { store.releaseClaim(claim); } catch { /* confirmed closed; a stuck release is an operator concern */ }
    if (launch.invocationDir) try { rmSync(launch.invocationDir, { recursive: true, force: true }); } catch { /* best effort */ }
    yield classify(outcome, write, signal);
  }

  return {
    releasesOperation: (action: PersonalAction) => DWS_ACTIONS.has(action.actionId),
    execute,
  };
}

/** Terminal event for a closed process. For writes, anything short of exit 0 plus parsed JSON is unknown. */
function classify(outcome: PersonalProcessOutcome, write: boolean, signal: AbortSignal): PersonalExecutionEvent {
  const clean = outcome.processStatus === "completed" && outcome.returncode === 0;
  const interrupted = outcome.processStatus === "cancelled" || outcome.authority !== "valid" || (signal.aborted && !clean);
  if (outcome.publicError === "START_UNCONFIRMED") return write ? unknown("dws_exec_failed") : failed("dws_exec_failed");
  if (interrupted) return write ? unknown("dws_exec_failed") : cancelled();
  if (outcome.processStatus === "timeout") return write ? unknown("dws_timeout") : failed("dws_timeout");
  if (!clean) {
    if (write) {
      // Pre-flight only on a non-zero exit with an anchored stderr line; stdout and JSON are never consulted for a write.
      return typeof outcome.returncode === "number" && outcome.returncode !== 0 && AUTH_EXPIRED_LINE.test(outcome.stderr) ? failed("dws_auth_expired") : unknown("dws_exec_failed");
    }
    let body: unknown = null;
    try { body = JSON.parse(outcome.stdout.trim()); } catch { /* not JSON */ }
    return AUTH_EXPIRED.test(outcome.stderr) || authCode(body) ? failed("dws_auth_expired") : failed("dws_exec_failed");
  }
  const uncertain = (code: DwsDriverCode) => (write ? unknown(code) : failed(code));
  if (outcome.truncated) return uncertain("dws_output_unparsed");
  let parsed: unknown;
  try { parsed = JSON.parse(outcome.stdout.trim()); } catch { return uncertain("dws_output_unparsed"); }
  if (parsed === null || typeof parsed !== "object") return uncertain("dws_output_unparsed");
  // LIVE-CAPTURE: assumes DWS reports a logical failure as JSON `success:false` (and/or an `error` field) with exit 0.
  // The real result shapes of doc +search, doc +fetch and todo +remind (and any receipt id) are not captured yet;
  // the result is therefore forwarded generically, bounded and stripped of credential-like keys.
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(parsed) && record.success === false) {
    if (!write && authCode(record)) return failed("dws_auth_expired");
    return uncertain("dws_exec_failed");
  }
  const bounded = boundDwsResult(parsed);
  if (!bounded) return write ? ({ kind: "completed", payload: { result: null, truncated: true } } as PersonalExecutionEvent) : failed("dws_output_unparsed");
  return { kind: "completed", payload: bounded.truncated ? { result: bounded.result, truncated: true } : { result: bounded.result } } as PersonalExecutionEvent;
}
