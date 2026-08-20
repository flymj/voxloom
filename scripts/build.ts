import { mkdirSync } from "node:fs";

const git = Bun.spawnSync([
  "git",
  "-C",
  "../flyclaw-runtime",
  "rev-parse",
  "HEAD",
]);
if (git.exitCode !== 0) {
  throw new Error("cannot resolve flyclaw-runtime revision");
}

const revision = new TextDecoder().decode(git.stdout).trim();
mkdirSync("dist", { recursive: true });
const build = Bun.spawnSync([
  "bun",
  "build",
  "--compile",
  "src/main.ts",
  "--outfile",
  "dist/voxloom",
  "--define",
  `VOXLOOM_RUNTIME_SOURCE_REVISION=${JSON.stringify(revision)}`,
]);
if (build.exitCode !== 0) {
  throw new Error(new TextDecoder().decode(build.stderr));
}
process.stdout.write(new TextDecoder().decode(build.stdout));
