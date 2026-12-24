import { execFile } from "node:child_process";
import { lstat, opendir, statfs } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { suppressedErrors } from "./logger.ts";

const execute = promisify(execFile);
async function journal(args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execute("/usr/bin/journalctl", ["--no-pager", ...args], {
      timeout: 3000, maxBuffer: 128 * 1024, env: { LC_ALL: "C", PATH: "/usr/bin:/bin" },
    });
    return stderr.trim() ? null : stdout.trim();
  } catch { return null; }
}

export async function linuxJournal(read = journal) {
  const [usage, ...units] = await Promise.all([
    read(["--disk-usage"]),
    ...["voxloom-serve", "voxloom-console", "voxloom-agent-executor"].map(async unit => {
      const output = await read(["--unit=" + unit + ".service", "--since=-1h", "--priority=warning",
        "--lines=500", "--output=json", "--output-fields=PRIORITY"]);
      if (output === null) return { unit, count: null };
      if (!output || output === "-- No entries --") return { unit, count: 0 };
      const lines = output.split("\n");
      return { unit, count: lines.every(line => line.startsWith("{")) ? lines.length : null };
    }),
  ] as const);
  return { usage: usage?.match(/take up ([\d.]+[KMGTPE]?B?) /)?.[1] ?? null, units };
}

export async function collectStorage(root: string) {
  const totals = { logs: 0, traces: 0, events: 0, audit: 0, archives: 0 };
  let partial = false, remaining = 50000;
  const disk = await statfs(root).then(s => ({
    available: s.bavail * s.bsize, total: s.blocks * s.bsize,
    inodesFree: s.files > 0 ? s.ffree : null,
  })).catch(() => null);
  const linux = process.platform === "linux" ? linuxJournal() : null;
  type Group = "logs" | "traces" | "events" | "audit";
  async function scan(path: string, group: Group | "users", depth: number): Promise<void> {
    if (remaining <= 0) { partial = true; return; }
    try {
      const dir = await lstat(path);
      if (!dir.isDirectory()) { partial = true; return; }
      for await (const entry of await opendir(path)) {
        if (--remaining < 0) { partial = true; break; }
        const file = join(path, entry.name);
        if (entry.isSymbolicLink()) { partial = true; continue; }
        if (group === "users") {
          if (entry.isDirectory()) await scan(join(file, "skill-library"), "audit", 0);
        } else if (entry.isDirectory() && depth > 0) {
          await scan(file, group, depth - 1);
        } else if (entry.isFile()) {
          if (group === "audit" && !/^audit(?:-\d+-[a-f0-9-]+)?\.jsonl$/.test(entry.name)) continue;
          const size = await lstat(file).then(s => s.size).catch(() => { partial = true; return 0; });
          totals[group === "audit" && entry.name !== "audit.jsonl" ? "archives" : group] += size;
        }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true; }
  }
  await Promise.all([
    scan(join(root, "logs"), "logs", 1), scan(join(root, "traces"), "traces", 2),
    scan(join(root, "run-events"), "events", 1), scan(join(root, "skill-library"), "audit", 0),
    scan(join(root, "users"), "users", 0),
  ]);
  return { platform: process.platform, disk, totals, partial, journal: await linux, suppressed: suppressedErrors(), at: Date.now() };
}

let cached: { root: string; until: number; result: ReturnType<typeof collectStorage> } | undefined;
export function storageSnapshot(root: string) {
  if (!cached || cached.root !== root || Date.now() >= cached.until) {
    cached = { root, until: Date.now() + 15_000, result: collectStorage(root) };
  }
  return cached.result;
}
