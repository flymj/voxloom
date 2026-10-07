import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const common = join(import.meta.dir, "../deploy/agent-executor/common.sh");
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function reload(mode: "draining" | "pending" | "stuck" | "invalid" | "io", dryRun = false) {
  const work = mkdtempSync(join(tmpdir(), "voxloom-launchd-reload-"));
  try {
    const log = join(work, "calls");
    const result = spawnSync("/bin/bash", ["-c", `
set -euo pipefail
source ${quote(common)}
AE_DRY_RUN=${dryRun ? "1" : "0"}
voxloom_probe_log=${quote(log)}
voxloom_probe_mode=${quote(mode)}
launchctl() {
  printf '%s\\n' "$*" >> "$voxloom_probe_log"
  local count
  case "$1" in
    bootout) return 0 ;;
    print)
      count="$(awk '/^print / { n++ } END { print n+0 }' "$voxloom_probe_log")"
      [[ "$voxloom_probe_mode" == stuck ]] && return 0
      [[ "$voxloom_probe_mode" == draining && "$count" -le 2 ]] && return 0
      return 113 ;;
    bootstrap)
      count="$(awk '/^bootstrap / { n++ } END { print n+0 }' "$voxloom_probe_log")"
      if [[ "$voxloom_probe_mode" == invalid ]]; then printf 'Bootstrap failed: 78: Invalid configuration\\n' >&2; return 78; fi
      if [[ "$voxloom_probe_mode" == io || ( "$voxloom_probe_mode" == pending && "$count" -le 2 ) ]]; then
        printf 'Bootstrap failed: 5: Input/output error\\n' >&2; return 5
      fi
      if [[ "$voxloom_probe_mode" == draining ]]; then
        count="$(awk '/^print / { n++ } END { print n+0 }' "$voxloom_probe_log")"
        [[ "$count" -le 2 ]] && { printf 'Bootstrap failed: 5: Input/output error\\n' >&2; return 5; }
      fi
      return 0 ;;
    enable) return 0 ;;
    *) return 64 ;;
  esac
}
# Real service-manager calls are simulated; no system job or root-owned file is touched.
sleep() { printf 'wait\\n' >> "$voxloom_probe_log"; }
ae_reload_launchdaemon system/com.voxloom.agent-executor '/Library/LaunchDaemons/com.voxloom.agent-executor.plist'
`], { encoding: "utf8", timeout: 5_000 });
    let calls: string[] = [];
    try { calls = readFileSync(log, "utf8").trim().split("\n"); } catch { /* dry-run makes no calls */ }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

describe("macOS executor service reload", () => {
  test("waits for asynchronous removal before registering the replacement", () => {
    const result = reload("draining");
    expect(result.status).toBe(0);
    const bootstrap = result.calls.findIndex((call) => call.startsWith("bootstrap "));
    expect(result.calls.slice(0, bootstrap).filter((call) => call.startsWith("print "))).toHaveLength(3);
    expect(result.calls.filter((call) => call.startsWith("bootstrap "))).toHaveLength(1);
    expect(result.calls.at(-1)).toBe("enable system/com.voxloom.agent-executor");
  });

  test("retries bounded transient I/O failures when removal is not fully released", () => {
    const result = reload("pending");
    expect(result.status).toBe(0);
    expect(result.calls.filter((call) => call.startsWith("bootstrap "))).toHaveLength(3);
    expect(result.stderr).toBe("");
    expect(result.calls.at(-1)).toBe("enable system/com.voxloom.agent-executor");
  });

  test("fails without starting a replacement when removal never completes", () => {
    const result = reload("stuck");
    expect(result.status).not.toBe(0);
    expect(result.calls.some((call) => call.startsWith("bootstrap "))).toBe(false);
    expect(result.calls.filter((call) => call.startsWith("print ")).length).toBeLessThanOrEqual(50);
    expect(result.stderr).toContain("did not finish unloading");
  });

  test("preserves a non-transient startup error without retrying or enabling", () => {
    const result = reload("invalid");
    expect(result.status).toBe(78);
    expect(result.calls.filter((call) => call.startsWith("bootstrap "))).toHaveLength(1);
    expect(result.calls.some((call) => call.startsWith("enable "))).toBe(false);
    expect(result.stderr).toContain("Invalid configuration");
  });

  test("a persistent I/O failure remains a failure after the bounded retry", () => {
    const result = reload("io");
    expect(result.status).toBe(5);
    expect(result.calls.filter((call) => call.startsWith("bootstrap ")).length).toBeLessThanOrEqual(50);
    expect(result.calls.some((call) => call.startsWith("enable "))).toBe(false);
    expect(result.stderr).toContain("Input/output error");
  });

  test("dry-run describes the wait and reload without operating any service", () => {
    const result = reload("draining", true);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.stdout).toContain("wait");
    expect(result.stdout).toContain("+ launchctl bootstrap system /Library/LaunchDaemons/com.voxloom.agent-executor.plist");
  });
});
