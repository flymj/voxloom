import { join } from "node:path";
import { pluginProxyEnvironment } from "../../plugins/command-host.ts";
import { preparePersonalIsolation, type PersonalIsolationPlatform, type PreparedPersonalIsolation } from "./isolation.ts";
import { preparePersonalProviderEnvironment } from "./provider-environment.ts";
import type { DwsBinaryResult } from "./dws-binary.ts";

export type ProviderRunMode = "unsandboxed" | "sandboxed";
export type ProviderRunModeNotReady = "dws_sandbox_unavailable" | "dws_sandbox_setting_invalid";
export type ProviderRunModeResult = ProviderRunMode | { notReady: ProviderRunModeNotReady };

/**
 * Default is UNSANDBOXED (user decision) on every platform. Only the exact value `required`
 * asks for a sandbox: macOS uses Seatbelt, any other platform is not ready. Never downgrades.
 */
export function resolveProviderRunMode(env: Readonly<Record<string, string | undefined>>, platform: string = process.platform): ProviderRunModeResult {
  const value = env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX;
  if (value === undefined || value === "") return "unsandboxed";
  if (value !== "required") return { notReady: "dws_sandbox_setting_invalid" };
  return platform === "darwin" ? "sandboxed" : { notReady: "dws_sandbox_unavailable" };
}

export interface DwsLaunchInput {
  mode: ProviderRunMode;
  binary: Extract<DwsBinaryResult, { ok: true }>;
  /** `<platformRoot>/personal-auth/<userId>/dws/generation-<N>` from credential-dirs. */
  dir: string;
  argv: readonly string[];
  /** Absolute epoch-ms deadline handed to PersonalProcessHost. */
  deadline: number;
  /** Sandboxed only: private allocation parent for the invocation dir (credential-dirs.invocationRoot). */
  temporaryRoot?: string;
  /** Test injection for the sandbox builder; defaults to process.platform. */
  platform?: PersonalIsolationPlatform;
  /** Operator proxy selection only (VOXLOOM_DWS_HTTP_PROXY); never ambient process.env. */
  env?: Readonly<Record<string, string | undefined>>;
}
export interface DwsLaunch {
  prepared: PreparedPersonalIsolation;
  deadlineAt: number;
  /** Sandboxed only: per-invocation dir created by the isolation builder; the caller removes it after closure. */
  invocationDir?: string;
}
function invalid(): never { throw new Error("Invalid DWS launch request"); }

export function buildDwsLaunch(input: DwsLaunchInput): DwsLaunch {
  if (!input || (input.mode !== "unsandboxed" && input.mode !== "sandboxed")) invalid();
  if (!Array.isArray(input.argv) || input.argv.length > 256 || input.argv.some((arg) => typeof arg !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(arg))) invalid();
  if (typeof input.deadline !== "number" || !Number.isFinite(input.deadline)) invalid();
  // Validates the layout, owner/mode and symlinks, and yields the fixed DWS_* values.
  const dws = preparePersonalProviderEnvironment({ executable: "dws", version: "1.0.62", authRoot: input.dir });
  // The deployment proxy is operator configuration the DWS CLI needs to reach mcp-gw.dingtalk.com
  // from hosts whose resolver cannot; it is validated and mapped, never inherited from ambient env.
  const proxy = pluginProxyEnvironment("dws", { ...(input.env ?? process.env) });
  if (input.mode === "unsandboxed") {
    return {
      deadlineAt: input.deadline,
      prepared: {
        command: [input.binary.path, ...input.argv],
        cwd: join(input.dir, "home"),
        environment: {
          PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: join(input.dir, "home"), TMPDIR: join(input.dir, "tmp"),
          DWS_CONFIG_DIR: dws.DWS_CONFIG_DIR!, DWS_KEYCHAIN_DIR: dws.DWS_KEYCHAIN_DIR!, DWS_DISABLE_KEYCHAIN: dws.DWS_DISABLE_KEYCHAIN!,
          ...proxy,
        },
      },
    };
  }
  if (!input.temporaryRoot) invalid();
  const isolated = preparePersonalIsolation({
    kind: "credential-cli", authRoot: input.dir, executable: input.binary.path, argv: input.argv,
    temporaryRoot: input.temporaryRoot, ...(input.platform ? { platform: input.platform } : {}),
  });
  // Isolation supplies HOME/TMPDIR/cwd; only the reviewed nonsecret DWS_* paths are layered on.
  return {
    deadlineAt: input.deadline,
    prepared: { command: isolated.command, cwd: isolated.cwd, environment: { ...isolated.environment, ...proxy, ...dws } },
    invocationDir: join(isolated.cwd, ".."),
  };
}
