import { mkdirSync, readdirSync, unlinkSync } from "node:fs";

const bunBuildArtifact = /^\..+\.bun-build$/;
const artifactsBeforeBuild = new Set(
  readdirSync(".").filter((name) => bunBuildArtifact.test(name)),
);

function gitValue(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) {
    throw new Error(`cannot inspect git state under ${cwd}`);
  }
  return new TextDecoder().decode(result.stdout).trim();
}

function sourceDirty(cwd: string): boolean {
  return gitValue(cwd, ["status", "--porcelain", "--untracked-files=normal"])
    .split("\n")
    .filter(Boolean)
    .some((line) => {
      if (line.slice(0, 2) !== "??") return true;
      const path = line.slice(3);
      return !(
        /(?:^|\/)\.[^.\/]+\.bun-build$/u.test(path) ||
        path.startsWith("receipts/") ||
        /^docs\/verification\/\d{4}-\d{2}-\d{2}-.+-receipt\.md$/u.test(path)
      );
    });
}

const sourceRevision = gitValue(".", ["rev-parse", "HEAD"]);
const voxloomDirty = sourceDirty(".");
const runtimeRevision = gitValue("../flyclaw-runtime", ["rev-parse", "HEAD"]);
const runtimeDirty = sourceDirty("../flyclaw-runtime");
mkdirSync("dist", { recursive: true });
const build = Bun.spawnSync([
  "bun",
  "build",
  "--compile",
  "src/main.ts",
  "--outfile",
  "dist/voxloom",
  "--define",
  `VOXLOOM_SOURCE_REVISION=${JSON.stringify(sourceRevision)}`,
  "--define",
  `VOXLOOM_SOURCE_DIRTY=${JSON.stringify(voxloomDirty)}`,
  "--define",
  `VOXLOOM_RUNTIME_SOURCE_REVISION=${JSON.stringify(runtimeRevision)}`,
  "--define",
  `VOXLOOM_RUNTIME_SOURCE_DIRTY=${JSON.stringify(runtimeDirty)}`,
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
