/**
 * Startup-only CLI build contract check. The manifest `versions` pin names the CLI releases a
 * plugin was developed against; the sha256 dependency binding stays the enforcement boundary, so
 * these reports are logged and never gate execution.
 */
import { verifyFixedFile, type FixedFileResult } from "../accounts/personal-tools/dws-binary.ts";

export type DeploymentCliVersionState = "match" | "mismatch" | "unknown";
type FixedFileFailure = Extract<FixedFileResult, { ok: false }>["reason"];

export interface DeploymentCliVersionProbe {
  pluginId: string;
  /** Operator-supplied CLI pinned by the deployment binding; never resolved from PATH. */
  path: string;
  sha256: string;
  expectedVersions: readonly string[];
}

/** Carries no raw CLI text: version banners include URLs and other host detail. */
export interface DeploymentCliVersionReport {
  pluginId: string;
  state: DeploymentCliVersionState;
  expected: readonly string[];
  observed: string | null;
  exitCode: number | null;
  timedOut: boolean;
  /** Closed vocabulary from verifyFixedFile; null once the binary was verified and executed. */
  failure: FixedFileFailure | null;
}

const PROBE_ARGV = ["version"] as const;
const OUTPUT_CAP = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 2_000;
const KILL_GRACE_MS = 250;
const ISOLATED_ENV = { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: "/var/empty" };

/**
 * First dotted `x.y.z` token, tolerating the `v` prefix some CLIs print. Dates, two-part numbers,
 * four-part addresses and non-semver suffixes (`1.1.1k`) stay unreadable: a build we cannot name is
 * reported as unknown rather than silently matching a pin.
 */
const versionToken = /(?:^|[^0-9A-Za-z.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![0-9A-Za-z.])/u;

export function extractCliVersion(text: string): string | null {
  return versionToken.exec(text)?.[1] ?? null;
}

function assess(expected: readonly string[], observed: string | null): DeploymentCliVersionState {
  if (observed === null) return "unknown";
  return expected.includes(observed) ? "match" : "mismatch";
}

/** A blocked CLI often keeps its own pipe open through a child process, so the whole group goes. */
function stopTree(child: ReturnType<typeof Bun.spawn>): void {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch { /* already gone, or not a group leader on this platform */ }
  try {
    child.kill("SIGKILL");
  } catch { /* already gone */ }
}

const after = (ms: number): Promise<null> => new Promise(resolve => setTimeout(resolve, ms, null));

type Settled = { text: string; exitCode: number | null };

/** After a kill the CLI may still have flushed its banner; take what arrived within a short grace. */
async function recover(child: ReturnType<typeof Bun.spawn>, work: Promise<Settled>): Promise<Settled> {
  stopTree(child);
  return await Promise.race([work, after(KILL_GRACE_MS)]) ?? { text: "", exitCode: null };
}

async function probeOne(probe: DeploymentCliVersionProbe, timeoutMs: number): Promise<DeploymentCliVersionReport> {
  const report = (state: DeploymentCliVersionState, observed: string | null, exitCode: number | null, timedOut: boolean, failure: FixedFileFailure | null = null): DeploymentCliVersionReport =>
    ({ pluginId: probe.pluginId, state, expected: probe.expectedVersions, observed, exitCode, timedOut, failure });
  // Nothing unverified is ever executed, even though a drifted binary only affects this log line.
  const verified = verifyFixedFile({ path: probe.path, sha256: probe.sha256, executable: true, canonical: true });
  if (!verified.ok) return report("unknown", null, null, false, verified.reason);
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([probe.path, ...PROBE_ARGV], { env: ISOLATED_ENV, cwd: "/", stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch {
    return report("unknown", null, null, false);
  }
  const capture = async (stream: unknown): Promise<string> => (await new Response(stream as ReadableStream<Uint8Array>).text()).slice(0, OUTPUT_CAP);
  const work: Promise<Settled> = Promise.all([capture(child.stdout), capture(child.stderr), child.exited])
    .then(([stdout, stderr, exitCode]) => ({ text: `${stdout}\n${stderr}`, exitCode: exitCode as number }));
  // Neither a hung stream nor a stream kept open by a surviving child may leave this promise pending.
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
  const raced = await Promise.race([work, guard]);
  clearTimeout(timer);
  const settled = raced === null ? await recover(child, work) : raced;
  const observed = extractCliVersion(settled.text);
  if (raced === null && observed === null) return report("unknown", null, settled.exitCode, true);
  return report(assess(probe.expectedVersions, observed), observed, settled.exitCode, raced === null);
}

/** Plugins without a manifest pin and hosts without a configured binary cost no subprocesses. */
export async function probeDeploymentCliVersions(probes: Iterable<DeploymentCliVersionProbe>, options: { timeoutMs?: number } = {}): Promise<DeploymentCliVersionReport[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const wanted = [...probes].filter(probe => probe.expectedVersions.length > 0 && probe.path !== "" && probe.sha256 !== "");
  return Promise.all(wanted.map(probe => probeOne(probe, timeoutMs)));
}

export function deploymentCliVersionWarning(report: DeploymentCliVersionReport): string {
  const expected = report.expected.join("|");
  if (report.state === "match") return `cli version ${report.observed} matches the manifest pin (${expected})`;
  if (report.state === "mismatch") return `cli version ${report.observed} does not match the manifest pin (${expected}); execution is not blocked, but the protocol may differ`;
  if (report.failure !== null) {
    const reason = report.failure === "mismatch" ? "no longer matches its pinned digest" : "is not a canonical verified file";
    return `cli version not probed: the bound binary ${reason}; expected ${expected}`;
  }
  if (report.timedOut) return `cli version probe timed out; expected ${expected}`;
  return `cli version unreadable${report.exitCode === null ? "" : ` (exit ${report.exitCode})`}; expected ${expected}`;
}
