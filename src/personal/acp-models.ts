import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter as pathDelimiter, join } from "node:path";

/**
 * Local ACP (Agent Client Protocol) coding CLIs exposed as first-class VoxLoom Agent models (`acp:<preset>`).
 *
 * Commands and arguments are fixed in code (never user-supplied shell text). Discovery is strictly read-only
 * `PATH` inspection — it never executes any binary and never inspects credential files.
 */
export type AcpPresetId = "qodercli" | "qoderclicn" | "opencode" | "aerie" | "codex";
export type AcpModelId = `acp:${AcpPresetId}`;

export interface AcpModelPreset {
  readonly id: AcpPresetId;
  readonly modelId: AcpModelId;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly supportsImageInput: boolean;
  readonly supportsHttpMcp: boolean;
}

export interface DetectedAcpModel {
  readonly preset: AcpModelPreset;
  readonly binary: string;
}

export const ACP_MODEL_PRESETS: readonly AcpModelPreset[] = Object.freeze([
  {
    id: "qodercli",
    modelId: "acp:qodercli",
    label: "Qoder CLI (ACP)",
    command: "qodercli",
    args: ["--acp"],
    supportsImageInput: true,
    supportsHttpMcp: true,
  },
  {
    id: "qoderclicn",
    modelId: "acp:qoderclicn",
    label: "Qoder CLI China (ACP)",
    command: "qoderclicn",
    args: ["--acp"],
    supportsImageInput: true,
    supportsHttpMcp: true,
  },
  {
    id: "opencode",
    modelId: "acp:opencode",
    label: "OpenCode (ACP)",
    command: "opencode",
    args: ["acp"],
    supportsImageInput: true,
    supportsHttpMcp: true,
  },
  {
    id: "aerie",
    modelId: "acp:aerie",
    label: "Aerie (ACP)",
    command: "aerie",
    args: ["acp"],
    supportsImageInput: false,
    supportsHttpMcp: false,
  },
  {
    id: "codex",
    modelId: "acp:codex",
    label: "Codex (ACP)",
    command: "codex-acp",
    args: [],
    supportsImageInput: true,
    supportsHttpMcp: true,
  },
]);

const PRESETS_BY_MODEL_ID = new Map<string, AcpModelPreset>(
  ACP_MODEL_PRESETS.map((preset) => [preset.modelId, preset]),
);

export function isAcpModelId(modelId: string): modelId is AcpModelId {
  return PRESETS_BY_MODEL_ID.has(modelId);
}

export function acpPresetForModelId(modelId: string): AcpModelPreset | null {
  return PRESETS_BY_MODEL_ID.get(modelId) ?? null;
}

function isVoxLoomShimDir(dir: string): boolean {
  const leaf = basename(dir);
  if (leaf === "native-cli-bin" || leaf === "plugin-command-bins" || leaf === "dws-gate-bin" || leaf === "dws-gate-bins") {
    return true;
  }
  const parts = dir.split(/[/\\]/u);
  return parts.includes("plugin-command-bins")
    || parts.includes("native-cli-bin")
    || parts.includes("dws-gate-bin")
    || parts.includes("dws-gate-bins");
}

function findExecutableInPathDirs(cli: string, dirs: readonly string[], platform: NodeJS.Platform): string | null {
  const candidates = platform === "win32" ? [cli, `${cli}.exe`, `${cli}.cmd`, `${cli}.bat`] : [cli];
  for (const dir of dirs) {
    for (const fileName of candidates) {
      const candidate = join(dir, fileName);
      try {
        const stats = statSync(candidate);
        if (!stats.isFile()) continue;
        accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // Missing, unreadable, or non-executable candidate: try next PATH entry.
      }
    }
  }
  return null;
}

/**
 * Read-only scan of `PATH` for installed ACP coding CLIs.
 * Never spawns any binary and never reads credential or config files.
 */
export function detectHostAcpModels(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): DetectedAcpModel[] {
  const delimiter = platform === "win32" ? ";" : pathDelimiter;
  const dirs = (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0 && !isVoxLoomShimDir(dir));
  const detected: DetectedAcpModel[] = [];
  for (const preset of ACP_MODEL_PRESETS) {
    const binary = findExecutableInPathDirs(preset.command, dirs, platform);
    if (binary !== null) detected.push({ preset, binary });
  }
  return detected;
}

export interface HostAcpLookupOptions {
  readonly enabled: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export function resolveHostAcpModel(modelId: string, options: HostAcpLookupOptions): DetectedAcpModel | null {
  if (!options.enabled) return null;
  const preset = acpPresetForModelId(modelId);
  if (preset === null) return null;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const delimiter = platform === "win32" ? ";" : pathDelimiter;
  const dirs = (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0 && !isVoxLoomShimDir(dir));
  const binary = findExecutableInPathDirs(preset.command, dirs, platform);
  return binary === null ? null : { preset, binary };
}
