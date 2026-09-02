import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import { BUILD_INFO } from "../build-info.ts";
import {
  expandHome,
  productDir,
  readLatestChangelogNotes,
  resolveFamilyRoot,
  skipFamilyPublish,
} from "./family.ts";
import { publishOta, type PublishOtaResult } from "./publish.ts";
import { replaceBinary } from "./update.ts";

export type InstallLocalOptions = {
  root: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  build?: (root: string) => void;
};

export type InstallLocalResult = {
  destination: string;
  published: PublishOtaResult | null;
};

function flagValue(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index < 0) return "";
  return String(args[index + 1] ?? "").trim();
}

export function defaultVoxloomBin(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(expandHome(env.VOXLOOM_BIN?.trim() || `${homedir()}/.local/bin/voxloom`));
}

export function installLocal(options: InstallLocalOptions): InstallLocalResult {
  const argv = options.argv ?? [];
  const env = options.env ?? process.env;
  const root = resolve(options.root);
  if (!argv.includes("--no-build")) {
    (options.build ?? defaultBuild)(root);
  }
  const distDir = resolve(flagValue(argv, "--dist") || resolve(root, "dist"));
  const source = resolve(distDir, "voxloom");
  if (!existsSync(source)) {
    throw new Error(`Unified build artifact not found: ${source}. Run bun run compile first.`);
  }
  const destination = resolve(flagValue(argv, "--bin") || defaultVoxloomBin(env));
  mkdirSync(dirname(destination), { recursive: true });
  replaceBinary(destination, readFileSync(source));
  if (skipFamilyPublish(argv, env)) {
    return { destination, published: null };
  }
  const familyRoot = resolveFamilyRoot(env, flagValue(argv, "--family-root"));
  const version = flagValue(argv, "--version") || BUILD_INFO.version;
  const published = publishOta({
    product: "voxloom",
    version,
    distDir,
    outDir: resolve(flagValue(argv, "--out") || productDir(familyRoot, "voxloom")),
    familyRoot,
    notes: flagValue(argv, "--notes") || readLatestChangelogNotes(resolve(root, "CHANGELOG.md"), version),
    baseUrl: flagValue(argv, "--base-url"),
  });
  return { destination, published };
}

function defaultBuild(root: string): void {
  execFileSync("bun", [resolve(root, "scripts/build.ts")], { cwd: root, stdio: "inherit" });
}
