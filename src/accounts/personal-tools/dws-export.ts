import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PersonalControlStore } from "./control-store.ts";
import { PersonalControlError } from "./control-validation.ts";
import { CREDENTIAL_KEY, dwsAuthExpired, HOST_PRE_START } from "./dws-driver.ts";
import type { DwsInflightRegistry } from "./dws-inflight.ts";
import type { PersonalProviderClaim } from "./model.ts";
import { PersonalProcessHostError, type PersonalProcessOutcome } from "./process-host.ts";
import { buildDwsLaunch } from "./provider-runner.ts";
import { DWS_EXPORT_OUTPUT_BYTES, type DwsProviderRuntime } from "./provider-runtime.ts";

/**
 * One DWS command for one user's own login, for the DingTalk knowledge-base import (root process, no model involved).
 * It differs from the chat action driver in three ways only: there is no operation record (the claim is a "health"
 * claim armed with armHealth, the same path account checks use), the claim is held for this ONE call and released
 * right after (chat DWS actions wait at most one document), and stdout may carry up to 16 MiB of document content
 * (the chat actions keep their 64 KB result bound). Binary verification, the launch plan (sandboxed or not), the
 * environment and the credential directory all come from the same pieces the driver uses.
 */
export type DwsExportCode =
  | "dws_login_required" | "dws_auth_expired" | "dws_not_ready" | "dws_busy" | "dws_cleanup_pending" | "dws_cancelled"
  | "dws_timeout" | "dws_exec_failed" | "dws_output_unparsed" | "dws_output_too_large" | "dws_rate_limited" | "dws_no_permission";

export class DwsExportError extends Error {
  constructor(readonly code: DwsExportCode) { super(code); this.name = "DwsExportError"; }
}

/** Replaced (as a substring of any argv element) with a private scratch directory under the user's DWS tmp. */
export const DWS_SCRATCH = "{scratch}";

export interface DwsExportOptions {
  signal: AbortSignal;
  /** Per-call process lifetime (default 120 s; downloads pass more). */
  timeoutMs?: number;
  /** Create a scratch directory (for `--output`), returned in the result and removed by `dispose()`. */
  scratch?: boolean;
  /** How long to wait for a busy provider (a chat DWS action in flight) before dws_busy. Default 60 s. */
  claimWaitMs?: number;
}
export interface DwsExportResult {
  value: unknown;
  scratchDir: string | null;
  /** Removes the scratch directory. Always call it. */
  dispose(): void;
}
export interface DwsExportRunner {
  run(userId: string, argv: readonly string[], options: DwsExportOptions): Promise<DwsExportResult>;
}

const DEFAULT_LIFETIME_MS = 120_000;
const SELECTOR_PART = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
// LIVE-CAPTURE: wording of throttling and access errors is not captured yet; matched on stderr and on the JSON error fields only.
const RATE_LIMITED = /\b429\b|rate[\s_-]?limit|too\s+many\s+requests|throttl|限流|频率|请求过于频繁|QPS/i;
const NO_PERMISSION = /accessDenied|forbidden|permission\s+denied|no\s+permission|not\s*found|NodeNotExist|notExist|无权|没有权限|不存在|已删除|已被删除/i;

function dropCredentialKeys(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => dropCredentialKeys(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__" || CREDENTIAL_KEY.test(key)) continue;
    out[key] = dropCredentialKeys(item, depth + 1);
  }
  return out;
}
function errorText(body: unknown): string {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "";
  const record = body as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["error", "errorMessage", "message", "msg", "errorCode", "error_code", "code", "errcode"]) {
    const item = record[key];
    if (typeof item === "string" || typeof item === "number") parts.push(String(item));
    else if (item !== null && typeof item === "object") parts.push(JSON.stringify(item).slice(0, 500));
  }
  return parts.join(" ");
}
function classifyFailure(stderr: string, body: unknown): DwsExportCode {
  if (dwsAuthExpired(stderr, body)) return "dws_auth_expired";
  const text = `${stderr.slice(0, 4000)}\n${errorText(body)}`;
  if (RATE_LIMITED.test(text)) return "dws_rate_limited";
  if (NO_PERMISSION.test(text)) return "dws_no_permission";
  return "dws_exec_failed";
}
function privateDir(path: string): boolean {
  try { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new DwsExportError("dws_cancelled"));
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new DwsExportError("dws_cancelled")); };
  signal.addEventListener("abort", onAbort, { once: true });
});

export interface DwsExportRunnerOptions {
  store: PersonalControlStore;
  runtime: DwsProviderRuntime;
  inflight?: DwsInflightRegistry;
  clock?: () => number;
}

export function createDwsExportRunner(options: DwsExportRunnerOptions): DwsExportRunner {
  const { store, runtime } = options;
  const clock = options.clock ?? Date.now;

  async function claim(userId: string, signal: AbortSignal, waitMs: number): Promise<PersonalProviderClaim> {
    const until = clock() + waitMs;
    for (;;) {
      if (signal.aborted) throw new DwsExportError("dws_cancelled");
      try { return store.claimProvider(userId, "dws", "health"); }
      catch (error) {
        // A busy provider (a chat action, an auth session, an account check) is CONFLICT; anything else is not retried.
        if (!(error instanceof PersonalControlError) || error.code !== "CONFLICT") throw new DwsExportError("dws_login_required");
        if (clock() >= until) throw new DwsExportError("dws_busy");
        await sleep(1000, signal);
      }
    }
  }

  async function run(userId: string, argv: readonly string[], opts: DwsExportOptions): Promise<DwsExportResult> {
    if (opts.signal.aborted) throw new DwsExportError("dws_cancelled");
    const handle = options.inflight?.begin(userId);
    const signal = handle ? AbortSignal.any([opts.signal, handle.signal]) : opts.signal;
    let scratchDir: string | null = null;
    let launchInvocationDir: string | undefined;
    const dispose = () => {
      if (scratchDir) try { rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best effort */ }
      if (launchInvocationDir) try { rmSync(launchInvocationDir, { recursive: true, force: true }); } catch { /* best effort */ }
    };
    try {
      let mode: "unsandboxed" | "sandboxed";
      try {
        const readiness = runtime.readiness();
        if (!readiness.ready) throw new DwsExportError("dws_not_ready");
        mode = readiness.runMode;
      } catch (error) { throw error instanceof DwsExportError ? error : new DwsExportError("dws_not_ready"); }
      const binary = runtime.verifyBinary();
      if (!binary.ok) throw new DwsExportError("dws_not_ready");
      const host = runtime.exportHost;
      if (!host) throw new DwsExportError("dws_not_ready");

      const account = store.accounts(userId).find(item => item.provider === "dws");
      if (!account || account.state !== "connected" || !account.identity?.organizationId
        || !SELECTOR_PART.test(account.identity.organizationId) || !SELECTOR_PART.test(account.identity.subjectId)) throw new DwsExportError("dws_login_required");
      const generation = account.generation;
      const dir = join(runtime.dirs.root, userId, "dws", `generation-${generation}`);
      if (!privateDir(dir)) throw new DwsExportError("dws_login_required");
      if (opts.scratch) {
        scratchDir = join(dir, "tmp", `kbx-${randomUUID()}`);
        mkdirSync(scratchDir, { mode: 0o700, recursive: true });
      }
      const args = [...argv].map(arg => (scratchDir ? arg.split(DWS_SCRATCH).join(scratchDir) : arg));
      const fullArgv = ["--profile", `${account.identity.organizationId}:${account.identity.subjectId}`, ...args];
      let launch;
      try {
        launch = buildDwsLaunch({
          mode, binary, dir, argv: fullArgv, deadline: clock() + (opts.timeoutMs ?? DEFAULT_LIFETIME_MS),
          env: runtime.env,
          ...(mode === "sandboxed" ? { temporaryRoot: runtime.dirs.ensureInvocationRoot() } : {}),
        });
      } catch { throw new DwsExportError("dws_login_required"); }
      launchInvocationDir = launch.invocationDir;

      const held = await claim(userId, signal, opts.claimWaitMs ?? 60_000);
      let intent;
      try { intent = store.armHealth(held, generation); }
      catch {
        try { store.releaseClaim(held); } catch { /* stays held; never forced */ }
        throw new DwsExportError("dws_login_required");
      }
      let outcome: PersonalProcessOutcome | null = null;
      let notStarted = false;
      try {
        outcome = await host.run({
          intent, runId: `dws-export-${randomUUID()}`, prepared: launch.prepared, deadlineAt: launch.deadlineAt,
          signal, outputLimitBytes: DWS_EXPORT_OUTPUT_BYTES,
        });
        if (outcome.cleanup !== "confirmed") outcome = await host.reconcile(intent);
      } catch (error) {
        if (outcome === null && error instanceof PersonalProcessHostError && HOST_PRE_START.has(error.code)) notStarted = true;
        else outcome = null;
      }
      if (notStarted) {
        try { store.acknowledgeClaimClosed(intent); store.releaseClaim(held); } catch { /* stays held */ }
        throw new DwsExportError(signal.aborted ? "dws_cancelled" : "dws_exec_failed");
      }
      if (!outcome || outcome.cleanup !== "confirmed") {
        // Closure is unproven: the claim and the armed intent stay; recovery owns them.
        scratchDir = null; launchInvocationDir = undefined;
        throw new DwsExportError("dws_cleanup_pending");
      }
      try { store.releaseClaim(held); } catch { /* confirmed closed; a stuck release is an operator concern */ }
      if (launchInvocationDir) try { rmSync(launchInvocationDir, { recursive: true, force: true }); } catch { /* best effort */ }
      launchInvocationDir = undefined;
      let value: unknown;
      try { value = classify(outcome, signal); } catch (error) { dispose(); scratchDir = null; throw error; }
      const kept = scratchDir;
      scratchDir = null; // ownership passes to the caller's dispose()
      return { value, scratchDir: kept, dispose: bindDispose(kept) };
    } catch (error) {
      dispose();
      throw error;
    } finally {
      handle?.end();
    }
  }

  return { run };
}

function bindDispose(dir: string | null): () => void {
  return () => { if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
}

function classify(outcome: PersonalProcessOutcome, signal: AbortSignal): unknown {
  const clean = outcome.processStatus === "completed" && outcome.returncode === 0;
  if (outcome.publicError === "START_UNCONFIRMED") throw new DwsExportError("dws_exec_failed");
  if (outcome.processStatus === "cancelled" || outcome.authority !== "valid" || (signal.aborted && !clean)) throw new DwsExportError("dws_cancelled");
  if (outcome.processStatus === "timeout") throw new DwsExportError("dws_timeout");
  let body: unknown = null;
  let parsed = false;
  if (!outcome.truncated) { try { body = JSON.parse(outcome.stdout.trim()); parsed = true; } catch { /* not JSON */ } }
  if (!clean) throw new DwsExportError(classifyFailure(outcome.stderr, body));
  if (outcome.truncated) throw new DwsExportError("dws_output_too_large");
  if (!parsed || body === null || typeof body !== "object") throw new DwsExportError("dws_output_unparsed");
  // LIVE-CAPTURE: assumes a logical failure is JSON `success:false` (and/or an error field) with exit 0, as the chat driver does.
  if (!Array.isArray(body) && (body as Record<string, unknown>).success === false) throw new DwsExportError(classifyFailure("", body));
  return dropCredentialKeys(body);
}
