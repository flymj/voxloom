import { mkdirSync, readdirSync, unlinkSync } from "node:fs";

const bunBuildArtifact = /^\..+\.bun-build$/;
const artifactsBeforeBuild = new Set(
  readdirSync(".").filter((name) => bunBuildArtifact.test(name)),
);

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
  "--define",
  `VOXLOOM_BINARY_MODE=${JSON.stringify("compiled")}`,
]);
for (const name of readdirSync(".")) {
  if (bunBuildArtifact.test(name) && !artifactsBeforeBuild.has(name)) unlinkSync(name);
}
if (build.exitCode !== 0) {
  throw new Error(new TextDecoder().decode(build.stderr));
}
process.stdout.write(new TextDecoder().decode(build.stdout));
