import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "voxloom-compiled-"));
const sourceFreeCwd = join(root, "empty");
mkdirSync(sourceFreeCwd);
const binary = join(import.meta.dir, "..", "dist", "voxloom");
const environment = { PATH: process.env.PATH ?? "" };

const init = Bun.spawnSync(
  [binary, "--data-dir", join(root, "data"), "init", "--json"],
  { cwd: sourceFreeCwd, env: environment },
);
if (init.exitCode !== 0) {
  throw new Error(new TextDecoder().decode(init.stderr));
}

const doctor = Bun.spawnSync(
  [binary, "--data-dir", join(root, "data"), "doctor", "--deep", "--json"],
  { cwd: sourceFreeCwd, env: environment },
);
if (doctor.exitCode !== 0) {
  const stderr = new TextDecoder().decode(doctor.stderr);
  const stdout = new TextDecoder().decode(doctor.stdout);
  throw new Error(stderr || stdout);
}
const report = JSON.parse(new TextDecoder().decode(doctor.stdout)) as Record<
  string,
  unknown
>;
if (
  report.binaryMode !== "compiled" ||
  report.runtimeMode !== "in_process" ||
  report.sidecarProcessesStarted !== 0 ||
  report.runtimePack !== "ready" ||
  report.deepVerticalLoop !== "passed"
) {
  throw new Error(`compiled smoke failed: ${JSON.stringify(report)}`);
}

console.log(
  JSON.stringify({
    status: "passed",
    binary,
    dataDir: join(root, "data"),
  }),
);
