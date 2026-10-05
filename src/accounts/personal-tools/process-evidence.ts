import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

/**
 * OS process evidence for operator recovery. Read-only and signal-0 only: nothing here ever kills or signals a process.
 *
 * Start-time fingerprint (identifies WHICH process owns a pid, so a recycled pid is detected):
 *  - Linux: /proc/<pid>/stat field 22 (starttime, clock ticks since boot), fingerprint `linux:<ticks>`. Exact, no spawn.
 *  - macOS: `ps -o pgid=,lstart= -p <pid>` with LC_ALL=C, fingerprint `ps:<lstart>`. Chosen over
 *    `sysctl kern.proc.pid` because that returns a binary kinfo_proc blob whose layout is not stable API; lstart has
 *    one-second resolution, which is acceptable because pid reuse inside the same second as the recorded spawn is
 *    exceptionally unlikely and the group probe must ALSO report ESRCH.
 * The fingerprint is only meaningful within one boot; the boot identity is recorded next to it.
 */
export interface ProcessIdentity { pgid: number; fingerprint: string }
export interface BootIdentity { bootId: string | null; bootTimeMs: number }

/** Start of the current boot in ms (seconds are floored, which is the conservative direction). */
export function readBootTimeMs(platform: NodeJS.Platform = process.platform): number {
  if (platform === "linux") {
    const match = /^btime\s+(\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    if (match) return Number(match[1]) * 1000;
  } else if (platform === "darwin") {
    const run = spawnSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" });
    const match = /sec\s*=\s*(\d+)/.exec(run.stdout ?? "");
    if (run.status === 0 && match) return Number(match[1]) * 1000;
  }
  throw new Error("boot time unavailable");
}

/** Linux boot_id when readable (changes on every boot), else null. Never throws. */
export function readBootId(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "linux") return null;
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;
  } catch { return null; }
}
export function readBootIdentity(platform: NodeJS.Platform = process.platform): BootIdentity {
  return { bootId: readBootId(platform), bootTimeMs: readBootTimeMs(platform) };
}

/**
 * Identity of the process currently holding `pid`: null when there is no such process; throws when the answer cannot be
 * determined (so a failed read is never mistaken for "gone").
 */
export function readProcessIdentity(pid: number, platform: NodeJS.Platform = process.platform): ProcessIdentity | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("invalid pid");
  if (platform === "linux") {
    let text: string;
    try { text = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return null;
      throw error;
    }
    // comm (field 2) may contain spaces and parentheses: split after the LAST ")". Then fields start at 3 (state).
    const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
    const pgrp = rest[2], start = rest[19];
    if (!pgrp || !start || !/^\d+$/.test(pgrp) || !/^\d+$/.test(start)) throw new Error("unparseable stat");
    return { pgid: Number(pgrp), fingerprint: `linux:${start}` };
  }
  if (platform === "darwin") {
    const run = spawnSync("ps", ["-o", "pgid=,lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C", PATH: "/bin:/usr/bin" } });
    if (run.error) throw run.error;
    const out = (run.stdout ?? "").trim();
    if (run.status === 1 && out === "") return null;
    const match = /^(\d+)\s+(.+)$/.exec(out);
    if (run.status !== 0 || !match) throw new Error("unparseable ps");
    return { pgid: Number(match[1]), fingerprint: `ps:${match[2]!.replace(/\s+/g, " ")}` };
  }
  throw new Error("process evidence unsupported on this platform");
}

/** `kill(-pgid, 0)`: ESRCH means no process has that group id; success or EPERM means something does (or may). */
export function probeProcessGroup(pgid: number): "gone" | "present" {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) throw new Error("invalid pgid");
  try { process.kill(-pgid, 0); return "present"; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "present";
    throw error;
  }
}

/**
 * Runtime's ProcessControlService spawns every unsupervised child `detached` (its own session and group, pgid === pid) but
 * exposes no pid in its snapshot. Read the group id from its record; any shape surprise yields null (no evidence).
 */
export function runtimeProcessGroupId(service: object, processId: string): number | null {
  try {
    const processes = (service as { processes?: Map<string, { processGroupId?: unknown }> }).processes;
    const id = processes?.get(processId)?.processGroupId;
    return typeof id === "number" && Number.isSafeInteger(id) && id > 1 ? id : null;
  } catch { return null; }
}
