import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "voxloom-compiled-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const sourceFreeCwd = join(root, "empty");
mkdirSync(sourceFreeCwd);
const binary = join(import.meta.dir, "..", "dist", "voxloom");
const environment = { PATH: process.env.PATH ?? "" };

function gitValue(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(`cannot inspect git state under ${cwd}`);
  return new TextDecoder().decode(result.stdout).trim();
}

const projectRoot = join(import.meta.dir, "..");
const projectManifest = JSON.parse(
  readFileSync(join(projectRoot, "package.json"), "utf8"),
) as { dependencies?: Record<string, unknown> };
const runtimeDependency = projectManifest.dependencies?.["@aerie/agent-core"];
if (typeof runtimeDependency !== "string" || !runtimeDependency.startsWith("file:")) {
  throw new Error("compiled smoke requires a file-backed Runtime dependency");
}
const runtimeSourcePackage = realpathSync(
  join(projectRoot, runtimeDependency.slice("file:".length)),
);
const runtimeSourceRoot = realpathSync(
  gitValue(runtimeSourcePackage, ["rev-parse", "--show-toplevel"]),
);
const expectedRuntimeRevision = gitValue(runtimeSourceRoot, ["rev-parse", "HEAD"]);

function inspectDescendants(
  rootPid: number,
): Array<{ pid: number; command: string }> {
  const result = Bun.spawnSync(["ps", "-Ao", "pid=,ppid=,comm="]);
  if (result.exitCode !== 0) throw new Error("cannot inspect compiled process tree");
  const rows = new TextDecoder()
    .decode(result.stdout)
    .split("\n")
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      return match === null
        ? []
        : [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }];
    });
  const descendantPids = new Set([rootPid]);
  const descendants: Array<{ pid: number; command: string }> = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendantPids.has(row.ppid) && !descendantPids.has(row.pid)) {
        descendantPids.add(row.pid);
        descendants.push({ pid: row.pid, command: row.command });
        changed = true;
      }
    }
  }
  return descendants;
}

const init = Bun.spawnSync(
  [binary, "--data-dir", join(root, "data"), "init", "--json"],
  { cwd: sourceFreeCwd, env: environment },
);
if (init.exitCode !== 0) {
  throw new Error(new TextDecoder().decode(init.stderr));
}

const doctor = Bun.spawn(
  [binary, "--data-dir", join(root, "data"), "doctor", "--deep", "--json"],
  {
    cwd: sourceFreeCwd,
    env: { ...environment, VOXLOOM_PROCESS_TREE_OBSERVE_MS: "1000" },
    stdout: "pipe",
    stderr: "pipe",
  },
);
const observedDescendants = new Map<
  number,
  { command: string; sampleCount: number }
>();
let processTreeSamples = 0;
while (doctor.exitCode === null) {
  for (const descendant of inspectDescendants(doctor.pid)) {
    const observed = observedDescendants.get(descendant.pid);
    observedDescendants.set(descendant.pid, {
      command: descendant.command,
      sampleCount: (observed?.sampleCount ?? 0) + 1,
    });
  }
  processTreeSamples += 1;
  await Bun.sleep(20);
}
const doctorExit = await doctor.exited;
const stdout = await new Response(doctor.stdout).text();
const stderr = await new Response(doctor.stderr).text();
if (doctorExit !== 0) {
  throw new Error(stderr || stdout);
}
const report = JSON.parse(stdout) as Record<string, unknown>;
const runRestartPhase = (phase: "prepare" | "resume"): Record<string, unknown> => {
  const result = Bun.spawnSync(
    [binary, "--data-dir", join(root, "data"), "doctor", "--deep", "--json"],
    {
      cwd: sourceFreeCwd,
      env: { ...environment, VOXLOOM_DOCTOR_RESTART_PHASE: phase },
    },
  );
  const output = new TextDecoder().decode(result.stdout);
  if (result.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr) || output);
  }
  return JSON.parse(output) as Record<string, unknown>;
};
const preparedRestart = runRestartPhase("prepare");
const resumedRestart = runRestartPhase("resume");
const observed = [...observedDescendants.values()];
const forbiddenDescendants = observed.filter((item) =>
  /(?:^|[/\\(])python(?:\d+(?:\.\d+)*)?\)?$|flyclaw.*sidecar|sidecar-process/iu.test(
    item.command,
  ),
);
const persistentDescendants = observed.filter((item) => item.sampleCount >= 10);
if (
  report.binaryMode !== "compiled" ||
  report.runtimeMode !== "in_process" ||
  report.runtimePack !== "ready" ||
  report.deepVerticalLoop !== "passed" ||
  report.runtimeOutputProjection !== "passed" ||
  report.messageLifecycle !== "passed" ||
  report.directAutoBinding !== "passed" ||
  report.directIsolation !== "passed" ||
  report.singleLogicalCard !== "passed" ||
  report.canonicalFinalContent !== "passed" ||
  report.durableRetryReconciliation !== "passed" ||
  report.agentCapabilityDefaults !== "passed" ||
  report.runtimeAuthorityIsolation !== "passed" ||
  report.codingForegroundResponsiveness !== "passed" ||
  report.codingTaskIsolation !== "passed" ||
  report.codingLeaseRecovery !== "passed" ||
  report.codingNotificationRecovery !== "passed" ||
  report.rebindTaskContinuity !== "passed" ||
  report.restartSeededDurableRunRecovery !== "not_run" ||
  preparedRestart.restartFixturePrepared !== "passed" ||
  resumedRestart.restartSeededDurableRunRecovery !== "passed" ||
  typeof report.voxloomSourceRevision !== "string" ||
  report.voxloomSourceRevision === "development" ||
  typeof report.voxloomSourceDirty !== "boolean" ||
  typeof report.runtimeSourceDirty !== "boolean" ||
  report.runtimeSourceRevision !== expectedRuntimeRevision ||
  processTreeSamples < 1 ||
  forbiddenDescendants.length !== 0 ||
  persistentDescendants.length !== 0
) {
  throw new Error(
    `compiled smoke failed: ${JSON.stringify({ report, processTreeSamples, observedDescendants: observed, forbiddenDescendants, persistentDescendants })}`,
  );
}

console.log(
  JSON.stringify({
    status: "passed",
    binary,
    dataDir: join(root, "data"),
    processRestart: {
      prepareInvocation: "compiled-process-1",
      resumeInvocation: "compiled-process-2",
      seededDurableRunRecovery: "passed",
      realRuntimeSubmissionProof: "covered by the compiled deep doctor process",
    },
    processTreeSamples,
    observedDescendants: observed,
    forbiddenDescendants,
    persistentDescendants,
  }),
);
