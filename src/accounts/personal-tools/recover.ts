import { pluginIdSchema } from '../../plugins/model.ts';
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { PersonalControlError, PersonalControlStore, PersonalRecoveryError, type PersonalRecoveryEvidence } from "./control-store.ts";
import { createPersonalCredentialDirs } from "./credential-dirs.ts";
import { probeProcessGroup, readBootId, readBootTimeMs, readProcessIdentity, type ProcessIdentity } from "./process-evidence.ts";

/**
 * Operator recovery of a provider claim left occupied by a crash or an unconfirmed process closure. Run it as the
 * admin uid that owns the platform root, with the console STOPPED: opening the store expires live auth sessions, and
 * SQLite exposes no "another process has it open" signal beyond an in-flight write lock, which is probed below.
 * Limit: the group probe only sees the recorded process group. A `setsid` grandchild escapes it, so "group gone" does
 * not prove no DWS process remains; for that reason operation claims are not recoverable here (UNSUPPORTED_CLAIM).
 * It never kills anything; it only releases when the store's own records prove every process predates this boot, or (same boot) that the recorded process group is gone and its leader pid is absent or was recycled.
 */
export type PersonalRecoverCode =
  | "recovered" | "would_recover" | "nothing_to_recover" | "invalid_input" | "not_admin" | "console_running"
  | "evidence_mismatch" | "process_not_verified_gone" | "store_needs_migration" | "unsupported_claim" | "boot_time_unavailable" | "store_unavailable";
export interface PersonalRecoverReport {
  ok: boolean; code: PersonalRecoverCode; userId: string; provider: string; dryRun: boolean;
  intentsClosed: number; generationsRemoved: number; cleanupFailed: boolean; message: string;
  /** Dry run only: live auth sessions the real run's store open would expire first. */
  sessionsExpiredOnOpen?: number;
}
export interface PersonalRecoverDeps {
  uid?: () => number;
  bootTimeMs?: () => number;
  /** Boot id observed now (Linux boot_id); null when unknown. */
  bootId?: () => string | null;
  /** Identity of the process holding a pid now; null when none. Must throw when it cannot tell. */
  readIdentity?: (pid: number) => ProcessIdentity | null;
  probeGroup?: (pgid: number) => "gone" | "present";
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MESSAGES: Record<PersonalRecoverCode, string> = {
  recovered: "claim released and local candidate credentials cleaned up; provider authorization was not revoked",
  would_recover: "dry run: claim would be released and candidate state cleaned up; nothing changed",
  nothing_to_recover: "no occupied provider claim",
  invalid_input: "invalid user id or plugin id",
  not_admin: "must run as the admin uid that owns the platform root",
  console_running: "the control store is busy; stop the console first",
  evidence_mismatch: "recorded processes do not match the evidence; refusing",
  process_not_verified_gone: "cannot prove the recorded processes ended before this boot; refusing (nothing was killed)",
  store_needs_migration: "the control store needs a migration or SQLite recovery that a dry run must not perform; start the console once, or run without --dry-run",
  unsupported_claim: "this claim is not recoverable by this command",
  boot_time_unavailable: "cannot determine this boot's start time; refusing",
  store_unavailable: "control store unavailable",
};

export { readBootTimeMs };

function report(code: PersonalRecoverCode, userId: string, provider: string, dryRun: boolean,
  extra: Partial<Pick<PersonalRecoverReport, "intentsClosed" | "generationsRemoved" | "cleanupFailed" | "sessionsExpiredOnOpen">> = {}): PersonalRecoverReport {
  return { ok: code === "recovered" || code === "would_recover", code, userId, provider, dryRun,
    intentsClosed: 0, generationsRemoved: 0, cleanupFailed: false, ...extra, message: MESSAGES[code] };
}

/** True when another connection holds a lock that blocks an exclusive transaction right now. */
function storeBusy(file: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(file);
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN EXCLUSIVE"); db.exec("ROLLBACK");
    return false;
  } catch { return true; } finally { try { db?.close(); } catch { /* ignore */ } }
}

export function runPersonalRecover(input: { root: string; userId: string; provider: string; dryRun: boolean },
  deps: PersonalRecoverDeps = {}): PersonalRecoverReport {
  const { userId, provider, dryRun } = input;
  const shown = UUID.test(userId) ? userId : "invalid";
  if (!UUID.test(userId) || !pluginIdSchema.safeParse(provider).success) return report("invalid_input", shown, pluginIdSchema.safeParse(provider).success ? provider : "invalid", dryRun);
  let root: string;
  try {
    root = realpathSync(input.root);
    if (statSync(root).uid !== (deps.uid ?? (() => process.geteuid?.() ?? -1))()) return report("not_admin", userId, provider, dryRun);
  } catch (error) {
    // A data directory that does not exist holds no store: nothing to recover (and nothing is created).
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return report("nothing_to_recover", userId, provider, dryRun);
    return report("store_unavailable", userId, provider, dryRun);
  }
  const file = join(root, "control", "personal-tools.sqlite");
  if (!existsSync(file)) return report("nothing_to_recover", userId, provider, dryRun);
  // A dry run never opens the file writable: no busy probe (it needs a write connection), no migration, no session expiry.
  if (!dryRun && storeBusy(file)) return report("console_running", userId, provider, dryRun);
  let store: PersonalControlStore | undefined;
  try {
    store = dryRun ? PersonalControlStore.openReadOnly(root) : PersonalControlStore.open(root, { isUserEnabled: () => true });
    const plan = store.inspectProviderClaim(userId, provider);
    if (!plan) return report("nothing_to_recover", userId, provider, dryRun);
    let bootTimeMs: number;
    try { bootTimeMs = (deps.bootTimeMs ?? readBootTimeMs)(); } catch { return report("boot_time_unavailable", userId, provider, dryRun); }
    let processes: PersonalRecoveryEvidence["processes"];
    try {
      // Observation only (signal 0 and a /proc or ps read); this command never signals or kills anything.
      processes = plan.intents.map((i) => {
        const base = { nonce: i.nonce, supervisorHandle: i.supervisorHandle, osPgid: i.osPgid, osStartFingerprint: i.osStartFingerprint };
        if (i.osPgid === null) return base;
        return { ...base, group: (deps.probeGroup ?? probeProcessGroup)(i.osPgid),
          leaderFingerprint: ((deps.readIdentity ?? readProcessIdentity)(i.osPgid))?.fingerprint ?? null };
      });
    } catch { return report("process_not_verified_gone", userId, provider, dryRun); }
    const evidence: PersonalRecoveryEvidence = { ticket: plan.ticket, bootTimeMs, bootId: (deps.bootId ?? readBootId)(), processes };
    if (dryRun) {
      const dry = store.dryRunRecoverProviderClaim(userId, provider, evidence);
      return report("would_recover", userId, provider, true,
        { intentsClosed: dry.intentsClosed, generationsRemoved: dry.generations.length, sessionsExpiredOnOpen: dry.sessionsExpiredOnOpen });
    }
    const result = store.recoverProviderClaim(userId, provider, evidence);
    // Only candidate generations; the active generation directory is never named here.
    const dirs = createPersonalCredentialDirs(root); let removed = 0; let cleanupFailed = false;
    for (const generation of result.generations) {
      try { if (dirs.removeGenerationDir(userId, provider, generation)) removed += 1; store.releaseBindingPluginResources(userId,provider,generation); } catch { cleanupFailed = true; }
    }
    return report("recovered", userId, provider, false, { intentsClosed: result.intentsClosed, generationsRemoved: removed, cleanupFailed });
  } catch (error) {
    if (error instanceof PersonalRecoveryError) {
      return report(error.reason === "STORE_BUSY" ? "console_running" : error.reason.toLowerCase() as PersonalRecoverCode, userId, provider, dryRun);
    }
    return report("store_unavailable", userId, provider, dryRun);
  } finally { try { store?.close(); } catch { /* ignore */ } }
}

export function renderPersonalRecover(r: PersonalRecoverReport): string {
  const detail = r.ok ? ` (intents closed: ${r.intentsClosed}, candidate generations ${r.dryRun ? "to remove" : "removed"}: ${r.generationsRemoved}${r.cleanupFailed ? ", cleanup failed: remove manually" : ""}${r.sessionsExpiredOnOpen ? `, live auth sessions that would expire on open: ${r.sessionsExpiredOnOpen}` : ""})` : "";
  return `${r.code}: user ${r.userId} provider ${r.provider}: ${r.message}${detail}`;
}
