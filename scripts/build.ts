import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { ALL, MAIN_LINE, parseFeatures } from "../src/config/features.ts";
import { checkConsoleBundle } from "./build-console.ts";
import { checkWorkbenchImeBundle } from "./build-workbench-ime.ts";
import { checkWorkbenchMarkdownBundle } from "./build-workbench-markdown.ts";
import { checkWorkbenchClientBundle } from "./build-workbench-client.ts";

import {
  embeddedBinaryPaths,
  isMachOBinary,
  neutralizeBinaryPaths,
} from "./binary-paths.ts";

await checkConsoleBundle(resolve(import.meta.dir, ".."));
await checkWorkbenchImeBundle(resolve(import.meta.dir, ".."));
await checkWorkbenchMarkdownBundle(resolve(import.meta.dir, ".."));
await checkWorkbenchClientBundle(resolve(import.meta.dir, ".."));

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

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function runtimeSourceForInstalledPackage(): {
  sourceRoot: string;
  sourcePackage: string;
} {
  const override = process.env["VOXLOOM_RUNTIME_SOURCE_ROOT"]?.trim();
  if (override) {
    const sourceRoot = realpathSync(override);
    const sourcePackage = realpathSync(join(sourceRoot, "agent-core"));
    if (gitValue(sourceRoot, ["rev-parse", "--show-toplevel"]) !== sourceRoot) {
      throw new Error("VOXLOOM_RUNTIME_SOURCE_ROOT must name a Runtime repository root");
    }
    return { sourceRoot, sourcePackage };
  }
  const projectManifest = JSON.parse(readFileSync("package.json", "utf8")) as {
    dependencies?: Record<string, unknown>;
  };
  const dependency = projectManifest.dependencies?.["@aerie/agent-core"];
  if (typeof dependency !== "string" || !dependency.startsWith("file:")) {
    throw new Error("@aerie/agent-core must be a relative file dependency");
  }
  const declaredPath = dependency.slice("file:".length);
  if (declaredPath === "" || declaredPath.startsWith("/")) {
    throw new Error("@aerie/agent-core source must be a relative path");
  }
  const sourcePackage = realpathSync(declaredPath);
  const sourceRoot = realpathSync(
    gitValue(sourcePackage, ["rev-parse", "--show-toplevel"]),
  );
  const packageRelativeToRuntime = relative(sourceRoot, sourcePackage);
  if (
    packageRelativeToRuntime === "" ||
    packageRelativeToRuntime.startsWith("..")
  ) {
    throw new Error("declared @aerie/agent-core is not inside its Runtime source tree");
  }
  return { sourceRoot, sourcePackage };
}

function verifyInstalledRuntimePackage(
  sourceRoot: string,
  sourcePackage: string,
  installedPackage: string,
): void {
  const packageRelativeToRuntime = relative(sourceRoot, sourcePackage);
  const tracked = Bun.spawnSync([
    "git",
    "-C",
    sourceRoot,
    "ls-files",
    "-z",
    "--",
    packageRelativeToRuntime,
  ]);
  if (tracked.exitCode !== 0) {
    throw new Error("cannot inventory tracked Runtime package files");
  }
  const trackedFiles = new TextDecoder()
    .decode(tracked.stdout)
    .split("\0")
    .filter(Boolean);
  if (trackedFiles.length === 0) {
    throw new Error("Runtime package source has no tracked files");
  }
  for (const sourceRelative of trackedFiles) {
    const packageRelative = relative(packageRelativeToRuntime, sourceRelative);
    if (packageRelative.startsWith("..")) {
      throw new Error("Runtime package inventory escaped its source directory");
    }
    const sourceFile = join(sourceRoot, sourceRelative);
    const installedFile = join(installedPackage, packageRelative);
    if (sha256(sourceFile) !== sha256(installedFile)) {
      throw new Error(`installed Runtime package differs from source: ${packageRelative}`);
    }
  }
}

const packageManifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  version?: unknown;
};
if (typeof packageManifest.version !== "string" || packageManifest.version.trim() === "") {
  throw new Error("package.json is missing a version");
}
const packageVersion = packageManifest.version.trim();
const sourceRevision = gitValue(".", ["rev-parse", "HEAD"]);
const voxloomDirty = sourceDirty(".");
const agentCorePath = realpathSync(join("node_modules", "@aerie", "agent-core"));
const agentCoreManifest = JSON.parse(
  readFileSync(join(agentCorePath, "package.json"), "utf8"),
) as { name?: unknown };
if (agentCoreManifest.name !== "@aerie/agent-core") {
  throw new Error("resolved Runtime package is not @aerie/agent-core");
}
const { sourceRoot: runtimeSourceRoot, sourcePackage: runtimeSourcePackage } =
  runtimeSourceForInstalledPackage();
verifyInstalledRuntimePackage(
  runtimeSourceRoot,
  runtimeSourcePackage,
  agentCorePath,
);
const runtimeRevision = gitValue(runtimeSourceRoot, ["rev-parse", "HEAD"]);
const runtimeDirty = sourceDirty(runtimeSourceRoot);
mkdirSync("dist", { recursive: true });
// Cross-compilation: VOXLOOM_BUILD_TARGET=bun-linux-x64 (or bun-linux-arm64)
// produces a Linux binary from any host; default builds for the host.
const target = process.env["VOXLOOM_BUILD_TARGET"];
// VOXLOOM_FEATURES selects the optional subsystems compiled in (unset = the main line, "" = none, "all", or a comma list).
// A non-default selection is written beside the default binary, never over it.
const requestedFeatures = process.env["VOXLOOM_FEATURES"];
const features = requestedFeatures === undefined ? [...MAIN_LINE] : parseFeatures(requestedFeatures);
const featuresDefine = [...features].sort().join(",");
const mainLineDefine = [...MAIN_LINE].sort().join(",");
const featuresSuffix = featuresDefine === mainLineDefine ? ""
  : `-${featuresDefine === [...ALL].sort().join(",") ? "all" : featuresDefine === "" ? "none" : featuresDefine.replace(/[^a-z0-9,]+/gu, "-").replace(/,/gu, "+")}`;
const outfile = (target === undefined ? "dist/voxloom" : `dist/voxloom-${target.replace(/^bun-/u, "")}`) + featuresSuffix;
const build = Bun.spawnSync([
  "bun",
  "build",
  "--compile",
  ...(target === undefined ? [] : [`--target=${target}`]),
  "src/main.ts",
  "--outfile",
  outfile,
  "--define",
  `VOXLOOM_VERSION=${JSON.stringify(packageVersion)}`,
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
  "--define",
  `VOXLOOM_FEATURES=${JSON.stringify(featuresDefine)}`,
]);
for (const name of readdirSync(".")) {
  if (bunBuildArtifact.test(name) && !artifactsBeforeBuild.has(name)) unlinkSync(name);
}
if (build.exitCode !== 0) {
  throw new Error(new TextDecoder().decode(build.stderr));
}
const privateBuildPaths = [
  process.cwd(),
  realpathSync("."),
  runtimeSourceRoot,
  runtimeSourcePackage,
  agentCorePath,
];
const neutralized = neutralizeBinaryPaths(readFileSync(outfile), privateBuildPaths);
writeFileSync(outfile, neutralized.binary);
chmodSync(outfile, 0o755);
const retainedPaths = embeddedBinaryPaths(neutralized.binary, privateBuildPaths);
if (retainedPaths.length > 0) {
  throw new Error("compiled binary retained a private source checkout path");
}
const machOOutput = isMachOBinary(neutralized.binary);
if (machOOutput && process.platform !== "darwin") {
  throw new Error("cannot sign a Mach-O output on this build host");
}
if (machOOutput) {
  const signed = Bun.spawnSync([
    "/usr/bin/codesign",
    "--force",
    "--sign",
    "-",
    outfile,
  ]);
  if (signed.exitCode !== 0) {
    throw new Error(
      `cannot re-sign the path-neutral compiled binary: ${new TextDecoder()
        .decode(signed.stderr)
        .trim()}`,
    );
  }
}
process.stdout.write(new TextDecoder().decode(build.stdout));
process.stdout.write(
  `${JSON.stringify({ neutralized_build_paths: neutralized.replacements })}\n`,
);
